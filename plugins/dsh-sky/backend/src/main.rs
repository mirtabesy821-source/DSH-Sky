#![cfg_attr(not(test), windows_subsystem = "windows")]
mod task;
use serde_json::{json, Value};
use std::io::{self, BufRead, Read, Write};
use std::sync::mpsc::{sync_channel, RecvTimeoutError};
use std::time::{Duration, Instant};
use task::{Reply, Task};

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
            guard.arm(activity(), hwnd as usize, task.ordered_click() || binding)?;
            guard.ribbon = binding || task.selecting_tab();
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
fn send(msg: Value) -> io::Result<()> {
    let mut out = io::stdout().lock();
    writeln!(out, "{}", msg)?;
    out.flush()
}
fn work() -> Result<(), &'static str> {
    let (tx, rx) = sync_channel(1);
    std::thread::spawn(move || {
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
    });
    let mut task = Task::new();
    let mut guard = Guard::default();
    let start = Instant::now();
    loop {
        if start.elapsed() >= Duration::from_secs(120) {
            return Err("任务已达两分钟，已停止。");
        }
        match rx.recv_timeout(Duration::from_millis(16)) {
            Ok(req) => {
                let reply = dispatch(req, &mut task, &mut guard)?;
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
