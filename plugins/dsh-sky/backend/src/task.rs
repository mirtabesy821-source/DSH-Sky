use serde_json::{json, Value};
use std::collections::HashSet;

pub type Reply = Result<Value, &'static str>;
const INVALID: &str = "任务步骤无效，已停止。";
const UNSAFE: &str = "无法安全确认该控件，已停止。";
const MAX_STEPS: usize = 16;

#[derive(PartialEq)]
enum Phase {
    Idle,
    Observe,
    Plan,
    Approval,
    Executing,
    Switching,
    Stopped,
}

pub struct Task {
    phase: Phase,
    goal: String,
    app: String,
    nodes: Vec<Value>,
    history: Vec<String>,
    pending: Value,
    last: String,
    visual: bool,
    points: HashSet<(String, u64, u64)>,
    model_used: bool,
    route: Vec<Destination>,
    cursor: usize,
    reconsidering: bool,
}

fn plain(s: &str, max: usize) -> bool {
    s.chars().count() <= max && !s.chars().any(|c| c.is_control() ||
        matches!(c, '\u{200b}'..='\u{200f}' | '\u{2028}'..='\u{202e}' | '\u{2060}'..='\u{206f}' | '\u{feff}'))
}

fn small(v: &Value, max: usize) -> Result<&str, &'static str> {
    v.as_str()
        .filter(|s| !s.trim().is_empty() && plain(s, max))
        .ok_or(INVALID)
}

fn contains(s: &str, words: &[&str]) -> bool {
    words.iter().any(|word| s.contains(word))
}

fn normalized(s: &str) -> String {
    s.chars()
        .filter(|c| c.is_alphanumeric())
        .flat_map(char::to_lowercase)
        .collect()
}

fn sensitive(label: &str) -> bool {
    contains(
        label,
        &[
            "密码",
            "口令",
            "验证码",
            "密钥",
            "助记词",
            "password",
            "passcode",
            "securitycode",
            "privatekey",
            "cvv",
            "otpcode",
            "密碼",
            "口令碼",
            "驗證碼",
            "令牌",
            "金鑰",
            "私钥",
            "安全码",
            "信用卡",
            "卡号",
            "api密钥",
            "apikey",
            "token",
            "passwd",
            "secret",
            "cvc",
            "cardnumber",
            "onetimepassword",
        ],
    ) || matches!(label, "otp" | "pin")
}

fn high_risk(label: &str) -> bool {
    contains(
        label,
        &[
            "发送",
            "提交",
            "删除",
            "清空",
            "付款",
            "支付",
            "购买",
            "转账",
            "分享",
            "共享",
            "上传",
            "安装",
            "运行",
            "授权",
            "允许",
            "同意",
            "确认",
            "确定",
            "登录",
            "登入",
            "退出",
            "发布",
            "保存",
            "应用更改",
            "移除",
            "撤销",
            "订阅",
            "下单",
            "交易",
            "转发",
            "邀请",
            "公开",
            "注销",
            "格式化",
            "下载",
            "send",
            "submit",
            "remove",
            "delete",
            "publish",
            "download",
            "transfer",
            "buy",
            "checkout",
            "purchase",
            "payment",
            "paynow",
            "approve",
            "confirm",
            "upload",
            "share",
            "allow",
            "grant",
            "install",
            "execute",
            "login",
            "signin",
            "signout",
            "save",
            "accept",
            "invite",
            "unsubscribe",
            "discard",
            "erase",
            "reset",
            "post",
            "authorize",
        ],
    )
}

fn screen_rect(value: &Value) -> Result<[u64; 4], &'static str> {
    let bounds = value.as_array().filter(|b| b.len() == 4).ok_or(INVALID)?;
    let mut rect = [0; 4];
    for (n, v) in rect.iter_mut().zip(bounds) {
        *n = v.as_u64().filter(|&i| i <= 1000).ok_or(INVALID)?;
    }
    let [x, y, w, h] = rect;
    if w == 0 || h == 0 || x + w > 1000 || y + h > 1000 {
        return Err(INVALID);
    }
    Ok(rect)
}

fn flag(req: &Value, key: &str) -> Result<bool, &'static str> {
    match req.get(key) {
        Some(value) => value.as_bool().ok_or(INVALID),
        None => Ok(false),
    }
}

// Parse the complete request before issuing its first step. Keep only literals
// supplied by the user. The current view supplies a fresh node index per step.
#[derive(Clone, Copy)]
enum Shortcut<'a> {
    Click(&'a str),
    Scroll(i32),
    Fill(Option<&'a str>, &'a str),
}

fn literal(s: &str) -> Option<&str> {
    let s = s.trim();
    let value = if let Some(body) = s.strip_prefix('「') {
        let end = body.strip_suffix('」')?;
        if end.contains(['「', '」']) {
            return None;
        }
        end
    } else if let Some(body) = s.strip_prefix('“') {
        let end = body.strip_suffix('”')?;
        if end.contains(['“', '”']) {
            return None;
        }
        end
    } else {
        if !s.chars().all(char::is_alphanumeric)
            || contains(s, &["然后", "之后", "或者", "并", "再", "如果", "点击"])
        {
            return None;
        }
        s
    };
    (!value.trim().is_empty() && plain(value, 64)).then_some(value)
}

