use serde_json::{json, Value};
use std::collections::HashSet;

pub type Reply = Result<Value, &'static str>;
const INVALID: &str = "任务步骤无效，已停止。";
const UNSAFE: &str = "无法安全确认该控件，已停止。";
const RECENT_STEPS: usize = 32;
const MAX_UNCHANGED: usize = 16;
const MAX_ROUTE_TARGETS: usize = 16;

#[derive(PartialEq)]
enum Phase {
    Idle,
    Observe,
    Plan,
    Approval,
    Executing,
    Switching,
    Done,
    Stopped,
}

// Only the trusted host's post-grant CUA observation can establish a
// binding. Never expose these local window and runtime ids to the model.
struct Ribbon {
    target: Value,
    tabs: Value,
}

#[derive(Clone, Copy)]
pub struct NativePermit {
    pub hwnd: usize,
    pub pid: u32,
    pub selecting: bool,
    pub ribbon: bool,
    pub background: bool,
}

impl NativePermit {
    fn new(
        target: &Value,
        selecting: bool,
        ribbon: bool,
        background: bool,
    ) -> Result<Self, &'static str> {
        let hwnd = target["hwnd"]
            .as_u64()
            .and_then(|v| usize::try_from(v).ok())
            .filter(|v| *v > 0)
            .ok_or(INVALID)?;
        let pid = target["pid"]
            .as_u64()
            .and_then(|v| u32::try_from(v).ok())
            .filter(|v| *v > 0)
            .ok_or(INVALID)?;
        Ok(Self {
            hwnd,
            pid,
            selecting,
            ribbon,
            background,
        })
    }
}

struct NativeAction {
    control: Value,
    background: bool,
    text: Option<String>,
}

struct Transfer {
    source: String,
    // None means the user named only the destination application.
    field: Option<&'static str>,
}

pub struct Task {
    phase: Phase,
    autonomous: bool,
    review_enabled: bool,
    pending_review: Option<Value>,
    goal: String,
    app: String,
    nodes: Vec<Value>,
    history: Vec<String>,
    count: usize,
    last_controls: Option<Vec<Value>>,
    switched: bool,
    without_change: usize,
    search_flow: Option<SearchFlow>,
    acted: bool,
    waits: u8,
    refreshes: u8,
    // A single transfer value, never part of the command or an approval.
    note: Option<String>,
    transfer: Option<Transfer>,
    visited_tabs: Vec<(String, String)>,
    pending: Value,
    last: String,
    visual: bool,
    points: HashSet<(String, u64, u64)>,
    model_used: bool,
    route: Vec<Destination>,
    cursor: usize,
    reconsidering: bool,
    ribbons: Vec<Ribbon>,
    native_seen: bool,
    action_target: Option<Value>,
    native_action: Option<NativeAction>,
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
            "passphrase",
            "verificationcode",
            "recoverycode",
            "recoverykey",
            "seedphrase",
            "恢复码",
            "授权码",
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
            "合并",
            "推送",
            "绑定",
            "解绑",
            "注册",
            "登出",
            "重置",
            "归档",
            "签署",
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
            "logout",
            "signup",
            "register",
            "revoke",
            "merge",
            "commit",
            "push",
            "fork",
            "archive",
            "subscribe",
            "connect",
            "create",
            "deactivate",
            "redeem",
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

// Bind the spoken app prefix to the already selected browser. It does not
// select a window or grant access, and an unrelated app cannot use this path.
fn browser_matches(app: &str, prefix: &str) -> bool {
    let aliases: &[&str] = match app.to_ascii_lowercase().as_str() {
        "chrome.exe" => &[
            "Chrome",
            "Chrome 浏览器",
            "Chrome浏览器",
            "Google Chrome",
            "谷歌浏览器",
            "谷歌 Chrome",
        ],
        "msedge.exe" => &[
            "Edge",
            "Edge 浏览器",
            "Edge浏览器",
            "Microsoft Edge",
            "微软 Edge",
            "微软浏览器",
        ],
        "firefox.exe" => &["Firefox", "火狐浏览器"],
        "brave.exe" => &["Brave"],
        "opera.exe" => &["Opera"],
        "vivaldi.exe" => &["Vivaldi"],
        _ => return false,
    };
    prefix.is_empty()
        || prefix == "浏览器"
        || prefix.eq_ignore_ascii_case(app)
        || aliases.iter().any(|name| prefix.eq_ignore_ascii_case(name))
}

// Destination names only, never an arbitrary button or a substring match.
// In particular "Sign in with GitHub" is not the "GitHub" destination.
fn page_destination(name: &str) -> bool {
    let lower = name.to_ascii_lowercase();
    navigation_intent(&lower).is_some()
        || matches!(
            lower.as_str(),
            "github"
                | "explore"
                | "topics"
                | "trending"
                | "docs"
                | "documentation"
                | "issues"
                | "pull requests"
                | "repositories"
                | "overview"
                | "discussions"
                | "wiki"
                | "releases"
                | "help"
                | "about"
                | "news"
                | "blog"
                | "back to list"
                | "back to home"
                | "back to overview"
                | "探索"
                | "主题"
                | "趋势"
                | "文档"
                | "概览"
                | "仓库"
                | "讨论"
                | "帮助"
                | "关于"
                | "返回列表"
                | "返回首页"
                | "返回目录"
                | "返回概览"
        )
}

fn ordinary_destination(name: &str) -> bool {
    page_destination(name)
        || matches!(
            name.to_ascii_lowercase().as_str(),
            "详情"
                | "项目详情"
                | "查看详情"
                | "返回结果"
                | "更多信息"
                | "阅读更多"
                | "details"
                | "view details"
                | "show details"
                | "back to results"
                | "read more"
        )
}

fn search_field(node: &Value) -> bool {
    node["role"] == "Edit"
        && node["name"].as_str().is_some_and(|name| {
            matches!(
                name.trim().to_ascii_lowercase().as_str(),
                "搜索"
                    | "搜索框"
                    | "站内搜索"
                    | "搜索内容"
                    | "搜索仓库"
                    | "search"
                    | "search box"
                    | "search field"
                    | "search github"
                    | "search repositories"
            )
        })
}

// Resolve the user's field and the observed names through the same narrow
// vocabulary. A generic name, number or ID is not a project name or code.
fn transfer_field(name: &str) -> Option<&'static str> {
    let key = normalized(name);
    let label = ["输入框", "编辑框", "文本框", "字段", "框"]
        .iter()
        .find_map(|suffix| key.strip_suffix(suffix))
        .unwrap_or(&key);
    match label {
        "项目名" | "项目名称" | "projectname" => Some("projectname"),
        "项目编号" | "projectcode" => Some("projectcode"),
        "projecttitle" => Some("projecttitle"),
        "名称" | "name" => Some("name"),
        "标题" | "title" => Some("title"),
        "正文" | "body" => Some("body"),
        "草稿" | "draft" => Some("draft"),
        "备注" | "notes" => Some("notes"),
        "文本" | "text" => Some("text"),
        _ => None,
    }
}

// Punctuation-insensitive matching can veto a duplicate, but cannot grant
// a write by joining separate words such as “项目/名称”.
fn exact_transfer_field(name: &str) -> Option<&'static str> {
    let name = name.trim().trim_end_matches([':', '：']);
    if !name.chars().all(|c| c.is_alphanumeric() || c == ' ') {
        return None;
    }
    transfer_field(name)
}

// A model-selected note is data. The user's own goal must associate the
// write with this destination, independently of the model's switch request.
fn requested_transfer(goal: &str, destination: &str, source: &str) -> Option<Transfer> {
    let goal = goal.to_ascii_lowercase();
    if contains(
        &goal,
        &["不", "别", "勿", "禁止", "取消", "或者", "？", "?"],
    ) {
        return None;
    }
    let (before, after) = goal.rsplit_once(&destination.to_ascii_lowercase())?;
    let after = after.trim().trim_end_matches('。').trim();
    let after = after
        .strip_prefix(['中', '里', '内'])
        .unwrap_or(after)
        .trim_start();
    let field = if [
        "填进",
        "填入",
        "填到",
        "写到",
        "写入",
        "复制到",
        "粘贴到",
        "输入到",
        "录入到",
    ]
    .iter()
    .any(|verb| before.trim_end().ends_with(verb))
    {
        if after.is_empty() {
            None
        } else {
            // An unrecognized or compound destination must not silently
            // fall back to whichever editor the planner focused.
            Some(exact_transfer_field(
                after.strip_prefix('的').unwrap_or(after),
            )?)
        }
    } else {
        // “切到记事本输入项目名” names the data, not a field. Do not grant
        // this path if the object includes another location or instruction.
        let object = ["填写", "输入", "写下", "写入", "填入", "粘贴", "录入"]
            .iter()
            .find_map(|verb| after.strip_prefix(verb))?
            .trim();
        if object.is_empty() {
            None
        } else {
            let field = exact_transfer_field(object)?;
            (object.ends_with('框') || object.ends_with("字段")).then_some(field)
        }
    };
    Some(Transfer {
        source: source.to_owned(),
        field,
    })
}

impl Transfer {
    fn matches(&self, app: &str, nodes: &[Value], index: usize) -> bool {
        !self.source.eq_ignore_ascii_case(app)
            && nodes[index]["name"]
                .as_str()
                .and_then(exact_transfer_field)
                .is_some()
            && unique(nodes, |n| {
                n["role"] == "Edit"
                    && self.field.is_none_or(|field| {
                        n["name"].as_str().and_then(transfer_field) == Some(field)
                    })
            }) == Some(index)
    }
}

fn chromium(app: &str) -> bool {
    app.eq_ignore_ascii_case("chrome.exe") || app.eq_ignore_ascii_case("msedge.exe")
}

fn browser_step(goal: &str) -> &str {
    let goal = goal.strip_suffix('。').unwrap_or(goal);
    let goal = current_sequence(goal).unwrap_or(goal);
    let goal = goal.strip_prefix('请').unwrap_or(goal).trim_start();
    let goal = goal.strip_prefix("帮我").unwrap_or(goal).trim_start();
    if let Some((lead, body)) = goal.split_once(['：', ':']) {
        if let Some(scope) = lead
            .strip_prefix("完成")
            .or_else(|| lead.strip_prefix("执行"))
        {
            if let Some(noun) = scope
                .strip_prefix("一个")
                .or_else(|| scope.strip_prefix("以下"))
                .or_else(|| scope.strip_prefix("这个"))
            {
                if matches!(noun, "步骤" | "操作" | "任务") {
                    return body.trim();
                }
            }
        }
    }
    goal.trim()
}

// A native write must be the literal content of one explicit instruction.
// Compound goals can never take this unprompted path.
fn native_search_text(goal: &str) -> Option<&str> {
    let goal = browser_step(goal);
    let goal = if let Some(rest) = goal.strip_prefix("在搜索框") {
        rest.strip_prefix(['中', '里', '内'])
            .unwrap_or(rest)
            .trim_start()
    } else {
        goal
    };
    literal(
        goal.strip_prefix("搜索")
            .or_else(|| goal.strip_prefix("输入"))?,
    )
}

fn quote_pair(input: &str) -> Option<(char, char)> {
    [
        ('「', '」'),
        ('“', '”'),
        ('‘', '’'),
        ('『', '』'),
        ('"', '"'),
        ('\'', '\''),
    ]
    .into_iter()
    .find(|(open, _)| input.starts_with(*open))
}

struct ScopedQuery<'a> {
    text: &'a str,
    follow_up: &'a str,
}

// Keep punctuation and whitespace inside quotes. Only a separate instruction
// may follow a delimiter, so a comma cannot silently truncate a query.
fn scoped_query(input: &str) -> Option<ScopedQuery<'_>> {
    let input = input.trim();
    let (text, rest) = if let Some((open, close)) = quote_pair(input) {
        let (text, rest) = input.strip_prefix(open)?.split_once(close)?;
        if text.contains(open) {
            return None;
        }
        (text, rest.trim_start())
    } else {
        let (text, rest) =
            input.split_at(input.find(['，', ',', '；', ';']).unwrap_or(input.len()));
        let text = text.trim_end();
        if !text
            .chars()
            .all(|c| c.is_alphanumeric() || matches!(c, ' ' | '-' | '_' | '.'))
            || contains(
                text,
                &[
                    "然后", "之后", "接着", "或", "并", "再", "如果", "点击", "单击", "提交",
                    "发送", "回车", "切换", "按下", "打开",
                ],
            )
            || contains(&text.to_ascii_lowercase(), &[" then ", " or ", " and "])
        {
            return None;
        }
        (text, rest)
    };
    if !rest.is_empty() {
        let next = rest.strip_prefix(['，', ',', '；', ';'])?.trim_start();
        if ![
            "然后", "再", "接着", "最后", "查看", "点击", "单击", "切到", "切换", "回到",
        ]
        .iter()
        .any(|prefix| next.starts_with(prefix))
        {
            return None;
        }
    }
    (!text.trim().is_empty() && plain(text, 64)).then_some(ScopedQuery {
        text,
        follow_up: rest,
    })
}

// Only the first, explicitly scoped search can supply a value in a planned
// workflow. In normal mode the one-shot write also needs a separate review.
fn scoped_search<'a>(goal: &'a str, app: &str) -> Option<ScopedQuery<'a>> {
    let command = browser_step(goal);
    if contains(
        command,
        &[
            "不要", "取消", "禁止", "别", "不能", "不许", "或者", "？", "?",
        ],
    ) {
        return None;
    }
    let (scope, query) = command.strip_prefix(['在', '用'])?.split_once("搜索")?;
    // “搜索框” is a field, never the verb 搜索 followed by the value “框”.
    let (scope, query) = if let Some(rest) = query.strip_prefix('框') {
        let scope = scope.trim_end().trim_end_matches(['的', '在']).trim_end();
        let rest = rest
            .trim_start()
            .trim_start_matches(['中', '里', '内'])
            .trim_start();
        let query = rest
            .strip_prefix("输入")
            .or_else(|| rest.strip_prefix("搜索"))
            .or_else(|| rest.strip_prefix("填写"))?;
        (scope, query)
    } else {
        (scope, query)
    };
    let scope = scope.trim().trim_end_matches(['中', '里', '内']).trim();
    if scope.is_empty() || !browser_matches(app, scope) {
        return None;
    }
    scoped_query(query)
}

// This never creates a local plan. For a model-led instruction, match the
// complete command and every acknowledged click before accepting the next.
fn model_destination<'a>(goal: &'a str, app: &str, history: &[String]) -> Option<&'a str> {
    if !chromium(app) {
        return None;
    }
    let body = browser_step(goal);
    let body = body
        .strip_prefix("按照要求")
        .or_else(|| body.strip_prefix("按要求"))
        .unwrap_or(body)
        .trim_start();
    let body = ["逐步", "逐个", "依次", "按顺序", "一步步"]
        .iter()
        .find_map(|word| body.strip_prefix(word))
        .unwrap_or(body)
        .trim_start();
    let mut wanted = None;
    for (i, item) in click_label(body)?.split('、').enumerate() {
        let name = click_name(item)?;
        if i >= MAX_ROUTE_TARGETS || !page_destination(name) {
            return None;
        }
        if let Some(done) = history.get(i) {
            if !done.eq_ignore_ascii_case(&format!("{app} 点击 {name}")) {
                return None;
            }
        } else if i == history.len() {
            wanted = Some(name);
        }
    }
    wanted
}

fn search_query(goal: &str) -> Option<&str> {
    let goal = goal.strip_suffix('。').unwrap_or(goal);
    let goal = goal.strip_prefix('请').unwrap_or(goal).trim_start();
    let goal = goal.strip_prefix("帮我").unwrap_or(goal).trim_start();
    let verb = goal.strip_prefix("在搜索框").map(|rest| {
        rest.strip_prefix(['中', '里', '内'])
            .unwrap_or(rest)
            .trim_start()
    });
    let text = verb
        .unwrap_or(goal)
        .strip_prefix("搜索")
        .or_else(|| verb?.strip_prefix("输入"))?
        .trim();
    // In 搜索「天气」后发送 only the quoted text belongs in the search field.
    // The send action is still evaluated independently as a sensitive click.
    if text.starts_with(['「', '“']) {
        for suffix in ["然后发送", "后发送", "再发送"] {
            if let Some(query) = text.strip_suffix(suffix).and_then(literal) {
                return Some(query);
            }
        }
    }
    Some(literal(text).unwrap_or(text))
}

fn click_name(s: &str) -> Option<&str> {
    let name = s.trim();
    literal(name).or_else(|| page_destination(name).then_some(name))
}

// Results are ordered visually, not by accessibility tree index. An ordinal
// describes a location only if it is the entire unquoted target.
struct ResultClick<'a> {
    scope: &'a str,
    literal: Option<&'a str>,
}

fn ordinal_click(goal: &str) -> Option<ResultClick<'_>> {
    let command = browser_step(goal);
    let (prefix, label) = command
        .split_once("点击")
        .or_else(|| command.split_once("单击"))?;
    let scope = prefix
        .strip_prefix(['在', '用'])
        .unwrap_or(prefix)
        .trim()
        .trim_end_matches(['中', '里', '内'])
        .trim_end();
    if !browser_matches("chrome.exe", scope) && !browser_matches("msedge.exe", scope) {
        return None;
    }
    let label = label.trim();
    let literal = match quote_pair(label) {
        Some((open, close)) => Some(label.strip_prefix(open)?.strip_suffix(close)?),
        None => None,
    };
    let description = literal.unwrap_or(label);
    let (before, ordinal) = description.split_once('第')?;
    let rest = ordinal
        .strip_prefix("10")
        .or_else(|| ordinal.strip_prefix(|c: char| "123456789一二三四五六七八九十".contains(c)))?;
    let suffix = rest.strip_prefix(['个', '条', '项'])?;
    if before.is_empty() {
        if !matches!(suffix, "搜索结果" | "搜索结果的链接" | "链接") {
            return None;
        }
    } else {
        let location = before.strip_prefix("搜索结果")?;
        let location = location.strip_suffix('的').unwrap_or(location);
        if !matches!(location, "" | "里" | "内" | "中")
            || !matches!(suffix, "" | "链接" | "普通链接")
        {
            return None;
        }
    }
    Some(ResultClick { scope, literal })
}

fn click_command<'a>(s: &'a str, app: &str) -> Option<&'a str> {
    if let Some(name) = click_label(s) {
        return click_name(name);
    }
    let named = s.strip_prefix('在')?.trim_start();
    let (prefix, name) = named
        .split_once("点击")
        .or_else(|| named.split_once("单击"))?;
    let prefix = prefix.trim_end();
    let prefix = prefix
        .strip_suffix(['中', '里', '内'])
        .unwrap_or(prefix)
        .trim_end();
    if prefix.is_empty() || !browser_matches(app, prefix) {
        return None;
    }
    let name = click_name(name)?;
    page_destination(name).then_some(name)
}

// Match an entire single move, not directions embedded in search terms
// or longer plans. The same signed increments drive shortcuts and vetoes.
fn page_scroll(command: &str) -> Option<(&str, i32)> {
    let command = command.trim_end_matches(['。', '.', '!', '！']);
    if matches!(command, "上滚" | "下滚") {
        return Some(("", if command == "上滚" { 1 } else { -1 }));
    }
    let (prefix, motion, direction) = [("往下", -1), ("向下", -1), ("往上", 1), ("向上", 1)]
        .iter()
        .find_map(|(word, sign)| {
            let (prefix, motion) = command.split_once(word)?;
            Some((prefix, motion, *sign))
        })?;
    let amount = ["滚动", "滚", "翻", "滑动"]
        .iter()
        .find_map(|verb| motion.strip_prefix(verb))?;
    let lines = match amount {
        "" | "一下" => direction,
        "一屏" | "一页" | "一个屏幕" => 3 * direction,
        _ => return None,
    };
    let subject = prefix
        .strip_prefix(['在', '用', '把', '将'])
        .unwrap_or(prefix)
        .trim();
    if matches!(subject, "" | "这页" | "这一页") {
        return Some(("", lines));
    }
    let subject = subject
        .trim_end_matches(['中', '里', '内', '上'])
        .trim_end();
    let scope = if let Some(page) = subject
        .strip_suffix("网页")
        .or_else(|| subject.strip_suffix("页面"))
    {
        let name = ["当前", "这个", "本"]
            .iter()
            .find_map(|p| page.strip_suffix(p))
            .unwrap_or(page)
            .trim_end();
        name.strip_suffix('的').unwrap_or(name).trim_end()
    } else {
        subject
    };
    (browser_matches("chrome.exe", scope) || browser_matches("msedge.exe", scope))
        .then_some((scope, lines))
}

