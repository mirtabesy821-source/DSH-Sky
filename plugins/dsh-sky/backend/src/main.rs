#![cfg_attr(not(test), windows_subsystem = "windows")]
mod handoff;
mod task;
mod uia;
use serde_json::{json, Value};
use std::io::{self, BufRead, Read, Write};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{sync_channel, Receiver, RecvTimeoutError, SyncSender, TryRecvError};
use std::sync::Arc;
use std::time::{Duration, Instant};
use task::{NativePermit, Reply, Task};

#[repr(C)]
struct InputTime {
    size: u32,
    tick: u32,
}

#[link(name = "user32")]
extern "system" {
    fn GetLastInputInfo(info: *mut InputTime) -> i32;
    fn GetForegroundWindow() -> usize;
    fn GetAncestor(hwnd: usize, flag: u32) -> usize;
    fn GetWindowThreadProcessId(hwnd: usize, pid: *mut u32) -> u32;
    fn IsWindowVisible(hwnd: usize) -> i32;
    fn IsWindowEnabled(hwnd: usize) -> i32;
    fn IsIconic(hwnd: usize) -> i32;
}

fn child_of(window: usize, target: usize) -> bool {
    let mut actual = 0;
    let mut expected = 0;
    // SAFETY: Windows validates the HWNDs. Both output pointers refer to
    // live u32s. GA_ROOT excludes owned dialogs and separate top-levels.
    unsafe {
        GetAncestor(window, 2) == target
            && GetWindowThreadProcessId(window, &mut actual) != 0
            && GetWindowThreadProcessId(target, &mut expected) != 0
            && actual != 0
            && actual == expected
    }
}