fn parse_shortcut(s: &str) -> Option<Shortcut<'_>> {
    match s {
        "向下滚动" | "向下滚动一下" | "往下滚动" | "下滚" => {
            Some(Shortcut::Scroll(-1))
        }
        "向上滚动" | "向上滚动一下" | "往上滚动" | "上滚" => {
            Some(Shortcut::Scroll(1))
        }
        "下一页" | "上一页" | "返回" | "前进" | "刷新" => Some(Shortcut::Click(s)),
        _ => {
            if let Some(name) = s.strip_prefix("点击").or_else(|| s.strip_prefix("单击")) {
                return Some(Shortcut::Click(literal(name)?));
            }
            if let Some(text) = s.strip_prefix("输入").or_else(|| s.strip_prefix("填写")) {
                return Some(Shortcut::Fill(None, literal(text)?));
            }
            let (name, text) = s.strip_prefix('在')?.split_once("输入")?;
            Some(Shortcut::Fill(Some(literal(name)?), literal(text)?))
        }
    }
}

// A language model can select a visible control for a described step but
// cannot substitute the opposite direction, or a different kind of action.
fn navigation_intent(name: &str) -> Option<&'static str> {
    match name {
        "下一页" | "next" => Some("next"),
        "上一页" | "previous" => Some("previous"),
        "返回" | "后退" | "back" => Some("back"),
        "前进" | "forward" => Some("forward"),
        "首页" | "home" => Some("home"),
        "展开" | "expand" => Some("expand"),
        "收起" | "collapse" => Some("collapse"),
        "搜索" | "search" => Some("search"),
        "查找" | "find" => Some("find"),
        "刷新" | "refresh" => Some("refresh"),
        "查看" | "view" => Some("view"),
        "放大" | "zoomin" => Some("zoomin"),
        "缩小" | "zoomout" => Some("zoomout"),
        _ => None,
    }
}

struct Destination {
    app: String,
    label: String,
    by_meaning: bool,
}

// Parse only a complete user-authored list. Never infer future controls from
// a previous tree. The host resolves and checks consent for each destination.
fn navigation(goal: &str) -> Option<Vec<Destination>> {
    let goal = goal.strip_suffix('。').unwrap_or(goal);
    let goal = goal.strip_prefix('请').unwrap_or(goal).trim_start();
    let goal = goal.strip_prefix("帮我").unwrap_or(goal).trim_start();
    let goal = goal.strip_prefix('先').unwrap_or(goal);
    let mut route = Vec::new();
    for part in goal.split(['，', ',']) {
        if route.len() >= MAX_STEPS / 2 {
            return None;
        }
        let mut clause = part.trim();
        if !route.is_empty() {
            clause = clause
                .strip_prefix("然后")
                .or_else(|| clause.strip_prefix('再'))
                .unwrap_or(clause)
                .trim_start();
        }
        let content = ["在", "切到", "切换到", "切换至", "回到", "返回"]
            .iter()
            .find_map(|prefix| clause.strip_prefix(prefix))?
            .trim_start();
        let (app, label) = content
            .split_once("点击")
            .or_else(|| content.split_once("单击"))?;
        let app = app.trim_end();
        let app = app
            .strip_suffix(['中', '里', '内'])
            .unwrap_or(app)
            .trim_end();
        if app.is_empty()
            || app.chars().count() > 48
            || !app
                .chars()
                .all(|c| c.is_alphanumeric() || matches!(c, '.' | '-' | '_' | '+'))
            || contains(
                app,
                &[
                    "然后", "或者", "切换", "点击", "单击", "如果", "输入", "不要", "打开", "当前",
                    "窗口",
                ],
            )
        {
            return None;
        }
        let label = label.trim();
        let by_meaning = label.starts_with("表示") && label.ends_with("的按钮");
        route.push(Destination {
            app: app.to_string(),
            label: literal(label)?.to_string(),
            by_meaning,
        });
    }
    (route.len() >= 2).then_some(route)
}

fn unique(nodes: &[Value], matches: impl Fn(&Value) -> bool) -> Option<usize> {
    let mut candidates = nodes.iter().enumerate().filter(|(_, n)| matches(n));
    let (index, _) = candidates.next()?;
    candidates.next().is_none().then_some(index)
}

