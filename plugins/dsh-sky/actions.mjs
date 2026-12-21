import { win32 } from "node:path";
import { execFile, spawn } from "node:child_process";
import { isDeepStrictEqual, promisify } from "node:util";
import { controlPolicy } from "./control-mode.mjs";

const catalog = [
  {
    id: "wechat",
    label: "微信",
    names: ["WeChat", "Weixin", "微信电脑版"],
    files: ["weixin.exe", "wechat.exe"],
  },
  {
    id: "notepad",
    label: "记事本",
    names: ["Notepad", "Windows 记事本"],
    files: ["notepad.exe"],
  },
  {
    id: "calculator",
    label: "计算器",
    names: ["Calculator", "Windows 计算器"],
    files: ["calc.exe", "calculator.exe", "calculatorapp.exe"],
  },
  {
    id: "chrome",
    label: "Google Chrome",
    names: [
      "Chrome",
      "Chrome浏览器",
      "Chrome 浏览器",
      "谷歌浏览器",
      "谷歌 Chrome",
    ],
    files: ["chrome.exe"],
  },
  {
    id: "edge",
    label: "Microsoft Edge",
    names: ["Edge", "Edge浏览器", "Edge 浏览器", "微软 Edge", "微软浏览器"],
    files: ["msedge.exe"],
  },
];
const pending = new WeakSet();
const githubHome = Object.freeze(["https://github.com/"]);
const unknownAccess =
  "无法确认 Harness 的应用授权状态，请检查自动电脑操作设置。";
