# 在 Windows 上使用 DeepSeek Harness

这个开发版基于 [Opensky v0.9.2](https://github.com/saadkamal/opensky/tree/v0.9.2)，适配 Windows x64 的 DeepSeek Harness 桌面版 `0.3.0-rc.4`。它复用 Opensky 的悬浮条、快捷指令和本地 Whisper 转写，使用 Harness 账号和 DeepSeek Flash。每次任务开启独立会话，暂不支持持续看屏、跨任务记忆或逐步确认 Harness 的操作。

## 使用已准备好的本机版本

1. 打开 DeepSeek Harness 桌面版并登录。无需在 Opensky 中填写 DeepSeek API 密钥。账号额度和计费由 Harness 决定。
2. 使用项目文件夹外的本机启动脚本 `start-dsh.cmd`。它指定了这台电脑的安装位置，再调用项目内的启动脚本。开发版使用独立的 `%LOCALAPPDATA%\Opensky-DSH` 配置。
3. 首次引导选择「稍后决定」，完成或跳过练习。打开悬浮条设置，依次选择「你的 AI」→「切换」→「DeepSeek Harness」。切换会检查安装版本和 SDK 能否启动，登录状态在第一次提交任务时才会检查。
4. 先试一句「只回答你好，不操作任何应用」。核对弹窗里的任务，再点「允许」。要测试窗口操作，可以新建一个空白记事本，输入「在空白记事本里写下今天的计划，不保存」。仅在授权窗口显示预期应用时允许。按 Esc 可停止。
5. 语音模式请先选择中文并允许麦克风。打开麦克风说出任务即可。像「向下滚动」这样的内置指令仍由 Opensky 在本地执行。

## 权限与限制

- Whisper 在本机转写。提交给 Harness 的是确认过的单行文字，最多 500 个 UTF-16 代码单元。Opensky 不附带录音、全屏截图、历史对话或自定义指令。
- Harness 可将请求及获准访问的应用画面发给 DeepSeek。一次授权可覆盖该任务中对这个应用的多次点击和输入。Opensky 的逐步确认设置仅管本地操作。不要授权包含密码、支付、重要文件或其他敏感内容的窗口。
- 任务和应用授权分别询问。默认取消，24 秒未答复即拒绝。拒绝应用授权、工具报错或任务超过 3 分钟时结束任务，不会自动重试或改走其他模型。停止不能撤销已经发生的操作。
- 该连接使用桌面版内置的 SDK 和 Windows 应用控制工具。配置禁用了全局输入、Shell、文件、网页和子代理工具。获准的应用本身仍可能有这些能力。详见[安全说明](../SECURITY.md#deepseek-harness-on-windows)。

## 在新电脑上从源码运行

使用 Node.js 24 和 npm，在仓库根目录打开 PowerShell。按锁文件安装依赖，并单独安装项目已锁定的 Electron。

```powershell
node scripts/check-lockfile.js
npm.cmd ci --ignore-scripts
node node_modules/electron/install.js
```

如果只用文字，可以跳过语音文件。需要语音时可以按上游流程运行 `npm.cmd run whisper`，也可从 [v0.9.2 的 Windows x64 压缩包](https://github.com/saadkamal/opensky/releases/download/v0.9.2/Opensky-0.9.2-win-x64.zip) 只提取语音组件。将压缩包放入下载目录后运行以下命令。

```powershell
$zip = Join-Path $env:USERPROFILE 'Downloads\Opensky-0.9.2-win-x64.zip'
$expected = '7d3a7422e9705cdecd33cdd9f3310a92113f2fd15f4cb413686682a975a693cb'
if ((Get-FileHash -LiteralPath $zip -Algorithm SHA256).Hash -ne $expected) { throw 'Archive checksum mismatch' }
New-Item -ItemType Directory -Force vendor/whisper/win-x64 | Out-Null
tar.exe -xf $zip -C vendor/whisper/win-x64 --strip-components 2 resources/whisper
if ($LASTEXITCODE -ne 0) { throw 'Cannot extract Whisper' }
```

默认查找 Program Files 和当前用户本地 Programs 下的 DeepSeek Harness。自定义安装时将变量指向可信的桌面程序。请按实际位置修改示例路径。

```powershell
$env:OPENSKY_DSH_EXE = 'D:\DeepSeek Harness\DeepSeek Harness.exe'
.\start-dsh.cmd
```

命令行安装的同名 npm 包不能代替桌面版。升级后如遇版本不兼容，需要重新核对 SDK、权限配置和工具列表。不要跳过版本检查。遇到未登录提示，先回到桌面版完成登录。若系统快捷键被占用，请释放 Esc 后再试。

## 验证

```powershell
node --test "test/dsh*.test.js" test/i18n.test.js
npm.cmd run check
npm.cmd run smoke
npm.cmd run test:whisper
```

单元测试使用合成任务和模拟 SDK 进程，检查版本、权限、取消、错误、语音路由与设置。界面测试启动隔离的 Electron 窗口。Whisper 测试下载并校验公开英文样本，不使用麦克风。上述自动化检查不能验证真实账号额度、中文语音识别效果和目标应用的实际操作。
