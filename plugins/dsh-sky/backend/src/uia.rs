//! One guarded UIA operation on a worker MTA. The center is a hit test,
//! never an input coordinate. No system input or pattern retry is available.
use crate::task::Reply;
use serde_json::{json, Value};
use windows::{
    core::{BSTR, PWSTR},
    Win32::{
        Foundation::{CloseHandle, FILETIME, HWND, POINT, RECT},
        System::{
            Com::{
                CoCreateInstance, CoInitializeEx, CoUninitialize, CLSCTX_INPROC_SERVER,
                COINIT_MULTITHREADED, SAFEARRAY,
            },
            Ole::{
                SafeArrayDestroy, SafeArrayGetDim, SafeArrayGetElement, SafeArrayGetElemsize,
                SafeArrayGetLBound, SafeArrayGetUBound,
            },
            Threading::{
                GetProcessTimes, OpenProcess, QueryFullProcessImageNameW, PROCESS_NAME_FORMAT,
                PROCESS_QUERY_LIMITED_INFORMATION,
            },
        },
        UI::{
            Accessibility::*,
            HiDpi::{
                SetThreadDpiAwarenessContext, DPI_AWARENESS_CONTEXT,
                DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2,
            },
            WindowsAndMessaging::{
                GetAncestor, GetClassNameW, GetForegroundWindow, GetWindowRect, GetWindowTextW,
                GetWindowThreadProcessId, IsIconic, IsWindowVisible, WindowFromPoint, GA_ROOT,
            },
        },
    },
};

const WINDOW: &str = "原生窗口绑定变化，已停止。";
const ELEMENT: &str = "原生控件身份或可用状态变化，已停止。";
const POSITION: &str = "原生控件位置变化或被遮挡，已停止。";
const PATTERN: &str = "无法确认原生控件操作能力，已停止。";
const OCCUPIED: &str = "搜索框已有内容，未覆盖。";
pub(super) const DISPATCH: &str = "原生操作结果不明，请核对窗口，未重试。";
type Checked<T> = Result<T, &'static str>;

struct Apartment(DPI_AWARENESS_CONTEXT);
impl Apartment {
    fn enter() -> Checked<Self> {
        unsafe {
            CoInitializeEx(None, COINIT_MULTITHREADED)
                .ok()
                .map_err(|_| PATTERN)?;
            let prior = SetThreadDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2);
            if prior.0.is_null() {
                CoUninitialize();
                return Err(WINDOW);
            }
            Ok(Self(prior))
        }
    }
}
impl Drop for Apartment {
    fn drop(&mut self) {
        unsafe {
            SetThreadDpiAwarenessContext(self.0);
            CoUninitialize();
        }
    }
}

