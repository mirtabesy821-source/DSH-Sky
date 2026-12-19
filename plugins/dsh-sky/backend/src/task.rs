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

// Only bounded, known UIA actions leave this process. Screen labels and goal
// text cannot confer authority or replace an element chosen from this view.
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
        }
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
                self.phase = Phase::Observe;
                Ok(json!({"kind":"observe"}))
            }
            _ => Err(INVALID),
        }
    }
    fn observe(&mut self, req: &Value) -> Reply {
        self.app = small(&req["app"], 128)?.to_string();
        let nodes = req["nodes"].as_array().ok_or(INVALID)?;
        if nodes.is_empty() || nodes.len() > 512 {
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
            menu.push(record);
            self.nodes.push(item.clone());
        }
        let input=json!({"goal":self.goal,"app":self.app,"steps":self.history,"elements":menu,"remaining":MAX_STEPS-self.history.len()}).to_string();
        if input.len() > 48000 {
            return Err("窗口控件信息过长，请缩小操作范围。");
        }
        self.phase = Phase::Plan;
        Ok(json!({"kind":"plan","input":input,"count":self.history.len()}))
    }
    fn propose(&mut self, req: &Value) -> Reply {
        let reply = req["reply"]
            .as_str()
            .filter(|s| s.len() <= 4096)
            .ok_or(INVALID)?;
        let obj: Value =
            serde_json::from_str(reply).map_err(|_| "模型没有返回有效的操作指令，已停止。")?;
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
        let index = obj["node"].as_u64().ok_or(INVALID)?;
        let target = self
            .nodes
            .get(usize::try_from(index).map_err(|_| INVALID)?)
            .ok_or(UNSAFE)?;
        let role = normalized(target["role"].as_str().ok_or(UNSAFE)?);
        let name = target["name"].as_str().ok_or(UNSAFE)?.trim();
        let label = normalized(name);
        if contains(
            &label,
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
            ],
        ) {
            return Err(UNSAFE);
        }
        let mut action = json!({"kind":kind,"id":target["id"]});
        let risky = contains(
            &label,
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
        );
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