// This only narrows the next model proposal. It never authorizes a website,
// chooses a link by tree index, or skips the ordinary review policy.
struct SearchFlow {
    submit: SearchSubmit,
    lines: i32,
    stage: SearchStage,
}

#[derive(Clone, Copy, PartialEq)]
enum SearchSubmit {
    Automatic,
    Search,
    Button,
}

#[derive(Clone, Copy, PartialEq)]
enum SearchStage {
    Entry,
    Submit,
    Result,
    Scroll,
    Finished,
}

impl SearchFlow {
    fn acted(&mut self, action: &Value) -> Result<(), &'static str> {
        self.stage = match (self.stage, action["kind"].as_str()) {
            (SearchStage::Entry, Some("click")) => SearchStage::Entry,
            (SearchStage::Entry, Some("type")) if self.submit != SearchSubmit::Automatic => {
                SearchStage::Submit
            }
            (SearchStage::Entry, Some("type")) | (SearchStage::Submit, Some("click")) => {
                SearchStage::Result
            }
            (SearchStage::Result, Some("click")) => SearchStage::Scroll,
            (SearchStage::Scroll, Some("scroll")) => SearchStage::Finished,
            _ => return Err(UNSAFE),
        };
        Ok(())
    }
}

fn search_flow(query: ScopedQuery<'_>) -> Option<SearchFlow> {
    let tail = query.follow_up.strip_prefix(['，', ',', '；', ';'])?;
    let mut steps = tail.split(['，', ',', '；', ';']).map(|step| {
        let step = step.trim();
        ["然后", "再", "接着", "最后"]
            .iter()
            .find_map(|word| step.strip_prefix(word))
            .unwrap_or(step)
            .trim_start()
    });
    let first = steps.next()?;
    let submit = match click_label(first)? {
        "搜索按钮" => SearchSubmit::Button,
        label if label == "搜索" || label.eq_ignore_ascii_case("search") => SearchSubmit::Search,
        _ => SearchSubmit::Automatic,
    };
    let result = if submit == SearchSubmit::Automatic {
        first
    } else {
        steps.next()?
    };
    click_label(result)?;
    let link = ordinal_click(result)?;
    let (scope, lines) = page_scroll(steps.next()?)?;
    if !scope.is_empty()
        || !link.scope.is_empty()
        || link.literal.is_some()
        || steps.next().is_some()
    {
        return None;
    }
    Some(SearchFlow {
        submit,
        lines,
        stage: SearchStage::Entry,
    })
}

fn parse_shortcut<'a>(s: &'a str, app: &str) -> Option<Shortcut<'a>> {
    if let Some((scope, lines)) = page_scroll(s) {
        return (scope.is_empty() || browser_matches(app, scope))
            .then_some(Shortcut::Scroll(lines));
    }
    match s {
        "下一页" | "上一页" | "返回" | "前进" | "刷新" => Some(Shortcut::Click(s)),
        _ => {
            if let Some(name) = click_command(s, app) {
                return Some(Shortcut::Click(name));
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
    // None binds all steps to the user's current window. Never synthesize
    // an application switch from a ribbon label.
    app: Option<String>,
    label: String,
    choice: Choice,
}

#[derive(PartialEq)]
enum Choice {
    Literal,
    Button,
    Tab,
}

impl Destination {
    fn requested_tab(&self) -> Option<&str> {
        self.label
            .strip_prefix("表示")?
            .strip_suffix("的选项卡")
            .filter(|name| ribbon_tab(name))
    }
}

// Office ribbon navigation excludes File, add-ins and contextual actions.
// Exact UIA names are intentional. A partial title is never a tab alias.
fn ribbon_tab(name: &str) -> bool {
    matches!(
        name,
        "开始"
            | "插入"
            | "绘图"
            | "设计"
            | "布局"
            | "页面布局"
            | "引用"
            | "邮件"
            | "审阅"
            | "视图"
            | "公式"
            | "数据"
    )
}

fn office_app(app: &str) -> bool {
    ["WINWORD.EXE", "EXCEL.EXE", "POWERPNT.EXE"]
        .iter()
        .any(|file| file.eq_ignore_ascii_case(app))
}

fn click_label(s: &str) -> Option<&str> {
    s.strip_prefix("点击")
        .or_else(|| s.strip_prefix("单击"))
        .map(str::trim)
}

// A request to return to a named tab permits just that return. A mention
// in general prose, a negation or the model's own history grants nothing.
fn requested_returns(goal: &str, tab: &str) -> usize {
    goal.split(['，', ',', '；', ';', '。'])
        .filter(|part| {
            let clause = part.trim();
            let s = clause
                .strip_prefix("然后")
                .or_else(|| clause.strip_prefix("最后"))
                .unwrap_or(clause)
                .trim_start();
            ["切回", "返回", "回到", "再次点击", "再次选择", "重新选择"]
                .iter()
                .filter_map(|p| s.strip_prefix(p))
                .any(|body| {
                    let body = body.trim();
                    literal(body.strip_suffix("选项卡").unwrap_or(body)) == Some(tab)
                })
        })
        .count()
}

fn current_sequence(goal: &str) -> Option<&str> {
    let s = goal.strip_prefix('在').unwrap_or(goal);
    let body = ["当前窗口", "本窗口", "这个窗口"]
        .iter()
        .find_map(|p| s.strip_prefix(p))?;
    let body = body
        .strip_prefix(['中', '内', '里'])
        .unwrap_or(body)
        .trim_start();
    let body = body.strip_prefix(['，', ',']).unwrap_or(body).trim_start();
    Some(
        body.strip_prefix("依次")
            .or_else(|| body.strip_prefix("按顺序"))
            .unwrap_or(body)
            .trim_start(),
    )
}

fn tab_sequence(goal: &str) -> Option<Vec<Destination>> {
    let names = click_label(goal)?.strip_suffix("选项卡")?;
    let mut route = Vec::new();
    for part in names.split('、') {
        let name = literal(part)?;
        if route.len() >= MAX_ROUTE_TARGETS {
            return None;
        }
        route.push(Destination {
            app: None,
            label: format!("表示{name}的选项卡"),
            choice: Choice::Tab,
        });
    }
    (route.len() >= 2).then_some(route)
}

// Parse only a complete user-authored list. Never infer future controls from
// a previous tree. The host resolves and checks consent for each destination.
fn navigation(goal: &str) -> Option<Vec<Destination>> {
    let goal = goal.strip_suffix('。').unwrap_or(goal);
    let goal = goal.strip_prefix('请').unwrap_or(goal).trim_start();
    let goal = goal.strip_prefix("帮我").unwrap_or(goal).trim_start();
    let goal = goal.strip_prefix('先').unwrap_or(goal);
    let current = current_sequence(goal);
    if let Some(sequence) = current.and_then(tab_sequence) {
        return Some(sequence);
    }
    let goal = current.unwrap_or(goal);
    let mut route: Vec<Destination> = Vec::new();
    for part in goal.split(['，', ',', '；', ';']) {
        if route.len() >= MAX_ROUTE_TARGETS {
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
        let (app, label) = if let Some(label) = click_label(clause) {
            let app = if current.is_some() {
                None
            } else {
                route.last()?.app.clone()
            };
            (app, label)
        } else {
            if current.is_some() {
                return None;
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
                        "然后", "或者", "切换", "点击", "单击", "如果", "输入", "不要", "打开",
                        "当前", "窗口",
                    ],
                )
            {
                return None;
            }
            (Some(app.to_string()), label.trim())
        };
        let choice = if label.starts_with("表示") && label.ends_with("的按钮") {
            Choice::Button
        } else if label.starts_with("表示") && label.ends_with("的选项卡") {
            Choice::Tab
        } else {
            Choice::Literal
        };
        if app.is_none()
            && choice == Choice::Literal
            && navigation_intent(&normalized(label)).is_none()
        {
            return None;
        }
        route.push(Destination {
            app,
            label: click_name(label)?.to_string(),
            choice,
        });
    }
    (route.len() >= 2).then_some(route)
}

fn unique(nodes: &[Value], matches: impl Fn(&Value) -> bool) -> Option<usize> {
    let mut candidates = nodes.iter().enumerate().filter(|(_, n)| matches(n));
    let (index, _) = candidates.next()?;
    candidates.next().is_none().then_some(index)
}

fn shortcuts<'a>(goal: &'a str, app: &str) -> Option<Vec<Shortcut<'a>>> {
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
        steps.push(parse_shortcut(s, app)?);
    }
    Some(steps)
}

fn click_matches<'a>(app: &str, name: &'a str) -> impl Fn(&Value) -> bool + 'a {
    let fold = browser_matches(app, "") && page_destination(name);
    move |node| {
        node["name"] == name
            || (fold
                && node["name"]
                    .as_str()
                    .is_some_and(|v| v.trim().eq_ignore_ascii_case(name)))
    }
}

