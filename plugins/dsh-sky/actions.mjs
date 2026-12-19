import { win32 } from "node:path";
import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";
import { windowsLibraries } from "./capture.mjs";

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

// Only match an already running window. Never launch from a model response.
export function matchesApplication(name, file) {
  const app = byName(name);
  if (app) return app.files.includes(file.toLowerCase());
  return (
    normalize(file.replace(/\.exe$/i, "")) ===
    normalize(name.replace(/\.exe$/i, ""))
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
  const app = match && byName(match[1]);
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

function windows() {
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
    dispatch(file) {
      return new Promise((resolve, reject) => {
        const child = spawn(file, [], {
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

// The caller owns the one-shot local consent dialog. A submitted JSON object
// cannot substitute for the frozen intent produced in this host process.
export async function launch(scope, intent, signal, host) {
  if (!pending.delete(intent)) throw Error("请重新输入并确认打开应用的指令。");
  signal.throwIfAborted();
  const entry = catalog.find((app) => app.id === intent.id);
  await checkTarget(scope, entry.files[0]);
  signal.throwIfAborted();
  let file;
  try {
    host ??= windows();
    file = await selectFile(host, entry, signal);
  } catch {
    signal.throwIfAborted();
    throw Error("无法核实应用安装信息，请检查 Windows 设置。");
  }
  signal.throwIfAborted();
  if (!file)
    throw Error("无法唯一确认" + entry.label + "的安装位置和发布者，未启动。");
  await checkTarget(scope, win32.basename(file));
  signal.throwIfAborted();
  try {
    await host.dispatch(file);
  } catch {
    throw Error("Windows 未能打开" + entry.label + "，请检查应用安装状态。");
  }
  return "已向 Windows 请求打开" + entry.label + "。";
}