fn rect(xywh: [&Value; 4]) -> Checked<RECT> {
    let int = |v: &Value| {
        v.as_i64()
            .and_then(|n| i32::try_from(n).ok())
            .ok_or(POSITION)
    };
    let [x, y, w, h] = xywh;
    let (left, top, w, h) = (int(x)?, int(y)?, int(w)?, int(h)?);
    if !(1..=8192).contains(&w) || !(1..=8192).contains(&h) {
        return Err(POSITION);
    }
    Ok(RECT {
        left,
        top,
        right: left.checked_add(w).ok_or(POSITION)?,
        bottom: top.checked_add(h).ok_or(POSITION)?,
    })
}
fn center(area: RECT, item: RECT) -> Checked<POINT> {
    if item.left < area.left
        || item.top < area.top
        || item.right > area.right
        || item.bottom > area.bottom
    {
        return Err(POSITION);
    }
    Ok(POINT {
        x: item.left + (item.right - item.left) / 2,
        y: item.top + (item.bottom - item.top) / 2,
    })
}
struct Owner {
    hwnd: HWND,
    pid: u32,
    area: RECT,
}
impl Owner {
    fn bind(t: &Value) -> Checked<Self> {
        let hwnd = t["hwnd"]
            .as_u64()
            .and_then(|v| usize::try_from(v).ok())
            .filter(|v| *v != 0)
            .ok_or(WINDOW)?;
        let pid = t["pid"]
            .as_u64()
            .and_then(|v| u32::try_from(v).ok())
            .filter(|v| *v != 0)
            .ok_or(WINDOW)?;
        let this = Self {
            hwnd: HWND(hwnd as *mut _),
            pid,
            area: rect([&t["x"], &t["y"], &t["width"], &t["height"]])?,
        };
        this.check(t)?;
        unsafe {
            let process =
                OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid).map_err(|_| WINDOW)?;
            let (mut start, mut end, mut kernel, mut user) = (
                FILETIME::default(),
                FILETIME::default(),
                FILETIME::default(),
                FILETIME::default(),
            );
            let times = GetProcessTimes(process, &mut start, &mut end, &mut kernel, &mut user);
            let mut path = [0u16; 1024];
            let mut len = path.len() as u32;
            let image = QueryFullProcessImageNameW(
                process,
                PROCESS_NAME_FORMAT(0),
                PWSTR(path.as_mut_ptr()),
                &mut len,
            );
            CloseHandle(process).map_err(|_| WINDOW)?;
            times.and(image).map_err(|_| WINDOW)?;
            let path = String::from_utf16(&path[..len as usize]).map_err(|_| WINDOW)?;
            let started = ((start.dwHighDateTime as u64) << 32) | start.dwLowDateTime as u64;
            if t["started"] != started.to_string()
                || t["path"] != path
                || t["app"].as_str() != path.rsplit('\\').next()
            {
                return Err(WINDOW);
            }
        }
        Ok(this)
    }
    fn check(&self, t: &Value) -> Checked<()> {
        let mut pid = 0;
        let mut rect = RECT::default();
        let mut name = [0u16; 512];
        unsafe {
            if GetWindowThreadProcessId(self.hwnd, Some(&mut pid)) == 0
                || pid != self.pid
                || !IsWindowVisible(self.hwnd).as_bool()
                || IsIconic(self.hwnd).as_bool()
                || GetAncestor(self.hwnd, GA_ROOT) != self.hwnd
            {
                return Err(WINDOW);
            }
            GetWindowRect(self.hwnd, &mut rect).map_err(|_| WINDOW)?;
            let len = GetClassNameW(self.hwnd, &mut name);
            if rect != self.area
                || len <= 0
                || t["klass"] != String::from_utf16(&name[..len as usize]).map_err(|_| WINDOW)?
            {
                return Err(WINDOW);
            }
            let len = GetWindowTextW(self.hwnd, &mut name);
            if len <= 0
                || t["title"] != String::from_utf16(&name[..len as usize]).map_err(|_| WINDOW)?
            {
                return Err(WINDOW);
            }
        }
        Ok(())
    }
    fn hit(&self, pt: POINT) -> Checked<()> {
        unsafe {
            let child = WindowFromPoint(pt);
            if child.0.is_null() || GetAncestor(child, GA_ROOT) != self.hwnd {
                return Err(POSITION);
            }
        }
        Ok(())
    }
}

// UIA owns the values but transfers the RuntimeId SAFEARRAY to the caller.
fn runtime_id(el: &IUIAutomationElement) -> Checked<String> {
    unsafe {
        let a = el.GetRuntimeId().map_err(|_| ELEMENT)?;
        if a.is_null() {
            return Err(ELEMENT);
        }
        let id = runtime_parts(a);
        SafeArrayDestroy(a).map_err(|_| ELEMENT)?;
        id
    }
}
unsafe fn runtime_parts(a: *mut SAFEARRAY) -> Checked<String> {
    if SafeArrayGetDim(a) != 1 || SafeArrayGetElemsize(a) != 4 {
        return Err(ELEMENT);
    }
    let lo = SafeArrayGetLBound(a, 1).map_err(|_| ELEMENT)?;
    let hi = SafeArrayGetUBound(a, 1).map_err(|_| ELEMENT)?;
    if !(1..=79).contains(&(i64::from(hi) - i64::from(lo))) {
        return Err(ELEMENT);
    }
    let mut parts = Vec::new();
    for i in lo..=hi {
        let mut n = 0i32;
        SafeArrayGetElement(a, &i, (&mut n as *mut i32).cast()).map_err(|_| ELEMENT)?;
        parts.push(n.to_string());
    }
    Ok(parts.join("/"))
}