fn shortcut(goal: &str, index: usize, nodes: &[Value]) -> Option<Value> {
    let goal = goal.strip_suffix('。').unwrap_or(goal);
    let goal = goal.strip_prefix('请').unwrap_or(goal).trim();
    let goal = goal.strip_prefix("帮我").unwrap_or(goal).trim();
    let goal = goal.strip_prefix('先').unwrap_or(goal);
    let mut steps = vec![];
    for part in goal.split(['，', ',']) {
        if steps.len() == 3 || matches!(steps.last(), Some(Shortcut::Fill(..))) {
            return None;
        }
        let mut s = part.trim();
        if !steps.is_empty() {
            s = s
                .strip_prefix("然后")
                .or_else(|| s.strip_prefix('再'))
                .unwrap_or(s)
                .trim();
        }
        steps.push(parse_shortcut(s)?);
    }
    if index == steps.len() {
        return Some(
            json!({"action":"done","message":format!("已投递 {} 步操作，请核对窗口中的结果。",steps.len())}),
        );
    }
    let named = |name: &str| unique(nodes, |n| n["name"] == name);
    Some(match *steps.get(index)? {
        Shortcut::Click(name) => {
            let i = named(name)?;
            let role = nodes[i]["role"].as_str()?;
            if !matches!(
                role,
                "Button"
                    | "TabItem"
                    | "ListItem"
                    | "TreeItem"
                    | "Edit"
                    | "ComboBox"
                    | "MenuItem"
                    | "Hyperlink"
            ) {
                return None;
            }
            if matches!(steps.get(index + 1), Some(Shortcut::Fill(None, _))) && role != "Edit" {
                return None;
            }
            json!({"action":"click","node":i})
        }
        Shortcut::Scroll(lines) => {
            let i = unique(nodes, |n| n["scrollable"] == true)?;
            json!({"action":"scroll","node":i,"lines":lines})
        }
        Shortcut::Fill(name, text) => {
            let i = unique(nodes, |n| n["role"] == "Edit" && n["focused"] == true)?;
            if nodes[i]["typeable"] != true || nodes[i]["name"].as_str()?.trim().is_empty() {
                return None;
            }
            let expected = match (name, index) {
                (None, 0) => None,
                (None, _) => match steps[index - 1] {
                    Shortcut::Click(label) => Some(label),
                    _ => return None,
                },
                _ => name,
            };
            if let Some(label) = expected {
                if named(label)? != i {
                    return None;
                }
            }
            json!({"action":"type","node":i,"text":text})
        }
    })
}

