//! One explicit UIA foreground handoff in the task's private process.
//! Only raw input headers are queried. No key, button or cursor data.
use super::{activity, Activity, FOCUS, INPUT, STOP};
use std::sync::{Mutex, MutexGuard};
use windows::{
    core::w,
    Win32::{
        Foundation::HWND,
        UI::{
            Input::{
                GetRawInputData, GetRegisteredRawInputDevices, RegisterRawInputDevices, HRAWINPUT,
                RAWINPUTDEVICE, RAWINPUTHEADER, RIDEV_INPUTSINK, RIDEV_REMOVE, RID_HEADER,
                RIM_TYPEKEYBOARD,
            },
            WindowsAndMessaging::{
                CreateWindowExW, DefWindowProcW, DestroyWindow, GetSystemMetrics, PeekMessageW,
                HWND_MESSAGE, MSG, PM_REMOVE, RIM_INPUT, SM_REMOTECONTROL, SM_REMOTESESSION,
                WINDOW_EX_STYLE, WINDOW_STYLE, WM_INPUT,
            },
        },
    },
};

type Checked<T> = Result<T, &'static str>;
const DEVICE_SIZE: u32 = std::mem::size_of::<RAWINPUTDEVICE>() as u32;
const HEADER_SIZE: u32 = std::mem::size_of::<RAWINPUTHEADER>() as u32;
static SLOT: Mutex<()> = Mutex::new(());

#[derive(Default)]
struct Evidence {
    time: Option<u32>,
}

impl Evidence {
    fn record(&mut self, kind: u32, device: bool, time: u32) -> Checked<()> {
        if kind != RIM_TYPEKEYBOARD.0 || device || self.time.is_some() {
            return Err(INPUT);
        }
        self.time = Some(time);
        Ok(())
    }

    fn check(
        &self,
        before: Activity,
        after: Activity,
        hwnd: usize,
        start: u32,
        end: u32,
        live: Option<Activity>,
    ) -> Checked<()> {
        let live = live.ok_or(STOP)?;
        if hwnd == 0 || before.window == 0 || after.window != hwnd || live.window != hwnd {
            return Err(FOCUS);
        }
        if live.tick != after.tick {
            return Err(INPUT);
        }
        if before.tick == after.tick {
            return if self.time.is_none() {
                Ok(())
            } else {
                Err(INPUT)
            };
        }
        // GetTickCount, MSG.time and LASTINPUTINFO all use wrapping DWORDs.
        let elapsed = end.wrapping_sub(start);
        if before.window == hwnd
            || self.time != Some(after.tick)
            || elapsed > 48
            || after.tick.wrapping_sub(start) > elapsed
        {
            return Err(INPUT);
        }
        Ok(())
    }
}

fn local_session() -> Checked<()> {
    // SAFETY: both metrics are scalar queries with no pointer arguments.
    if unsafe { GetSystemMetrics(SM_REMOTESESSION) != 0 || GetSystemMetrics(SM_REMOTECONTROL) != 0 }
    {
        return Err(STOP);
    }
    Ok(())
}

// Raw-input registrations are per process, not per thread. Do not replace
// an existing registration. The guard also keeps this HWND thread-affine.
pub(super) struct Monitor {
    window: HWND,
    registered: bool,
    _slot: MutexGuard<'static, ()>,
}

impl Monitor {
    pub(super) fn new() -> Checked<Self> {
        local_session()?;
        let slot = SLOT.try_lock().map_err(|_| STOP)?;
        let mut count = 0;
        // SAFETY: the null-buffer query writes only the count. STATIC uses
        // the system window procedure and HWND_MESSAGE never takes focus.
        unsafe {
            if GetRegisteredRawInputDevices(None, &mut count, DEVICE_SIZE) != 0 || count != 0 {
                return Err(STOP);
            }
            let window = CreateWindowExW(
                WINDOW_EX_STYLE(0),
                w!("STATIC"),
                w!(""),
                WINDOW_STYLE(0),
                0,
                0,
                0,
                0,
                Some(HWND_MESSAGE),
                None,
                None,
                None,
            )
            .map_err(|_| STOP)?;
            let mut monitor = Self {
                window,
                registered: false,
                _slot: slot,
            };
            let devices = [2, 6].map(|usage| RAWINPUTDEVICE {
                usUsagePage: 1,
                usUsage: usage,
                dwFlags: RIDEV_INPUTSINK,
                hwndTarget: window,
            });
            RegisterRawInputDevices(&devices, DEVICE_SIZE).map_err(|_| STOP)?;
            monitor.registered = true;
            Ok(monitor)
        }
    }

    fn drain(&self, evidence: &mut Evidence) -> Checked<()> {
        let mut msg = MSG::default();
        // SAFETY: filter this thread's own sink and supply storage for only
        // the fixed header. WM_INPUT foreground messages require cleanup.
        unsafe {
            while PeekMessageW(&mut msg, Some(self.window), WM_INPUT, WM_INPUT, PM_REMOVE).as_bool()
            {
                if msg.message != WM_INPUT || msg.hwnd != self.window {
                    return Err(STOP);
                }
                let mut header = RAWINPUTHEADER::default();
                let mut size = HEADER_SIZE;
                let copied = GetRawInputData(
                    HRAWINPUT(msg.lParam.0 as *mut _),
                    RID_HEADER,
                    Some((&mut header as *mut RAWINPUTHEADER).cast()),
                    &mut size,
                    HEADER_SIZE,
                );
                if msg.wParam.0 == RIM_INPUT as usize {
                    DefWindowProcW(self.window, WM_INPUT, msg.wParam, msg.lParam);
                }
                if copied != HEADER_SIZE || size != HEADER_SIZE || header.dwSize < HEADER_SIZE {
                    return Err(STOP);
                }
                evidence.record(header.dwType, !header.hDevice.0.is_null(), msg.time)?;
            }
        }
        Ok(())
    }