struct Probe {
    owner: Owner,
    ui: IUIAutomation,
    cache: IUIAutomationCacheRequest,
}
impl Probe {
    fn new(t: &Value, read: bool) -> Checked<Self> {
        let owner = Owner::bind(t)?;
        unsafe {
            let ui: IUIAutomation = CoCreateInstance(&CUIAutomation, None, CLSCTX_INPROC_SERVER)
                .map_err(|_| PATTERN)?;
            let cache = ui.CreateCacheRequest().map_err(|_| PATTERN)?;
            for prop in [
                UIA_ProcessIdPropertyId,
                UIA_ControlTypePropertyId,
                UIA_NamePropertyId,
                UIA_BoundingRectanglePropertyId,
                UIA_IsEnabledPropertyId,
                UIA_IsOffscreenPropertyId,
                UIA_IsPasswordPropertyId,
            ] {
                cache.AddProperty(prop).map_err(|_| PATTERN)?;
            }
            if read {
                cache
                    .AddProperty(UIA_HasKeyboardFocusPropertyId)
                    .map_err(|_| PATTERN)?;
                cache
                    .AddProperty(UIA_SelectionItemIsSelectedPropertyId)
                    .map_err(|_| PATTERN)?;
                cache
                    .AddPattern(UIA_SelectionItemPatternId)
                    .map_err(|_| PATTERN)?;
            }
            Ok(Self { owner, ui, cache })
        }
    }
    fn resolve(
        &self,
        node: &Value,
        kind: UIA_CONTROLTYPE_ID,
    ) -> Checked<(IUIAutomationElement, POINT)> {
        let r = &node["rect"];
        let area = rect([&r[0], &r[1], &r[2], &r[3]])?;
        let pt = center(self.owner.area, area)?;
        self.owner.hit(pt)?;
        unsafe {
            let el = self
                .ui
                .ElementFromPointBuildCache(pt, &self.cache)
                .map_err(|_| ELEMENT)?;
            if el.CachedProcessId().map_err(|_| ELEMENT)? as u32 != self.owner.pid
                || el.CachedControlType().map_err(|_| ELEMENT)? != kind
                || !el.CachedIsEnabled().map_err(|_| ELEMENT)?.as_bool()
                || el.CachedIsOffscreen().map_err(|_| ELEMENT)?.as_bool()
                || el.CachedIsPassword().map_err(|_| ELEMENT)?.as_bool()
                || node["name"] != el.CachedName().map_err(|_| ELEMENT)?.to_string()
            {
                return Err(ELEMENT);
            }
            if el.CachedBoundingRectangle().map_err(|_| POSITION)? != area {
                return Err(POSITION);
            }
            if node["id"] != runtime_id(&el)? {
                return Err("原生控件标识已改变，已停止。");
            }
            Ok((el, pt))
        }
    }
    fn search_field(&self, t: &Value, node: &Value) -> Checked<(IUIAutomationValuePattern, bool)> {
        self.owner.check(t)?;
        let (el, pt) = self.resolve(node, UIA_EditControlTypeId)?;
        unsafe {
            if GetForegroundWindow() != self.owner.hwnd
                || !el.CurrentHasKeyboardFocus().map_err(|_| ELEMENT)?.as_bool()
            {
                return Err(ELEMENT);
            }
            let pattern: IUIAutomationValuePattern = el
                .GetCurrentPatternAs(UIA_ValuePatternId)
                .map_err(|_| PATTERN)?;
            if pattern.CurrentIsReadOnly().map_err(|_| PATTERN)?.as_bool() {
                return Err(PATTERN);
            }
            self.owner.hit(pt)?;
            // Discard the transient BSTR immediately. The bridge only receives
            // a fixed refusal and never sees the existing field value.
            let empty = pattern.CurrentValue().map_err(|_| PATTERN)?.is_empty();
            Ok((pattern, empty))
        }
    }
    fn read(&self, t: &Value, tabs: &[Value]) -> Reply {
        let (mut selected, mut focused) = ("", "");
        for tab in tabs {
            let (el, _) = self.resolve(tab, UIA_TabItemControlTypeId)?;
            let name = tab["name"].as_str().ok_or(ELEMENT)?;
            unsafe {
                let pat: IUIAutomationSelectionItemPattern = el
                    .GetCachedPatternAs(UIA_SelectionItemPatternId)
                    .map_err(|_| PATTERN)?;
                if pat.CachedIsSelected().map_err(|_| PATTERN)?.as_bool() {
                    if !selected.is_empty() {
                        return Err(ELEMENT);
                    }
                    selected = name;
                }
                if el.CachedHasKeyboardFocus().map_err(|_| ELEMENT)?.as_bool() {
                    if !focused.is_empty() {
                        return Err(ELEMENT);
                    }
                    focused = name;
                }
            }
        }
        self.owner.check(t)?;
        Ok(json!({"kind":"ribbon","selected":selected,"focused":focused}))
    }
}