const denied = "Harness 已拒绝此应用的访问，未执行操作。";
const executable = (name) =>
  typeof name === "string" &&
  name === name.trim() &&
  /^[^\\/:*?"<>|\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+\.exe$/iu.test(name);
const installedPath = (value) =>
  typeof value === "string" &&
  /^[a-zA-Z]:\\[^:*?"<>|\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+$/u.test(value) &&
  win32.normalize(value) === value &&
  executable(win32.basename(value));
const normalize = (name) =>
  name.normalize("NFKC").trim().replace(/ +/g, " ").toLowerCase();
function byName(name) {
  return catalog.find((app) =>
    [app.label, ...app.names].some(
      (alias) => normalize(alias) === normalize(name),
    ),
  );
}

// A category is for discovery only. It is deliberately absent from the
// launch catalog, and two visible browser windows always require a choice.
const browsers = new Set([
  "chrome.exe",
  "msedge.exe",
  "firefox.exe",
  "brave.exe",
  "opera.exe",
  "vivaldi.exe",
]);
const browser = (name) => ["浏览器", "browser"].includes(normalize(name));
// The native browser shortcuts recognize only these two catalog entries.
const browserScopes = new Set(
  catalog
    .filter(({ id }) => id === "chrome" || id === "edge")
    .flatMap(({ label, names, files }) => [label, ...names, ...files])
    .map((name) => name.toLowerCase()),
);
const browserTarget = (name) =>
  name === "浏览器" || browserScopes.has(name.toLowerCase());
const aliases = [
  ...catalog.flatMap((app) => [app.label, ...app.names]),
  "浏览器",
  "browser",
]
  .map(normalize)
  .sort((a, b) => b.length - a.length);
const manual = (reason) => ({ kind: "manual", reason });
// Reserve only a complete spoken destination. Leave "click GitHub" to
// the control planner and "github.exe" to explicit process selection.
export function opensGitHub(text) {
  return (
    typeof text === "string" &&
    text.length <= 64 &&
    !/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(text) &&
    /^(?:(?:请 *)?(?:帮我 *)?打开(?:一下)? *|open +)git *hub(?: *官网)?[。.!！]?$/i.test(
      text.trim(),
    )
  );
}
const targetPrefix =
  /^(?:(?:切换到|切换至|切到|进入|打开|转到|使用|切至|回到|返回|在|用|去|到)\s*|(?:go to|switch to|open|in|on)\s+)/i;
// A task on the site may inspect an open browser. It neither launches the
// github.exe desktop app nor authorizes navigation to an arbitrary URL.
const githubTask =
  /^(?:去|到|在|前往|进入|打开|访问)\s*git\s*hub(?=\s|[，,；;]|上|里|中|的|官网|网站|搜索|查找|找到|查看|点击)/iu;
const viewingTarget = /^查看.+(?:里|中|内|窗口)/u;
const targetSuffix =
  /^(?:$|\s|[，。、,；;!?？！：:]|里|中|内|上|下|的|窗口|搜索|搜一下|查找|找到|浏览器|查看|点击|单击|输入|写下|写入|填入|填写|键入|粘贴|滚动|然后|和|与|并|执行)/;
const quoted =
  /「[^「」]*」|“[^“”]*”|"[^"]*"|‘[^‘’]*’|'[^']*'|『[^『』]*』|《[^《》]*》|`[^`]*`|＂[^＂]*＂|＇[^＇]*＇/gu;
// In “搜索框里输入：…” the literal starts at 输入, not at the field label.
const dataVerb =
  /(?:(?:搜索|查找|输入)[框栏][里中内]?\s*)?(?:输入|填写|填[进到入]|键入|写[下进到入]|搜索|搜一下|查找|打字|粘贴|复制到|整理到|录入到)/u;
const literalLead =
  /^(?:(?:以下|如下|下列|这段|这句)\s*(?:文本|文字|内容|字符)?\s*[：:]?|(?:文本|文字|内容|字符|关键词|搜索词)?\s*[：:])\s*/u;
function hasPeer(rest) {
  if (/^(?:和|与|或|以及|及|跟|还是|[、/／+|]|and\b|or\b)/i.test(rest))
    return true;
  return /^[，,；;]/.test(rest) && !!appToken(rest.slice(1), false);
}

// Mask literal values before looking for app names. After a text-entry or
// search verb, only a separate, explicit direction can start a new scope.
function switchText(text) {
  const plain = text.replace(quoted, "\0").replace(/ +/g, " ");
  if (
    /[「」“”"‘’'『』《》`＂＇]|不要|不许|禁止|别(?:再|去|在|切|把|用|打开)|取消/u.test(
      plain,
    )
  )
    return "";
  const transfer = transferWindows(plain);
  if (transfer) return plain;
  if (transfer === null) return "";
  const clauses = plain.split(
    /(?=[，,；;。]\s*(?:然后|再|接着|最后)?\s*(?:切换?[到至]|回到|返回|在|用|去|到))/u,
  );
  let command = "";
  for (const clause of clauses) {
    const verb = dataVerb.exec(clause);
    if (!verb) {
      command += clause;
      continue;
    }
    const at = verb.index + verb[0].length;
    command += clause.slice(0, at);
    // A colon or "以下文本" introduces a literal that may contain commas
    // and even whole instructions. Only a closing quote delimits that value.
    const value = clause.slice(at).trim();
    const lead = literalLead.exec(value);
    if (lead && value.slice(lead[0].length) !== "\0") break;
  }
  return command;
}
function appToken(input, allowStem, transferSource = false) {
  const text = normalize(input);
  const stem = /^([a-z0-9_+-][a-z0-9_+.-]{0,59})/i.exec(text)?.[1];
  const boundary = (suffix) =>
    targetSuffix.test(suffix) || (transferSource && readObject.test(suffix));
  const exact =
    stem &&
    (boundary(text.slice(stem.length)) ||
      (transferSource && visualObject.test(text.slice(stem.length)))) &&
    !text.slice(stem.length).trimStart().startsWith("浏览器");
  if (exact && stem.endsWith(".exe")) return stem;
  const alias = aliases.find(
    (word) => text.startsWith(word) && boundary(text.slice(word.length)),
  );
  if (alias) return alias;
  return allowStem && exact && /^[a-z][a-z0-9_-]{1,31}$/.test(stem)
    ? stem
    : undefined;
}
function appPrefix(input, allowStem) {
  const alias = appToken(input, allowStem);
  if (!alias || !aliases.includes(alias)) return alias;
  const app = byName(alias);
  if (!app) return "浏览器";
  if (app.id === "edge") return "Edge";
  if (app.id === "chrome") return "Chrome";
  return app.label;
}

// "把浏览器里的标题填进记事本" names the source and destination, in that
// order. A quoted title or another word in the object is not an app grant.
// Return undefined for other commands, null for an unsafe transfer. The
// latter must not be reinterpreted as an ordinary single-window request.
const transferVerb =
  /填写到|写[进到入]|填[进到入]|复制到|粘贴到|整理到|输入到|录入到/u;
const readObject =
  /^(?:[里中内]\s*)?(?:找出|找到|查看|看看|看一下|看下|读取|提取)\s*/u;
const visualObject =
  /^\p{Script=Han}{0,10}(?:卡片?|面板|区域|方框)[里中内上的]/u;

// One explicit pair of windows, never an app name obtained from a field.
// The same literal labels must be present in both windows.
export function formTransfer(goal) {
  const match =
    /^(?:把|将)\s*(.+?)\s*(?:[里中内]的?|的)\s*([^，,。；;]+?)\s*分别填[入到进]\s*(.+?)\s*的同名字段[。.]?$/u.exec(
      windowCommand(goal),
    );
  if (!match) return;
  const [, source, list, destination] = match;
  const fields = list.split(/\s*[、和与]\s*/u);
  if (
    fields.length < 2 ||
    fields.length > 4 ||
    fields.some(
      (field) =>
        !/^(?:项目名(?:称)?|项目编号|标题|正文|备注|名称)$/u.test(field),
    ) ||
    new Set(fields.map((field) => (field === "项目名称" ? "项目名" : field)))
      .size !== fields.length ||
    ![source, destination].every(
      (name) => name.length <= 32 && appToken(name, false) === normalize(name),
    ) ||
    taskAppKey(source) === taskAppKey(destination)
  )
    return;
  return { source, destination, fields };
}

function transferWindows(command) {
  const form = formTransfer(command);
  if (form) return [form.source, form.destination];
  const source =
    /^(?:把|将|从|在|看看|看一下|看下|查看|看|读取|找出|找到)\s*(.+)$/u.exec(
      command,
    )?.[1];
  if (!source) return;
  const from = appToken(source, false, true);
  if (!from) return;
  // One read followed by one write. Never scan into input or search data
  // looking for a later application, even when it sounds like an instruction.
  const parts = source.slice(from.length).split(transferVerb);
  if (parts.length === 1 || nextScope.test(parts[0])) return;
  const object = parts[0]
    .trim()
    .replace(
      /(?:[，,。；;]\s*)?(?:(?:然后|接着|最后)\s*)?再?\s*(?:(?:把|将)(?:它|其))?$/u,
      "",
    )
    .trim();
  if (!readObject.test(object)) {
    if (command.startsWith("在")) return;
    if (
      !/^(?:里|中|内|上|的|窗口).+/u.test(object) &&
      !visualObject.test(object)
    )
      return;
  }
  if (
    parts.length !== 2 ||
    hasPeer(object) ||
    /[不别勿？?或和与、]|禁止|取消|还是|如果|假如|是否|怎么|能否|可能|也许|吗[。！!]?$/u.test(
      source,
    ) ||
    /[，,。；;：:/\\]|输入(?!框)|键入|填写|写下|粘贴|打字|搜索(?!结果|框)|搜一下|查找/u.test(
      object,
    )
  )
    return null;
  const destination = parts[1].trim();
  if (/[，,；;：:/\\]|。./u.test(destination)) return null;
  const to = appToken(destination, false);
  if (to && !hasPeer(destination.slice(to.length).trimStart()))
    return [source.slice(0, from.length), destination.slice(0, to.length)];
  return null;
}

// Match switches only at a target boundary. A model cannot turn text to
// enter (or part of a longer name) into authority to select another app.
function namedSwitch(text, name) {
  if (
    typeof name !== "string" ||
    !name.trim() ||
    name.length > 64 ||
    /[\\/:*?"<>|]/.test(name)
  )
    return false;
  const command = normalize(switchText(text)),
    key = normalize(name);
  if (!key) return false;
  const transfer = transferWindows(command);
  if (transfer) return transfer.includes(key);
  if (viewingTarget.test(command) && taskTarget(command) === key) return true;
  // Do not reinterpret a rejected "把…写到…" as an unrelated "到…" switch.
  if (/^(?:把|将)/u.test(command)) return false;
  for (
    let pos = command.indexOf(key);
    pos >= 0;
    pos = command.indexOf(key, pos + 1)
  ) {
    const prefix = command.slice(0, pos).trimEnd();
    const suffix = command.slice(pos + key.length);
    if (suffix.trimStart().startsWith("浏览器") && !byName(key)) continue;
    if (
      /(?:^|[、,，。:：;；]|和|与|切换?[到至]|回到|返回|进入|打开|转到|使用|在|用|去|(?:^|[,，。;；]|然后|再|接着|最后)\s*到|\b(?:go to|switch to|return to|open|in|on|and))$/.test(
        prefix,
      ) &&
      targetSuffix.test(suffix)
    )
      return true;
  }
  return false;
}

function rawCommand(goal) {
  if (
    typeof goal !== "string" ||
    !goal.trim() ||
    goal.length > 500 ||
    !goal.isWellFormed() ||
    /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(goal)
  )
    return "";
  return goal.trim();
}

function windowCommand(goal) {
  return rawCommand(goal).replace(
    /^(?:(?:请你?|麻烦你?|你?(?:帮我|帮忙|替我|给我)|先)\s*)+/u,
    "",
  );
}

// A single page movement may name a browser before the page itself. Match
// the full subject so that search terms, additional apps and prose stay out.
function pageScrollTarget(command) {
  if (/^[上下]滚[。.!！]*$/u.test(command)) return { kind: "current" };
  const move =
    /(?:往|向)[上下](?:滚动?|翻|滑动)(?:一(?:下|屏|页|个屏幕))?[。.!！]*$/u.exec(
      command,
    );
  if (!move) return;
  const subject = command
    .slice(0, move.index)
    .replace(/^[在用把将]\s*/u, "")
    .trim();
  if (!subject || /^这(?:一)?页$/u.test(subject)) return { kind: "current" };
  const name = subject
    .replace(/[里中内上]+$/u, "")
    .trimEnd()
    .replace(/(?:的\s*)?(?:当前|这个|本)?(?:网页|页面)$/u, "")
    .trimEnd();
  if (!name) return { kind: "current" };
  if (browserTarget(name)) return { kind: "app", name };
}

export function isPageScroll(goal) {
  return !!pageScrollTarget(windowCommand(goal));
}

function browserStep(goal) {
  return rawCommand(goal)
    .replace(/。$/u, "")
    .replace(
      /^在?(?:当前窗口|本窗口|这个窗口)[中内里]?\s*[，,]?\s*(?:依次|按顺序)?\s*/u,
      "",
    )
    .replace(/^请?\s*(?:帮我)?\s*/u, "")
    .replace(/^(?:完成|执行)(?:一个|以下|这个)(?:步骤|操作|任务)[：:]\s*/u, "")
    .trim();
}

// Match browser_step and the unquoted branch of ordinal_click in task.rs.
// Quoted labels stay literal even when they look like relative positions.
export function isResultClick(goal) {
  return resultPosition(goal) !== undefined;
}
export function resultPosition(goal) {
  const command = browserStep(goal);
  const click = /^(.*?)(?:点击|单击)\s*(.*)$/u.exec(command);
  if (!click) return;
  const scope = click[1]
    .replace(/^[在用]/u, "")
    .trim()
    .replace(/[中里内]+$/u, "")
    .trimEnd();
  if (scope && !browserTarget(scope)) return;
  const ordinal =
    /^(搜索结果[里内中]?的?)?第(10|[1-9一二三四五六七八九十])[个条项](.*)$/u.exec(
      click[2],
    );
  if (!ordinal) return;
  const [, context, rank, suffix] = ordinal;
  const endings = context
    ? ["", "链接", "普通链接"]
    : ["搜索结果", "搜索结果的链接", "链接"];
  if (!endings.includes(suffix)) return;
  return Number(rank) || "一二三四五六七八九十".indexOf(rank) + 1;
}

// Split after the closing quote, never at punctuation inside the query.
// Keep unquoted data subject to the same limits as scoped_query in task.rs.
function searchClauses(input) {
  const text = input.trim();
  const close = {
    "「": "」",
    "“": "”",
    "‘": "’",
    "『": "』",
    '"': '"',
    "'": "'",
  }[text[0]];
  let query, rest;
  if (close) {
    const end = text.indexOf(close, 1);
    if (end < 0) return;
    query = text.slice(1, end);
    if (query.includes(text[0])) return;
    rest = text.slice(end + 1).trimStart();
  } else {
    const end = text.search(/[，,；;]/u);
    if (end < 0) return;
    query = text.slice(0, end).trimEnd();
    if (
      !/^[\p{Alphabetic}\p{N} _.-]+$/u.test(query) ||
      /然后|之后|接着|或|并|再|如果|点击|单击|提交|发送|回车|切换|按下|打开| (?:then|or|and) /i.test(
        query,
      )
    )
      return;
    rest = text.slice(end);
  }
  if (!query.trim() || [...query].length > 64 || !/^[，,；;]/u.test(rest))
    return;
  const steps = rest
    .slice(1)
    .split(/[，,；;]/u)
    .map((part) => part.trim().replace(/^(?:然后|再|接着|最后)\s*/u, ""));
  return { query, steps };
}

// A hint for planning within the already selected window. Rust validates
// the original command and each action independently.
export function browserSearchPlan(goal, app) {
  if (typeof app !== "string" || !/^(?:chrome|msedge)\.exe$/i.test(app)) return;
  const command = browserStep(goal);
  if (/不要|取消|禁止|别|不能|不许|或者|[？?]/u.test(command)) return;
  const start = /^[在用](.*?)搜索(.*)$/u.exec(command);
  if (!start) return;
  let [, scope, input] = start;
  if (input.startsWith("框")) {
    scope = scope.trimEnd().replace(/[的在]+$/u, "");
    const field = /^框\s*[中里内]*\s*(?:输入|搜索|填写)(.*)$/u.exec(input);
    if (!field) return;
    input = field[1];
  }
  scope = scope
    .trim()
    .replace(/[里中内]+$/u, "")
    .trimEnd();
  if (!browserTarget(scope) || !matchesApplication(scope, app)) return;
  const clauses = searchClauses(input);
  if (!clauses) return;
  const { query, steps } = clauses;
  const submit = /^(?:点击|单击)\s*(?:搜索按钮|搜索|search)$/i.test(steps[0]);
  if (steps.length !== (submit ? 3 : 2)) return;
  const result = steps.at(-2);
  if (!/^(?:点击|单击)/u.test(result)) return;
  const rank = resultPosition(result);
  const move = steps.at(-1);
  if (!rank || pageScrollTarget(move)?.kind !== "current") return;
  const direction = /^下滚|[向往]下/u.test(move) ? -1 : 1;
  const lines = /一(?:页|屏|个屏幕)/u.test(move) ? 3 * direction : direction;
  return { query, rank, lines, submit };
}

// Rust appends a receipt only after dispatch. A focus click before the
// single write is optional. Waits and model proposals are never receipts.
export function browserSearchPhase(plan, app, steps) {
  if (!plan || !Array.isArray(steps)) return;
  const click = (i) =>
    typeof steps[i] === "string" && steps[i].startsWith(app + " 点击 ");
  let i = click(0) ? 1 : 0;
  if (i === steps.length) return "entry";
  if (typeof steps[i] !== "string" || !steps[i].startsWith(app + " 填写 "))
    return;
  i++;
  if (plan.submit) {
    if (i === steps.length) return "submit";
    if (!click(i) || !/ 点击 (?:search|搜索)$/i.test(steps[i])) return;
    i++;
  }
  if (i === steps.length) return "result";
  if (!click(i)) return;
  i++;
  if (i === steps.length) return "scroll";
  if (i + 1 === steps.length && steps[i] === app + " 滚动 " + plan.lines)
    return "inspect";
}

const nextScope =
  /(?:然后|再|接着|最后|[，,；;])\s*(?=切换?[到至]|回到|返回|在|用|去|到)/u;
function taskTarget(clause) {
  if (githubTask.test(clause)) return;
  const text = viewingTarget.test(clause)
    ? clause.slice(2).trim()
    : clause.replace(targetPrefix, "");
  const token = appToken(text, text !== clause);
  if (!token || hasPeer(text.slice(token.length).trimStart())) return;
  return text.slice(0, token.length);
}

// Limit the destination-only plan to a direct transfer ending in an app
// or a single field. Further actions in the goal need the general planner.
export function isDirectTransfer(goal) {
  const command = switchText(windowCommand(goal));
  const pair = transferWindows(command);
  if (!pair) return false;
  const end = command
    .split(transferVerb)[1]
    .trim()
    .slice(pair[1].length)
    .trim();
  return /^(?:(?:里|中|内)?的?\s*(?:项目名(?:称)?|项目编号|名称|标题|正文|草稿|备注|文本|project (?:name|code|title)|name|title|body|draft|notes|text)(?:输入框|编辑框|文本框|字段|框)?)?[。.！!]?$/iu.test(
    end,
  );
}

// Only the planner's initial observation has a sequence. Keep discovery and
// later switches subject to the same name, eligibility and uniqueness checks.
export function firstTaskWindow(goal) {
  const command = switchText(windowCommand(goal));
  const transfer = transferWindows(command);
  if (transfer) return transfer[0];
  if (!targetPrefix.test(command) || !nextScope.test(command)) return;
  const name = taskTarget(command);
  if (name && namedSwitch(command, name)) return name;
}

function taskAppKey(name) {
  if (browser(name)) return "浏览器";
  const lower = name.toLowerCase();
  const file = lower.endsWith(".exe") ? lower : lower + ".exe";
  const app = byName(name) ?? catalog.find((item) => item.files.includes(file));
  return app?.files[0] ?? file;
}

// Names for discovery only. The caller must still resolve each window and
// check its identity, access policy and user consent before use.
export function taskWindows(goal) {
  const request = windowCommand(goal);
  const page = pageScrollTarget(request);
  if (page) return page.name ? [page.name] : [];
  const command = switchText(request);
  const transfer = transferWindows(command);
  const targets = transfer ?? command.split(nextScope).map(taskTarget);
  if (
    !transfer &&
    !firstTaskWindow(goal) &&
    (targets.length !== 1 || windowSelector(goal).kind !== "app")
  )
    return [];
  const names = new Map();
  for (const name of targets) {
    if (!name || windowSelector(goal, name).kind !== "app") break;
    const key = taskAppKey(name);
    if (!names.has(key)) names.set(key, name);
  }
  return [...names.values()];
}

// Parse only a leading target. A name inside “输入微信” or a document
// containing the word “Edge” is data, never a request to switch apps.
export function windowSelector(goal, name) {
  const command = windowCommand(goal);
  if (!command) return manual("unknown");
  const page = pageScrollTarget(command);
  if (page) {
    if (name === undefined) return page;
    return page.name &&
      typeof name === "string" &&
      normalize(name) === normalize(page.name)
      ? { kind: "app", name }
      : manual("unknown");
  }
  if (opensGitHub(command)) return { kind: "current" };
  if (githubTask.test(command)) {
    if (name === undefined) return { kind: "app", name: "浏览器" };
    if (typeof name === "string" && /^git\s*hub$/i.test(normalize(name)))
      return manual("unknown");
  }
  const initial = command.replace(targetPrefix, "");
  const first = appToken(initial, false);
  if (
    first &&
    browserTarget(first) &&
    hasPeer(initial.slice(first.length).trimStart())
  )
    return manual("ambiguous");
  if (name !== undefined)
    return namedSwitch(command, name)
      ? { kind: "app", name }
      : manual("unknown");
  const here =
    /^(?:(?:在|把|将|调大|调小|放大|缩小)\s*)?(?:(?:当前|这个|本)(?:窗口|应用)|(?:当前|这个|本)?(?:网页|页面|界面)|这页|这里|搜索框|输入框|编辑框|列表中)/u.exec(
      command,
    );
  if (here) {
    if (hasPeer(command.slice(here[0].length).trimStart()))
      return manual("ambiguous");
    if (!switchText(command)) return manual("unknown");
    return { kind: "current" };
  }
  const viewing = viewingTarget.test(command);
  const text = viewing
    ? command.slice(2).trim()
    : command.replace(targetPrefix, "");
  const title = /^(?:标题(?:为|是)?\s*|窗口\s*)?[「“"]([^」”"]+)[」”"]/.exec(
    text,
  );
  if (
    title &&
    (/^(?:标题|窗口)/.test(text) ||
      /^\s*的?窗口/.test(text.slice(title[0].length)))
  ) {
    return { kind: "title", title: title[1] };
  }
  if (title) return manual("unknown");
  const app = appPrefix(text, text !== command);
  if (app) {
    const visible = switchText(text);
    if (!visible) return manual("unknown");
    const parts = visible.split(
      /(?:以及|然后|再切到|切换到|切换至|和|与|、|，|,|；|;|\s+在|\band\b)/iu,
    );
    if (
      parts.slice(1).some((part) => {
        const other = appPrefix(part.trim().replace(targetPrefix, ""), false);
        return other && other !== app;
      })
    )
      return manual("ambiguous");
    return { kind: "app", name: app };
  }
  if (
    !viewing &&
    /^(?:(?:向|往)?[上下左右]?(?:滚动|翻页|滑动)|点击|单击|点开|点一下|按下|查看|选择|搜索|查找|找到|找出|填写|输入|下一页|上一页|返回|刷新|(?:click|scroll|type|find|search|next|previous)\b)/iu.test(
      command,
    )
  )
    return { kind: "current" };
  return manual("unknown");
}

// Only match an already running window. Never launch from a model response.
export function matchesApplication(name, file) {
  if (browser(name)) return browsers.has(file.toLowerCase());
  const app = byName(name);
  if (app) return app.files.includes(file.toLowerCase());
  // Explicit executable names are case insensitive, but visually similar
  // compatibility characters must not collapse distinct executable paths.
  return (
    file.toLowerCase() ===
    (name.toLowerCase().endsWith(".exe") ? name : name + ".exe").toLowerCase()
  );
}

// Callers pass only explicit user input here. No generated reply, screen
// content, command-line argument, path or URL is a valid activation source.
export function parseLaunch(text) {
  if (
    typeof text !== "string" ||
    text.length > 64 ||
    /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(text)
  )
    return null;
  const match =
    /^(?:(?:请(?:帮我)?|帮我)?(?:打开|启动)(?:一下)? *|(?:open|launch|start) )(.+?)[。.!]?$/.exec(
      normalize(text),
    );
  const app = opensGitHub(text)
    ? { id: "github", label: "GitHub" }
    : match && byName(match[1]);
  if (!app) return null;
  const intent = Object.freeze({ id: app.id, label: app.label });
  pending.add(intent);
  return intent;
}

// This is a veto, never an application grant. Without an agent the host has
// no CUA consent session. The caller must obtain separate local confirmation.
export async function checkTarget(scope, app) {
  if (!executable(app)) throw Error(unknownAccess);
  const file = app.toLowerCase();
  const known = catalog.find((entry) => entry.files.includes(file));
  let status;
  try {
    status = await scope.get("cuaAccess").applications();
  } catch {
    throw Error(unknownAccess);
  }
  if (
    !Array.isArray(status?.blockedApps) ||
    !Array.isArray(status.allowedApps) ||
    typeof status.persistentAvailable !== "boolean"
  )
    throw Error(unknownAccess);
  for (const block of status.blockedApps) {
    if (
      !block ||
      typeof block.id !== "string" ||
      !block.id ||
      typeof block.name !== "string" ||
      !block.name
    )
      throw Error(unknownAccess);
    if (known && byName(block.name) === known) throw Error(denied);
    if (!installedPath(block.executablePath)) throw Error(unknownAccess);
    const refused = win32.basename(block.executablePath).toLowerCase();
    if (refused === file || known?.files.includes(refused)) throw Error(denied);
  }
}

const publishers = {
  chrome: ["Google LLC"],
  edge: ["Microsoft Corporation"],
  wechat: [
    "Tencent Technology (Shenzhen) Company Limited",
    "Shenzhen Tencent Computer Systems Company Limited",
    "深圳市腾讯计算机系统有限公司",
    "腾讯科技（深圳）有限公司",
  ],
};

// A fixed read-only query. App Paths and vendor install keys identify
// installed applications. Never consume a shortcut, shell verb or arguments.
const query = String.raw`
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
$names = switch -Exact ($env:DSH_SKY_APP) {
    'wechat' { 'Weixin.exe'; 'WeChat.exe' }
    'chrome' { 'chrome.exe' }
    'edge'   { 'msedge.exe' }
    default  { throw 'Unknown app' }
}
$paths = [Collections.Generic.HashSet[string]]::new([StringComparer]::OrdinalIgnoreCase)
foreach ($hive in 'HKEY_LOCAL_MACHINE','HKEY_CURRENT_USER') {
  foreach ($node in 'SOFTWARE','SOFTWARE\WOW6432Node') {
    $root = "$hive\$node"
    foreach ($file in $names) {
      $key = "$root\Microsoft\Windows\CurrentVersion\App Paths\$file"
      $v = [Microsoft.Win32.Registry]::GetValue($key, '', $null)
      if ($v -is [string]) { [void]$paths.Add($v.Trim('"')) }
      if ($env:DSH_SKY_APP -eq 'wechat') {
        $name = [IO.Path]::GetFileNameWithoutExtension($file)
        $dir = [Microsoft.Win32.Registry]::GetValue("$root\Tencent\$name", 'InstallPath', $null)
        if ($dir -is [string] -and $dir) { [void]$paths.Add([IO.Path]::Combine($dir,$file)) }
      }
    }
  }
}
$results = foreach ($p in $paths) {
  if ($p -notmatch '^[A-Za-z]:\\[^:*?"<>|\p{C}]+$' -or
      [IO.Path]::GetFullPath($p) -ne $p -or
      [IO.Path]::GetFileName($p) -notin @($names) -or
      [IO.DriveInfo]::new($p.Substring(0,3)).DriveType -ne 'Fixed' -or
      ![IO.File]::Exists($p)) { continue }
  $sig = Microsoft.PowerShell.Security\Get-AuthenticodeSignature -LiteralPath $p
  if ($sig.Status -ne 'Valid') { continue }
  [pscustomobject]@{
    path = $p
    original = [Diagnostics.FileVersionInfo]::GetVersionInfo($p).OriginalFilename
    publisher = $sig.SignerCertificate.GetNameInfo('SimpleName',$false)
  }
}
Microsoft.PowerShell.Utility\ConvertTo-Json -Compress -InputObject @($results)
`;

async function windows() {
  const { windowsLibraries, controlDesktop } = await import("./capture.mjs");
  let desktop;
  const { systemDirectory } = windowsLibraries(process.argv[1]);
  const powershell = win32.join(systemDirectory, "WindowsPowerShell", "v1.0");
  const env = {};
  for (const key of [
    "SystemRoot",
    "WINDIR",
    "TEMP",
    "TMP",
    "USERPROFILE",
    "APPDATA",
    "LOCALAPPDATA",
    "ProgramData",
    "ProgramFiles",
    "ProgramFiles(x86)",
    "SystemDrive",
    "HOMEDRIVE",
    "HOMEPATH",
  ]) {
    if (process.env[key]) env[key] = process.env[key];
  }
  return {
    systemDirectory,
    current() {
      desktop ??= controlDesktop();
      return desktop.current();
    },
    async resolve(id, signal) {
      const { stdout } = await promisify(execFile)(
        win32.join(powershell, "powershell.exe"),
        ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", query],
        {
          cwd: systemDirectory,
          shell: false,
          windowsHide: true,
          signal,
          timeout: 9000,
          maxBuffer: 32768,
          env: {
            ...env,
            PSModulePath: win32.join(powershell, "Modules"),
            DSH_SKY_APP: id,
          },
        },
      );
      return JSON.parse(stdout);
    },
    dispatch(file, args) {
      if (args !== undefined && args !== githubHome)
        throw Error("不支持此启动参数。");
      return new Promise((resolve, reject) => {
        const child = spawn(file, args ?? [], {
          shell: false,
          env,
          cwd: win32.dirname(file),
          stdio: "ignore",
          detached: true,
        });
        child.once("error", reject);
        child.once("spawn", () => {
          child.unref();
          resolve();
        });
      });
    },
  };
}

async function selectFile(host, entry, signal) {
  if (entry.id === "notepad" || entry.id === "calculator")
    return win32.join(host.systemDirectory, entry.files[0]);
  const candidates = await host.resolve(entry.id, signal);
  if (!Array.isArray(candidates) || candidates.length !== 1) return;
  const { path, original, publisher } = candidates[0];
  if (!installedPath(path) || typeof original !== "string") return;
  const file = win32.basename(path).toLowerCase();
  if (
    entry.files.includes(file) &&
    file === original.toLowerCase() &&
    publishers[entry.id].includes(publisher)
  )
    return path;
}

// A browser owns its tab/profile selection. Never type into an address bar
// or let page, model or transcript text supply a command-line argument.
async function openGitHub(scope, signal, host, access) {
  const grants = access?.appGrants;
  const needsGrant =
    "请先通过 DSH-Sky 打开并授权 Chrome 或 Edge，再说「打开 GitHub」。";
  if (!grants) return needsGrant;
  host ??= await windows();
  signal.throwIfAborted();
  const front = host.current();
  const browser = catalog.find(
    (entry) =>
      (entry.id === "chrome" || entry.id === "edge") &&
      entry.files.includes(front.app.toLowerCase()),
  );
  if (!browser) return "请先将 Chrome 或 Edge 切到前台，再说「打开 GitHub」。";
  await checkTarget(scope, front.app);
  signal.throwIfAborted();
  const identity = grants.identify(front.path);
  const policy = controlPolicy(grants);
  if (!policy && !grants.allows(identity)) return needsGrant;
  let file;
  try {
    file = await selectFile(host, browser, signal);
  } catch {
    signal.throwIfAborted();
    throw Error("无法核实浏览器安装信息，请检查 Windows 设置。");
  }
  signal.throwIfAborted();
  if (
    !file ||
    file.toLowerCase() !== front.path.toLowerCase() ||
    grants.identify(file).id !== identity.id
  )
    throw Error("无法确认前台浏览器的安装位置和发布者，未打开 GitHub。");
  await checkTarget(scope, front.app);
  signal.throwIfAborted();
  if (policy) {
    if (
      !(await authorizeLaunch(
        scope,
        signal,
        access,
        policy,
        identity,
        front.app,
        "打开 GitHub 首页",
        () => isDeepStrictEqual(front, host.current()),
      ))
    )
      return "已取消打开 GitHub。";
  } else if (!grants.allows(identity))
    throw Error("应用授权已撤销或程序已更改。");
  if (!isDeepStrictEqual(front, host.current()))
    throw Error("前台应用或窗口已改变，任务已停止。");
  signal.throwIfAborted();
  try {
    await host.dispatch(file, githubHome);
  } catch {
    throw Error("Windows 未能打开GitHub，请检查应用安装状态。");
  }
  return "已请求 " + browser.label + " 打开 GitHub。";
}

async function authorizeLaunch(
  scope,
  signal,
  access,
  policy,
  identity,
  app,
  action,
  unchanged,
) {
  const ask = !policy.allowed(identity);
  if (ask) {
    const prompt = policy.manual
      ? "无授权 · 仅允许这一次使用「" + app + "」" + action + "？"
      : policy.prompt(app, action);
    if (
      (await access.confirm(
        prompt,
        policy.manual
          ? { taskGrant: true }
          : { appGrant: true, rememberApp: true },
      )) !== true
    )
      return false;
  }
  signal.throwIfAborted();
  await checkTarget(scope, app);
  signal.throwIfAborted();
  if (unchanged && !unchanged())
    throw Error("前台应用或窗口已改变，任务已停止。");
  if (ask) policy.remember(identity);
  else policy.verify(identity);
  return true;
}
// The desktop checks the installed program before offering to remember it.
// A submitted JSON object cannot substitute for a local launch intent.
export async function launch(scope, intent, signal, host, access) {
  if (!pending.delete(intent)) throw Error("请重新输入并确认打开应用的指令。");
  signal.throwIfAborted();
  if (intent.id === "github") return openGitHub(scope, signal, host, access);
  const entry = catalog.find((app) => app.id === intent.id);
  await checkTarget(scope, entry.files[0]);
  signal.throwIfAborted();
  let file;
  try {
    host ??= await windows();
    signal.throwIfAborted();
    file = await selectFile(host, entry, signal);
  } catch {
    signal.throwIfAborted();
    throw Error("无法核实应用安装信息，请检查 Windows 设置。");
  }
  signal.throwIfAborted();
  if (!file)
    throw Error("无法唯一确认" + entry.label + "的安装位置和发布者，未启动。");
  const identity = access?.appGrants.identify(file);
  const policy = controlPolicy(access?.appGrants);
  if (policy) {
    if (
      !(await authorizeLaunch(
        scope,
        signal,
        access,
        policy,
        identity,
        win32.basename(file),
        "启动" + entry.label,
      ))
    )
      return "已取消打开" + entry.label + "。";
  } else if (identity && !access.appGrants.allows(identity)) {
    const approved = await access.confirm(
      "打开「" +
        entry.label +
        "」并记住此应用的普通操作？允许后续启动、读取控件、导航和搜索，适用于此程序的所有窗口，可在设置撤销。任务和控件名可能发送给 DeepSeek 并计费。敏感操作和截图另行确认。",
      { appGrant: true, rememberApp: true },
    );
    signal.throwIfAborted();
    if (approved !== true) return "已取消打开" + entry.label + "。";
    await checkTarget(scope, win32.basename(file));
    signal.throwIfAborted();
    access.appGrants.remember(identity);
  }
  await checkTarget(scope, win32.basename(file));
  signal.throwIfAborted();
  if (policy) policy.verify(identity);
  else if (identity && !access.appGrants.allows(identity))
    throw Error("应用授权已撤销或程序已更改。");
  try {
    await host.dispatch(file);
  } catch {
    throw Error("Windows 未能打开" + entry.label + "，请检查应用安装状态。");
  }
  return "已向 Windows 请求打开" + entry.label + "。";
}