    fn unregister(&mut self) -> Checked<()> {
        if !self.registered {
            return Ok(());
        }
        let mut devices = [RAWINPUTDEVICE::default(); 2];
        let mut count = devices.len() as u32;
        // SAFETY: the buffer holds exactly count entries. Remove only
        // registrations still addressed to the private message window.
        unsafe {
            let n =
                GetRegisteredRawInputDevices(Some(devices.as_mut_ptr()), &mut count, DEVICE_SIZE);
            if n > 2 {
                return Err(STOP);
            }
            let mut removed = 0;
            for d in &devices[..n as usize] {
                if d.hwndTarget != self.window || d.usUsagePage != 1 || !matches!(d.usUsage, 2 | 6)
                {
                    continue;
                }
                let remove = RAWINPUTDEVICE {
                    dwFlags: RIDEV_REMOVE,
                    hwndTarget: HWND::default(),
                    ..*d
                };
                RegisterRawInputDevices(&[remove], DEVICE_SIZE).map_err(|_| STOP)?;
                removed += 1;
            }
            self.registered = false;
            if removed != 2 {
                return Err(STOP);
            }
        }
        Ok(())
    }

    pub(super) fn finish(
        mut self,
        before: Activity,
        after: Activity,
        hwnd: usize,
        start: u32,
        end: u32,
    ) -> Checked<()> {
        local_session()?;
        let mut evidence = Evidence::default();
        self.drain(&mut evidence)?;
        self.unregister()?;
        self.drain(&mut evidence)?;
        self.destroy()?;
        evidence.check(before, after, hwnd, start, end, activity())
    }

    fn destroy(&mut self) -> Checked<()> {
        if !self.window.0.is_null() {
            // SAFETY: private HWND owned by this non-Send monitor thread.
            unsafe { DestroyWindow(self.window) }.map_err(|_| STOP)?;
            self.window = HWND::default();
        }
        Ok(())
    }
}

impl Drop for Monitor {
    fn drop(&mut self) {
        // The successful path checks both operations in finish. On an
        // earlier failure the caller already has to abandon this task.
        let _ = self.unregister();
        let _ = self.destroy();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample(tick: u32, window: usize) -> Activity {
        Activity { tick, window }
    }

    #[test]
    fn an_unchanged_tick_still_requires_silence_and_the_live_target() {
        let before = sample(7, 11);
        let after = sample(7, 13);
        let check = |e: &Evidence, live| e.check(before, after, 13, 12, 20, live);
        let mut evidence = Evidence::default();
        assert!(check(&evidence, Some(after)).is_ok());
        assert_eq!(check(&evidence, Some(sample(7, 11))), Err(FOCUS));
        assert_eq!(check(&evidence, Some(sample(8, 13))), Err(INPUT));
        assert_eq!(check(&evidence, None), Err(STOP));
        evidence.record(RIM_TYPEKEYBOARD.0, false, 7).unwrap();
        assert_eq!(check(&evidence, Some(after)), Err(INPUT));
    }

    #[test]
    fn only_one_matching_deviceless_keyboard_header_can_explain_a_tick() {
        let mut evidence = Evidence::default();
        let before = sample(6, 11);
        let after = sample(17, 13);
        let check = |e: &Evidence| e.check(before, after, 13, 12, 20, Some(after));
        assert_eq!(check(&evidence), Err(INPUT));
        assert_eq!(evidence.record(RIM_TYPEKEYBOARD.0, true, 17), Err(INPUT));
        assert_eq!(evidence.record(0, false, 17), Err(INPUT)); // mouse
        assert_eq!(evidence.record(2, false, 17), Err(INPUT)); // other HID
        evidence.record(RIM_TYPEKEYBOARD.0, false, 17).unwrap();
        assert!(check(&evidence).is_ok());
        assert_eq!(evidence.record(RIM_TYPEKEYBOARD.0, false, 17), Err(INPUT));
        let mismatched = Evidence { time: Some(16) };
        assert_eq!(check(&mismatched), Err(INPUT));
        assert_eq!(
            evidence.check(sample(6, 13), after, 13, 12, 20, Some(after)),
            Err(INPUT)
        );
    }

    #[test]
    fn focus_interval_is_inclusive_bounded_and_wrap_safe() {
        let accepted = |tick, start, end| {
            let after = sample(tick, 13);
            Evidence { time: Some(tick) }
                .check(sample(90, 11), after, 13, start, end, Some(after))
                .is_ok()
        };
        assert!(accepted(15, 15, 15));
        assert!(accepted(10, 10, 58));
        assert!(accepted(58, 10, 58));
        assert!(!accepted(58, 10, 59));
        assert!(!accepted(9, 10, 58));
        assert!(!accepted(59, 10, 58));
        assert!(accepted(0, u32::MAX - 12, 35));
        assert!(!accepted(0, u32::MAX - 12, 36));
        assert!(!accepted(u32::MAX - 13, u32::MAX - 12, 35));
    }
}