// Move only the explicitly authorized root. This operation has no pattern
// dispatch capability. The caller must verify the handoff before proceeding.
pub fn focus(t: &Value, begin: impl FnOnce() -> Checked<()>) -> Checked<(u32, u32)> {
    use windows::Win32::System::SystemInformation::GetTickCount;
    let _worker = Apartment::enter()?;
    let owner = Owner::bind(t)?;
    unsafe {
        let ui: IUIAutomation =
            CoCreateInstance(&CUIAutomation, None, CLSCTX_INPROC_SERVER).map_err(|_| PATTERN)?;
        let root = ui.ElementFromHandle(owner.hwnd).map_err(|_| WINDOW)?;
        if root.CurrentProcessId().map_err(|_| WINDOW)? as u32 != owner.pid
            || root.CurrentNativeWindowHandle().map_err(|_| WINDOW)? != owner.hwnd
        {
            return Err(WINDOW);
        }
        owner.check(t)?;
        begin()?;
        let start = GetTickCount();
        root.SetFocus()
            .map_err(|_| "授权窗口未能获得焦点，已停止。")?;
        let end = GetTickCount();
        Ok((start, end))
    }
}

// Resolve again for the final check and only use the second pattern. The
// monitor makes its last takeover and deadline check after both UIA reads.
fn write_search<T>(
    mut resolve: impl FnMut() -> Checked<(T, bool)>,
    permit: &mut dyn FnMut() -> Checked<()>,
    send: impl FnOnce(T) -> Checked<()>,
) -> Checked<()> {
    if !resolve()?.1 {
        return Err(OCCUPIED);
    }
    let (field, empty) = resolve()?;
    if !empty {
        return Err(OCCUPIED);
    }
    permit()?;
    send(field)
}

