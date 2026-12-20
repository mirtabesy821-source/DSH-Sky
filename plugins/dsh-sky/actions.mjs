import { win32 } from "node:path";
import { execFile, spawn } from "node:child_process";
import { isDeepStrictEqual, promisify } from "node:util";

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
    names: ["Chrome", "谷歌浏览器", "谷歌 Chrome"],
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
const targetSuffix =
  /^(?:$|\s|[，。、,；;!?？！：:]|里|中|内|上|下|的|窗口|搜索|查找|浏览器|查看|点击|输入|滚动|然后|和|与|并|执行)/;
const quoted = /[「“"]([^」”"]+)[」”"]/gu;
function appPrefix(input, allowStem) {
  const text = normalize(input);
  const stem = /^([a-z0-9_+-][a-z0-9_+.-]{0,59})/i.exec(text)?.[1];
  const exact =
    stem &&
    targetSuffix.test(text.slice(stem.length)) &&
    !text.slice(stem.length).trimStart().startsWith("浏览器");
  if (exact && stem.endsWith(".exe")) return stem;
  const alias = aliases.find(
    (word) =>
      text.startsWith(word) && targetSuffix.test(text.slice(word.length)),
  );
  if (!alias)
    return allowStem && exact && /^[a-z][a-z0-9_-]{1,31}$/.test(stem)
      ? stem
      : undefined;
  const app = byName(alias);
  if (!app) return "浏览器";
  if (app.id === "edge") return "Edge";
  if (app.id === "chrome") return "Chrome";
  return app.label;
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
  const command = normalize(text.replace(quoted, " ")),
    key = normalize(name);
  if (!key) return false;
  for (
    let pos = command.indexOf(key);
    pos >= 0;
    pos = command.indexOf(key, pos + 1)
  ) {
    const prefix = command.slice(0, pos).trimEnd();
    if (
      /(?:^|[、,，。:：;；]|和|与|切到|切换到|切换至|回到|返回|进入|打开|转到|使用|在|用|去|到|\b(?:go to|switch to|return to|open|in|on|and))$/.test(
        prefix,
      ) &&
      targetSuffix.test(command.slice(pos + key.length))
    )
      return true;
  }
  return false;
}

// Parse only a leading target. A name inside “输入微信” or a document
// containing the word “Edge” is data, never a request to switch apps.
export function windowSelector(goal, name) {
  if (
    typeof goal !== "string" ||
    !goal.trim() ||
    goal.length > 500 ||
    !goal.isWellFormed() ||
    /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(goal)
  )
    return manual("unknown");
  const command = goal.trim().replace(/^(?:请\s*)?(?:帮我\s*)?(?:先\s*)?/, "");
  if (opensGitHub(command)) return { kind: "current" };
  if (name !== undefined)
    return namedSwitch(command, name)
      ? { kind: "app", name }
      : manual("unknown");
  if (
    /^(?:在\s*)?(?:当前(?:窗口|页面|应用)|这个窗口|本窗口|这里|搜索框|输入框|编辑框|列表中|页面中)/.test(
      command,
    )
  )
    return { kind: "current" };
  const viewing = /^查看.+(?:里|中|内|窗口)/.test(command);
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
  const app = appPrefix(title?.[1] ?? text, text !== command);
  if (app) {
    const parts = text
      .replace(quoted, " ")
      .split(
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
    /^(?:(?:向|往)?[上下左右]?(?:滚动|翻页|滑动)|点击|单击|点开|按下|查看|选择|搜索|查找|填写|输入|下一页|上一页|返回|刷新|(?:click|scroll|type|find|search|next|previous)\b)/iu.test(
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
async function openGitHub(scope, signal, host, grants) {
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
  if (!grants.allows(identity)) return needsGrant;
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
  if (!grants.allows(identity)) throw Error("应用授权已撤销或程序已更改。");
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

// The desktop checks the installed program before offering to remember it.
// A submitted JSON object cannot substitute for a local launch intent.
export async function launch(scope, intent, signal, host, access) {
  if (!pending.delete(intent)) throw Error("请重新输入并确认打开应用的指令。");
  signal.throwIfAborted();
  if (intent.id === "github")
    return openGitHub(scope, signal, host, access?.appGrants);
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
  if (identity && !access.appGrants.allows(identity)) {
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
  if (identity && !access.appGrants.allows(identity))
    throw Error("应用授权已撤销或程序已更改。");
  try {
    await host.dispatch(file);
  } catch {
    throw Error("Windows 未能打开" + entry.label + "，请检查应用安装状态。");
  }
  return "已向 Windows 请求打开" + entry.label + "。";
}