// Observe activity timestamps, never keys, coordinates or window content.
#[derive(Clone, Copy, PartialEq)]
struct Activity {
    tick: u32,
    window: usize,
}
fn activity() -> Option<Activity> {
    let mut info = InputTime {
        size: std::mem::size_of::<InputTime>() as u32,
        tick: 0,
    };
    // SAFETY: the structure uses the Win32 LASTINPUTINFO layout and remains
    // writable for the duration of this synchronous call. HWND is only compared.
    unsafe {
        if GetLastInputInfo(&mut info) == 0 {
            return None;
        }
        Some(Activity {
            tick: info.tick,
            window: GetForegroundWindow(),
        })
    }
}
const STOP: &str = "检测到用户接管或前台窗口切换，任务已停止。";
const INPUT: &str = "检测到新的键鼠输入，任务已停止。";
const FOCUS: &str = "前台窗口与授权窗口不符，任务已停止。";
fn verify(guard: Option<Activity>, current: Option<Activity>) -> Result<(), &'static str> {
    if let Some(before) = guard {
        let now = current.ok_or(STOP)?;
        if before.tick != now.tick {
            return Err(INPUT);
        }
        if before.window != now.window {
            return Err(FOCUS);
        }
    }
    Ok(())
}
// UI Automation Invoke may itself activate a button's owner. Never pause
// input monitoring for this. Accept at most one directed transfer and only
// during an ordered navigation action or the initial binding of a newly
// approved Office ribbon. Never accept an unrelated application or input.
#[derive(Default)]
struct Guard {
    armed: Option<Activity>,
    transfer: Option<(usize, Instant)>,
    foreground_until: Option<Instant>,
    vacancy: Option<Instant>,
    offered: bool,
    ribbon: bool,
}
impl Guard {
    fn native_arm(&self, permit: &NativePermit) -> Result<Activity, &'static str> {
        let front = self.armed.ok_or(STOP)?;
        if permit.selecting {
            let target = self
                .transfer
                .or_else(|| Some((front.window, self.foreground_until?)));
            if !self.offered
                || self.ribbon != permit.ribbon
                || (!permit.background && front.window != permit.hwnd)
                || !target
                    .is_some_and(|(hwnd, until)| hwnd == permit.hwnd && Instant::now() <= until)
            {
                return Err(STOP);
            }
        } else if self.transfer.is_some() {
            return Err(STOP);
        }
        Ok(front)
    }
    // While Windows changes foreground owners, GetForegroundWindow may
    // briefly return NULL or the button HWND itself. This is tolerated
    // during idle polling only. No command is accepted until focus settles.
    fn poll(&mut self, sample: Option<Activity>) -> Result<(), &'static str> {
        self.poll_with(sample, child_of)
    }
    fn poll_with(
        &mut self,
        sample: Option<Activity>,
        is_child: impl Fn(usize, usize) -> bool,
    ) -> Result<(), &'static str> {
        // In a foreground Invoke the approved root must stay the same.
        // Only a child of that root may appear briefly, never a missing HWND.
        let allowed = self
            .transfer
            .or_else(|| Some((self.armed?.window, self.foreground_until?)));
        if let (Some((target, until)), Some(prev), Some(now)) = (allowed, self.armed, sample) {
            if now.tick == prev.tick
                && now.window != prev.window
                && now.window != target
                && (if now.window == 0 {
                    self.transfer.is_some()
                } else {
                    is_child(now.window, target)
                })
            {
                let at = Instant::now();
                let first = *self.vacancy.get_or_insert(at);
                // Office may hold focus on a ribbon child while changing
                // panels. This grace is idle-only and never accepts input,
                // a third root or a command during a transition.
                let grace = if self.ribbon { 200 } else { 48 };
                if at <= until && at.duration_since(first) < Duration::from_millis(grace) {
                    return Ok(());
                }
                return Err("窗口焦点未及时稳定，任务已停止。");
            }
        }
        self.check(sample)
    }
    fn check(&mut self, sample: Option<Activity>) -> Result<(), &'static str> {
        if let Some((target, until)) = self.transfer {
            let before = self.armed.ok_or(STOP)?;
            let now = sample.ok_or(STOP)?;
            if now.tick != before.tick {
                return Err(INPUT);
            }
            if Instant::now() > until {
                self.transfer = None;
                return verify(self.armed, sample);
            }
            if now.window == target {
                self.armed = Some(now);
                self.transfer = None;
                // The new root may briefly focus a ribbon child even after
                // the root itself becomes foreground. Never extend the
                // transfer deadline or allow focus back to the old owner.
                if self.ribbon {
                    self.foreground_until = Some(until);
                }
            }
        }
        verify(self.armed, sample)
    }
    fn arm(
        &mut self,
        sample: Option<Activity>,
        hwnd: usize,
        ordered: bool,
    ) -> Result<(), &'static str> {
        self.check(sample)?;
        let live = sample.ok_or(STOP)?;
        if live.window == hwnd && hwnd != 0 {
            self.armed = Some(live);
            self.transfer = None;
            if ordered && !self.offered {
                self.offered = true;
                self.vacancy = None;
                self.foreground_until = Some(Instant::now() + Duration::from_secs(3));
            }
        } else if ordered
            && !self.offered
            && self.armed == Some(live)
            && self.transfer.is_none()
            && hwnd != 0
        {
            // A completion sample can race with a late focus change. It
            // must never be treated as permission to reverse this transfer.
            self.offered = true;
            self.vacancy = None;
            self.transfer = Some((hwnd, Instant::now() + Duration::from_secs(3)));
        } else {
            return Err(STOP);
        }
        Ok(())
    }
}
fn dispatch(req: Value, task: &mut Task, guard: &mut Guard) -> Reply {
    guard.check(activity())?;
    match req["op"].as_str() {
        Some("arm") => {
            let hwnd = req["hwnd"].as_u64().filter(|x| *x > 0).ok_or(STOP)?;
            let binding =
                task.opening_ribbon() && guard.armed.is_some_and(|a| a.window != hwnd as usize);
            let native = task.native_action_pending()
                && guard.armed.is_some_and(|a| a.window == hwnd as usize);
            guard.arm(
                activity(),
                hwnd as usize,
                task.ordered_click() || binding || native,
            )?;
            guard.ribbon = binding || (task.selecting_tab() && !task.native_action_pending());
            Ok(json!({"kind":"guarding"}))
        }
        Some("pause") => {
            *guard = Guard::default();
            Ok(json!({"kind":"paused"}))
        }
        Some("check") if guard.armed.is_some() => Ok(json!({"kind":"guarding"})),
        Some("seen") if task.opening_ribbon() => {
            if guard.transfer.is_some() {
                return Err(STOP);
            }
            guard.offered = false;
            guard.vacancy = None;
            guard.foreground_until = None;
            guard.ribbon = false;
            task.step(req)
        }
        Some("acted") => {
            if guard.transfer.is_some() {
                return Err(STOP);
            }
            let result = task.step(req)?;
            guard.foreground_until = None;
            guard.offered = false;
            guard.ribbon = false;
            Ok(result)
        }
        _ => task.step(req),
    }
}
const UNKNOWN: &str = "任务已停止。上一步可能已经执行，请检查窗口，不会重试。";
const TIMEOUT: &str = "原生控件操作超时，任务已停止。";