pub fn perform(req: &Value, permit: &mut dyn FnMut() -> Checked<()>) -> Reply {
    let _worker = Apartment::enter()?;
    let t = &req["target"];
    let op = req["op"].as_str().ok_or(ELEMENT)?;
    let probe = Probe::new(t, op == "nativeRead")?;
    let (node, button) = match op {
        "nativeRead" => return probe.read(t, req["tabs"].as_array().ok_or(ELEMENT)?),
        "nativeSelect" => (
            req["tabs"]
                .as_array()
                .ok_or(ELEMENT)?
                .iter()
                .find(|tab| tab["id"] == req["id"])
                .ok_or(ELEMENT)?,
            false,
        ),
        "nativeAction" => (
            &req["control"],
            match req["control"]["role"].as_str() {
                Some("Button") => true,
                Some("TabItem") => false,
                Some("Edit") => {
                    let text = BSTR::from(req["text"].as_str().ok_or(ELEMENT)?);
                    write_search(
                        || probe.search_field(t, &req["control"]),
                        permit,
                        |field| unsafe { field.SetValue(&text).map_err(|_| DISPATCH) },
                    )?;
                    return Ok(json!({"kind":"selected","dispatched":true}));
                }
                _ => return Err(PATTERN),
            },
        ),
        _ => return Err(ELEMENT),
    };
    let (el, pt) = probe.resolve(
        node,
        if button {
            UIA_ButtonControlTypeId
        } else {
            UIA_TabItemControlTypeId
        },
    )?;
    // Only the monitor can issue this one-use grant after checking foreground,
    // user activity, deadline and pipe liveness while the provider was busy.
    let mut release = || {
        probe.owner.check(t)?;
        probe.owner.hit(pt)?;
        permit()
    };
    unsafe {
        if button {
            let action: IUIAutomationInvokePattern = el
                .GetCurrentPatternAs(UIA_InvokePatternId)
                .map_err(|_| PATTERN)?;
            release()?;
            action.Invoke().map_err(|_| DISPATCH)?;
        } else {
            let action: IUIAutomationSelectionItemPattern = el
                .GetCurrentPatternAs(UIA_SelectionItemPatternId)
                .map_err(|_| PATTERN)?;
            release()?;
            action.Select().map_err(|_| DISPATCH)?;
        }
    }
    Ok(json!({"kind":"selected","dispatched":true}))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn search_requires_two_empty_reads_and_one_live_permit_without_replay() {
        for (first, second, granted, result) in [
            (true, true, true, Ok(())),
            (false, true, true, Err(OCCUPIED)),
            (true, false, true, Err(OCCUPIED)),
            (true, true, false, Err(WINDOW)),
        ] {
            let (mut reads, mut grants, mut writes) = (0, 0, 0);
            let actual = write_search(
                || {
                    reads += 1;
                    Ok((reads, if reads == 1 { first } else { second }))
                },
                &mut || {
                    grants += 1;
                    if granted {
                        Ok(())
                    } else {
                        Err(WINDOW)
                    }
                },
                |field| {
                    assert_eq!(field, 2);
                    writes += 1;
                    Ok(())
                },
            );
            assert_eq!(actual, result);
            assert_eq!(reads, if first { 2 } else { 1 });
            assert_eq!(grants, i32::from(first && second));
            assert_eq!(writes, i32::from(result.is_ok()));
        }
    }
    #[test]
    fn search_stops_when_rebinding_or_dispatch_is_uncertain() {
        let mut reads = 0;
        assert_eq!(
            write_search(
                || {
                    reads += 1;
                    if reads == 1 {
                        Ok(((), true))
                    } else {
                        Err(ELEMENT)
                    }
                },
                &mut || panic!("no permit"),
                |_| panic!("no write")
            ),
            Err(ELEMENT)
        );
        let mut writes = 0;
        assert_eq!(
            write_search(
                || Ok(((), true)),
                &mut || Ok(()),
                |_| {
                    writes += 1;
                    Err(DISPATCH)
                }
            ),
            Err(DISPATCH)
        );
        assert_eq!(writes, 1);
    }
    #[test]
    fn physical_rectangles_are_checked_even_on_negative_monitors() {
        let box_at = |r: Value| rect([&r[0], &r[1], &r[2], &r[3]]);
        let window = box_at(json!([-900, -40, 900, 750])).unwrap();
        assert_eq!(
            center(window, box_at(json!([-800, 0, 55, 25])).unwrap()).unwrap(),
            POINT { x: -773, y: 12 }
        );
        for invalid in [
            json!([-901, 0, 5, 5]),
            json!([-5, 0, 6, 5]),
            json!([-1, 0, 0, 3]),
            json!([0, 0, 1.1, 1]),
            json!([i32::MAX, 0, 2, 3]),
        ] {
            assert!(box_at(invalid).and_then(|r| center(window, r)).is_err());
        }
    }
}