fn shortcut(goal: &str, app: &str, index: usize, nodes: &[Value]) -> Option<Value> {
    let steps = shortcuts(goal, app)?;
    if index == steps.len() {
        return Some(
            json!({"action":"done","message":format!("已投递 {} 步操作，请核对窗口中的结果。",steps.len())}),
        );
    }
    let named = |name: &str| unique(nodes, |n| n["name"] == name);
    Some(match *steps.get(index)? {
        Shortcut::Click(name) => {
            let i = unique(nodes, click_matches(app, name))?;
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
            autonomous: false,
            review_enabled: false,
            pending_review: None,
            goal: String::new(),
            app: String::new(),
            nodes: vec![],
            history: vec![],
            count: 0,
            last_controls: None,
            switched: false,
            without_change: 0,
            search_flow: None,
            acted: false,
            waits: 0,
            refreshes: 0,
            note: None,
            transfer: None,
            visited_tabs: vec![],
            pending: Value::Null,
            last: String::new(),
            visual: false,
            points: HashSet::new(),
            model_used: false,
            route: vec![],
            cursor: 0,
            reconsidering: false,
            ribbons: Vec::new(),
            native_seen: false,
            action_target: None,
            native_action: None,
        }
    }
    pub fn autonomous() -> Self {
        Self {
            autonomous: true,
            ..Self::new()
        }
    }
    fn ordinary_text(&self, text: &str) -> bool {
        let key = normalized(text);
        let lower = text.to_ascii_lowercase();
        !self.protected(&key)
            && !self.risky(&key)
            && ![
                "sk-",
                "sk_",
                "ghp_",
                "github_pat_",
                "akia",
                "powershell ",
                "pwsh ",
                "cmd ",
                "bash ",
                "sh ",
            ]
            .iter()
            .any(|prefix| lower.starts_with(prefix))
            && text.starts_with(char::is_alphabetic)
            && text.chars().count() <= 48
            && text.chars().filter(|c| c.is_ascii_digit()).count() < 6
            && text.chars().all(|c| {
                c.is_ascii_alphanumeric() || matches!(c, ' ' | '-' | '_' | '\u{4e00}'..='\u{9fff}')
            })
    }

    fn protected(&self, label: &str) -> bool {
        Self::protected_for(label, self.autonomous)
    }

    fn protected_for(label: &str, autonomous: bool) -> bool {
        sensitive(label)
            || (autonomous
                && contains(
                    label,
                    &[
                        "pincode",
                        "securitypin",
                        "otp",
                        "onetimecode",
                        "passkey",
                        "dynamiccode",
                        "动态码",
                        "动态口令",
                        "银行卡号",
                        "身份证号",
                    ],
                ))
    }

    fn risky(&self, label: &str) -> bool {
        Self::risky_for(label, self.autonomous)
    }

    fn risky_for(label: &str, autonomous: bool) -> bool {
        high_risk(label)
            || (autonomous
                && contains(
                    label,
                    &[
                        "账号",
                        "账户",
                        "帐户",
                        "帐号",
                        "权限",
                        "许可",
                        "开通",
                        "启用",
                        "禁用",
                        "执行",
                        "卸载",
                        "清除",
                        "覆盖",
                        "替换",
                        "同步",
                        "结算",
                        "充值",
                        "续费",
                        "订购",
                        "手机号",
                        "电话号码",
                        "邮箱",
                        "银行卡",
                        "email",
                        "phonenumber",
                        "接受",
                        "回复",
                        "评论",
                        "发帖",
                        "添加",
                        "创建",
                        "account",
                        "permission",
                        "consent",
                        "enable",
                        "disable",
                        "access",
                        "pay",
                        "order",
                        "billing",
                        "charge",
                        "run",
                        "apply",
                        "clear",
                        "replace",
                        "overwrite",
                        "reply",
                        "comment",
                        "sync",
                        "uninstall",
                        "agree",
                    ],
                ))
    }
    // Review uses the stricter vocabulary for both planning modes. This is
    // independent of the existing hard vetoes and confirmation prompts.
    fn private_value(text: &str) -> bool {
        let lower = text.to_ascii_lowercase();
        Self::protected_for(&normalized(text), true)
            || text.chars().filter(|c| c.is_numeric()).count() >= 6
            || contains(&lower, &["@", "sk-", "sk_", "ghp_", "github_pat_", "akia"])
    }

    fn review(&self, kind: &str, name: &str, low: bool, high: bool) -> Option<Value> {
        if !self.review_enabled {
            return None;
        }
        let key = normalized(name);
        let private = Self::private_value(name);
        let label = if private
            || key.is_empty()
            || name.encode_utf16().count() > 48
            || name.contains(['「', '」', '“', '”'])
        {
            match kind {
                "point" => "标记位置",
                "type" => "输入框",
                "scroll" => "滚动区域",
                _ => "目标控件",
            }
        } else {
            name
        };
        let risk = if private || high || Self::risky_for(&key, true) {
            "high"
        } else if low && (label == name || kind == "scroll") {
            "low"
        } else {
            "unknown"
        };
        Some(json!({"kind":kind,"label":label,"risk":risk}))
    }

    // Mirror observation.mjs stateRequest. A state verb takes precedence
    // over a generic navigation label, even if the requested flag is missing.
    fn requested_state(&self, target: &Value) -> Option<bool> {
        let command = self.goal.strip_suffix('。').unwrap_or(&self.goal);
        let command = command
            .strip_prefix('请')
            .or_else(|| command.strip_prefix("帮我"))
            .unwrap_or(command);
        let command = command.strip_prefix("在当前窗口").map_or(command, |s| {
            s.trim_start_matches(|c: char| c.is_whitespace() || matches!(c, '，' | ','))
        });
        let (name, flag, value) = [
            ("开启", "checked", true),
            ("启用", "checked", true),
            ("打开", "checked", true),
            ("勾选", "checked", true),
            ("关闭", "checked", false),
            ("禁用", "checked", false),
            ("取消勾选", "checked", false),
            ("展开", "expanded", true),
            ("收起", "expanded", false),
            ("选中", "selected", true),
        ]
        .into_iter()
        .find_map(|(verb, flag, value)| {
            command
                .strip_prefix(verb)
                .map(|rest| (rest.trim_start(), flag, value))
        })?;
        let wanted = if name.starts_with(['「', '“']) {
            literal(name)
        } else {
            (name.starts_with(char::is_alphanumeric)
                && plain(name, 64)
                && name
                    .chars()
                    .all(|c| c.is_alphanumeric() || matches!(c, ' ' | '_' | '-')))
            .then_some(name)
        };
        Some(wanted.is_some_and(|name| {
            target["name"] == name
                && target[flag].as_bool() == Some(!value)
                && unique(&self.nodes, |n| n["name"] == name).is_some()
        }))
    }

    // The host parses a single explicit gesture and verifies its real UIA
    // endpoints. This query returns no action, coordinates or authorization.
    fn gesture_review(&mut self, req: &Value) -> Reply {
        if !self.review_enabled
            || !self.app.is_empty()
            || self.count != 0
            || !self.route.is_empty()
            || !self.nodes.is_empty()
            || req.as_object().is_none_or(|o| o.len() != 3)
        {
            return Err(UNSAFE);
        }
        let count = match req["kind"].as_str() {
            Some("key") => 0,
            Some("drag") => 2,
            Some("rightClick" | "doubleClick" | "hold") => 1,
            _ => return Err(INVALID),
        };
        let names = req["names"]
            .as_array()
            .filter(|a| a.len() == count)
            .ok_or(INVALID)?;
        let mut seen = HashSet::new();
        let mut high = false;
        let mut unknown = false;
        for value in names {
            let name = small(value, 24)?;
            let key = normalized(name);
            high |= Self::private_value(name)
                || Self::risky_for(&key, true)
                || contains(
                    &key,
                    &[
                        "回收站",
                        "垃圾桶",
                        "放入废纸篓",
                        "关机",
                        "重启",
                        "recyclebin",
                        "trash",
                        "shutdown",
                        "restart",
                    ],
                )
                || name
                    .trim_end_matches([' ', '.'])
                    .rsplit_once('.')
                    .is_some_and(|(_, ext)| {
                        matches!(
                            ext.to_ascii_lowercase().as_str(),
                            "exe"
                                | "com"
                                | "bat"
                                | "cmd"
                                | "ps1"
                                | "psm1"
                                | "psd1"
                                | "vbs"
                                | "vbe"
                                | "js"
                                | "jse"
                                | "mjs"
                                | "cjs"
                                | "wsf"
                                | "wsh"
                                | "hta"
                                | "py"
                                | "pyw"
                                | "jar"
                                | "sh"
                                | "lnk"
                                | "url"
                                | "msi"
                                | "msp"
                                | "msix"
                                | "appx"
                                | "reg"
                                | "scr"
                                | "cpl"
                                | "msc"
                                | "application"
                                | "dll"
                                | "docm"
                                | "xlsm"
                                | "pptm"
                        )
                    });
            unknown |= !seen.insert(key)
                || !name.starts_with(char::is_alphanumeric)
                || name.trim() != name
                || !name
                    .chars()
                    .all(|c| c.is_alphanumeric() || matches!(c, ' ' | '_' | '.' | '+' | '-'));
        }
        let risk = if high {
            "high"
        } else if unknown {
            "unknown"
        } else {
            "low"
        };
        self.phase = Phase::Done;
        Ok(json!({"kind":"gestureReview","risk":risk}))
    }

    // The Windows CUA host may activate an application while binding it
    // after consent, before it returns the first accessibility tree.
    pub fn opening_ribbon(&self) -> bool {
        self.phase == Phase::Observe
            && !self.reconsidering
            && self.cursor > 0
            && self.route.get(self.cursor).is_some_and(|dest| {
                dest.choice == Choice::Tab
                    && dest.app.as_ref().is_some_and(|app| {
                        office_app(app)
                            && !self.route[..self.cursor].iter().any(|previous| {
                                previous
                                    .app
                                    .as_ref()
                                    .is_some_and(|name| name.eq_ignore_ascii_case(app))
                            })
                    })
            })
    }
    pub fn ordered_click(&self) -> bool {
        self.phase == Phase::Executing && self.route.get(self.cursor).is_some()
    }
    pub fn selecting_tab(&self) -> bool {
        self.ordered_click() && self.route[self.cursor].choice == Choice::Tab
    }
    fn expects_ribbon(&self, app: &str) -> bool {
        self.route
            .get(self.cursor)
            .or_else(|| self.route.last())
            .is_some_and(|step| {
                step.choice == Choice::Tab
                    && step
                        .app
                        .as_deref()
                        .unwrap_or(&self.app)
                        .eq_ignore_ascii_case(app)
            })
    }
    fn bind_native(&mut self, req: &Value) -> Result<(), &'static str> {
        self.native_seen = false;
        self.action_target = None;
        self.native_action = None;
        if req.get("nativeTarget").is_none() && req.get("nativeTabs").is_none() {
            return Ok(());
        }
        let target = &req["nativeTarget"];
        if self.visual || target["app"] != self.app {
            return Err(UNSAFE);
        }
        if req.get("nativeTabs").is_none() {
            // A generic binding is valid for this one observation only.
            // It cannot admit a read or broaden a saved ribbon grant.
            self.action_target = Some(target.clone());
            return Ok(());
        }
        let tabs = req["nativeTabs"].as_array().ok_or(INVALID)?;
        if !self.expects_ribbon(&self.app)
            || !office_app(&self.app)
            || tabs.is_empty()
            || tabs.len() > 12
        {
            return Err(UNSAFE);
        }
        let mut names = HashSet::new();
        for tab in tabs {
            let name = small(&tab["name"], 12)?;
            if !ribbon_tab(name)
                || !names.insert(name)
                || !self
                    .nodes
                    .iter()
                    .any(|n| n["id"] == tab["id"] && n["role"] == "TabItem" && n["name"] == name)
            {
                return Err(UNSAFE);
            }
        }
        if let Some(bound) = self.ribbons.iter_mut().find(|r| {
            r.target["app"]
                .as_str()
                .is_some_and(|s| s.eq_ignore_ascii_case(&self.app))
        }) {
            if bound.target != *target || (self.reconsidering && bound.tabs != req["nativeTabs"]) {
                return Err(UNSAFE);
            }
            bound.tabs = req["nativeTabs"].clone();
        } else {
            if self.cursor == self.route.len() || self.reconsidering {
                return Err(UNSAFE);
            }
            self.ribbons.push(Ribbon {
                target: target.clone(),
                tabs: req["nativeTabs"].clone(),
            });
        }
        self.native_seen = true;
        Ok(())
    }
    pub fn native_action_pending(&self) -> bool {
        self.phase == Phase::Executing && self.native_action.is_some()
    }
    fn execute(&mut self, action: Value) -> Reply {
        self.phase = Phase::Executing;
        if self.search_flow.is_some() || (self.native_seen && self.selecting_tab()) {
            self.pending = action.clone();
        }
        let mut reply = json!({"kind":"execute","action":action});
        if self.native_action_pending() {
            reply["nativeAction"] = json!(true);
        }
        Ok(reply)
    }
    pub fn authorize_native(&mut self, req: &Value) -> Result<NativePermit, &'static str> {
        let fields = req.as_object().ok_or(INVALID)?.len();
        if req["op"] == "nativeAction" {
            if self.visual
                || !self.native_action_pending()
                || self.action_target.as_ref() != Some(&req["target"])
            {
                return Err(UNSAFE);
            }
            let chosen = self.native_action.take().ok_or(UNSAFE)?;
            let control = &req["control"];
            if fields != 4 + usize::from(chosen.text.is_some())
                || req.get("text").and_then(Value::as_str) != chosen.text.as_deref()
                || (chosen.text.is_some() && control["rect"] != chosen.control["rect"])
                || control.as_object().is_none_or(|map| map.len() != 4)
                || req["id"] != chosen.control["id"]
                || ["id", "role", "name"]
                    .iter()
                    .any(|key| control[*key] != chosen.control[*key])
                || control["rect"].as_array().is_none_or(|r| {
                    r.len() != 4
                        || r.iter().any(|n| n.as_i64().is_none())
                        || r[2].as_i64().is_none_or(|n| n <= 0)
                        || r[3].as_i64().is_none_or(|n| n <= 0)
                })
            {
                return Err(UNSAFE);
            }
            return NativePermit::new(&req["target"], true, false, chosen.background);
        }
        let bound = self
            .ribbons
            .iter()
            .find(|r| r.target == req["target"] && r.tabs == req["tabs"])
            .ok_or(UNSAFE)?;
        let app = small(&bound.target["app"], 128)?;
        let selecting = match req["op"].as_str() {
            Some("nativeRead")
                if fields == 3
                    && !self.visual
                    && ((self.phase == Phase::Observe && self.expects_ribbon(app))
                        || (self.phase == Phase::Done && self.cursor == self.route.len())) =>
            {
                false
            }
            Some("nativeSelect")
                if fields == 4
                    && self.selecting_tab()
                    && self.native_seen
                    && !self.visual
                    && self.app == app =>
            {
                // Consumed before the worker starts. Even an uncertain COM
                // dispatch can never issue a second selection for this step.
                let chosen = self.pending.take();
                let name = self.route[self.cursor].requested_tab().ok_or(UNSAFE)?;
                if chosen["kind"] != "click"
                    || chosen["id"] != req["id"]
                    || !bound
                        .tabs
                        .as_array()
                        .ok_or(INVALID)?
                        .iter()
                        .any(|tab| tab["id"] == chosen["id"] && tab["name"] == name)
                {
                    return Err(UNSAFE);
                }
                true
            }
            _ => return Err(UNSAFE),
        };
        let named = self
            .route
            .get(self.cursor)
            .is_some_and(|step| step.app.is_some());
        NativePermit::new(&bound.target, selecting, true, named)
    }
    pub fn step(&mut self, req: Value) -> Reply {
        let starting = self.phase == Phase::Idle;
        let result = self.advance(req).and_then(|mut reply| {
            if self.review_enabled {
                if starting {
                    reply["review"] = json!(true);
                } else if matches!(reply["kind"].as_str(), Some("confirm" | "execute")) {
                    reply["review"] = self.pending_review.clone().ok_or(UNSAFE)?;
                }
            }
            Ok(reply)
        });
        if result.is_err() {
            self.phase = Phase::Stopped;
        }
        result
    }
    fn advance(&mut self, req: Value) -> Reply {
        match (&self.phase, req["op"].as_str()) {
            (Phase::Idle, Some("start")) => {
                self.goal = small(&req["goal"], 500)?.trim().to_owned();
                self.review_enabled = flag(&req, "review")?;
                // Planning policy is never part of the user's authority. A model-led
                // task skips shortcut selection, not destination or approval checks.
                let general = flag(&req, "general")?;
                if self.autonomous && !general {
                    return Err(INVALID);
                }
                if general {
                    self.model_used = true;
                } else if let Some(route) = navigation(&self.goal) {
                    if route.iter().any(|step| {
                        step.choice == Choice::Tab
                            && (step.requested_tab().is_none()
                                || step.app.as_deref().is_some_and(|file| !office_app(file)))
                    }) {
                        return Err("此任务只支持 Office 的普通导航选项卡。");
                    }
                    self.route = route;
                    if let Some(app) = &self.route[0].app {
                        return self.validate(&json!({"action":"switch","app":app}));
                    }
                }
                self.phase = Phase::Observe;
                let mut observation = json!({"kind":"observe"});
                if general {
                    observation["general"] = json!(true);
                }
                // This selects the observation mode only. Validation repeats
                // the match against the actual app and the proposed value.
                let search_apps: Vec<_> = ["chrome.exe", "msedge.exe"]
                    .into_iter()
                    .filter(|app| scoped_search(&self.goal, app).is_some())
                    .collect();
                if !search_apps.is_empty() {
                    self.search_flow =
                        scoped_search(&self.goal, search_apps[0]).and_then(search_flow);
                    observation["searchApps"] = json!(search_apps);
                }
                Ok(observation)
            }
            (Phase::Observe, Some("gestureReview")) => self.gesture_review(&req),
            (Phase::Observe, Some("seen")) => self.observe(&req),
            // An observation that changed during inference invalidates the
            // unsubmitted proposal. Never replace an approval or a dispatch.
            (Phase::Plan, Some("refresh")) => {
                if self.refreshes >= 2
                    || !self.route.is_empty()
                    || self.search_flow.is_some()
                    || self.note.is_some()
                    || self.native_seen
                    || req["app"] != self.app
                    || flag(&req, "visual")? != self.visual
                    || flag(&req, "fast")?
                    || req.get("nativeTabs").is_some()
                    || req.get("nativeTarget") != self.action_target.as_ref()
                {
                    return Err(UNSAFE);
                }
                self.refreshes += 1;
                self.observe(&req)
            }
            (Phase::Plan, Some("propose")) => self.propose(&req),
            (Phase::Approval, Some("approve")) if req.as_object().is_some_and(|o| o.len() == 1) => {
                let action = self.pending.take();
                self.execute(action)
            }
            // A previously granted host policy is distinct from a physical approval.
            // Neither path accepts a replacement action or a caller's risk rating.
            (Phase::Approval, Some("authorized"))
                if self.review_enabled && req.as_object().is_some_and(|o| o.len() == 2) =>
            {
                let review = self.pending_review.as_ref().ok_or(UNSAFE)?;
                match req["mode"].as_str() {
                    Some("auto") if review["risk"] == "low" => (),
                    Some("full") => (),
                    _ => return Err(UNSAFE),
                }
                let action = self.pending.take();
                self.execute(action)
            }
            (Phase::Executing, Some("acted")) | (Phase::Switching, Some("switched")) => {
                if let Some(flow) = &mut self.search_flow {
                    flow.acted(&self.pending)?;
                }
                self.pending = Value::Null;
                self.pending_review = None;
                self.action_target = None;
                self.native_action = None;
                self.count += 1;
                self.switched = self.phase == Phase::Switching;
                if self.route.is_empty() {
                    self.without_change += 1;
                }
                if self.history.len() == RECENT_STEPS {
                    self.history.remove(0);
                }
                self.history.push(self.last.clone());
                self.acted |= self.phase == Phase::Executing;
                if self.phase == Phase::Executing && !self.route.is_empty() {
                    let previous = self.route[self.cursor].app.as_deref();
                    self.reconsidering = false;
                    self.cursor += 1;
                    if let Some(app) = self
                        .route
                        .get(self.cursor)
                        .and_then(|next| next.app.as_deref())
                    {
                        if !previous.is_some_and(|s| s.eq_ignore_ascii_case(app)) {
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
        if self.search_flow.is_some()
            && (!chromium(app)
                || scoped_search(&self.goal, app).is_none()
                || (!self.app.is_empty() && !app.eq_ignore_ascii_case(&self.app)))
        {
            return Err(UNSAFE);
        }
        if let Some(dest) = self.route.get(self.cursor).or_else(|| self.route.last()) {
            match &dest.app {
                None if !self.app.is_empty() && !app.eq_ignore_ascii_case(&self.app) => {
                    return Err(UNSAFE)
                }
                Some(file)
                    if file.to_ascii_lowercase().ends_with(".exe")
                        && !app.eq_ignore_ascii_case(file) =>
                {
                    return Err(UNSAFE)
                }
                _ => {}
            }
        }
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
            for attribute in ["checked", "selected", "expanded"] {
                if let Some(value) = item.get(attribute) {
                    let state = value.as_bool().ok_or(INVALID)?;
                    record
                        .as_array_mut()
                        .unwrap()
                        .push(json!(format!("{attribute}={state}")));
                }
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
        self.bind_native(req)?;
        if !self.route.is_empty() {
            let Some(Destination { label, choice, .. }) = self.route.get(self.cursor) else {
                return self.validate(&json!({"action":"done","message":format!("已投递 {} 次点击，请核对窗口中的结果。",self.cursor)}));
            };
            // Explicitly descriptive clauses may ask the model for a single
            // visible control. Neither app order nor completion is
            // model-controlled, and a missing literal is never guessed.
            if *choice != Choice::Literal {
                if *choice == Choice::Tab && self.navigation_target().is_none() {
                    return Err("未找到唯一匹配的普通 Office 选项卡，已停止。");
                }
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
                return Ok(json!({"kind":"plan","input":input,"count":self.cursor}));
            }
            let same_name = click_matches(&self.app, label);
            let index = unique(&self.nodes, move |n| {
                same_name(n)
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
        if fast && !self.model_used && ordinal_click(&self.goal).is_none() {
            if chromium(&self.app) && self.action_target.is_some() {
                if let Some(text) = native_search_text(&self.goal) {
                    if !self.history.is_empty() {
                        return self.validate(
                            &json!({"action":"done","message":"已填写搜索词，请核对结果。"}),
                        );
                    }
                    if let Some(index) = unique(&self.nodes, search_field) {
                        if self.nodes[index]["typeable"] == true
                            && self.nodes[index]["focused"] == true
                        {
                            return self
                                .validate(&json!({"action":"type","node":index,"text":text}));
                        }
                    }
                }
            }
            if let Some(step) = shortcut(&self.goal, &self.app, self.history.len(), &self.nodes) {
                return self.validate(&step);
            }
        }
        self.model_used = true;
        // A new page can extend a task, but switching apps or polling the
        // same controls cannot replenish the budget. The host checks pixels
        // and repeated proposals, which this process never receives together.
        if !self.switched && (self.visual || self.last_controls.as_ref() != Some(&menu)) {
            self.without_change = 0;
        }
        let mut input = json!({"goal":self.goal,"app":self.app,"steps":self.history,"elements":menu,"remaining":MAX_UNCHANGED.saturating_sub(self.without_change)});
        self.last_controls = Some(menu);
        if let Some(note) = &self.note {
            input["note"] = json!(note);
        }
        let input = input.to_string();
        if input.len() > 48000 {
            return Err("窗口控件信息过长，请缩小操作范围。");
        }
        self.phase = Phase::Plan;
        Ok(json!({"kind":"plan","input":input,"count":self.count}))
    }
    fn requested_destination(&self) -> Option<&str> {
        if !browser_matches(&self.app, "") {
            return None;
        }
        let name = if let Some(step) = self.route.get(self.cursor) {
            if step.choice != Choice::Literal {
                return None;
            }
            step.label.as_str()
        } else if let Some(name) = model_destination(&self.goal, &self.app, &self.history) {
            name
        } else {
            match *shortcuts(&self.goal, &self.app)?.get(self.history.len())? {
                // A visual description can refer to a button whose accessible
                // name is different. A quoted label is always a literal target.
                Shortcut::Click(name)
                    if self.visual
                        && !self.goal.contains(['「', '“'])
                        && contains(
                            name,
                            &[
                                "右上",
                                "右下",
                                "左上",
                                "左下",
                                "左侧",
                                "右侧",
                                "旁边",
                                "那个",
                                "色的",
                                "色按钮",
                                "图标",
                                "形状",
                            ],
                        ) =>
                {
                    return None
                }
                Shortcut::Click(name) => name,
                _ => return None,
            }
        };
        Some(name)
    }

    // A semantic match is a veto check only. A model must still select the
    // correct index before we can dispatch anything.
    fn navigation_target(&self) -> Option<usize> {
        let step = self.route.get(self.cursor)?;
        if step.choice == Choice::Tab {
            let tab = step.requested_tab()?;
            if !office_app(&self.app) {
                return None;
            }
            // A cosmetically different duplicate can veto, never authorize.
            return unique(&self.nodes, |node| {
                node["role"] == "TabItem"
                    && node["name"]
                        .as_str()
                        .is_some_and(|name| normalized(name) == tab)
            })
            .filter(|&i| self.nodes[i]["name"] == tab);
        }
        if step.choice != Choice::Button {
            return None;
        }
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
                && self.navigation_target().is_some()
            {
                self.reconsidering = true;
                self.phase = Phase::Observe;
                return Ok(json!({"kind":"observe"}));
            }
            return Err("模型未确定当前导航控件，有序任务未完成。");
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
        if label.is_empty()
            || name.contains(['「', '」'])
            || self.protected(&label)
            || self.risky(&label)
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
                    if self.protected(&text) || self.risky(&text) {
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
        // The visual caption is supplied by the planner, not a trusted node.
        self.pending_review = self.review("point", "", false, false);
        self.nodes.clear();
        self.pending = json!({"kind":"point","x":x,"y":y});
        self.phase = Phase::Approval;
        Ok(json!({"kind":"confirm","prompt":prompt,"point":{"x":x,"y":y}}))
    }

    fn validate(&mut self, obj: &Value) -> Reply {
        let fields = obj.as_object().ok_or(INVALID)?.len();
        let kind = small(&obj["action"], 16)?;
        // Loading pages may need another observation. Never repeat an input
        // or grant another action while waiting. Budget is per task.
        if kind == "wait" && self.phase == Phase::Plan && fields == 1 {
            if !self.acted || self.waits >= 2 {
                self.phase = Phase::Done;
                return Ok(json!({"kind":"done","status":"uncertain"}));
            }
            self.waits += 1;
            self.action_target = None;
            self.phase = Phase::Observe;
            return Ok(json!({"kind":"wait","ms":800 * u32::from(self.waits)}));
        }
        // A planner can request a read-only check, never certify its own work.
        // Local shortcut receipts below are generated by observe(), not a model.
        if kind == "done" && self.phase == Phase::Plan {
            if fields != 3 {
                return Err(INVALID);
            }
            small(&obj["message"], 400)?;
            let status = match small(&obj["status"], 16)? {
                "completed"
                    if self.acted
                        && self
                            .search_flow
                            .as_ref()
                            .is_none_or(|flow| flow.stage == SearchStage::Finished) =>
                {
                    "verify"
                }
                "completed" | "uncertain" => "uncertain",
                "blocked" => "blocked",
                _ => return Err(INVALID),
            };
            self.phase = Phase::Done;
            return Ok(json!({"kind":"done","status":status,"count":self.count}));
        }
        if kind == "done" && fields == 2 {
            let message = small(&obj["message"], 400)?;
            self.phase = Phase::Done;
            let count = if self.route.is_empty() {
                self.count
            } else {
                self.cursor
            };
            return Ok(json!({"kind":"done","message":message,"count":count}));
        }
        if self.without_change >= MAX_UNCHANGED {
            return Err("操作没有进展，已停止。请检查目标窗口。");
        }
        if let Some((scope, lines)) = page_scroll(browser_step(&self.goal)) {
            if self.acted
                || kind != "scroll"
                || obj["lines"] != lines
                || (!scope.is_empty() && !browser_matches(&self.app, scope))
            {
                return Err("未匹配指定的窗口或滚动方向，已停止。");
            }
        }
        let query = scoped_search(&self.goal, &self.app);
        let stage = self.search_flow.as_ref().map(|flow| flow.stage);
        let explicit_search_button = self.search_flow.as_ref().is_some_and(|flow| {
            flow.stage == SearchStage::Submit && flow.submit == SearchSubmit::Button
        });
        if let Some(search) = query.as_ref().filter(|q| {
            chromium(&self.app) && (q.follow_up.is_empty() || stage == Some(SearchStage::Entry))
        }) {
            // One explicit search grants at most focusing the empty field
            // and writing the exact value. It never grants a submit click.
            let index = unique(&self.nodes, search_field).ok_or(UNSAFE)?;
            if obj["node"] != index
                || !match kind {
                    "click" => !self.acted && self.nodes[index]["focused"] != true,
                    "type" => obj["text"] == search.text,
                    _ => false,
                }
            {
                return Err("未匹配指定的搜索框或搜索词，已停止。");
            }
        }
        if let Some(flow) = &self.search_flow {
            let allowed = match flow.stage {
                SearchStage::Entry => kind == "click" || self.action_target.is_some(),
                SearchStage::Submit => {
                    let button = unique(&self.nodes, |n| {
                        n["role"] == "Button"
                            && n["name"].as_str().is_some_and(|s| {
                                let label = s.trim();
                                label == "搜索" || label.eq_ignore_ascii_case("search")
                            })
                    });
                    kind == "click"
                        && button.is_some_and(|index| {
                            obj["node"] == index
                                && (!explicit_search_button
                                    || (self.visual && self.nodes[index].get("box").is_some()))
                        })
                }
                SearchStage::Result => kind == "click" && self.visual,
                SearchStage::Scroll => kind == "scroll" && obj["lines"] == flow.lines,
                SearchStage::Finished => false,
            };
            if !allowed {
                return Err(UNSAFE);
            }
        }
        let result_click = ordinal_click(&self.goal);
        if let Some(request) = &result_click {
            if kind != "click"
                || self.acted
                || !browser_matches(&self.app, request.scope)
                || (!self.visual && request.literal.is_none())
            {
                return Err("无法核对指定的搜索结果，未点击。");
            }
        }
        if kind == "point" && fields == 4 {
            return self.point(obj);
        }
        if kind == "switch" && fields == 2 + usize::from(obj.get("note").is_some()) {
            let app = small(&obj["app"], 32)?;
            if !self.goal.to_lowercase().contains(&app.to_lowercase())
                || self.last == format!("切换 {app}")
            {
                return Err("只能切换到任务中明确指定的应用。");
            }
            self.note = match obj.get("note") {
                Some(value) => {
                    let note = small(value, 96)?;
                    if self.protected(&normalized(note)) {
                        return Err(UNSAFE);
                    }
                    Some(note.to_owned())
                }
                None => None,
            };
            self.transfer = if self.autonomous && self.note.is_some() {
                let key = normalized(&self.goal);
                if self.protected(&key) || self.risky(&key) {
                    None
                } else {
                    requested_transfer(&self.goal, app, &self.app)
                }
            } else {
                None
            };
            self.phase = Phase::Switching;
            self.last = format!("切换 {app}");
            return Ok(json!({"kind":"switch","app":app}));
        }
        let index = usize::try_from(obj["node"].as_u64().ok_or(INVALID)?).map_err(|_| INVALID)?;
        let target = self.nodes.get(index).ok_or(UNSAFE)?;
        let role = normalized(target["role"].as_str().ok_or(UNSAFE)?);
        let name = target["name"].as_str().ok_or(UNSAFE)?.trim();
        let label = normalized(name);
        if self.protected(&label) {
            return Err(UNSAFE);
        }
        let mut action = json!({"kind":kind,"id":target["id"]});
        let risky = self.risky(&label);
        let low;
        let mut high = false;
        let mut prompt = None;
        let description = match kind {
            "click" if fields == 2 => {
                if name.is_empty() || name.chars().count() > 48 {
                    return Err(UNSAFE);
                }
                let navigation_label = matches!(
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
                let mut nav = navigation_label
                    || matches!(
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
                    );
                if result_click.is_some() || stage == Some(SearchStage::Result) {
                    if (stage == Some(SearchStage::Result)
                        && (target["role"] != "Hyperlink" || target.get("box").is_none()))
                        || result_click
                            .and_then(|request| request.literal)
                            .is_some_and(|wanted| wanted != name)
                        || label.is_empty()
                        || unique(&self.nodes, |n| {
                            matches!(n["role"].as_str(), Some("Button" | "Hyperlink"))
                                && n["name"].as_str().is_some_and(|s| normalized(s) == label)
                        }) != Some(index)
                    {
                        return Err("无法唯一确认指定的搜索结果，未点击。");
                    }
                } else if let Some(wanted) = self.requested_destination() {
                    let matches = click_matches(&self.app, wanted);
                    if !matches(target) {
                        return Err("未找到指定的导航目标，未点击。");
                    }
                    let unambiguous = unique(&self.nodes, matches) == Some(index);
                    if self.visual && !unambiguous {
                        return Err("无法唯一确认指定的导航目标，未点击。");
                    }
                    nav = ((page_destination(wanted)
                        && matches!(role.as_str(), "hyperlink" | "button"))
                        || search_field(target))
                        && unambiguous;
                }
                if self.autonomous && matches!(role.as_str(), "button" | "hyperlink") {
                    // Only a literal request for the search button, checked above
                    // for visibility and uniqueness, excludes navigation links.
                    nav = (nav || ordinary_destination(name))
                        && unique(&self.nodes, |n| {
                            (n["role"] == "Button"
                                || (!explicit_search_button && n["role"] == "Hyperlink"))
                                && n["name"].as_str().is_some_and(|s| normalized(s) == label)
                        }) == Some(index);
                }
                if self
                    .route
                    .get(self.cursor)
                    .is_some_and(|s| s.choice != Choice::Literal)
                    && (risky || !nav || self.navigation_target() != Some(index))
                {
                    return Err("无法唯一确认指定的普通导航控件，已停止。");
                }
                if risky || !nav {
                    prompt = Some(format!(
                        "请核对当前窗口和操作后果。仅这一次点击「{name}」？"
                    ))
                }
                let mut revisit = false;
                if role == "tabitem" && self.route.is_empty() {
                    // The next proposal requires an 'acted' receipt and a fresh
                    // observation, so an unconfirmed tab can never be replayed.
                    let visits = self
                        .visited_tabs
                        .iter()
                        .filter(|(app, tab)| app.eq_ignore_ascii_case(&self.app) && tab == name)
                        .count();
                    if self.model_used
                        && prompt.is_none()
                        && visits > 0
                        && visits > requested_returns(&self.goal, name)
                    {
                        revisit = true;
                        prompt = Some(format!("已选过「{name}」选项卡。仅这一次再次选择？"));
                    }
                    self.visited_tabs.push((self.app.clone(), name.to_string()));
                }
                // A caption beside an Office tab is not a second tab and
                // cannot become a click target even if its text matches.
                let clickable = |node: &Value| {
                    matches!(
                        node["role"].as_str(),
                        Some(
                            "Button"
                                | "SplitButton"
                                | "Hyperlink"
                                | "Edit"
                                | "MenuItem"
                                | "TabItem"
                                | "ComboBox"
                                | "RadioButton"
                                | "CheckBox"
                                | "ListItem"
                                | "TreeItem"
                                | "Slider"
                                | "ScrollBar"
                                | "Spinner"
                                | "DataItem"
                                | "ToggleButton"
                                | "Switch"
                        )
                    )
                };
                low = self.review_enabled
                    && !revisit
                    && unique(&self.nodes, |n| {
                        clickable(n)
                            && n["name"].as_str().is_some_and(|s| normalized(s) == label)
                    }) == Some(index)
                    && self.requested_state(target).unwrap_or_else(|| navigation_label
                        || ordinary_destination(name)
                        || self.navigation_target() == Some(index)
                        || self.route.get(self.cursor).is_some_and(|s| s.choice == Choice::Literal)
                        || self.requested_destination().is_some()
                        || shortcuts(&self.goal, &self.app).is_some_and(|steps| {
                            matches!(steps.get(self.count), Some(Shortcut::Click(wanted)) if *wanted == name)
                        })
                        || (query.is_some() && search_field(target)));
                format!("点击 {name}")
            }
            "type" if fields == 3 => {
                let text = small(&obj["text"], 500)?;
                if target["typeable"] != true || target["focused"] != true || role != "edit" {
                    return Err(UNSAFE);
                }
                action["text"] = json!(text);
                let mut review_search = false;
                // Only an eligible browser search field carries physical bounds.
                // Bind its identity and exact text before returning the action.
                if target.get("rect").is_some()
                    || (self.action_target.is_some() && chromium(&self.app) && search_field(target))
                {
                    if self.visual
                        || self.action_target.is_none()
                        || !chromium(&self.app)
                        || risky
                        || unique(&self.nodes, search_field) != Some(index)
                        || target["rect"]
                            .as_array()
                            .is_none_or(|r| r.len() != 4 || r.iter().any(|n| n.as_i64().is_none()))
                    {
                        return Err(UNSAFE);
                    }
                    if native_search_text(&self.goal) != Some(text) {
                        if self.phase != Phase::Plan || query.as_ref().map(|q| q.text) != Some(text)
                        {
                            return Err(UNSAFE);
                        }
                        review_search = !self.autonomous;
                    }
                    self.native_action = Some(NativeAction {
                        control: target.clone(),
                        background: false,
                        text: Some(text.to_owned()),
                    });
                }
                // A search request cannot silently populate a message editor
                // or the address bar, even when the model quotes the user.
                let query = search_query(&self.goal).or_else(|| query.map(|q| q.text));
                let uncertain_search = query.is_some_and(|query| {
                    query != text || unique(&self.nodes, search_field) != Some(index)
                });
                // For a non-native Edit the host sets typeable only for a
                // writable empty field. Consume the one transfer opportunity
                // on the first write, keeping the note available for review.
                let transfer = self
                    .transfer
                    .take()
                    .is_some_and(|request| request.matches(&self.app, &self.nodes, index))
                    && self.note.as_deref() == Some(text)
                    && target.get("rect").is_none();
                let requested = if self.autonomous {
                    self.ordinary_text(text)
                        && unique(&self.nodes, |n| n["focused"] == true) == Some(index)
                        && (transfer || (self.note.is_none() && query.is_some()))
                } else {
                    self.note.is_none() && self.goal.contains(text)
                };
                let command_field = contains(
                    &label,
                    &[
                        "地址", "命令", "终端", "address", "command", "terminal", "url", "shell",
                    ],
                );
                if self.review_enabled {
                    high = command_field
                        || Self::private_value(text)
                        || Self::risky_for(&normalized(text), true);
                }
                low = self.review_enabled
                    && !uncertain_search
                    && self.ordinary_text(text)
                    && unique(&self.nodes, |n| n["focused"] == true) == Some(index)
                    && (transfer
                        || (self.note.is_none()
                            && (query == Some(text)
                                || shortcut(&self.goal, &self.app, self.count, &self.nodes)
                                    .is_some_and(|expected| expected == *obj))));
                if risky
                    || uncertain_search
                    || review_search
                    || !requested
                    || name.is_empty()
                    || command_field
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
                low = true;
                format!("滚动 {lines}")
            }
            _ => return Err(INVALID),
        };
        let last = format!("{} {description}", self.app);
        if kind != "scroll" && self.last == last {
            return Err("操作结果不明确，已阻止重复输入。");
        }
        self.last = last;
        // Only a validated model proposal can mint a generic native click.
        // A risky proposal remains unusable until the normal approve step.
        if self.phase == Phase::Plan
            && kind == "click"
            && self.action_target.is_some()
            && matches!(target["role"].as_str(), Some("Button" | "TabItem"))
        {
            self.native_action = Some(NativeAction {
                control: target.clone(),
                text: None,
                background: target["role"] == "Button"
                    && prompt.is_none()
                    && self
                        .route
                        .get(self.cursor)
                        .is_some_and(|step| step.app.is_some() && step.choice == Choice::Button),
            });
        }
        self.pending_review = self.review(kind, name, low, high);
        self.nodes.clear();
        if let Some(message) = prompt {
            if message.encode_utf16().count() > 90 {
                return Err(UNSAFE);
            }
            self.phase = Phase::Approval;
            self.pending = action;
            Ok(json!({"kind":"confirm","prompt":message}))
        } else {
            self.execute(action)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn reviewed(goal: &str, nodes: Value, proposal: Value) -> Reply {
        let mut task = Task::new();
        let start = task.step(json!({"op":"start","goal":goal,"general":true,"review":true}))?;
        assert_eq!(start["review"], true);
        task.step(json!({"op":"seen","app":"reader.exe","visual":true,"nodes":nodes}))?;
        let reply = task.step(json!({"op":"propose","reply":proposal.to_string()}))?;
        if reply["kind"] == "confirm" {
            let action = task.step(json!({"op":"approve"}))?;
            assert_eq!(action["kind"], "execute");
            assert_eq!(action["review"], reply["review"]);
        }
        Ok(reply)
    }

    #[test]
    fn authorized_dispatch_checks_the_stored_review_and_never_fakes_an_approval() {
        let pending = |review: bool, name: &str, goal: &str| {
            let mut task = Task::new();
            task.step(json!({"op":"start","goal":goal,"general":true,"review":review}))
                .unwrap();
            task.step(json!({"op":"seen","app":"reader.exe","nodes":[{"id":"x","name":name,"role":"Button"}]})).unwrap();
            let confirm = task
                .step(json!({"op":"propose","reply":r#"{"action":"click","node":0}"#}))
                .unwrap();
            assert_eq!(confirm["kind"], "confirm");
            task
        };
        let auto = json!({"op":"authorized","mode":"auto"});
        let full = json!({"op":"authorized","mode":"full"});
        for request in [
            auto.clone(),
            json!({"op":"authorized","mode":"all"}),
            json!({"op":"authorized","mode":"auto","review":{"risk":"low"}}),
            json!({"op":"approve","mode":"full"}),
            json!({"op":"approve","review":{"risk":"low"}}),
        ] {
            assert!(pending(true, "发送", "点击发送").step(request).is_err());
        }
        assert!(pending(false, "发送", "点击发送")
            .step(full.clone())
            .is_err());
        assert!(pending(true, "外观", "帮我看看")
            .step(auto.clone())
            .is_err());
        let mut task = pending(true, "外观", "点击外观");
        assert_eq!(task.step(auto.clone()).unwrap()["review"]["risk"], "low");
        assert!(task.step(auto).is_err());
        let action = pending(true, "发送", "点击发送").step(full).unwrap();
        assert_eq!(action["review"]["risk"], "high");
        assert_eq!(action["action"], json!({"kind":"click","id":"x"}));
    }

    #[test]
    fn review_is_opt_in_and_bound_to_the_validated_action() {
        let button = json!([{"id":"x","name":"发送","role":"Button"}]);
        let click = json!({"action":"click","node":0});
        let reply = reviewed("点击发送", button.clone(), click.clone()).unwrap();
        assert_eq!(reply["kind"], "confirm");
        assert_eq!(
            reply["review"],
            json!({"kind":"click","risk":"high","label":"发送"})
        );
        assert!(reviewed(
            "点击发送",
            button,
            json!({"action":"click","node":0,"review":{"risk":"low"}})
        )
        .is_err());
        for name in [
            "删除",
            "支付",
            "上传",
            "下载",
            "登录",
            "授权",
            "Sign In",
            "Permissions",
        ] {
            let nodes = json!([{"id":"x","name":name,"role":"TabItem"}]);
            let reply = reviewed("查看项目", nodes, click.clone()).unwrap();
            assert_eq!(reply["review"]["risk"], "high", "{name}");
        }
        let mut t = Task::new();
        assert!(t
            .step(json!({"op":"start","goal":"下一页","review":"true"}))
            .is_err());
        for enabled in [false, true] {
            let mut t = Task::new();
            let start = t
                .step(json!({"op":"start","goal":"下一页","review":enabled}))
                .unwrap();
            assert_eq!(start.get("review").is_some(), enabled);
            let seen = json!({"op":"seen","app":"reader.exe","fast":true,"nodes":[{"id":"x","role":"Button","name":"下一页"}]});
            let reply = t.step(seen).unwrap();
            assert_eq!(reply["kind"], "execute");
            assert_eq!(reply.get("review").is_some(), enabled);
            if enabled {
                assert_eq!(reply["review"]["risk"], "low");
            }
        }
    }

    #[test]
    fn review_requires_a_unique_target_and_never_relies_on_a_visual_guess() {
        let click = json!({"action":"click","node":0});
        let button = json!([{"id":"x","name":"外观","role":"Button"}]);
        assert_eq!(
            reviewed("点击外观", button.clone(), click.clone()).unwrap()["review"]["risk"],
            "low"
        );
        assert_eq!(
            reviewed("帮我看看", button, click.clone()).unwrap()["review"]["risk"],
            "unknown"
        );
        let toggle = json!([{"id":"x","name":"通知","role":"CheckBox","checked":false}]);
        assert_eq!(
            reviewed("打开通知", toggle.clone(), click.clone()).unwrap()["review"]["risk"],
            "low"
        );
        assert_eq!(
            reviewed("关闭通知", toggle, click.clone()).unwrap()["review"]["risk"],
            "unknown"
        );
        let tabs = json!([{"id":"a","role":"TabItem","name":"视图"},{"id":"b","role":"TabItem","name":"视 图"}]);
        assert_eq!(
            reviewed("点击视图", tabs, click.clone()).unwrap()["review"]["risk"],
            "unknown"
        );
        let caption = json!([{"id":"a","role":"Text","name":"下一页"}]);
        assert_eq!(
            reviewed("下一页", caption, click).unwrap()["review"]["risk"],
            "unknown"
        );
        let point = json!({"action":"point","x":23,"y":47,"label":"模型名称"});
        let reply = reviewed("查看详情", json!([]), point).unwrap();
        assert_eq!(reply["review"]["kind"], "point");
        assert_eq!(reply["review"]["risk"], "unknown");
        assert!(!reply["review"].to_string().contains("模型名称"));
        let scroll = json!({"action":"scroll","node":0,"lines":-1});
        let nodes = json!([{"id":"x","role":"Pane","name":"","scrollable":true}]);
        let reply = reviewed("阅读下文", nodes, scroll).unwrap();
        assert_eq!(reply["review"]["kind"], "scroll");
        assert_eq!(reply["review"]["risk"], "low");
    }

    #[test]
    fn state_review_requires_the_exact_reported_flag_to_change() {
        for (goal, name, flag, current, expected) in [
            (
                "在当前窗口开启消息提醒",
                "消息提醒",
                "checked",
                false,
                "low",
            ),
            ("请在当前窗口，展开通知", "通知", "expanded", false, "low"),
            ("帮我收起「通知」。", "通知", "expanded", true, "low"),
            ("选中列表", "列表", "selected", false, "low"),
            (
                "在当前窗口, 禁用消息提醒",
                "消息提醒",
                "checked",
                true,
                "low",
            ),
            ("取消勾选“测试 A”", "测试 A", "checked", true, "low"),
            ("勾选通知", "通知", "selected", false, "unknown"),
            ("收起通知", "通知", "expanded", false, "unknown"),
            ("选中列表", "列表", "selected", true, "unknown"),
            (
                "在当前窗口开启消息提醒",
                "查看",
                "checked",
                false,
                "unknown",
            ),
            ("展开查看", "查看", "expanded", true, "unknown"),
            ("启用权限", "权限", "checked", false, "high"),
        ] {
            let nodes = json!([{"id":"x","role":"Button","name":name,(flag):current}]);
            let result = reviewed(goal, nodes, json!({"action":"click","node":0})).unwrap();
            assert_eq!(result["review"]["risk"], expected, "{goal}");
        }
    }

    fn gesture_task(review: bool) -> Task {
        let mut task = Task::new();
        task.step(json!({"op":"start","goal":"双击示例","review":review}))
            .unwrap();
        task
    }

    #[test]
    fn gesture_review_classifies_both_endpoints_without_issuing_a_permit() {
        for (kind, names, risk) in [
            ("key", json!([]), "low"),
            ("doubleClick", json!(["项目"]), "low"),
            ("rightClick", json!(["列表"]), "low"),
            ("hold", json!(["设置"]), "low"),
            ("drag", json!(["草稿", "资料"]), "low"),
            ("drag", json!(["草稿", "回收站"]), "high"),
            ("drag", json!(["Send", "资料"]), "high"),
            ("doubleClick", json!(["sample.EXE"]), "high"),
            ("doubleClick", json!(["sample.ps1"]), "high"),
            ("doubleClick", json!(["sample.js"]), "high"),
            ("hold", json!(["账号权限"]), "high"),
            ("rightClick", json!(["密码"]), "high"),
            ("drag", json!(["草稿", "草 稿"]), "unknown"),
        ] {
            let request = json!({"op":"gestureReview","kind":kind,"names":names});
            let mut task = gesture_task(true);
            let result = task.step(request.clone()).unwrap();
            assert_eq!(
                result,
                json!({"kind":"gestureReview","risk":risk}),
                "{names}"
            );
            assert_eq!(task.pending, Value::Null);
            assert!(!task.native_action_pending());
            assert!(task.step(request).is_err());
        }
    }

    #[test]
    fn gesture_review_rejects_malformed_late_or_model_provided_requests() {
        let request = json!({"op":"gestureReview","kind":"doubleClick","names":["示例"]});
        assert!(gesture_task(false).step(request.clone()).is_err());
        for bad in [
            json!({"op":"gestureReview","kind":"click","names":["示例"]}),
            json!({"op":"gestureReview","kind":"key","names":["Tab"]}),
            json!({"op":"gestureReview","kind":"hold","names":[]}),
            json!({"op":"gestureReview","kind":"drag","names":["示例"]}),
            json!({"op":"gestureReview","kind":"rightClick","names":[42]}),
            json!({"op":"gestureReview","kind":"doubleClick","names":["示例"],"risk":"low"}),
        ] {
            assert!(gesture_task(true).step(bad).is_err());
        }
        let seen = json!({"op":"seen","app":"reader.exe","nodes":[{"id":"x","role":"Button","name":"下一页"}]});
        let mut task = gesture_task(true);
        task.step(seen.clone()).unwrap();
        assert!(task
            .step(json!({"op":"propose","reply":request.to_string()}))
            .is_err());
        let mut task = gesture_task(true);
        task.step(seen).unwrap();
        task.step(json!({"op":"propose","reply":r#"{"action":"click","node":0}"#}))
            .unwrap();
        task.step(json!({"op":"acted"})).unwrap();
        assert!(task.step(request).is_err());
    }

    #[test]
    fn review_acknowledges_ordered_switches_and_checks_only_actionable_names() {
        let mut t = Task::new();
        let goal = "在 WINWORD.EXE 点击表示视图的选项卡；然后在 EXCEL.EXE 点击表示数据的选项卡";
        let start = t
            .step(json!({"op":"start","goal":goal,"review":true}))
            .unwrap();
        assert_eq!(
            start,
            json!({"kind":"switch","app":"WINWORD.EXE","review":true})
        );
        t.step(json!({"op":"switched"})).unwrap();
        t.step(json!({"op":"seen","app":"WINWORD.EXE","nodes":[
            {"id":"text","role":"Text","name":"视图"},
            {"id":"tab","role":"TabItem","name":"视图"}
        ]}))
        .unwrap();
        let action = t
            .step(json!({"op":"propose","reply":r#"{"action":"click","node":1}"#}))
            .unwrap();
        assert_eq!(action["review"]["risk"], "low");
        assert_eq!(
            t.step(json!({"op":"acted"})).unwrap(),
            json!({"kind":"switch","app":"EXCEL.EXE"})
        );
    }

    #[test]
    fn review_only_allows_exact_ordinary_writes_and_never_copies_values() {
        for (goal, name, text, risk) in [
            ("在标题输入春天", "标题", "春天", "low"),
            ("在标题输入春天", "标题", "春", "unknown"),
            ("搜索「天气」", "搜索", "天气", "low"),
            ("搜索「天气」", "消息", "天气", "unknown"),
            ("输入名字", "邮箱", "名字", "high"),
            ("输入数字", "标题", "123456", "high"),
            ("填写信息", "标题", "sk-example", "high"),
        ] {
            let nodes =
                json!([{"id":"a","role":"Edit","name":name,"typeable":true,"focused":true}]);
            let action = json!({"action":"type","node":0,"text":text});
            let reply = reviewed(goal, nodes, action).unwrap();
            assert_eq!(
                reply["review"],
                json!({"risk":risk,"kind":"type","label":name}),
                "{goal}"
            );
        }
    }

    #[test]
    fn a_model_claim_is_never_a_receipt_and_only_actions_allow_verification() {
        let seen = json!({"op":"seen","app":"reader.exe","nodes":[{"id":"1","role":"Button","name":"下一页"}]});
        let ready = || {
            let mut t = Task::new();
            t.step(json!({"op":"start","goal":"在 reader.exe 点击下一页","general":true}))
                .unwrap();
            t.step(seen.clone()).unwrap();
            t
        };
        let finish = |status| json!({"op":"propose","reply":json!({"action":"done","message":"模型自述","status":status}).to_string()});
        for status in ["uncertain", "blocked", "completed"] {
            let result = ready().step(finish(status)).unwrap();
            assert_eq!(
                result["status"],
                if status == "blocked" {
                    "blocked"
                } else {
                    "uncertain"
                }
            );
            assert!(!result.to_string().contains("模型自述"));
        }
        assert!(ready().step(finish("approved")).is_err());
        let mut t = ready();
        t.step(json!({"op":"propose","reply":r#"{"action":"click","node":0}"#}))
            .unwrap();
        t.step(json!({"op":"acted"})).unwrap();
        t.step(seen).unwrap();
        assert_eq!(t.step(finish("completed")).unwrap()["status"], "verify");
    }

    #[test]
    fn autonomous_clicks_preserve_approval_and_never_trust_ambiguous_controls() {
        let propose = |nodes: Value, action: Value| {
            let mut t = Task::autonomous();
            t.step(json!({"op":"start","general":true,"goal":"查看项目详情"}))
                .unwrap();
            t.step(json!({"op":"seen","app":"reader.exe","nodes":nodes,"visual":true}))
                .unwrap();
            t.step(json!({"op":"propose","reply":action.to_string()}))
        };
        let click = json!({"action":"click","node":0});
        let attempt = |role: &str, name: &str| {
            propose(json!([{"id":"1","role":role,"name":name}]), click.clone())
        };
        for (role, name) in [
            ("Button", "查看详情"),
            ("Hyperlink", "Docs"),
            ("Hyperlink", "View details"),
        ] {
            assert_eq!(attempt(role, name).unwrap()["kind"], "execute", "{name}");
        }
        for name in [
            "发送",
            "提交",
            "下单",
            "购买",
            "付款",
            "保存",
            "删除",
            "账号管理",
            "权限设置",
            "Send",
            "Submit",
            "Pay",
            "Save as",
            "Delete",
            "Account settings",
            "Permissions",
            "Run",
            "Apply",
        ] {
            for role in ["Button", "Hyperlink", "ListItem"] {
                assert_eq!(
                    attempt(role, name).unwrap()["kind"],
                    "confirm",
                    "{role} {name}"
                );
            }
        }
        assert_eq!(attempt("Button", "Do it").unwrap()["kind"], "confirm");
        assert!(attempt("Edit", "密码").is_err());
        assert!(attempt("Edit", "PIN code").is_err());
        let duplicate = json!([{"id":"1","role":"Button","name":"Docs"},{"id":"2","role":"Hyperlink","name":"DOCS"}]);
        assert_eq!(propose(duplicate, click).unwrap()["kind"], "confirm");
        let point = json!({"action":"point","label":"Overview","x":22,"y":54});
        assert_eq!(
            propose(json!([]), point.clone()).unwrap()["kind"],
            "confirm"
        );
        assert!(propose(
            json!([{"id":"a","name":"Pay","role":"Button","box":[0,0,60,60]}]),
            point
        )
        .is_err());
    }

    fn transfer_write(
        goal: &str,
        source: &str,
        destination: &str,
        app: &str,
        nodes: Value,
        note: &str,
        text: &str,
    ) -> Reply {
        let mut t = Task::autonomous();
        t.step(json!({"op":"start","goal":goal,"general":true}))?;
        t.step(json!({"op":"seen","app":source,"visual":true,"nodes":[]}))?;
        let switch = json!({"action":"switch","app":destination,"note":note});
        t.step(json!({"op":"propose","reply":switch.to_string()}))?;
        t.step(json!({"op":"switched"}))?;
        t.step(json!({"op":"seen","app":app,"nodes":nodes,"visual":true}))?;
        let write = json!({"action":"type","node":0,"text":text});
        t.step(json!({"op":"propose","reply":write.to_string()}))
    }

    #[test]
    fn autonomous_transfer_binds_the_named_field_including_equivalent_labels() {
        let goal = "帮我把 SkyBoard.exe 蓝色卡片里的项目名填到 SkyForm.exe 的项目名称框";
        let fill = |goal: &str, name: &str, other: Option<&str>| {
            let mut fields =
                vec![json!({"id":"e","role":"Edit","name":name,"typeable":true,"focused":true})];
            if let Some(label) = other {
                fields.push(json!({"id":"f","role":"Edit","name":label,"focused":false}));
            }
            transfer_write(
                goal,
                "SkyBoard.exe",
                "SkyForm.exe",
                "SkyForm.exe",
                json!(fields),
                "MAPLE-77",
                "MAPLE-77",
            )
            .unwrap()
        };
        for name in ["备注", "Title", "项目编号", "Name"] {
            assert_eq!(fill(goal, name, None)["kind"], "confirm", "{name}");
        }
        for name in ["项目名", "项目名称", "项目名称框", "Project name"] {
            assert_eq!(fill(goal, name, Some("备注"))["kind"], "execute", "{name}");
            assert_eq!(
                fill(goal, name, Some("项目名称输入框"))["kind"],
                "confirm",
                "{name}"
            );
        }
        for suffix in [
            "的别名框",
            "的项目名称或备注",
            "的项目名称框和标题框",
            "的编号",
            "的 ID",
        ] {
            let ambiguous = format!("把 SkyBoard.exe 上的项目名填到 SkyForm.exe{suffix}");
            assert_eq!(
                fill(&ambiguous, "Project name", None)["kind"],
                "confirm",
                "{suffix}"
            );
        }
        let unspecified = "把 SkyBoard.exe 上的项目名填到 SkyForm.exe";
        assert_eq!(
            fill(unspecified, "Project name", Some("标题"))["kind"],
            "confirm"
        );
        for goal in [
            "把 SkyBoard.exe 上的项目名填到 SkyForm.exe 里的项目名称输入框",
            "在 SkyBoard.exe 查看项目名，再切到 SkyForm.exe 填写项目名称框",
        ] {
            assert_eq!(fill(goal, "备注", None)["kind"], "confirm", "{goal}");
            assert_eq!(
                fill(goal, "Project name", None)["kind"],
                "execute",
                "{goal}"
            );
        }
        let unclear = "把 SkyBoard.exe 上的项目名填到 SkyForm.exe 的项目/名称框";
        assert_eq!(fill(unclear, "Project name", None)["kind"], "confirm");
    }

    #[test]
    fn autonomous_transfer_accepts_a_single_plain_editor_but_not_a_generic_id() {
        let edit = |name: &str| json!([{"id":"e","role":"Edit","name":name,"typeable":true,"focused":true}]);
        let goal = "先看看浏览器里蓝色卡片的项目名，再把它填到记事本";
        let result = transfer_write(
            goal,
            "chrome.exe",
            "记事本",
            "notepad.exe",
            edit("正文"),
            "MAPLE-77",
            "MAPLE-77",
        )
        .unwrap();
        assert_eq!(result["kind"], "execute");
        let goal = "从 A.exe 找出蓝卡上的编号，填入 B.exe";
        for (name, value, expected) in [
            ("项目编号", "MAPLE-77", "execute"),
            ("项目编号", "123456", "confirm"),
            ("编号", "MAPLE-77", "confirm"),
            ("ID", "MAPLE-77", "confirm"),
        ] {
            let reply =
                transfer_write(goal, "A.exe", "B.exe", "B.exe", edit(name), value, value).unwrap();
            assert_eq!(reply["kind"], expected, "{name} {value}");
        }
    }

    #[test]
    fn autonomous_transfer_needs_an_explicit_goal_and_one_exact_safe_empty_edit() {
        let goal = "把 Example.exe 里蓝色卡片上的项目名填进记事本";
        let field =
            json!({"id":"e","role":"Edit","name":"Project name","typeable":true,"focused":true});
        let transfer = |goal: &str, app: &str, nodes: Value, note: &str, text: &str| {
            transfer_write(goal, "Example.exe", "记事本", app, nodes, note, text)
        };
        let fill = |goal, nodes| transfer(goal, "Notepad.exe", nodes, "MAPLE-77", "MAPLE-77");
        assert_eq!(
            fill(goal, json!([field])).unwrap()["action"],
            json!({"kind":"type","id":"e","text":"MAPLE-77"})
        );
        for bad in [
            "看看 Example.exe 和记事本",
            "不要把 Example.exe 里的项目名填进记事本",
            "把 Example.exe 里的项目名填进浏览器，再检查记事本",
            "把 Example.exe 里验证码填进记事本",
            "把 Example.exe 里动态码填进记事本",
            "把 Example.exe 里银行卡号填进记事本",
            "把 Example.exe 里手机号填进记事本",
            "用 Example.exe 里的项目名替换记事本里的标题",
        ] {
            assert_ne!(
                fill(bad, json!([field])).unwrap()["kind"],
                "execute",
                "{bad}"
            );
        }
        assert_eq!(
            transfer(goal, "Example.exe", json!([field]), "MAPLE-77", "MAPLE-77").unwrap()["kind"],
            "confirm"
        );
        for (note, text) in [
            ("MAPLE-77", "MAPLE-73"),
            ("123456", "123456"),
            ("=cmd()", "=cmd()"),
            ("https://a.test", "https://a.test"),
            ("powershell -File", "powershell -File"),
            ("sk-abc123456789", "sk-abc123456789"),
        ] {
            assert_ne!(
                transfer(goal, "Notepad.exe", json!([field]), note, text).unwrap()["kind"],
                "execute",
                "{text}"
            );
        }
        for name in [
            "账号",
            "Account",
            "Payment",
            "Command line",
            "收件人",
            "Email",
            "地址",
            "Search",
            "",
        ] {
            let mut target = field.clone();
            target["name"] = json!(name);
            assert_eq!(
                fill(goal, json!([target])).unwrap()["kind"],
                "confirm",
                "{name}"
            );
        }
        let mut other = field.clone();
        other["id"] = json!("f");
        assert_eq!(
            fill(goal, json!([field, other])).unwrap()["kind"],
            "confirm"
        );
        other["name"] = json!("Title");
        assert_eq!(
            fill(goal, json!([field, other])).unwrap()["kind"],
            "confirm"
        );
        for (key, value) in [
            ("typeable", json!(false)),
            ("focused", json!(false)),
            ("role", json!("Button")),
            ("name", json!("Password")),
        ] {
            let mut target = field.clone();
            target[key] = value;
            assert!(fill(goal, json!([target])).is_err());
        }
    }

    #[test]
    fn switch_note_is_task_local_data_and_never_authorizes_a_write_or_switch() {
        let mut t = Task::new();
        let start = json!({"op":"start","goal":"把 Chrome 上的项目名填进记事本","general":true});
        t.step(start.clone()).unwrap();
        let view = json!({"op":"seen","app":"chrome.exe","nodes":[{"id":"a","role":"Button","name":"Test Project"}]});
        t.step(view.clone()).unwrap();
        let switch = json!({"op":"propose","reply":r#"{"action":"switch","app":"记事本","note":"Test Project"}"#});
        assert_eq!(t.step(switch).unwrap()["kind"], "switch");
        t.step(json!({"op":"switched"})).unwrap();
        let next = t
            .step(json!({"op":"seen","app":"notepad.exe","nodes":[
            {"role":"Edit","name":"正文","id":"m","typeable":true,"focused":true}]}))
            .unwrap();
        let context: Value = serde_json::from_str(next["input"].as_str().unwrap()).unwrap();
        assert_eq!(context["note"], "Test Project");
        assert_eq!(context["goal"], start["goal"]);
        let write =
            json!({"op":"propose","reply":r#"{"action":"type","node":0,"text":"Test Project"}"#});
        assert_eq!(t.step(write).unwrap()["kind"], "confirm");
        for note in [
            json!("验证码 123456"),
            json!("a".repeat(97)),
            json!("a\nb"),
            json!({}),
            json!(""),
        ] {
            let mut t = Task::new();
            t.step(start.clone()).unwrap();
            let context = t.step(view.clone()).unwrap();
            assert!(!context["input"].as_str().unwrap().contains("note"));
            let proposal = json!({"action":"switch","app":"记事本","note":note});
            assert!(t
                .step(json!({"op":"propose","reply":proposal.to_string()}))
                .is_err());
        }
    }

    #[test]
    fn model_planning_keeps_the_original_click_and_search_constraints() {
        let mut t = Task::new();
        t.step(json!({"op":"start","goal":"点击 GitHub","general":true}))
            .unwrap();
        let plan = t
            .step(json!({"op":"seen","app":"chrome.exe","fast":true,"nodes":[
            {"role":"Button","name":"下一页","id":"a"},
            {"role":"Hyperlink","name":"GitHub","id":"b"}]}))
            .unwrap();
        assert_eq!(plan["kind"], "plan");
        assert!(t
            .step(json!({"op":"propose","reply":r#"{"action":"click","node":0}"#}))
            .is_err());

        let mut t = Task::new();
        let start = t
            .step(json!({"op":"start","goal":"搜索天气","general":true}))
            .unwrap();
        assert_eq!(start["general"], true);
        t.step(json!({"op":"seen","app":"chrome.exe","nodes":[
            {"role":"Edit","name":"消息","id":"m","typeable":true,"focused":true}]}))
            .unwrap();
        let result = t
            .step(json!({"op":"propose","reply":r#"{"action":"type","node":0,"text":"天气"}"#}))
            .unwrap();
        assert_eq!(result["kind"], "confirm");
        let mut t = Task::new();
        assert!(t
            .step(json!({"op":"start","goal":"打开","general":"true"}))
            .is_err());
    }

    fn native_view() -> Value {
        json!({"op":"seen","app":"EXCEL.EXE","nodes":[
            {"id":"1/2","role":"TabItem","name":"公式"},
            {"id":"1/3","role":"TabItem","name":"视图"}],
            "nativeTarget":{"app":"EXCEL.EXE","hwnd":42,"pid":567,"started":"133210001234567890",
                "path":"C:\\Office\\EXCEL.EXE","title":"Book","klass":"XLMAIN",
                "x":10,"y":10,"width":800,"height":600},
            "nativeTabs":[{"id":"1/2","name":"公式","rect":[50,45,40,20]},
                          {"id":"1/3","name":"视图","rect":[95,45,40,20]}]})
    }

    fn native_request(view: &Value, id: Option<&str>) -> Value {
        let mut req =
            json!({"op":"nativeRead","target":view["nativeTarget"],"tabs":view["nativeTabs"]});
        if let Some(id) = id {
            req["op"] = json!("nativeSelect");
            req["id"] = json!(id);
        }
        req
    }

    #[test]
    fn ordinal_search_results_need_a_visual_unique_real_link_and_keep_review() {
        let attempt =
            |goal: &str, visual: bool, role: &str, name: &str, duplicate: bool, action: Value| {
                let mut t = Task::new();
                t.step(json!({"op":"start","goal":goal,"general":true}))
                    .unwrap();
                let mut nodes = vec![json!({"role":role,"name":name,"id":"a"})];
                if duplicate {
                    nodes.push(json!({"role":"Button","name":name.to_lowercase(),"id":"b"}));
                }
                t.step(json!({"op":"seen","app":"chrome.exe","visual":visual,"nodes":nodes}))
                    .unwrap();
                t.step(json!({"op":"propose","reply":action.to_string()}))
            };
        let click = json!({"action":"click","node":0});
        for goal in [
            "点击搜索结果里的第一个链接",
            "点击第2条搜索结果",
            "在 Chrome 中单击搜索结果中的第十项普通链接",
            "在浏览器点击第10个搜索结果的链接",
            "在当前窗口，点击第二个链接",
            "单击搜索结果内第一项",
        ] {
            for (role, name) in [("Hyperlink", "Rust Book"), ("Button", "Delete project")] {
                let review = attempt(goal, true, role, name, false, click.clone()).unwrap();
                assert_eq!(review["kind"], "confirm", "{goal}");
                assert!(review["prompt"].as_str().unwrap().contains(name), "{goal}");
            }
            assert!(
                attempt(goal, false, "Hyperlink", "Rust Book", false, click.clone()).is_err(),
                "{goal}"
            );
            assert!(
                attempt(goal, true, "ListItem", "Rust Book", false, click.clone()).is_err(),
                "{goal}"
            );
            assert!(
                attempt(goal, true, "Hyperlink", "Rust Book", true, click.clone()).is_err(),
                "{goal}"
            );
            assert!(
                attempt(goal, true, "Hyperlink", "Password", false, click.clone()).is_err(),
                "{goal}"
            );
            assert!(
                attempt(
                    goal,
                    true,
                    "Hyperlink",
                    "Rust Book",
                    false,
                    json!({"action":"point","x":50,"y":50,"label":"Rust Book"})
                )
                .is_err(),
                "{goal}"
            );
        }
        for goal in [
            "点击「第2条搜索结果」",
            "点击第11条搜索结果",
            "点击第一项按钮",
            "在 Edge 点击第一条搜索结果",
            "在 Chrome 点击“第一个链接”",
        ] {
            assert!(
                attempt(goal, true, "Hyperlink", "Rust Book", false, click.clone()).is_err(),
                "{goal}"
            );
        }
    }

    #[test]
    fn visual_descriptions_are_not_literal_link_names_but_quotes_and_duplicates_are_binding() {
        let attempt = |goal, name| {
            let mut t = Task::new();
            t.step(json!({"op":"start","goal":goal,"general":true}))
                .unwrap();
            t.step(
                json!({"op":"seen","app":"chrome.exe","visual":true,"nodes":[
                {"id":"x","role":"Button","name":"详情"},{"id":"y","role":"Button","name":name}]}),
            )
            .unwrap();
            t.step(json!({"op":"propose","reply":r#"{"action":"click","node":0}"#}))
        };
        assert_eq!(
            attempt("点击右上角的蓝色按钮", "更多").unwrap()["kind"],
            "confirm"
        );
        assert!(attempt("点击「右上角的蓝色按钮」", "更多").is_err());
        assert!(attempt("点击详情", "详情").is_err());
    }

    #[test]
    fn scoped_search_recognizes_an_explicit_box_and_keeps_the_original_query() {
        for (goal, app, value) in [
            (
                "请帮我在 Chrome 的搜索框里输入‘DSH  Sky’",
                "chrome.exe",
                "DSH  Sky",
            ),
            (
                "用 Edge 在搜索框中输入「Rust 语言」",
                "msedge.exe",
                "Rust 语言",
            ),
            ("在 Chrome 搜索 DSH Sky", "chrome.exe", "DSH Sky"),
            ("在 Edge 搜索「DSH Sky」", "msedge.exe", "DSH Sky"),
            (
                "在 Chrome 的搜索框里输入「天气预报」",
                "chrome.exe",
                "天气预报",
            ),
            (
                "在 Chrome 搜索框内输入 “Rust, Sky”，然后点击搜索",
                "chrome.exe",
                "Rust, Sky",
            ),
            (
                r#"在 Edge 里搜索 " Phone Box "。"#,
                "msedge.exe",
                " Phone Box ",
            ),
        ] {
            let mut t = Task::new();
            let start = t
                .step(json!({"op":"start","goal":goal,"general":true}))
                .unwrap();
            assert_eq!(start["searchApps"], json!([app]), "{goal}");
            let mut target = native_view()["nativeTarget"].clone();
            target["app"] = json!(app);
            target["path"] = json!(format!(r"C:\Apps\{app}"));
            t.step(json!({"op":"seen","app":app,"nativeTarget":target,"nodes":[
                {"id":"q","name":"搜索框","role":"Edit","typeable":true,"focused":true,"rect":[41,55,200,24]}]})).unwrap();
            let write = json!({"action":"type","node":0,"text":value});
            let review = t
                .step(json!({"op":"propose","reply":write.to_string()}))
                .unwrap();
            assert_eq!(review["kind"], "confirm", "{goal}");
            let action = t.step(json!({"op":"approve"})).unwrap();
            assert_eq!(action["nativeAction"], true, "{goal}");
            assert_eq!(
                action["action"],
                json!({"kind":"type","text":value,"id":"q"}),
                "{goal}"
            );
        }
    }

    #[test]
    fn scoped_search_never_reads_box_names_or_follow_up_instructions_as_queries() {
        for goal in [
            "在 Chrome 搜索框",
            "在 Chrome 搜索框输入",
            "在 Chrome 搜索框里",
            "在 Chrome 的地址栏输入‘DSH Sky’",
            "在 Chrome 搜索框点击下一页",
            "在 Chrome 搜索框里输入‘DSH Sky”",
            "在 Chrome 搜索‘DSH Sky’后提交",
            "在 Chrome 搜索 DSH Sky 或其他",
            "在 Chrome 搜索 DSH Sky 然后提交",
            "在 Chrome 搜索 DSH Sky 不要执行",
            "在 Chrome 搜索 DSH Sky,other",
            "在 Chrome 搜索框里输入「」",
            "在 Chrome 搜索框里输入‘ ’",
        ] {
            let result = Task::new().step(json!({"op":"start","goal":goal})).unwrap();
            assert!(result.get("searchApps").is_none(), "{goal}");
        }
    }

    #[test]
    fn search_observation_is_only_for_an_explicit_query_in_the_matching_browser() {
        for general in [true, false] {
            let start = |goal| {
                Task::new()
                    .step(json!({"op":"start","general":general,"goal":goal}))
                    .unwrap()
            };
            assert_eq!(
                start("在 Chrome 搜索天气")["searchApps"],
                json!(["chrome.exe"])
            );
            assert_eq!(
                start("用 Edge 搜索 DSH-Sky，然后切到记事本")["searchApps"],
                json!(["msedge.exe"])
            );
            for goal in [
                "在 Chrome 点击搜索框",
                "在 Chrome 里点击搜索",
                "在记事本搜索天气",
                "输入「在 Chrome 搜索天气」",
            ] {
                assert!(start(goal).get("searchApps").is_none());
            }
        }
    }

    const SEARCH_AND_BROWSE: &str =
        "在 Chrome 搜索「calendar」，然后点击搜索按钮，点击第一条搜索结果，再向下滚动一屏";

    fn browser_task(goal: &str) -> Task {
        let mut task = Task::autonomous();
        task.step(json!({"op":"start","goal":goal,"general":true}))
            .unwrap();
        task
    }

    fn browser_proposal(task: &mut Task, view: &Value, action: Value) -> Reply {
        let step = task.step(view.clone())?;
        assert_eq!(step["kind"], "plan");
        task.step(json!({"op":"propose","reply":action.to_string()}))
    }

    fn browser_search(app: &str) -> Value {
        let mut target = native_view()["nativeTarget"].clone();
        target["app"] = json!(app);
        target["path"] = json!(format!(r"C:\Apps\{app}"));
        json!({"op":"seen","app":app,"nativeTarget":target,"nodes":[
            {"id":"q","name":"搜索框","role":"Edit","focused":true,"typeable":true,"rect":[41,55,200,24]},
            {"id":"s","name":"Search","role":"Button"}]})
    }

    #[test]
    fn scoped_search_flow_cannot_submit_before_entering_the_exact_query() {
        let view = browser_search("chrome.exe");
        let attempt =
            |action| browser_proposal(&mut browser_task(SEARCH_AND_BROWSE), &view, action);
        assert!(attempt(json!({"action":"click","node":1})).is_err());
        assert!(attempt(json!({"action":"click","node":0})).is_err());
        assert!(attempt(json!({"action":"type","node":0,"text":"calendars"})).is_err());
        assert_eq!(
            attempt(json!({"action":"type","node":0,"text":"calendar"})).unwrap()["nativeAction"],
            true
        );
    }

    #[test]
    fn scoped_search_flow_uses_receipts_not_planner_claims_to_advance() {
        let mut view = browser_search("msedge.exe");
        let goal = "在 Edge 的搜索框里输入“calendar”，点击搜索按钮，然后点击搜索结果里的第一个链接，向下翻一页";
        let mut task = browser_task(goal);
        let focus = json!({"op":"seen","app":"msedge.exe","visual":true,"nodes":[
            {"id":"q","name":"搜索","role":"Edit","box":[12,20,88,60]}]});
        assert_eq!(
            browser_proposal(&mut task, &focus, json!({"action":"click","node":0})).unwrap()
                ["kind"],
            "execute"
        );
        task.step(json!({"op":"acted"})).unwrap();
        view["nodes"][0]["name"] = json!("搜索");
        assert!(browser_proposal(&mut task, &view, json!({"action":"click","node":1})).is_err());

        for action in [
            json!({"action":"type","node":0,"text":"calendar"}),
            json!({"action":"click","node":2}),
            json!({"action":"switch","app":"Edge"}),
        ] {
            let mut task = browser_task(goal);
            let write = browser_proposal(
                &mut task,
                &view,
                json!({"action":"type","node":0,"text":"calendar"}),
            )
            .unwrap();
            assert_eq!(write["kind"], "execute");
            task.step(json!({"op":"acted"})).unwrap();
            let mut after = view.clone();
            after["nodes"]
                .as_array_mut()
                .unwrap()
                .push(json!({"id":"h","name":"Home","role":"Hyperlink"}));
            assert!(
                browser_proposal(&mut task, &after, action.clone()).is_err(),
                "{action}"
            );
        }
        let mut task = browser_task(goal);
        browser_proposal(
            &mut task,
            &view,
            json!({"action":"type","node":0,"text":"calendar"}),
        )
        .unwrap();
        task.step(json!({"op":"acted"})).unwrap();
        let done = json!({"action":"done","message":"完成","status":"completed"});
        assert_eq!(
            browser_proposal(&mut task, &view, done).unwrap()["status"],
            "uncertain"
        );
    }

    fn after_query(goal: &str) -> Task {
        let mut task = browser_task(goal);
        let reply = browser_proposal(
            &mut task,
            &browser_search("chrome.exe"),
            json!({"action":"type","node":0,"text":"calendar"}),
        )
        .unwrap();
        assert_eq!(reply["kind"], "execute");
        task.step(json!({"op":"acted"})).unwrap();
        task
    }

    #[test]
    fn scoped_search_flow_without_submit_only_accepts_an_unambiguous_visible_result() {
        let goal = "在 Chrome 搜索「calendar」，然后点击第一条搜索结果，再向下滚动一屏";
        let make_view = |nodes| json!({"op":"seen","app":"chrome.exe","visual":true,"nodes":nodes});
        let link =
            json!({"id":"r","role":"Hyperlink","name":"Calendar Guide","box":[50,90,200,40]});
        let click = json!({"action":"click","node":0});
        let attempt = |view| browser_proposal(&mut after_query(goal), &view, click.clone());
        for bad in [
            make_view(json!([{"id":"s","role":"Button","name":"Search","box":[10,20,55,34]}])),
            make_view(json!([{"id":"r","role":"Hyperlink","name":"Calendar Guide"}])),
            make_view(json!([link,{"id":"r2","role":"Button","name":"calendar-guide"}])),
            json!({"op":"seen","app":"chrome.exe","nodes":[link]}),
            json!({"op":"seen","app":"msedge.exe","visual":true,"nodes":[link]}),
        ] {
            assert!(attempt(bad.clone()).is_err(), "{bad}");
        }
        for name in ["Calendar Guide", "Delete Account"] {
            let mut view = make_view(json!([link]));
            view["nodes"][0]["name"] = json!(name);
            let review = attempt(view).unwrap();
            assert_eq!(review["kind"], "confirm");
            assert!(review["prompt"].as_str().unwrap().contains(name));
        }
    }

    #[test]
    fn scoped_search_flow_only_a_visible_requested_button_excludes_same_named_links() {
        for name in ["Search", "搜索"] {
            let mut view = json!({"op":"seen","app":"chrome.exe","visual":true,"nodes":[
                {"id":"link","role":"Hyperlink","name":name,"box":[90,10,100,40]},
                {"id":"s","role":"Button","name":name,"box":[410,10,60,30]},
                {"id":"footer","role":"Hyperlink","name":name,"box":[90,710,100,40]}]});
            let click = |goal, view: &Value, node| {
                browser_proposal(
                    &mut after_query(goal),
                    view,
                    json!({"action":"click","node":node}),
                )
            };
            let dispatch = click(SEARCH_AND_BROWSE, &view, 1).unwrap();
            assert_eq!(dispatch["kind"], "execute");
            assert_eq!(dispatch["action"]["id"], "s");
            assert!(click(SEARCH_AND_BROWSE, &view, 0).is_err());
            let generic = SEARCH_AND_BROWSE.replace("搜索按钮", "搜索");
            assert_eq!(click(&generic, &view, 1).unwrap()["kind"], "confirm");
            view["nodes"][1].as_object_mut().unwrap().remove("box");
            assert!(click(SEARCH_AND_BROWSE, &view, 1).is_err());
            view["visual"] = json!(false);
            assert!(click(SEARCH_AND_BROWSE, &view, 1).is_err());
        }
    }

    #[test]
    fn scoped_search_flow_counts_each_visible_choice_and_requested_scroll_once() {
        let submit = json!({"op":"seen","app":"chrome.exe","visual":true,"nodes":[
            {"id":"e","role":"Edit","name":"搜索","focused":true,"box":[10,10,400,30]},
            {"id":"s","role":"Button","name":"Search","box":[410,10,60,30]}]});
        let button = json!({"action":"click","node":1});
        let mut duplicate = submit.clone();
        duplicate["nodes"]
            .as_array_mut()
            .unwrap()
            .push(json!({"id":"other","name":"搜索","role":"Button"}));
        assert!(browser_proposal(
            &mut after_query(SEARCH_AND_BROWSE),
            &duplicate,
            button.clone()
        )
        .is_err());

        let article = json!({"op":"seen","app":"chrome.exe","visual":true,"nodes":[
            {"id":"doc","role":"Document","name":"Guide","scrollable":true}]});
        let open_article = || {
            let mut task = after_query(SEARCH_AND_BROWSE);
            assert_eq!(
                browser_proposal(&mut task, &submit, button.clone()).unwrap()["action"]["id"],
                "s"
            );
            task.step(json!({"op":"acted"})).unwrap();
            assert_eq!(
                browser_proposal(&mut task, &submit, json!({"action":"wait"})).unwrap()["kind"],
                "wait"
            );
            // The first visual result need not have the first tree index.
            let results = json!({"op":"seen","app":"chrome.exe","visual":true,"nodes":[
                {"id":"ad","role":"Hyperlink","name":"Sponsored","box":[25,15,100,30]},
                {"id":"guide","role":"Hyperlink","name":"Calendar Guide","box":[25,100,100,30]}]});
            let choice =
                browser_proposal(&mut task, &results, json!({"action":"click","node":1})).unwrap();
            assert_eq!(choice["kind"], "confirm");
            assert_eq!(
                task.step(json!({"op":"approve"})).unwrap()["action"]["id"],
                "guide"
            );
            task.step(json!({"op":"acted"})).unwrap();
            task
        };
        let scroll = |lines| json!({"action":"scroll","node":0,"lines":lines});
        for lines in [-1, 1, 3] {
            assert!(browser_proposal(&mut open_article(), &article, scroll(lines)).is_err());
        }
        let finish = || {
            let mut task = open_article();
            assert_eq!(
                browser_proposal(&mut task, &article, scroll(-3)).unwrap()["kind"],
                "execute"
            );
            task.step(json!({"op":"acted"})).unwrap();
            task
        };
        assert!(browser_proposal(&mut finish(), &article, scroll(-3)).is_err());
        let done = json!({"action":"done","message":"完成","status":"completed"});
        assert_eq!(
            browser_proposal(&mut finish(), &article, done).unwrap()["status"],
            "verify"
        );
    }

    #[test]
    fn scoped_search_needs_a_bound_browser_exact_query_and_separate_review() {
        let mut target = native_view()["nativeTarget"].clone();
        target["app"] = json!("chrome.exe");
        target["path"] = json!("C:\\Apps\\chrome.exe");
        let view = json!({"op":"seen","app":"chrome.exe","nativeTarget":target,"nodes":[
            {"id":"q","name":"搜索框","role":"Edit","typeable":true,"focused":true,"rect":[41,55,200,24]}]});
        let attempt = |mut t: Task, goal| {
            t.step(json!({"op":"start","goal":goal,"general":true}))
                .unwrap();
            t.step(view.clone()).unwrap();
            let result = t.step(
                json!({"op":"propose","reply":r#"{"action":"type","node":0,"text":"DSH-Sky"}"#}),
            );
            (t, result)
        };
        let goal = "在 Chrome 搜索 DSH-Sky，然后切到记事本输入项目名";
        let (mut t, result) = attempt(Task::new(), goal);
        assert_eq!(result.unwrap()["kind"], "confirm");
        assert_eq!(
            t.step(json!({"op":"approve"})).unwrap()["nativeAction"],
            true
        );
        let (mut t, result) = attempt(Task::autonomous(), goal);
        assert_eq!(result.unwrap()["nativeAction"], true);
        assert!(t.step(json!({"op":"approve"})).is_err());
        // Filling an explicitly scoped query never implies submission.
        for (goal, may_click) in [
            ("在 Chrome 的搜索框里输入‘DSH-Sky’", false),
            ("在 Chrome 搜索 DSH-Sky", false),
            ("在 Chrome 搜索 DSH-Sky，然后点击搜索", true),
        ] {
            let (mut t, result) = attempt(Task::new(), goal);
            assert_eq!(result.unwrap()["kind"], "confirm");
            t.step(json!({"op":"approve"})).unwrap();
            t.step(json!({"op":"acted"})).unwrap();
            t.step(json!({"op":"seen","app":"chrome.exe","nodes":[{"role":"Button","name":"搜索","id":"s"}]})).unwrap();
            let result = t.step(json!({"op":"propose","reply":r#"{"action":"click","node":0}"#}));
            assert_eq!(result.is_ok(), may_click, "{goal}");
        }
        for goal in [
            "在 Edge 搜索 DSH-Sky",
            "在 Chrome 搜索 DSH-Sky-2",
            "在 Chrome 搜索 DSH-Sky 或其他",
            "看看 DSH-Sky 的搜索结果",
            "在 Chrome 搜索 DSH-Sky，不要执行",
        ] {
            assert!(attempt(Task::new(), goal).1.is_err(), "{goal}");
            assert!(attempt(Task::autonomous(), goal).1.is_err(), "{goal}");
        }
    }

    #[test]
    fn autonomous_writes_require_an_exact_safe_query_in_the_only_search_field() {
        let attempt = |goal: &str, text: &str, name: &str, duplicate: bool| {
            let mut t = Task::autonomous();
            t.step(json!({"op":"start","goal":goal,"general":true}))
                .unwrap();
            let mut fields =
                vec![json!({"id":"q","role":"Edit","name":name,"typeable":true,"focused":true})];
            if duplicate {
                fields.push(json!({"id":"other","role":"Edit","name":"搜索"}));
            }
            t.step(json!({"op":"seen","app":"chrome.exe","nodes":fields}))
                .unwrap();
            let write = json!({"action":"type","node":0,"text":text});
            t.step(json!({"op":"propose","reply":write.to_string()}))
                .unwrap()
        };
        let goal = "在 Chrome 搜索 DSH-Sky，然后查看结果";
        assert_eq!(attempt(goal, "DSH-Sky", "Search", false)["kind"], "execute");
        for (goal, text, name, duplicate) in [
            (goal, "DSH-Sky", "Search", true),
            (goal, "DSH-Sky", "Message", false),
            (goal, "DSH", "Search", false),
            ("不要搜索天气", "天气", "Search", false),
            ("搜索验证码", "验证码", "Search", false),
            ("在 Edge 搜索天气", "天气", "Search", false),
            ("输入「test」", "test", "Terminal", false),
            ("搜索「=cmd()」", "=cmd()", "Search", false),
            ("搜索「123456」", "123456", "Search", false),
            ("搜索「passkey」", "passkey", "Search", false),
        ] {
            assert_ne!(
                attempt(goal, text, name, duplicate)["kind"],
                "execute",
                "{goal} {name}"
            );
        }
    }

    #[test]
    fn native_search_binds_the_request_text_window_and_observed_field_once() {
        let node = json!({"id":"q", "name":"Search GitHub", "role":"Edit",
            "focused":true, "typeable":true, "rect":[41,55,200,24]});
        let control = json!({"id":"q","role":"Edit","name":"Search GitHub","rect":[41,55,200,24]});
        let mut target = native_view()["nativeTarget"].clone();
        target["app"] = json!("chrome.exe");
        target["path"] = json!("C:\\Browser\\chrome.exe");
        let view = json!({"op":"seen","app":"chrome.exe","nativeTarget":target,"nodes":[node]});
        let req =
            json!({"op":"nativeAction","target":target,"control":control,"id":"q","text":"rust"});
        for (goal, fast) in [
            ("搜索「rust」", false),
            ("在搜索框输入rust", true),
            ("输入「rust」", true),
            ("在当前窗口，请完成一个步骤：在搜索框中搜索 rust", false),
        ] {
            let mut task = Task::new();
            task.step(json!({"op":"start","goal":goal})).unwrap();
            let mut obs = view.clone();
            obs["fast"] = json!(fast);
            let mut reply = task.step(obs).unwrap();
            if !fast {
                assert_eq!(reply["kind"], "plan");
                assert!(!reply["input"].as_str().unwrap().contains("41,55"));
                reply = task.step(json!({"op":"propose","reply":r#"{"action":"type","node":0,"text":"rust"}"#})).unwrap();
            }
            assert_eq!(reply["nativeAction"], true, "{goal}");
            let permit = task.authorize_native(&req).unwrap();
            assert!(permit.selecting && !permit.background && !permit.ribbon);
            assert!(task.authorize_native(&req).is_err());
        }
        for mutation in [
            "missing", "mismatch", "role", "rect", "name", "target", "extra",
        ] {
            let mut task = Task::new();
            task.step(json!({"op":"start","goal":"输入「rust」"}))
                .unwrap();
            task.step(view.clone()).unwrap();
            task.step(
                json!({"op":"propose","reply":r#"{"action":"type","node":0,"text":"rust"}"#}),
            )
            .unwrap();
            let mut invalid = req.clone();
            match mutation {
                "missing" => {
                    invalid.as_object_mut().unwrap().remove("text");
                }
                "mismatch" => invalid["text"] = json!("Rust"),
                "role" => invalid["control"]["role"] = json!("Button"),
                "rect" => invalid["control"]["rect"][2] = json!(201),
                "name" => invalid["control"]["name"] = json!("Search"),
                "target" => invalid["target"]["pid"] = json!(1235),
                _ => invalid["extra"] = json!(true),
            }
            assert!(task.authorize_native(&invalid).is_err(), "{mutation}");
        }
        for case in [
            "passive",
            "wrong text",
            "duplicate",
            "not focused",
            "not typeable",
            "other app",
            "no binding",
            "no rect",
            "address",
            "password",
            "edge",
        ] {
            let mut task = Task::new();
            let mut obs = view.clone();
            let mut goal = "搜索「rust」";
            match case {
                "passive" => goal = "看看搜索框和 rust",
                "wrong text" => goal = "输入「rustacean」",
                "duplicate" => {
                    obs["nodes"]
                        .as_array_mut()
                        .unwrap()
                        .push(json!({"id":"b","role":"Edit","name":"搜索"}));
                }
                "not focused" => obs["nodes"][0]["focused"] = json!(false),
                "not typeable" => obs["nodes"][0]["typeable"] = json!(false),
                "other app" | "edge" => {
                    obs["app"] = json!(if case == "edge" {
                        "msedge.exe"
                    } else {
                        "firefox.exe"
                    });
                    obs["nativeTarget"]["app"] = obs["app"].clone();
                }
                "no binding" => {
                    obs.as_object_mut().unwrap().remove("nativeTarget");
                }
                "no rect" => {
                    obs["nodes"][0].as_object_mut().unwrap().remove("rect");
                }
                "address" => obs["nodes"][0]["name"] = json!("Search or type URL"),
                "password" => obs["nodes"][0]["name"] = json!("Password"),
                _ => unreachable!(),
            }
            task.step(json!({"op":"start","goal":goal})).unwrap();
            let answer = task.step(obs).and_then(|_| {
                task.step(
                    json!({"op":"propose","reply":r#"{"action":"type","node":0,"text":"rust"}"#}),
                )
            });
            if case == "edge" {
                assert_eq!(answer.unwrap()["nativeAction"], true);
            } else {
                assert!(answer.is_err(), "{case}");
                assert!(!task.native_action_pending());
            }
        }
    }

    #[test]
    fn native_action_is_the_authorized_model_click_even_for_an_unlisted_app() {
        let mut view = native_view();
        view.as_object_mut().unwrap().remove("nativeTabs");
        view["app"] = json!("Example.exe");
        view["nativeTarget"]["app"] = json!("Example.exe");
        view["nativeTarget"]["path"] = json!("C:\\Local\\Example.exe");
        let control = json!({"id":"4/6","name":"发送","role":"Button","rect":[80,100,80,30]});
        view["nodes"] = json!([{"id":"4/6","name":"发送","role":"Button"}]);
        let action =
            json!({"op":"nativeAction","target":view["nativeTarget"],"control":control,"id":"4/6"});
        for mutation in ["name", "role", "id", "owner", "valid"] {
            let mut task = Task::new();
            task.step(json!({"op":"start","goal":"帮我发送已准备好的内容"}))
                .unwrap();
            task.step(view.clone()).unwrap();
            let question = task
                .step(json!({"op":"propose","reply":r#"{"action":"click","node":0}"#}))
                .unwrap();
            assert_eq!(question["kind"], "confirm");
            assert!(task.authorize_native(&action).is_err());
            let reply = task.step(json!({"op":"approve"})).unwrap();
            assert_eq!(reply["nativeAction"], true);
            let mut request = action.clone();
            match mutation {
                "name" => request["control"]["name"] = json!("下一页"),
                "role" => request["control"]["role"] = json!("TabItem"),
                "id" => request["control"]["id"] = json!("4/5"),
                "owner" => request["target"]["hwnd"] = json!(43),
                _ => {
                    let permit = task.authorize_native(&request).unwrap();
                    assert!(permit.selecting && !permit.background);
                }
            }
            assert!(task.authorize_native(&request).is_err());
        }
    }

    #[test]
    fn generic_native_controls_require_a_nonvisual_model_decision_for_each_step() {
        for mode in [
            "model",
            "shortcut",
            "visual",
            "no binding",
            "ordered",
            "tab",
        ] {
            let mut task = Task::new();
            let mut view = native_view();
            view.as_object_mut().unwrap().remove("nativeTabs");
            let mut goal = "向后浏览内容";
            let mut name = "下一页";
            let mut role = "Button";
            match mode {
                "visual" => view["visual"] = json!(true),
                "no binding" => {
                    view.as_object_mut().unwrap().remove("nativeTarget");
                }
                "ordered" => {
                    goal =
                        "在 EXCEL.EXE 点击表示下一页的按钮，然后在 WINWORD.EXE 点击表示上一页的按钮"
                }
                "shortcut" => {
                    goal = "下一页";
                    view["fast"] = json!(true);
                }
                "tab" => {
                    name = "视图";
                    role = "TabItem";
                }
                _ => {}
            }
            let control = json!({"id":"1/2","name":name,"role":role,"rect":[50,45,40,20]});
            view["nodes"] = json!([{"id":"1/2","name":name,"role":role}]);
            let req = json!({"op":"nativeAction","target":view["nativeTarget"],"control":control,"id":"1/2"});
            task.step(json!({"op":"start","goal":goal})).unwrap();
            if mode == "ordered" {
                task.step(json!({"op":"switched"})).unwrap();
            }
            let seen = task.step(view);
            if mode == "visual" {
                assert!(seen.is_err());
                continue;
            }
            let mut reply = seen.unwrap();
            if mode != "shortcut" {
                reply = task
                    .step(json!({"op":"propose","reply":r#"{"action":"click","node":0}"#}))
                    .unwrap();
            }
            assert_eq!(reply["kind"], "execute", "{mode}");
            if matches!(mode, "shortcut" | "no binding") {
                assert!(reply.get("nativeAction").is_none());
                assert!(task.authorize_native(&req).is_err());
            } else {
                assert_eq!(reply["nativeAction"], true, "{mode}");
                let permit = task.authorize_native(&req).unwrap();
                assert!(!permit.ribbon && permit.selecting);
                assert_eq!(permit.background, mode == "ordered");
            }
            task.step(json!({"op":"acted"})).unwrap();
            assert!(task.authorize_native(&req).is_err());
        }
    }

    #[test]
    fn native_selection_is_single_use_and_requires_this_steps_model_choice() {
        let mut task = Task::new();
        let view = native_view();
        let select = native_request(&view, Some("1/2"));
        let read = native_request(&view, None);
        task.step(json!({"op":"start","goal":"在当前窗口，依次点击公式、视图选项卡"}))
            .unwrap();
        assert!(task.authorize_native(&read).is_err());
        let plan = task.step(view.clone()).unwrap();
        assert!(!plan["input"].as_str().unwrap().contains("XLMAIN"));
        assert!(task.authorize_native(&select).is_err());
        task.step(json!({"op":"propose","reply":r#"{"action":"click","node":0}"#}))
            .unwrap();
        let allowed = task.authorize_native(&select).unwrap();
        assert!(allowed.selecting);
        assert_eq!((allowed.hwnd, allowed.pid), (42, 567));
        assert!(task.authorize_native(&select).is_err());
        task.step(json!({"op":"acted"})).unwrap();
        assert!(!task.authorize_native(&read).unwrap().selecting);
        task.step(view.clone()).unwrap();
        task.step(json!({"op":"propose","reply":r#"{"action":"click","node":1}"#}))
            .unwrap();
        assert!(task.authorize_native(&select).is_err());
    }

    #[test]
    fn native_ribbons_keep_the_cua_binding_and_scope_reads_to_the_current_step() {
        let mut task = Task::new();
        let excel = native_view();
        let mut word = excel.clone();
        word["app"] = json!("WINWORD.EXE");
        word["nativeTarget"] = json!({"app":"WINWORD.EXE","hwnd":43,"pid":568,
            "started":"133210001234567891","path":"C:\\Office\\WINWORD.EXE","title":"Guide",
            "klass":"OpusApp","x":840,"y":10,"width":800,"height":600});
        word["nativeTabs"][0]["rect"][0] = json!(880);
        word["nativeTabs"][1]["rect"][0] = json!(925);
        let read_excel = native_request(&excel, None);
        let read_word = native_request(&word, None);
        task.step(json!({"op":"start","goal":"在 EXCEL.EXE 点击表示公式的选项卡；然后在 WINWORD.EXE 点击表示视图的选项卡"})).unwrap();
        for (i, view) in [&excel, &word].into_iter().enumerate() {
            task.step(json!({"op":"switched"})).unwrap();
            assert!(task.authorize_native(&read_excel).is_err());
            assert!(task.authorize_native(&read_word).is_err());
            task.step(view.clone()).unwrap();
            let choice = json!({"action":"click","node":i});
            task.step(json!({"op":"propose","reply":choice.to_string()}))
                .unwrap();
            let select = native_request(view, Some(if i == 0 { "1/2" } else { "1/3" }));
            let mut moved = select.clone();
            moved["tabs"][0]["rect"][0] = json!(111);
            assert!(task.authorize_native(&moved).is_err());
            let mut replaced = select.clone();
            replaced["target"]["started"] = json!("133210001234567899");
            assert!(task.authorize_native(&replaced).is_err());
            assert!(task.authorize_native(&select).unwrap().selecting);
            task.step(json!({"op":"acted"})).unwrap();
        }
        assert!(task.authorize_native(&read_excel).is_err());
        assert!(task.authorize_native(&read_word).is_ok());
        assert_eq!(task.step(word).unwrap()["kind"], "done");
        assert!(task.authorize_native(&read_excel).is_ok());
        assert!(task
            .authorize_native(&native_request(&excel, Some("1/2")))
            .is_err());
        let mut foreign = read_excel;
        foreign["target"]["hwnd"] = json!(47);
        assert!(task.authorize_native(&foreign).is_err());
    }

    #[test]
    fn a_visual_general_or_forged_observation_cannot_authorize_native_office() {
        for change in [
            "general",
            "visual",
            "file",
            "wrong role",
            "missing",
            "other",
            "duplicate",
            "wrong id",
        ] {
            let mut task = Task::new();
            let mut view = native_view();
            let mut goal = "在当前窗口，依次点击公式、视图选项卡";
            match change {
                "general" => goal = "选择公式",
                "visual" => view["visual"] = json!(true),
                "file" => view["nativeTabs"][1]["name"] = json!("文件"),
                "wrong role" => view["nodes"][1]["role"] = json!("Button"),
                "missing" => view["nativeTabs"] = Value::Null,
                "other" => {
                    view["app"] = json!("Other.exe");
                    view["nativeTarget"]["app"] = view["app"].clone();
                }
                "duplicate" => view["nativeTabs"][1] = view["nativeTabs"][0].clone(),
                _ => view["nativeTabs"][0]["id"] = json!("9/9"),
            }
            task.step(json!({"op":"start","goal":goal})).unwrap();
            assert!(task.step(view.clone()).is_err(), "{change}");
            assert!(task.authorize_native(&native_request(&view, None)).is_err());
        }
    }

    #[test]
    fn office_routes_only_advance_on_the_requested_tab_receipt() {
        let mut t = Task::new();
        let goal = "在 WINWORD.EXE 点击表示视图的选项卡；然后在 EXCEL.EXE 点击表示数据的选项卡，然后在 WINWORD.EXE 点击表示审阅的选项卡";
        let mut event = t.step(json!({"op":"start","goal":goal})).unwrap();
        for (app, name) in [
            ("WINWORD.EXE", "视图"),
            ("EXCEL.EXE", "数据"),
            ("WINWORD.EXE", "审阅"),
        ] {
            assert_eq!(event, json!({"kind":"switch","app":app}));
            assert_eq!(t.step(json!({"op":"switched"})).unwrap()["kind"], "observe");
            assert_eq!(t.opening_ribbon(), app == "EXCEL.EXE");
            let plan = t
                .step(
                    json!({"op":"seen","fast":true,"app":app.to_ascii_lowercase(),"nodes":[
                        {"id":"txt","role":"Text","name":name},
                        {"id":"home","role":"TabItem","name":"开始"},
                        {"id":"target","role":"TabItem","name":name}
                    ]}),
                )
                .unwrap();
            assert_eq!(plan["kind"], "plan");
            let input: Value = serde_json::from_str(plan["input"].as_str().unwrap()).unwrap();
            assert_eq!(input["remaining"], 1);
            assert_eq!(input["steps"], json!([]));
            assert!(input["goal"].as_str().unwrap().contains(name));
            assert_eq!(input["elements"][1], json!([1, "TabItem", "开始"]));
            assert_eq!(input["elements"][2], json!([2, "TabItem", name]));
            let click = t
                .step(json!({"op":"propose","reply":r#"{"action":"click","node":2}"#}))
                .unwrap();
            assert_eq!(click["action"], json!({"kind":"click","id":"target"}));
            event = t.step(json!({"op":"acted"})).unwrap();
        }
        assert_eq!(event["kind"], "observe");
        let done = t
            .step(json!({"op":"seen","app":"WINWORD.EXE","nodes":[
                {"id":"target","role":"TabItem","name":"审阅"}
            ]}))
            .unwrap();
        assert_eq!(done["kind"], "done");
        assert!(done["message"].as_str().unwrap().contains('3'));
    }

    #[test]
    fn same_window_routes_bind_once_and_finish_after_the_last_ack() {
        for goal in [
            "在当前窗口，依次点击表示公式的选项卡；然后点击表示视图的选项卡；再点击表示审阅的选项卡。",
            "在当前窗口，依次点击公式、视图、审阅选项卡",
            "在当前窗口中按顺序点击「公式」、「视图」、「审阅」选项卡",
            "在 EXCEL.EXE 点击表示公式的选项卡；单击表示视图的选项卡；然后点击表示审阅的选项卡",
        ] {
            let mut t=Task::new();
            let mut out=t.step(json!({"op":"start","goal":goal})).unwrap();
            if goal.contains("EXCEL.EXE") {
                assert_eq!(out["kind"],"switch");
                out=t.step(json!({"op":"switched"})).unwrap();
            }
            let view=json!({"op":"seen","app":"EXCEL.EXE","fast":true,"nodes":[
                {"role":"TabItem","name":"审阅","id":"review"},
                {"role":"TabItem","name":"公式","id":"formula"},
                {"role":"TabItem","name":"视图","id":"view"}
            ]});
            for node in [1,2,0] {
                assert_eq!(out["kind"],"observe");
                let plan=t.step(view.clone()).unwrap();
                assert_eq!(plan["kind"],"plan");
                let input:Value=serde_json::from_str(plan["input"].as_str().unwrap()).unwrap();
                assert_eq!(input["remaining"],1,"{goal}");
                let choice=json!({"action":"click","node":node});
                let result=t.step(json!({"op":"propose","reply":choice.to_string()})).unwrap();
                assert_eq!(result["action"]["id"],view["nodes"][node]["id"]);
                out=t.step(json!({"op":"acted"})).unwrap();
            }
            assert_eq!(t.step(view).unwrap()["kind"],"done");
        }
    }

    #[test]
    fn ribbon_targets_fail_closed_on_ambiguity_or_scope_changes() {
        let goal = "在 EXCEL.EXE 点击表示视图的选项卡；然后点击表示公式的选项卡";
        let start = || {
            let mut t = Task::new();
            assert_eq!(
                t.step(json!({"op":"start","goal":goal})).unwrap()["app"],
                "EXCEL.EXE"
            );
            t.step(json!({"op":"switched"})).unwrap();
            t
        };
        let view = json!({"op":"seen","app":"EXCEL.EXE","nodes":[
            {"id":"match","role":"TabItem","name":"视图"},
            {"id":"other","role":"TabItem","name":"开始"},
            {"id":"wrong","role":"Button","name":"视图"}
        ]});
        for value in ["WINWORD.EXE", "EXCEL.EXE.old"] {
            let mut changed = view.clone();
            changed["app"] = json!(value);
            assert!(start().step(changed).is_err());
        }
        for value in ["视图", "视图 "] {
            let mut duplicate = view.clone();
            duplicate["nodes"][1]["name"] = json!(value);
            assert!(start().step(duplicate).is_err());
        }
        for reply in [
            json!({"action":"click","node":1}),
            json!({"action":"click","node":2}),
            json!({"action":"point","x":30,"y":80,"label":"视图"}),
            json!({"action":"switch","app":"EXCEL.EXE"}),
        ] {
            let mut t = start();
            t.step(view.clone()).unwrap();
            assert!(t
                .step(json!({"op":"propose","reply":reply.to_string()}))
                .is_err());
        }
        let mut t = start();
        let finish = json!({"op":"propose","reply":r#"{"action":"done","message":"完成"}"#});
        t.step(view.clone()).unwrap();
        assert_eq!(t.step(finish.clone()).unwrap()["kind"], "observe");
        assert_eq!(t.step(view).unwrap()["kind"], "plan");
        assert!(t.step(finish).is_err());
        for invalid in [
            "在当前窗口，依次点击公式、文件选项卡",
            "在 EXCEL.EXE 点击表示数据的选项卡；然后点击表示加载项的选项卡",
            "在 EXCEL.EXE 点击表示数据的选项卡；在 Other.exe 点击表示视图的选项卡",
        ] {
            assert!(
                Task::new()
                    .step(json!({"op":"start","goal":invalid}))
                    .is_err(),
                "{invalid}"
            );
        }
    }

    #[test]
    fn general_plans_review_only_implicit_tab_revisits() {
        for (goal, expected) in [
            ("巡览表格中的选项卡并核对", "confirm"),
            ("查看功能区，然后切回公式选项卡", "execute"),
            ("查看功能区，不要切回公式选项卡", "confirm"),
        ] {
            let mut t = Task::new();
            t.step(json!({"op":"start","goal":goal})).unwrap();
            for (i, node) in [0, 1, 0].into_iter().enumerate() {
                let view = json!({"op":"seen","app":"EXCEL.EXE","nodes":[
                    {"id":"formula","role":"TabItem","name":"公式"},
                    {"id":"view","role":"TabItem","name":"视图"}
                ]});
                assert_eq!(t.step(view).unwrap()["kind"], "plan");
                let click = json!({"action":"click","node":node});
                let result = t
                    .step(json!({"op":"propose","reply":click.to_string()}))
                    .unwrap();
                if i == 2 {
                    assert_eq!(result["kind"], expected, "{goal}");
                    if expected == "confirm" {
                        assert_eq!(
                            t.step(json!({"op":"approve"})).unwrap()["action"]["id"],
                            "formula"
                        );
                    }
                } else {
                    assert_eq!(result["kind"], "execute");
                    t.step(json!({"op":"acted"})).unwrap();
                }
            }
        }
    }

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
    fn model_browser_steps_bind_each_exact_destination_to_the_completed_prefix() {
        let proposal = json!({"op":"propose","reply":r#"{"action":"click","node":0}"#});
        let page = |name: &str| {
            json!({"op":"seen","fast":true,"app":"chrome.exe","nodes":[
                {"id":"link","name":name,"role":"Hyperlink"}
            ]})
        };
        for (goal, labels) in [
            (
                "在当前窗口，按照要求逐步点击 GitHub、Explore、Topics。",
                vec!["GitHub", "Explore", "Topics"],
            ),
            ("在当前窗口，请完成一个步骤：点击 GitHub", vec!["GitHub"]),
            ("请执行以下操作：单击 Docs", vec!["Docs"]),
            (
                "在本窗口依次点击 Issues、Pull requests",
                vec!["Issues", "Pull Requests"],
            ),
        ] {
            let mut task = Task::new();
            task.step(json!({"op":"start","goal":goal})).unwrap();
            for label in labels {
                assert_eq!(task.step(page(label)).unwrap()["kind"], "plan");
                assert_eq!(
                    task.step(proposal.clone()).unwrap()["kind"],
                    "execute",
                    "{goal}"
                );
                task.step(json!({"op":"acted"})).unwrap();
            }
        }
        for goal in [
            "看看页面",
            "不要点击 GitHub",
            "在当前窗口，点击 GitHub、删除",
            "在当前窗口，单击 GitHub 后确认",
        ] {
            let mut task = Task::new();
            task.step(json!({"op":"start","goal":goal})).unwrap();
            task.step(page("GitHub")).unwrap();
            assert_eq!(
                task.step(proposal.clone()).unwrap()["kind"],
                "confirm",
                "{goal}"
            );
        }
        let mut task = Task::new();
        task.step(json!({"op":"start","goal":"逐步点击 GitHub、Explore、Topics"}))
            .unwrap();
        task.step(page("Explore")).unwrap();
        assert!(task.step(proposal).is_err());
    }

    #[test]
    fn browser_returns_require_an_exact_unique_navigation_name() {
        let click = json!({"op":"propose","reply":r#"{"action":"click","node":0}"#});
        for (label, name, expected) in [
            ("返回列表", "返回列表", "execute"),
            ("返回首页", "返回首页", "execute"),
            ("Back to list", "Back to List", "execute"),
            ("Back to home", "Back to Home", "execute"),
            ("返回目录", "返回目录", "execute"),
            ("Back to overview", "Back to overview", "execute"),
            ("返回列表并提交", "返回列表并提交", "confirm"),
            (
                "Back to home and delete",
                "Back to home and delete",
                "confirm",
            ),
        ] {
            let mut task = Task::new();
            let goal = format!("在当前窗口，请完成一个步骤：点击「{label}」");
            task.step(json!({"op":"start","goal":goal})).unwrap();
            let reply = task
                .step(json!({"op":"seen","fast":true,"app":"chrome.exe","nodes":[
                    {"id":"a","role":"Button","name":name}
                ]}))
                .unwrap();
            assert_eq!(reply["kind"], "plan");
            assert_eq!(
                task.step(click.clone()).unwrap()["kind"],
                expected,
                "{name}"
            );
        }
        for duplicate in [true, false] {
            let mut task = Task::new();
            task.step(json!({"op":"start","goal":"在当前窗口，请完成一个步骤：点击「返回列表」"}))
                .unwrap();
            let candidates = if duplicate {
                json!([{"id":"a","role":"Button","name":"返回列表"},{"id":"b","role":"Hyperlink","name":"返回列表"}])
            } else {
                json!([{"id":"a","role":"Button","name":"返回列表并付款"}])
            };
            task.step(json!({"op":"seen","app":"msedge.exe","nodes":candidates}))
                .unwrap();
            let proposal = task.step(click.clone());
            if duplicate {
                assert_eq!(proposal.unwrap()["kind"], "confirm");
            } else {
                assert!(proposal.is_err());
            }
        }
    }

    #[test]
    fn browser_navigation_matches_the_spoken_target_on_each_fresh_page() {
        for (app, goal, name, role) in [
            ("chrome.exe", "点击 GitHub", "GitHub", "Hyperlink"),
            ("CHROME.EXE", "在 Chrome 中点击github。", "GitHub", "Button"),
            (
                "msedge.exe",
                "点击 Pull requests",
                "Pull Requests",
                "Hyperlink",
            ),
            ("firefox.exe", "请单击「Topics」", "topics", "Hyperlink"),
            ("chrome.exe", "点击 Trending", "Trending", "Button"),
            ("chrome.exe", "点击 DOCS", "Docs", "Hyperlink"),
            ("chrome.exe", "点击 issues", "Issues", "Hyperlink"),
            (
                "chrome.exe",
                "点击 Repositories",
                "Repositories",
                "Hyperlink",
            ),
        ] {
            let mut t = Task::new();
            t.step(json!({"op":"start","goal":goal})).unwrap();
            let seen = json!({"op":"seen","app":app,"fast":true,"nodes":[
                {"id":"b","name":name,"role":role}
            ]});
            let step = t.step(seen.clone()).unwrap();
            assert_eq!(step["kind"], "execute", "{goal}");
            assert_eq!(step["action"], json!({"kind":"click","id":"b"}));
            t.step(json!({"op":"acted"})).unwrap();
            assert_eq!(t.step(seen).unwrap()["kind"], "done");
        }
        let mut t = Task::new();
        t.step(json!({"op":"start","goal":"点击 github，然后点击 Explore，再点击 Topics"}))
            .unwrap();
        for (id, name) in [
            ("site", "GitHub"),
            ("explore", "Explore"),
            ("topic", "Topics"),
        ] {
            let step = t
                .step(json!({"op":"seen","app":"chrome.exe","fast":true,"nodes":[
                    {"id":id,"role":"Hyperlink","name":name}
                ]}))
                .unwrap();
            assert_eq!(step["action"], json!({"kind":"click","id":id}));
            t.step(json!({"op":"acted"})).unwrap();
        }
    }

    #[test]
    fn browser_clicks_never_silently_substitute_targets_or_approve_unknown_buttons() {
        let click = json!({"op":"propose","reply":r#"{"action":"click","node":0}"#});
        for (app, goal, name) in [
            ("chrome.exe", "点击Connect", "Connect"),
            ("chrome.exe", "点击支付", "支付"),
            ("chrome.exe", "点击「Authorize GitHub」", "Authorize GitHub"),
            ("chrome.exe", "点击「Download GitHub」", "Download GitHub"),
            ("Demo.exe", "点击GitHub", "GitHub"),
            ("chrome.exe", "看看页面", "GitHub"),
            ("chrome.exe", "在 Edge 中点击 GitHub", "GitHub"),
        ] {
            let mut t = Task::new();
            t.step(json!({"op":"start","goal":goal})).unwrap();
            let mut result = t
                .step(json!({"op":"seen","app":app,"fast":true,"nodes":[
                    {"id":"b","role":"Button","name":name}
                ]}))
                .unwrap();
            if result["kind"] == "plan" {
                result = t.step(click.clone()).unwrap();
            }
            assert_eq!(result["kind"], "confirm", "{goal}");
        }
        let mut t = Task::new();
        t.step(json!({"op":"start","goal":"点击 GitHub"})).unwrap();
        let seen = json!({"op":"seen","app":"chrome.exe","fast":true,"nodes":[
            {"id":"a","role":"Button","name":"GitHub"},
            {"id":"b","role":"Hyperlink","name":"GITHUB"}
        ]});
        assert_eq!(t.step(seen).unwrap()["kind"], "plan");
        assert_eq!(t.step(click.clone()).unwrap()["kind"], "confirm");
        let mut t = Task::new();
        t.step(json!({"op":"start","goal":"点击 GitHub"})).unwrap();
        let other = json!({"op":"seen","app":"chrome.exe","fast":true,"nodes":[
            {"id":"other","role":"Button","name":"首页"}
        ]});
        assert_eq!(t.step(other).unwrap()["kind"], "plan");
        assert!(t.step(click).is_err());
    }

    #[test]
    fn browser_search_only_fills_a_unique_matching_field_with_the_requested_query() {
        let search = |name: &str, query: &str, duplicate: bool, writable: bool| {
            let mut task = Task::new();
            task.step(json!({"op":"start","goal":"在搜索框中搜索 Rust"}))
                .unwrap();
            let mut fields = vec![
                json!({"id":"a","role":"Edit","name":name,"typeable":writable,"focused":true}),
            ];
            if duplicate {
                fields.push(json!({"id":"b","role":"Edit","name":"Search"}));
            }
            task.step(json!({"op":"seen","app":"chrome.exe","nodes":fields}))
                .unwrap();
            let proposal = json!({"action":"type","node":0,"text":query});
            task.step(json!({"op":"propose","reply":proposal.to_string()}))
        };
        for name in ["搜索框", "Search", "Search GitHub"] {
            let result = search(name, "Rust", false, true).unwrap();
            assert_eq!(
                result["action"],
                json!({"kind":"type","id":"a","text":"Rust"})
            );
        }
        for name in ["地址栏", "Search or type URL", "消息", "提交", "Log out"] {
            assert_eq!(
                search(name, "Rust", false, true).unwrap()["kind"],
                "confirm",
                "{name}"
            );
        }
        assert_eq!(
            search("Search", "Rust", true, true).unwrap()["kind"],
            "confirm"
        );
        assert_eq!(
            search("搜索框", "Rus", false, true).unwrap()["kind"],
            "confirm"
        );
        assert!(search("搜索框", "Rust", false, false).is_err());
        assert!(search("密码", "Rust", false, true).is_err());
    }

    #[test]
    fn quoted_search_can_be_filled_but_sending_still_requires_review() {
        let goal = "搜索「天气」后发送";
        let seen = |label: &str| {
            json!({"op":"seen","app":"Example.exe","nodes":[
                {"id":"q","role":"Edit","name":label,"focused":true,"typeable":true},
                {"id":"send","role":"Button","name":"发送"}
            ]})
        };
        for (name, text) in [("搜索", "天气"), ("消息", "天气"), ("搜索", "天")] {
            let mut task = Task::new();
            task.step(json!({"op":"start","goal":goal})).unwrap();
            task.step(seen(name)).unwrap();
            let input = json!({"action":"type","node":0,"text":text});
            let step = task
                .step(json!({"op":"propose","reply":input.to_string()}))
                .unwrap();
            if name != "搜索" || text != "天气" {
                assert_eq!(step["kind"], "confirm");
                continue;
            }
            assert_eq!(step["kind"], "execute");
            task.step(json!({"op":"acted"})).unwrap();
            task.step(seen(name)).unwrap();
            let send = json!({"action":"click","node":1});
            let review = task
                .step(json!({"op":"propose","reply":send.to_string()}))
                .unwrap();
            assert_eq!(review["kind"], "confirm");
            assert!(review["prompt"].as_str().unwrap().contains("发送"));
        }
        assert_eq!(search_query("搜索“天气”然后发送。"), Some("天气"));
        assert_eq!(search_query("搜索「天气」再发送"), Some("天气"));
        for goal in [
            "搜索「天气」后发送给我",
            "搜索「天气”后发送",
            "搜索天气后发送",
        ] {
            assert_ne!(search_query(goal), Some("天气"));
        }
    }

    #[test]
    fn destructive_navigation_labels_and_credentials_never_inherit_a_safe_role() {
        for name in [
            "Merge pull request",
            "Fork",
            "Log out",
            "Sign up",
            "合并请求",
            "绑定账号",
        ] {
            let mut task = Task::new();
            task.step(json!({"op":"start","goal":format!("点击「{name}」")}))
                .unwrap();
            let step = task
                .step(json!({"op":"seen","app":"chrome.exe","fast":true,"nodes":[
                    {"id":"b","role":"ListItem","name":name}
                ]}))
                .unwrap();
            assert_eq!(step["kind"], "confirm", "{name}");
        }
        for name in [
            "Verification code",
            "Passphrase",
            "Recovery code",
            "恢复密钥",
        ] {
            let mut task = Task::new();
            task.step(json!({"op":"start","goal":format!("点击「{name}」")}))
                .unwrap();
            assert!(task
                .step(json!({"op":"seen","app":"chrome.exe","fast":true,"nodes":[
                    {"id":"b","role":"Edit","name":name}
                ]}))
                .is_err());
        }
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
    fn page_scroll_shortcuts_and_general_plans_follow_the_same_direction_once() {
        let seen = |app: &str| {
            json!({"op":"seen","app":app,"fast":true,"nodes":[
            {"id":"p","role":"Pane","name":"页面","scrollable":true},
            {"id":"b","role":"Button","name":"下一页"}]})
        };
        let scroll = |lines: i32| json!({"op":"propose","reply":json!({"action":"scroll","node":0,"lines":lines}).to_string()});
        let start = |goal: &str, app: &str| {
            let mut task = Task::new();
            task.step(json!({"op":"start","goal":goal,"general":true}))
                .unwrap();
            assert_eq!(task.step(seen(app)).unwrap()["kind"], "plan");
            task
        };
        for (goal, app, lines) in [
            ("在 Chrome 往下滚动一下", "chrome.exe", -1),
            ("请帮我将 Edge 页面往上翻一页", "msedge.exe", 3),
            ("把当前网页往下滚动", "chrome.exe", -1),
            ("网页往下翻一屏", "msedge.exe", -3),
            ("在浏览器里向下滚动", "msedge.exe", -1),
            ("把 Chrome 的网页往下滚动", "chrome.exe", -1),
            ("当前网页向上滚动一下", "chrome.exe", 1),
            ("向下滚动", "Demo.exe", -1),
        ] {
            let mut local = Task::new();
            local.step(json!({"op":"start","goal":goal})).unwrap();
            let expected = json!({"kind":"scroll","id":"p","lines":lines});
            assert_eq!(local.step(seen(app)).unwrap()["action"], expected, "{goal}");
            let mut t = start(goal, app);
            assert_eq!(t.step(scroll(lines)).unwrap()["action"], expected, "{goal}");
            t.step(json!({"op":"acted"})).unwrap();
            t.step(seen(app)).unwrap();
            assert!(t.step(scroll(lines)).is_err(), "{goal}");
            assert!(start(goal, app).step(scroll(-lines)).is_err(), "{goal}");
            assert!(
                start(goal, app)
                    .step(json!({"op":"propose","reply":r#"{"action":"click","node":1}"#}))
                    .is_err(),
                "{goal}"
            );
        }
        assert!(start("在 Chrome 往下滚动", "msedge.exe")
            .step(scroll(-1))
            .is_err());
        for goal in ["不要向下滚动", "搜索「往下滚动」", "向上滚动后再往下滚动"]
        {
            let mut t = Task::new();
            t.step(json!({"op":"start","goal":goal})).unwrap();
            assert_eq!(
                t.step(seen("chrome.exe")).unwrap()["kind"],
                "plan",
                "{goal}"
            );
        }
    }

    #[test]
    fn refresh_replaces_uncommitted_nodes_only_and_preserves_progress() {
        let mut t = Task::new();
        t.step(json!({"op":"start","goal":"打开通知","general":true}))
            .unwrap();
        let seen = json!({"op":"seen","app":"Reader.exe","visual":true,"nodes":[{"id":"old","role":"CheckBox","name":"通知","checked":false}]});
        let plan = t.step(seen.clone()).unwrap();
        assert!(plan["input"].as_str().unwrap().contains("checked=false"));
        let fresh = json!({"op":"refresh","app":"Reader.exe","visual":true,"nodes":[{"id":"new","role":"TabItem","name":"通知","selected":false,"expanded":true}]});
        let plan = t.step(fresh.clone()).unwrap();
        assert!(plan["input"].as_str().unwrap().contains("expanded=true"));
        assert!(plan["input"].as_str().unwrap().contains("selected=false"));
        assert_eq!(plan["count"], 0);
        let action = t
            .step(json!({"op":"propose","reply":r#"{"action":"click","node":0}"#}))
            .unwrap();
        assert_eq!(action["action"]["id"], "new");
        t.step(json!({"op":"acted"})).unwrap();
        t.step(seen).unwrap();
        assert_eq!(t.step(fresh.clone()).unwrap()["count"], 1);
        assert!(t.step(fresh).is_err());
    }

    #[test]
    fn refresh_cannot_rebind_or_replace_an_approval() {
        for change in ["app", "mode", "pending", "malformed"] {
            let mut t = Task::new();
            t.step(json!({"op":"start","goal":"查看详情","general":true}))
                .unwrap();
            let mut req = json!({"op":"seen","app":"Reader.exe","nodes":[{"id":"x","role":"Button","name":"删除"}]});
            t.step(req.clone()).unwrap();
            req["op"] = json!("refresh");
            match change {
                "app" => req["app"] = json!("Other.exe"),
                "mode" => req["visual"] = json!(true),
                "malformed" => req["nodes"][0]["checked"] = json!("yes"),
                _ => assert_eq!(
                    t.step(json!({"op":"propose","reply":r#"{"action":"click","node":0}"#}))
                        .unwrap()["kind"],
                    "confirm"
                ),
            }
            assert!(t.step(req).is_err());
        }
    }

    #[test]
    fn changing_pages_outlive_the_history_window_without_losing_the_total() {
        let mut t = Task::new();
        t.step(json!({"op":"start","goal":"逐页浏览到结尾","general":true}))
            .unwrap();
        for page in 0..70 {
            let seen = json!({"op":"seen","app":"Reader.exe","nodes":[{"id":"page","role":"Pane","name":format!("Page {page}"),"scrollable":true}]});
            let plan = t.step(seen).unwrap();
            let input: Value = serde_json::from_str(plan["input"].as_str().unwrap()).unwrap();
            assert_eq!(input["steps"].as_array().unwrap().len(), page.min(32));
            assert_eq!(plan["count"], page);
            let scroll =
                json!({"op":"propose","reply":r#"{"action":"scroll","node":0,"lines":-1}"#});
            assert_eq!(t.step(scroll).unwrap()["kind"], "execute");
            t.step(json!({"op":"acted"})).unwrap();
        }
        t.step(json!({"op":"seen","app":"Reader.exe","nodes":[{"id":"end","role":"Text","name":"End"}]})).unwrap();
        let done = t.step(json!({"op":"propose","reply":r#"{"action":"done","status":"completed","message":"已到达"}"#})).unwrap();
        assert_eq!(done["status"], "verify");
        assert_eq!(done["count"], 70);
    }

    #[test]
    fn bounded_scroll_budget_and_password_rejection() {
        let mut t = Task::new();
        t.step(json!({"op":"start","goal":"浏览"})).unwrap();
        let seen = json!({"op":"seen","app":"Example.exe","nodes":[{"id":"a","role":"Pane","name":"列表","scrollable":true}]});
        let scroll = json!({"op":"propose","reply":r#"{"action":"scroll","node":0,"lines":-1}"#});
        for _ in 0..16 {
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