fn native_window(permit: NativePermit) -> Result<(), &'static str> {
    let mut pid = 0;
    let hwnd = permit.hwnd;
    // SAFETY: Windows validates the HWND and writes only to the live PID.
    // The worker separately checks the full process and UIA identity.
    let matches = unsafe {
        GetWindowThreadProcessId(hwnd, &mut pid) != 0
            && pid == permit.pid
            && GetAncestor(hwnd, 2) == hwnd
            && IsWindowVisible(hwnd) != 0
            && IsWindowEnabled(hwnd) != 0
            && IsIconic(hwnd) == 0
    };
    if matches {
        Ok(())
    } else {
        Err(FOCUS)
    }
}

fn native_pipe(rx: &Receiver<Value>, deadline: Instant) -> Result<(), &'static str> {
    if Instant::now() >= deadline {
        return Err(TIMEOUT);
    }
    // This protocol allows one outstanding request. EOF, malformed input
    // and a second command all cancel the operation, including a late pause.
    match rx.try_recv() {
        Err(TryRecvError::Empty) => Ok(()),
        _ => Err(STOP),
    }
}

enum NativeEvent {
    Ready(SyncSender<Activity>),
    Complete(Reply),
}

// Separate SetFocus from Select. Office may otherwise activate a ribbon
// child mid-selection, after the action is already irreversible.
fn focus_root(
    target: Value,
    permit: NativePermit,
    guard: &mut Guard,
    rx: &Receiver<Value>,
    deadline: Instant,
    cancelled: &Arc<AtomicBool>,
) -> Result<(), &'static str> {
    let before = guard.native_arm(&permit)?;
    if !permit.selecting || !permit.background || !permit.ribbon || before.window == permit.hwnd {
        return Ok(());
    }
    let (ready, start) = sync_channel(1);
    let (release, token) = sync_channel(1);
    let (done, finish) = sync_channel(1);
    let stop = Arc::clone(cancelled);
    std::thread::Builder::new()
        .spawn(move || {
            let outcome = uia::focus(&target, || {
                ready.try_send(()).map_err(|_| STOP)?;
                token
                    .recv_timeout(deadline.saturating_duration_since(Instant::now()))
                    .map_err(|_| STOP)?;
                verify(Some(before), activity())?;
                if stop.load(Ordering::Acquire) || Instant::now() >= deadline {
                    return Err(STOP);
                }
                Ok(())
            });
            let _ = done.try_send(outcome);
        })
        .map_err(|_| STOP)?;
    loop {
        native_pipe(rx, deadline)?;
        verify(Some(before), activity())?;
        match start.recv_timeout(Duration::from_millis(4)) {
            Ok(()) => break,
            Err(RecvTimeoutError::Disconnected) => return Err(FOCUS),
            Err(RecvTimeoutError::Timeout) => continue,
        }
    }
    let monitor = handoff::Monitor::new()?;
    native_window(permit)?;
    native_pipe(rx, deadline)?;
    verify(Some(before), activity())?;
    release.try_send(()).map_err(|_| STOP)?;
    let limit = deadline.min(Instant::now() + Duration::from_millis(110));
    let (start, end) = loop {
        native_pipe(rx, limit)?;
        let seen = activity().ok_or(STOP)?;
        if seen.window != before.window
            && seen.window != permit.hwnd
            && seen.window != 0
            && !child_of(seen.window, permit.hwnd)
        {
            return Err(FOCUS);
        }
        match finish.recv_timeout(Duration::from_millis(2)) {
            Ok(r) => break r?,
            Err(RecvTimeoutError::Disconnected) => return Err(FOCUS),
            Err(RecvTimeoutError::Timeout) => continue,
        }
    };
    // SetFocus may return while Windows still reports a null HWND. Keep the
    // notification check active, without extending the measured call interval.
    let mut reached = false;
    let after = loop {
        native_pipe(rx, limit)?;
        let seen = activity().ok_or(STOP)?;
        if seen.window == permit.hwnd {
            if reached {
                break seen;
            }
            reached = true;
        } else if reached
            || (seen.window != before.window
                && seen.window != 0
                && !child_of(seen.window, permit.hwnd))
        {
            return Err(FOCUS);
        }
        std::thread::sleep(Duration::from_millis(if reached { 8 } else { 2 }));
    };
    monitor.finish(before, after, permit.hwnd, start, end)?;
    native_pipe(rx, deadline)?;
    native_window(permit)?;
    guard.armed = Some(Activity {
        tick: after.tick,
        ..before
    });
    guard.check(activity())?;
    if guard.armed != Some(after) || guard.transfer.is_some() {
        return Err(FOCUS);
    }
    Ok(())
}

