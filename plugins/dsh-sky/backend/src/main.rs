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
fn verify(guard: Option<Activity>, current: Option<Activity>) -> Result<(), &'static str> {
    if guard.is_some() && guard != current {
        Err(STOP)
    } else {
        Ok(())
    }
}
fn dispatch(req: Value, task: &mut Task, guard: &mut Option<Activity>) -> Reply {
    verify(*guard, activity())?;
    match req["op"].as_str() {
        Some("arm") => {
            let hwnd = req["hwnd"].as_u64().filter(|x| *x > 0).ok_or(STOP)?;
            let now = activity().filter(|a| a.window as u64 == hwnd).ok_or(STOP)?;
            *guard = Some(now);
            Ok(json!({"kind":"guarding"}))
        }
        Some("pause") => {
            *guard = None;
            Ok(json!({"kind":"paused"}))
        }
        Some("check") if guard.is_some() => Ok(json!({"kind":"guarding"})),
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
    let mut guard = None;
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
            Err(RecvTimeoutError::Timeout) => verify(guard, activity())?,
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