// Native actions are bound to observed nodes. Every visual point requires a
// separate approval after a fresh visual observation.
impl Task {
    pub fn new() -> Self {
        Self {
            phase: Phase::Idle,
            goal: String::new(),
            app: String::new(),
            nodes: vec![],
            history: vec![],
            pending: Value::Null,
            last: String::new(),
            visual: false,
            points: HashSet::new(),
            model_used: false,
            route: vec![],
            cursor: 0,
            reconsidering: false,
        }
    }
    pub fn ordered_click(&self) -> bool {
        self.phase == Phase::Executing && self.route.get(self.cursor).is_some()
    }
    pub fn step(&mut self, req: Value) -> Reply {
        let result = self.advance(req);
        if result.is_err() {
            self.phase = Phase::Stopped;
        }
        result
    }
    fn advance(&mut self, req: Value) -> Reply {
        match (&self.phase, req["op"].as_str()) {
            (Phase::Idle, Some("start")) => {
                self.goal = small(&req["goal"], 500)?.trim().to_owned();
                if let Some(route) = navigation(&self.goal) {
                    self.route = route;
                    return self.validate(&json!({"action":"switch","app":self.route[0].app}));
                }
                self.phase = Phase::Observe;
                Ok(json!({"kind":"observe"}))
            }
            (Phase::Observe, Some("seen")) => self.observe(&req),
            (Phase::Plan, Some("propose")) => self.propose(&req),
            (Phase::Approval, Some("approve")) => {
                self.phase = Phase::Executing;
                Ok(json!({"kind":"execute","action":self.pending.take()}))
            }
            (Phase::Executing, Some("acted")) | (Phase::Switching, Some("switched")) => {
                self.history.push(self.last.clone());
                if self.phase == Phase::Executing && !self.route.is_empty() {
                    let previous = &self.route[self.cursor].app;
                    self.reconsidering = false;
                    self.cursor += 1;
                    if let Some(Destination { app, .. }) = self.route.get(self.cursor) {
                        if !previous.eq_ignore_ascii_case(app) {
                            return self.validate(&json!({"action":"switch","app":app}));
                        }
                    }
                }
                self.phase = Phase::Observe;
                Ok(json!({"kind":"observe"}))
            }
            _ => Err(INVALID),
        }
    }
    fn observe(&mut self, req: &Value) -> Reply {
        let app = small(&req["app"], 128)?;
        let nodes = req["nodes"].as_array().ok_or(INVALID)?;
        let fast = flag(req, "fast")?;
        self.visual = flag(req, "visual")?;
        if self.reconsidering && (self.visual || app != self.app || nodes != &self.nodes) {
            return Err("重新核对时窗口或控件已变化，未点击。");
        }
        self.app = app.to_string();
        if (nodes.is_empty() && !self.visual) || nodes.len() > 512 {
            return Err("窗口没有可用控件或控件过多，请缩小操作范围。");
        }
        let mut ids = HashSet::new();
        let mut menu = vec![];
        self.nodes.clear();
        for item in nodes {
            let id = small(&item["id"], 256)?;
            if !ids.insert(id) {
                return Err(UNSAFE);
            }
            let role = small(&item["role"], 64)?;
            let name = item["name"].as_str().ok_or(INVALID)?;
            if !plain(name, 512) {
                return Err(UNSAFE);
            }
            let mut record = json!([self.nodes.len(), role, name]);
            if item["focused"] == true {
                record.as_array_mut().unwrap().push(json!("focused"));
            }
            if item["typeable"] == true {
                record.as_array_mut().unwrap().push(json!("typeable"));
            }
            if item["scrollable"] == true {
                record.as_array_mut().unwrap().push(json!("scrollable"));
            }
            if self.visual {
                if let Some(rect) = item.get("box") {
                    record
                        .as_array_mut()
                        .unwrap()
                        .push(json!(screen_rect(rect)?));
                }
            }
            menu.push(record);
            self.nodes.push(item.clone());
        }
        if !self.route.is_empty() {
            let Some(Destination {
                label, by_meaning, ..
            }) = self.route.get(self.cursor)
            else {
                return self.validate(&json!({"action":"done","message":format!("已投递 {} 次点击，请核对窗口中的结果。",self.cursor)}));
            };
            // Explicitly descriptive clauses may ask the model for a single
            // visible navigation button. Neither app order nor completion is
            // model-controlled, and a missing literal is never guessed.
            if *by_meaning {
                let goal = if self.reconsidering {
                    format!("这一步尚未执行。重新核对{}，只选一个匹配项。", label)
                } else {
                    format!("选择当前窗口中{}。", label)
                };
                let input =
                    json!({"goal":goal,"app":self.app,"steps":[],"elements":menu,"remaining":1})
                        .to_string();
                if input.len() > 48000 {
                    return Err("窗口控件信息过长，请缩小操作范围。");
                }
                self.phase = Phase::Plan;
                return Ok(json!({"kind":"plan","input":input,"count":self.history.len()}));
            }
            let index = unique(&self.nodes, |n| {
                n["name"] == *label
                    && matches!(
                        n["role"].as_str(),
                        Some(
                            "Button"
                                | "TabItem"
                                | "MenuItem"
                                | "TreeItem"
                                | "ListItem"
                                | "Hyperlink"
                        )
                    )
            })
            .ok_or("目标控件缺失或重名，已停止跨应用操作。")?;
            return self.validate(&json!({"action":"click","node":index}));
        }
        // Once the planner is consulted, its decisions may no longer align
        // with the local index. Never replay or resume the shortcut in that case.
        if fast && !self.model_used {
            if let Some(step) = shortcut(&self.goal, self.history.len(), &self.nodes) {
                return self.validate(&step);
            }
        }
        self.model_used = true;
        let input=json!({"goal":self.goal,"app":self.app,"steps":self.history,"elements":menu,"remaining":MAX_STEPS-self.history.len()}).to_string();
        if input.len() > 48000 {
            return Err("窗口控件信息过长，请缩小操作范围。");
        }
        self.phase = Phase::Plan;
        Ok(json!({"kind":"plan","input":input,"count":self.history.len()}))
    }
    // A semantic match is a veto check only. A model must still select the
    // correct index before we can dispatch anything.
    fn navigation_button(&self) -> Option<usize> {
        let step = self.route.get(self.cursor)?;
        let intended = step.label.strip_prefix("表示")?.strip_suffix("的按钮")?;
        let meaning = navigation_intent(&normalized(intended))?;
        unique(&self.nodes, |node| {
            node["role"] == "Button"
                && node["name"]
                    .as_str()
                    .is_some_and(|name| navigation_intent(&normalized(name)) == Some(meaning))
        })
    }
    fn propose(&mut self, req: &Value) -> Reply {
        let reply = req["reply"]
            .as_str()
            .filter(|s| s.len() <= 4096)
            .ok_or(INVALID)?;
        let obj: Value =
            serde_json::from_str(reply).map_err(|_| "模型没有返回有效的操作指令，已停止。")?;
        if !self.route.is_empty() && obj["action"] != "click" {
            // An obsolete whole-task completion is not a dispatch. Re-read
            // exactly once, without advancing history or replaying an action.
            if !self.visual
                && !self.reconsidering
                && obj["action"] == "done"
                && obj.as_object().is_some_and(|v| v.len() == 2)
                && small(&obj["message"], 400).is_ok()
                && self.navigation_button().is_some()
            {
                self.reconsidering = true;
                self.phase = Phase::Observe;
                return Ok(json!({"kind":"observe"}));
            }
            return Err("模型未确定当前导航按钮，跨应用任务未完成。");
        }
        self.validate(&obj)
    }
    fn point(&mut self, obj: &Value) -> Reply {
        if !self.visual {
            return Err(UNSAFE);
        }
        let coordinate = |key: &str| obj[key].as_u64().filter(|&i| i < 1000).ok_or(INVALID);
        let (x, y) = (coordinate("x")?, coordinate("y")?);
        let name = small(&obj["label"], 40)?.trim();
        let label = normalized(name);
        if label.is_empty() || name.contains(['「', '」']) || sensitive(&label) || high_risk(&label)
        {
            return Err(UNSAFE);
        }
        // An invented visual label must never downgrade an overlapping native
        // control. These checks complement the host's fresh screenshot check.
        for node in &self.nodes {
            if let Some(rect) = node.get("box") {
                let [left, top, width, height] = screen_rect(rect)?;
                if x >= left && x < left + width && y >= top && y < top + height {
                    let text = normalized(node["name"].as_str().ok_or(UNSAFE)?);
                    if sensitive(&text) || high_risk(&text) {
                        return Err(UNSAFE);
                    }
                }
            }
        }
        if !self.points.insert((self.app.clone(), x, y)) {
            return Err("本次任务中已操作过此位置，已停止。");
        }
        let prompt = format!("请核对标记位置和操作后果。仅这一次点击「{name}」（{x}, {y}）？");
        if prompt.encode_utf16().count() > 90 {
            return Err(UNSAFE);
        }
        self.last = format!("{} 点击标记 {name} ({x},{y})", self.app);
        self.nodes.clear();
        self.pending = json!({"kind":"point","x":x,"y":y});
        self.phase = Phase::Approval;
        Ok(json!({"kind":"confirm","prompt":prompt,"point":{"x":x,"y":y}}))
    }