// COM is confined to a worker in this task's private process. Its provider
// may never return. Never join the worker or wait for COM on the guard thread.
fn native(
    req: Value,
    task: &mut Task,
    guard: &mut Guard,
    rx: &Receiver<Value>,
    cancelled: &Arc<AtomicBool>,
    end: Instant,
) -> Reply {
    let deadline = end.min(Instant::now() + Duration::from_secs(4));
    let permit = task.authorize_native(&req)?;
    native_pipe(rx, deadline)?;
    guard.check(activity())?;
    native_window(permit)?;
    focus_root(
        req["target"].clone(),
        permit,
        guard,
        rx,
        deadline,
        cancelled,
    )?;
    guard.native_arm(&permit)?;
    let (tx, events) = sync_channel(1);
    let stop = Arc::clone(cancelled);
    std::thread::Builder::new()
        .spawn(move || {
            let mut asked = false;
            let result = uia::perform(&req, &mut || {
                if asked || !permit.selecting || stop.load(Ordering::Acquire) {
                    return Err(STOP);
                }
                asked = true;
                let (grant, token) = sync_channel(1);
                tx.try_send(NativeEvent::Ready(grant)).map_err(|_| STOP)?;
                let front = token
                    .recv_timeout(deadline.saturating_duration_since(Instant::now()))
                    .map_err(|_| STOP)?;
                native_window(permit)?;
                verify(Some(front), activity())?;
                if stop.load(Ordering::Acquire) || Instant::now() >= deadline {
                    return Err(STOP);
                }
                Ok(())
            });
            let _ = tx.try_send(NativeEvent::Complete(result));
        })
        .map_err(|_| "无法启动原生控件操作。")?;
    let mut issued = false;
    let result = (|| -> Reply {
        loop {
            native_pipe(rx, deadline)?;
            guard.poll(activity())?;
            match events.recv_timeout(Duration::from_millis(8)) {
                Err(RecvTimeoutError::Timeout) => continue,
                Err(RecvTimeoutError::Disconnected) => return Err(STOP),
                Ok(NativeEvent::Ready(grant)) => {
                    if issued || !permit.selecting {
                        return Err(STOP);
                    }
                    native_window(permit)?;
                    guard.check(activity())?;
                    let front = guard.native_arm(&permit)?;
                    native_pipe(rx, deadline)?;
                    if cancelled.load(Ordering::Acquire) {
                        return Err(STOP);
                    }
                    grant.try_send(front).map_err(|_| STOP)?;
                    issued = true;
                }
                Ok(NativeEvent::Complete(reply)) => {
                    let reply = reply?;
                    if permit.selecting {
                        if !issued || reply["kind"] != "selected" || reply["dispatched"] != true {
                            return Err(STOP);
                        }
                    } else if reply["kind"] != "ribbon" || reply.get("dispatched").is_some() {
                        return Err(STOP);
                    }
                    // A successful selection can be followed by a brief child
                    // focus transition. Do not acknowledge it until stable.
                    loop {
                        native_pipe(rx, deadline)?;
                        let current = activity();
                        guard.poll(current)?;
                        if guard.armed == current {
                            break;
                        }
                        std::thread::sleep(Duration::from_millis(4));
                    }
                    native_window(permit)?;
                    return Ok(reply);
                }
            }
        }
    })();
    if let Err(reason) = result {
        cancelled.store(true, Ordering::Release);
        return Err(if !issued {
            reason
        } else {
            match reason {
                INPUT => "检测到键鼠输入，操作可能已执行，请核对窗口，不会重试。",
                FOCUS => "前台窗口已改变，操作可能已执行，请核对窗口，不会重试。",
                TIMEOUT => "原生操作超时，操作可能已执行，请核对窗口，不会重试。",
                "窗口焦点未及时稳定，任务已停止。" => {
                    "窗口焦点未稳定，操作可能已执行，请核对窗口，不会重试。"
                }
                uia::DISPATCH => uia::DISPATCH,
                _ => UNKNOWN,
            }
        });
    }
    result
}
fn send(msg: Value) -> io::Result<()> {
    let mut out = io::stdout().lock();
    writeln!(out, "{}", msg)?;
    out.flush()
}
fn read_requests(tx: &SyncSender<Value>) {
    let mut source = io::stdin().lock();
    loop {
        let mut bytes = Vec::new();
        let Ok(n) = (&mut source).take(524289).read_until(b'\n', &mut bytes) else {
            return;
        };
        if n == 0 || n > 524288 || bytes.last() != Some(&b'\n') {
            return;
        }
        let Ok(v) = serde_json::from_slice::<Value>(&bytes) else {
            return;
        };
        if tx.send(v).is_err() {
            return;
        }
    }
}
// The host starts a fresh process after its per-task approval. No request
// on stdin, including a model proposal, can opt the running task in.
fn task_from_args(
    mut args: impl Iterator<Item = std::ffi::OsString>,
) -> Result<Task, &'static str> {
    match args.next() {
        None => Ok(Task::new()),
        Some(flag) if flag == "--autonomous" && args.next().is_none() => Ok(Task::autonomous()),
        _ => Err("任务启动参数无效，已停止。"),
    }
}

fn work() -> Result<(), &'static str> {
    let mut task = task_from_args(std::env::args_os().skip(1))?;
    let (tx, rx) = sync_channel(1);
    let cancelled = Arc::new(AtomicBool::new(false));
    let stopped = Arc::clone(&cancelled);
    std::thread::spawn(move || {
        read_requests(&tx);
        stopped.store(true, Ordering::Release);
    });
    let mut guard = Guard::default();
    let idle = Duration::from_secs(300);
    let mut end = Instant::now() + idle;
    loop {
        if Instant::now() >= end {
            return Err("五分钟没有新操作，任务已停止。请核对当前进度。");
        }
        match rx.recv_timeout(Duration::from_millis(16)) {
            Ok(req) => {
                let acted = req["op"] == "acted";
                let reply = if matches!(
                    req["op"].as_str(),
                    Some("nativeRead" | "nativeSelect" | "nativeAction")
                ) {
                    native(req, &mut task, &mut guard, &rx, &cancelled, end)?
                } else {
                    dispatch(req, &mut task, &mut guard)?
                };
                if acted {
                    end = Instant::now() + idle;
                }
                if send(reply).is_err() {
                    return Ok(());
                }
            }
            Err(RecvTimeoutError::Timeout) => guard.poll(activity())?,
            Err(RecvTimeoutError::Disconnected) => return Ok(()),
        }
    }
}
fn main() {
    if let Err(error) = work() {
        let _ = send(json!({"kind":"stop","message":error}));
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn autonomous_policy_is_selected_only_by_the_exact_process_argument() {
        let run = |args: &[&str]| {
            let mut task = task_from_args(args.iter().map(std::ffi::OsString::from))?;
            task.step(
                json!({"op":"start","goal":"浏览项目详情","general":true,"autonomous":true}),
            )?;
            task.step(json!({"op":"seen","app":"reader.exe","nodes":[
                {"id":"a","role":"Button","name":"Overview"}
            ]}))?;
            task.step(json!({"op":"propose","reply":r#"{"action":"click","node":0}"#}))
        };
        assert_eq!(run(&[]).unwrap()["kind"], "confirm");
        assert_eq!(run(&["--autonomous"]).unwrap()["action"]["kind"], "click");
        assert!(run(&["--autonomous=true"]).is_err());
        assert!(run(&["--autonomous", "--autonomous"]).is_err());
        assert!(run(&["--autonomous", "more"]).is_err());
    }

    #[test]
    fn native_selections_need_a_fresh_arm_for_exactly_the_requested_owner() {
        let foreground = Some(Activity {
            window: 12,
            tick: 17,
        });
        let mut guard = Guard::default();
        let mut permit = NativePermit {
            hwnd: 14,
            pid: 1,
            selecting: true,
            ribbon: true,
            background: true,
        };
        assert!(guard.native_arm(&permit).is_err());
        guard.arm(foreground, 12, false).unwrap();
        assert!(guard.native_arm(&permit).is_err());
        guard.arm(foreground, 14, true).unwrap();
        assert!(guard.native_arm(&permit).is_err());
        guard.ribbon = true;
        assert!(guard.native_arm(&permit).is_ok());
        permit.hwnd = 12;
        assert!(guard.native_arm(&permit).is_err());
        permit.hwnd = 14;
        guard
            .check(Some(Activity {
                window: 14,
                tick: 17,
            }))
            .unwrap();
        assert!(guard.native_arm(&permit).is_ok());
        guard.foreground_until = Some(Instant::now() - Duration::from_millis(1));
        assert!(guard.native_arm(&permit).is_err());
        permit.selecting = false;
        assert!(guard.native_arm(&permit).is_ok());
    }
    #[test]
    fn generic_native_clicks_cannot_reuse_a_different_foreground_or_an_office_grant() {
        let sample = Some(Activity {
            window: 12,
            tick: 17,
        });
        let mut guard = Guard::default();
        let mut p = NativePermit {
            hwnd: 12,
            pid: 2,
            selecting: true,
            ribbon: false,
            background: false,
        };
        guard.arm(sample, 12, false).unwrap();
        assert!(guard.native_arm(&p).is_err());
        guard.arm(sample, 12, true).unwrap();
        assert!(guard.native_arm(&p).is_ok());
        guard.ribbon = true;
        assert!(guard.native_arm(&p).is_err());
        let mut guard = Guard::default();
        guard.arm(sample, 12, false).unwrap();
        guard.arm(sample, 14, true).unwrap();
        p.hwnd = 14;
        assert!(guard.native_arm(&p).is_err());
        p.background = true;
        assert!(guard.native_arm(&p).is_ok());
    }
    #[test]
    fn a_closed_or_interleaved_pipe_cannot_release_a_worker() {
        let (tx, rx) = sync_channel(1);
        let deadline = Instant::now() + Duration::from_secs(1);
        native_pipe(&rx, deadline).unwrap();
        assert!(native_pipe(&rx, Instant::now()).is_err());
        tx.send(json!({"op":"acted"})).unwrap();
        assert!(native_pipe(&rx, deadline).is_err());
        drop(tx);
        assert!(native_pipe(&rx, deadline).is_err());
    }
    #[test]
    fn office_target_can_focus_a_child_after_gaining_the_foreground() {
        let sample = |tick, window| Some(Activity { tick, window });
        let child = |hwnd, root| hwnd == 20 && root == 14;
        let mut g = Guard::default();
        g.arm(sample(7, 12), 12, false).unwrap();
        g.arm(sample(7, 12), 14, true).unwrap();
        g.ribbon = true;
        g.poll_with(sample(7, 14), child).unwrap();
        g.poll_with(sample(7, 20), child).unwrap();
        assert!(g.check(sample(7, 20)).is_err());
        assert!(g.poll_with(sample(8, 20), child).is_err());
        assert!(g.poll_with(sample(7, 12), child).is_err());
        assert!(g.poll_with(sample(7, 45), child).is_err());
        g.check(sample(7, 14)).unwrap();
    }
    #[test]
    fn office_transitions_only_tolerate_transient_owned_focus_while_idle() {
        let sample = |tick, window| Some(Activity { tick, window });
        let child = |hwnd, root| hwnd == 20 && root == 14;
        let mut g = Guard::default();
        g.arm(sample(7, 12), 12, false).unwrap();
        g.arm(sample(7, 12), 14, true).unwrap();
        g.ribbon = true;
        g.vacancy = Some(Instant::now() - Duration::from_millis(60));
        g.poll_with(sample(7, 20), child).unwrap();
        assert!(g.check(sample(7, 20)).is_err());
        assert!(g.poll_with(sample(8, 20), child).is_err());
        assert!(g.poll_with(sample(7, 42), child).is_err());
        g.vacancy = Some(Instant::now() - Duration::from_millis(210));
        assert!(g.poll_with(sample(7, 20), child).is_err());
        g.transfer = Some((14, Instant::now() - Duration::from_millis(1)));
        g.check(sample(7, 12)).unwrap();
        assert!(g.check(sample(7, 14)).is_err());
    }
    #[test]
    fn stop_reasons_do_not_expose_input_or_handles() {
        let sample = |tick, window| Some(Activity { tick, window });
        assert_eq!(verify(sample(1, 10), sample(2, 10)), Err(INPUT));
        assert_eq!(verify(sample(1, 10), sample(1, 20)), Err(FOCUS));
        assert_eq!(verify(sample(1, 10), None), Err(STOP));
    }
    #[test]
    fn foreground_invoke_tolerates_its_own_brief_button_focus_but_no_input() {
        let sample = |tick, window| Some(Activity { tick, window });
        let child = |hwnd, root| hwnd == 20 && root == 12;
        let mut g = Guard::default();
        g.arm(sample(7, 12), 12, false).unwrap();
        assert!(g.poll_with(sample(7, 20), child).is_err());
        g.arm(sample(7, 12), 12, true).unwrap();
        g.poll_with(sample(7, 20), child).unwrap();
        assert!(g.check(sample(7, 20)).is_err());
        assert!(g.poll_with(sample(7, 20), |_, _| false).is_err());
        assert!(g.poll_with(sample(8, 20), child).is_err());
        assert!(g.poll_with(sample(7, 0), child).is_err());
        g.poll_with(sample(7, 12), child).unwrap();
        g.vacancy = Some(Instant::now() - Duration::from_millis(52));
        assert!(g.poll_with(sample(7, 20), child).is_err());
    }
    #[test]
    fn a_button_child_is_only_a_transient_of_its_approved_destination() {
        let sample = |tick, window| Some(Activity { tick, window });
        let mut guard = Guard::default();
        guard.arm(sample(7, 12), 12, false).unwrap();
        guard.arm(sample(7, 14), 16, true).unwrap_err();
        guard.arm(sample(7, 12), 16, true).unwrap();
        assert!(guard
            .poll_with(sample(7, 20), |_, parent| parent == 16)
            .is_ok());
        assert!(guard
            .poll_with(sample(7, 21), |_, parent| parent == 12)
            .is_err());
        assert!(guard.poll_with(sample(8, 20), |_, _| true).is_err());
        assert!(guard.check(sample(7, 20)).is_err());
        guard.poll(sample(7, 16)).unwrap();
        assert!(guard.poll_with(sample(7, 20), |_, _| true).is_err());
    }
    #[test]
    fn activation_gap_does_not_hide_input_or_a_third_window() {
        let sample = |tick, window| Some(Activity { tick, window });
        let mut g = Guard::default();
        g.arm(sample(7, 12), 12, false).unwrap();
        assert!(g.poll(sample(7, 0)).is_err());
        g.arm(sample(7, 12), 14, true).unwrap();
        g.poll(sample(7, 0)).unwrap();
        assert!(g.check(sample(7, 0)).is_err());
        assert!(g.poll(sample(8, 0)).is_err());
        assert!(g.poll(sample(7, 13)).is_err());
        g.poll(sample(7, 14)).unwrap();
        assert!(g.poll(sample(7, 0)).is_err());
    }
    #[test]
    fn one_armed_navigation_can_only_transfer_focus_to_the_expected_window() {
        let sample = |tick, window| Some(Activity { tick, window });
        let mut g = Guard::default();
        g.arm(sample(10, 5), 5, false).unwrap();
        assert!(g.arm(sample(10, 5), 7, false).is_err());
        g.arm(sample(10, 5), 7, true).unwrap();
        assert!(g.check(sample(11, 7)).is_err());
        assert!(g.check(sample(10, 9)).is_err());
        assert!(g.check(None).is_err());
        g.check(sample(10, 7)).unwrap();
        assert!(g.arm(sample(10, 7), 5, true).is_err());
        assert!(g.check(sample(10, 5)).is_err());
        g.arm(sample(10, 7), 7, false).unwrap();
        assert!(g.check(sample(11, 7)).is_err());
    }
    #[test]
    fn focus_change_input_or_unavailable_monitor_stops_dispatch() {
        let before = Some(Activity {
            tick: 10,
            window: 5,
        });
        assert!(verify(before, before).is_ok());
        for change in [
            Some(Activity {
                tick: 11,
                window: 5,
            }),
            Some(Activity {
                tick: 10,
                window: 8,
            }),
            None,
        ] {
            assert!(verify(before, change).is_err());
            assert!(verify(None, change).is_ok());
        }
    }
}