    fn validate(&mut self, obj: &Value) -> Reply {
        let fields = obj.as_object().ok_or(INVALID)?.len();
        let kind = small(&obj["action"], 16)?;
        if kind == "done" && fields == 2 {
            let message = small(&obj["message"], 400)?;
            self.phase = Phase::Stopped;
            return Ok(json!({"kind":"done","message":message,"count":self.history.len()}));
        }
        if self.history.len() >= MAX_STEPS {
            return Err("本次任务已达 16 步，已停止。");
        }
        if kind == "point" && fields == 4 {
            return self.point(obj);
        }
        if kind == "switch" && fields == 2 {
            let app = small(&obj["app"], 32)?;
            if !self.goal.to_lowercase().contains(&app.to_lowercase())
                || self.last == format!("切换 {app}")
            {
                return Err("只能切换到任务中明确指定的应用。");
            }
            self.phase = Phase::Switching;
            self.last = format!("切换 {app}");
            return Ok(json!({"kind":"switch","app":app}));
        }
        let index = usize::try_from(obj["node"].as_u64().ok_or(INVALID)?).map_err(|_| INVALID)?;
        let target = self.nodes.get(index).ok_or(UNSAFE)?;
        let role = normalized(target["role"].as_str().ok_or(UNSAFE)?);
        let name = target["name"].as_str().ok_or(UNSAFE)?.trim();
        let label = normalized(name);
        if sensitive(&label) {
            return Err(UNSAFE);
        }
        let mut action = json!({"kind":kind,"id":target["id"]});
        let risky = high_risk(&label);
        let mut prompt = None;
        let description = match kind {
            "click" if fields == 2 => {
                if name.is_empty() || name.chars().count() > 48 {
                    return Err(UNSAFE);
                }
                let nav = matches!(
                    role.as_str(),
                    "tabitem"
                        | "tab"
                        | "treeitem"
                        | "listitem"
                        | "edit"
                        | "combobox"
                        | "searchbox"
                        | "textbox"
                        | "scrollbar"
                ) || matches!(
                    label.as_str(),
                    "上一页"
                        | "下一页"
                        | "返回"
                        | "后退"
                        | "前进"
                        | "上一步"
                        | "展开"
                        | "收起"
                        | "查找"
                        | "搜索"
                        | "首页"
                        | "目录"
                        | "查看"
                        | "筛选"
                        | "切换视图"
                        | "放大"
                        | "缩小"
                        | "刷新"
                        | "next"
                        | "previous"
                        | "back"
                        | "forward"
                        | "home"
                        | "find"
                        | "search"
                        | "view"
                        | "expand"
                        | "collapse"
                        | "refresh"
                        | "zoomin"
                        | "zoomout"
                );
                if self.route.get(self.cursor).is_some_and(|s| s.by_meaning)
                    && (risky || !nav || self.navigation_button() != Some(index))
                {
                    return Err("无法唯一确认指定的普通导航按钮，已停止。");
                }
                if risky || !nav {
                    prompt = Some(format!(
                        "请核对当前窗口和操作后果。仅这一次点击「{name}」？"
                    ))
                }
                format!("点击 {name}")
            }
            "type" if fields == 3 => {
                let text = small(&obj["text"], 500)?;
                if target["typeable"] != true || target["focused"] != true || role != "edit" {
                    return Err(UNSAFE);
                }
                action["text"] = json!(text);
                if risky
                    || name.is_empty()
                    || !self.goal.contains(text)
                    || contains(
                        &label,
                        &[
                            "地址", "命令", "终端", "address", "command", "terminal", "url",
                            "shell",
                        ],
                    )
                {
                    if name.chars().count() + text.chars().count() > 49 {
                        return Err("内容过长，无法完整显示确认，请手动输入。");
                    }
                    prompt = Some(format!("仅这一次在「{name}」中填入「{text}」？"))
                }
                format!("填写 {name}")
            }
            "scroll" if fields == 3 => {
                let lines = obj["lines"].as_i64().ok_or(INVALID)?;
                if !matches!(lines, -3 | -1 | 1 | 3) || target["scrollable"] != true {
                    return Err(UNSAFE);
                }
                action["lines"] = json!(lines);
                format!("滚动 {lines}")
            }
            _ => return Err(INVALID),
        };
        let last = format!("{} {description}", self.app);
        if kind != "scroll" && self.last == last {
            return Err("操作结果不明确，已阻止重复输入。");
        }
        self.last = last;
        self.nodes.clear();
        if let Some(message) = prompt {
            if message.encode_utf16().count() > 90 {
                return Err(UNSAFE);
            }
            self.phase = Phase::Approval;
            self.pending = action;
            Ok(json!({"kind":"confirm","prompt":message}))
        } else {
            self.phase = Phase::Executing;
            Ok(json!({"kind":"execute","action":action}))
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn a_description_cannot_authorize_an_unrelated_navigation_button() {
        for (word, button) in [("返回", "Next"), ("付款", "Home"), ("下一页", "Send")] {
            let mut t = Task::new();
            let goal = format!("在 A.exe 中点击表示{word}的按钮，在 B.exe 中点击 Home");
            t.step(json!({"op":"start","goal":goal})).unwrap();
            t.step(json!({"op":"switched"})).unwrap();
            t.step(json!({"op":"seen","app":"A.exe","fast":true,"nodes":[
                {"name":button,"role":"Button","id":"button"}
            ]}))
            .unwrap();
            assert!(t
                .step(json!({"op":"propose","reply":r#"{"action":"click","node":0}"#}))
                .is_err());
        }
    }

    #[test]
    fn a_described_navigation_button_needs_one_scoped_decision_not_a_whole_plan() {
        let mut t = Task::new();
        let goal = "在 A.exe 中点击表示下一页的按钮，切到 B.exe 点击表示返回的按钮";
        assert_eq!(
            t.step(json!({"op":"start","goal":goal})).unwrap()["app"],
            "A.exe"
        );
        t.step(json!({"op":"switched"})).unwrap();
        let view = json!({"op":"seen","fast":true,"app":"A.exe","nodes":[
            {"id":"next","role":"Button","name":"Next"}
        ]});
        let plan = t.step(view).unwrap();
        assert_eq!(plan["kind"], "plan");
        let input: Value = serde_json::from_str(plan["input"].as_str().unwrap()).unwrap();
        assert!(input["goal"].as_str().unwrap().contains("下一页"));
        assert!(!input["goal"].as_str().unwrap().contains("B.exe"));
        let result = t
            .step(json!({"op":"propose","reply":r#"{"action":"click","node":0}"#}))
            .unwrap();
        assert_eq!(result["action"]["id"], "next");
        assert_eq!(t.step(json!({"op":"acted"})).unwrap()["app"], "B.exe");
        t.step(json!({"op":"switched"})).unwrap();
        let again = json!({"op":"seen","fast":true,"app":"B.exe","nodes":[{"id":"a","role":"Button","name":"Back"}]});
        t.step(again.clone()).unwrap();
        let recheck = t
            .step(json!({"op":"propose","reply":r#"{"action":"done","message":"完成"}"#}))
            .unwrap();
        assert_eq!(recheck["kind"], "observe");
        assert_eq!(t.step(again).unwrap()["kind"], "plan");
        assert!(t
            .step(json!({"op":"propose","reply":r#"{"action":"done","message":"完成"}"#}))
            .is_err());
    }

    #[test]
    fn reconsideration_never_accepts_changed_or_ambiguous_targets() {
        let view = json!({"op":"seen","fast":true,"app":"A.exe","nodes":[
            {"id":"one","role":"Button","name":"Back"},
            {"id":"two","role":"Button","name":"Expand"}
        ]});
        let start = |v: Value| {
            let mut t = Task::new();
            t.step(json!({"op":"start","goal":"在 A.exe 点击表示展开的按钮，切到 B.exe 点击表示返回的按钮"})).unwrap();
            t.step(json!({"op":"switched"})).unwrap();
            assert_eq!(t.step(v).unwrap()["kind"], "plan");
            t
        };
        let done = json!({"op":"propose","reply":r#"{"action":"done","message":"完成"}"#});
        let mut t = start(view.clone());
        assert_eq!(t.step(done.clone()).unwrap()["kind"], "observe");
        let mut changed = view.clone();
        changed["nodes"][1]["id"] = json!("new");
        assert!(t.step(changed).is_err());
        let mut duplicate = view.clone();
        duplicate["nodes"][0]["name"] = json!("展开");
        assert!(start(duplicate).step(done.clone()).is_err());
        let mut visual = view.clone();
        visual["visual"] = json!(true);
        assert!(start(visual).step(done.clone()).is_err());
        for raw in [
            r#"{"action":"stop"}"#,
            r#"{"action":"click","node":0}"#,
            r#"{"action":"done","message":"完成","node":1}"#,
        ] {
            assert!(start(view.clone())
                .step(json!({"op":"propose","reply":raw}))
                .is_err());
        }
        let mut task = start(view.clone());
        task.step(done).unwrap();
        task.step(view).unwrap();
        assert_eq!(
            task.step(json!({"op":"propose","reply":r#"{"action":"click","node":1}"#}))
                .unwrap()["action"]["id"],
            "two"
        );
    }

    #[test]
    fn ordered_navigation_switches_before_requesting_the_next_tree() {
        let mut t = Task::new();
        let mut event = t.step(json!({"op":"start","goal":"请在 A.exe 中点击 Next，然后切到记事本点击「查找」，再回到 A.exe 点击 Back。"})).unwrap();
        for (name, file, label) in [
            ("A.exe", "A.exe", "Next"),
            ("记事本", "Notepad.exe", "查找"),
            ("A.exe", "A.exe", "Back"),
        ] {
            assert_eq!(event, json!({"kind":"switch","app":name}));
            assert_eq!(t.step(json!({"op":"switched"})).unwrap()["kind"], "observe");
            let click = t
                .step(json!({"op":"seen","fast":true,"app":file,"nodes":[
                    {"id":"read-only","role":"Text","name":label},
                    {"id":label,"role":"Button","name":label}
                ]}))
                .unwrap();
            assert_eq!(click["action"], json!({"kind":"click","id":label}));
            event = t.step(json!({"op":"acted"})).unwrap();
        }
        assert_eq!(event["kind"], "observe");
        let done=t.step(json!({"op":"seen","fast":true,"app":"A.exe","nodes":[{"id":"end","role":"Button","name":"Home"}]})).unwrap();
        assert_eq!(done["kind"], "done");
        assert!(done["message"].as_str().unwrap().contains("3"));
    }

    #[test]
    fn local_commands_need_fresh_unique_observations() {
        let mut t = Task::new();
        t.step(json!({"op":"start","goal":"点击搜索，再输入「天气」"}))
            .unwrap();
        let seen = json!({"op":"seen","app":"Demo.exe","fast":true,"nodes":[
            {"id":"e","role":"Edit","name":"搜索"}
        ]});
        assert_eq!(
            t.step(seen).unwrap()["action"],
            json!({"kind":"click","id":"e"})
        );
        t.step(json!({"op":"acted"})).unwrap();
        let focused = json!({"op":"seen","app":"Demo.exe","fast":true,"nodes":[
            {"id":"fresh","role":"Edit","name":"搜索","focused":true,"typeable":true}
        ]});
        assert_eq!(
            t.step(focused.clone()).unwrap()["action"],
            json!({"kind":"type","text":"天气","id":"fresh"})
        );
        t.step(json!({"op":"acted"})).unwrap();
        let result = t.step(focused).unwrap();
        assert_eq!(result["kind"], "done");
        assert_eq!(result["count"], 2);
        assert!(result["message"].as_str().unwrap().contains("核对"));
    }

    #[test]
    fn ambiguous_or_partial_instructions_defer_to_the_planner_for_the_rest_of_this_task() {
        let mut t = Task::new();
        t.step(json!({"op":"start","goal":"点击下一页"})).unwrap();
        let mut seen = json!({"op":"seen","app":"Demo.exe","fast":true,"nodes":[
            {"id":"a","role":"Button","name":"下一页"},{"id":"b","role":"Button","name":"下一页"}
        ]});
        assert_eq!(t.step(seen.clone()).unwrap()["kind"], "plan");
        t.step(json!({"op":"propose","reply":r#"{"action":"click","node":0}"#}))
            .unwrap();
        t.step(json!({"op":"acted"})).unwrap();
        seen["nodes"].as_array_mut().unwrap().pop();
        assert_eq!(t.step(seen.clone()).unwrap()["kind"], "plan");
        for goal in [
            "点击下一页，检查有没有新邮件",
            "不要点击下一页",
            "点击下一页两次",
        ] {
            let mut t = Task::new();
            t.step(json!({"op":"start","goal":goal})).unwrap();
            assert_eq!(t.step(seen.clone()).unwrap()["kind"], "plan");
        }
    }

    #[test]
    fn local_commands_follow_the_same_risk_and_input_checks() {
        let quick = |goal: &str, node: Value| {
            let mut t = Task::new();
            t.step(json!({"op":"start","goal":goal})).unwrap();
            t.step(json!({"op":"seen","app":"Demo.exe","fast":true,"nodes":[node]}))
        };
        assert_eq!(
            quick(
                "请向下滚动",
                json!({"id":"a","role":"Pane","name":"列表","scrollable":true})
            )
            .unwrap()["action"]["lines"],
            -1
        );
        for name in ["删除", "发布", "不明操作"] {
            assert_eq!(
                quick(
                    &format!("点击{name}"),
                    json!({"id":"b","role":"Button","name":name})
                )
                .unwrap()["kind"],
                "confirm"
            );
        }
        let mut input =
            json!({"id":"a","role":"Edit","name":"搜索框","focused":true,"typeable":true});
        assert_eq!(
            quick("在搜索框输入天气", input.clone()).unwrap()["action"]["text"],
            "天气"
        );
        assert_eq!(
            quick("在其他位置输入天气", input.clone()).unwrap()["kind"],
            "plan"
        );
        input["typeable"] = json!(false);
        assert_eq!(quick("输入天气", input.clone()).unwrap()["kind"], "plan");
        input["typeable"] = json!(true);
        input["name"] = json!("密码");
        assert!(quick("输入天气", input).is_err());
    }

    #[test]
    fn visual_point_requires_confirmation_and_cannot_be_replayed() {
        let mut t = Task::new();
        t.step(json!({"op":"start","goal":"点击下一页图标"}))
            .unwrap();
        let seen = json!({"op":"seen","app":"Demo.exe","visual":true,"nodes":[]});
        assert_eq!(t.step(seen.clone()).unwrap()["kind"], "plan");
        let mut action = json!({"action":"point","x":0,"y":999,"label":"下一页"});
        let review = t
            .step(json!({"op":"propose","reply":action.to_string()}))
            .unwrap();
        assert_eq!(review["kind"], "confirm");
        assert_eq!(review["point"], json!({"x":0,"y":999}));
        let exec = t.step(json!({"op":"approve"})).unwrap();
        assert_eq!(exec["action"], json!({"kind":"point","x":0,"y":999}));
        t.step(json!({"op":"acted"})).unwrap();
        t.step(seen).unwrap();
        action["label"] = json!("改名");
        assert!(t
            .step(json!({"op":"propose","reply":action.to_string()}))
            .is_err());
    }

    #[test]
    fn visual_boxes_are_bounded_and_sensitive_points_are_blocked() {
        let mut seen = json!({"op":"seen","app":"Demo.exe","visual":true,"nodes":[
            {"id":"b","role":"Button","name":"删除","box":[10,50,100,90]}
        ]});
        let observe = |frame: Value| {
            let mut t = Task::new();
            t.step(json!({"op":"start","goal":"下一页"})).unwrap();
            let out = t.step(frame);
            (t, out)
        };
        let input = observe(seen.clone()).1.unwrap()["input"]
            .as_str()
            .unwrap()
            .to_owned();
        assert_eq!(
            serde_json::from_str::<Value>(&input).unwrap()["elements"][0],
            json!([0, "Button", "删除", [10, 50, 100, 90]])
        );
        let proposal = |x: Value, label: &str| json!({"op":"propose","reply":json!({"action":"point","x":x,"y":100,"label":label}).to_string()});
        for (x, label) in [
            (json!(100), "下一页"),
            (json!(1000), "图标"),
            (json!(-1), "图标"),
            (json!(0.5), "图标"),
            (json!(500), "支付"),
            (json!(500), "验证码"),
        ] {
            assert!(observe(seen.clone()).0.step(proposal(x, label)).is_err());
        }
        for rect in [
            json!([1, 2, 3]),
            json!([5, 3, 1000, 20]),
            json!([0, 0, 0, 1]),
            json!([0, 0, 2.5, 20]),
        ] {
            seen["nodes"][0]["box"] = rect;
            assert!(observe(seen.clone()).1.is_err());
        }
        seen["nodes"][0].as_object_mut().unwrap().remove("box");
        seen["visual"] = json!(false);
        assert!(observe(seen.clone())
            .0
            .step(proposal(json!(500), "下一页"))
            .is_err());
        seen["nodes"] = json!([]);
        assert!(observe(seen).1.is_err());
    }

    #[test]
    fn reject_old_invalid_and_malformed_plans() {
        for candidate in [
            json!({"action":"click","node":0,"code":"unexpected"}),
            json!({"action":"click","node":9}),
            json!({"action":"scroll","node":0,"lines":100}),
            json!({"action":"type","node":0,"text":"a"}),
            json!({"action":"switch","app":"未授权应用"}),
            json!({"action":"done","message":"a\u{202e}b"}),
        ] {
            let mut t = Task::new();
            t.step(json!({"op":"start","goal":"查看下一页"})).unwrap();
            t.step(json!({"op":"seen","app":"Example.exe","nodes":[{"id":"a","role":"Button","name":"下一页"}]})).unwrap();
            assert!(t
                .step(json!({"op":"propose","reply":candidate.to_string()}))
                .is_err());
            assert!(t.step(json!({"op":"approve"})).is_err());
        }
    }

    #[test]
    fn sensitive_and_unknown_actions_require_one_approval_each() {
        for label in ["删除", "付款", "send", "不明确的按钮", "发 送"] {
            let mut t = Task::new();
            t.step(json!({"op":"start","goal":"查看"})).unwrap();
            t.step(json!({"op":"seen","app":"Example.exe","nodes":[{"id":"a","role":"Button","name":label}]})).unwrap();
            let click = json!({"op":"propose","reply":r#"{"action":"click","node":0}"#});
            assert_eq!(t.step(click).unwrap()["kind"], "confirm");
            assert_eq!(t.step(json!({"op":"approve"})).unwrap()["kind"], "execute");
            assert!(t.step(json!({"op":"approve"})).is_err());
        }
    }

    #[test]
    fn bounded_scroll_budget_and_password_rejection() {
        let mut t = Task::new();
        t.step(json!({"op":"start","goal":"浏览"})).unwrap();
        let seen = json!({"op":"seen","app":"Example.exe","nodes":[{"id":"a","role":"Pane","name":"列表","scrollable":true}]});
        let scroll = json!({"op":"propose","reply":r#"{"action":"scroll","node":0,"lines":-1}"#});
        for _ in 0..MAX_STEPS {
            t.step(seen.clone()).unwrap();
            assert_eq!(t.step(scroll.clone()).unwrap()["kind"], "execute");
            t.step(json!({"op":"acted"})).unwrap();
        }
        t.step(seen).unwrap();
        assert!(t.step(scroll).is_err());
        let mut t = Task::new();
        t.step(json!({"op":"start","goal":"填写"})).unwrap();
        t.step(json!({"op":"seen","app":"Example.exe","nodes":[{"id":"a","role":"Edit","name":"密码","focused":true,"typeable":true}]})).unwrap();
        assert!(t
            .step(json!({"op":"propose","reply":r#"{"action":"type","node":0,"text":"abc"}"#}))
            .is_err());
    }

    #[test]
    fn navigation_needs_a_new_observation_after_every_step() {
        let mut task = Task::new();
        assert_eq!(
            task.step(json!({"op":"start","goal":"查看下一页"}))
                .unwrap()["kind"],
            "observe"
        );
        let screen = json!({"op":"seen","app":"Note.exe","nodes":[{"id":"w1","name":"下一页","role":"Button","focused":false}]});
        let prompt = task.step(screen).unwrap();
        assert_eq!(prompt["kind"], "plan");
        let raw = json!({"op":"propose","reply":r#"{"action":"click","node":0}"#});
        let step = task.step(raw.clone()).unwrap();
        assert_eq!(step["kind"], "execute");
        assert_eq!(step["action"]["id"], "w1");
        assert!(task.step(raw).is_err());
    }
}
