# 开发与验证 DSH-Sky 0.6.0

Windows x64 插件随源码按 [MIT 许可证](../LICENSE) 分发。仓库还保留了独立客户端，插件不启动该客户端。运行时使用 Harness 提供的 React、模型、语音、应用拒绝策略和 Windows 版内置的 Koffi。开发插件不需要另装 npm 包。桌面宿主版本为 0.3.0-rc.4，内部扩展接口可能随升级变化。

## 从源码构建

准备 Node.js 24 和 PowerShell，在仓库根目录执行以下命令。

```powershell
node scripts/build-dsh-sky.js
node scripts/test-dsh-sky.js
./scripts/package-dsh-sky.ps1
$file = './dist/DSH-Sky-Harness-0.6.0.zip'
$expected = ((Get-Content -LiteralPath "$file.sha256" -Raw) -split '\s+')[0]
if ((Get-FileHash -Algorithm SHA256 -LiteralPath $file).Hash -ne $expected) {
  throw 'Checksum mismatch'
}
```

构建脚本把 `plugins/dsh-sky/src/` 打成自包含的 `client.js`。测试入口先核对生成物，再运行所有 `test/dsh-sky-*.test.js`。打包脚本逐一校验文件和哈希值，只包含明确列出的文件。按[安装说明](../plugins/dsh-sky/README.md)载入解压后包含清单的目录。升级前请完全退出桌面版。回退时先卸载当前插件，再安装保留的 0.5.0 包。

## 架构

| 模块 | 职责 |
| --- | --- |
| `index.mjs`、`wake.mjs` | 在桌面宿主内注册已鉴权的后台路由，持有交互状态、取消信号和原生确认。检测锁屏、关闭和超时。 |
| `native.mjs`、`palette.mjs` | 独立工作线程处理全局键、原生编辑框、字幕、分页和无焦点确认框。只注册一个系统热键。 |
| `engine.mjs`、`actions.mjs` | 对直接指令做本机匹配。打开应用前检查允许的名称、安装信息和拒绝策略。模型、屏幕文字和历史不能触发执行。 |
| `inference.mjs` | 直接使用默认模型和 LLM 服务流式推理，最多保留 6 轮文字。禁用工具。模型变更或上下文关闭时放弃迟到结果。 |
| `vision.mjs`、`view-worker.mjs` | 校验活动任务、时限、窗口和帧序号，串行处理取帧与操作。只承认后台从模型回复提取的位置。 |
| `capture.mjs`、`overlay.mjs`、`pointer.mjs` | 采样确认过的前台窗口，绘制临时高亮。点击前重新核对画面和窗口身份，向目标窗口投递一对鼠标消息。 |
| `src/panel.js`、`src/wake.js` | 客户端注册设置和波形按钮。在没有挂载聊天界面时也能响应后台事件。 |
| `src/session.js`、`src/recorder.js`、`src/live.js`、`src/turn.js` | 处理语音目录、录音、分句转写、回声过滤、口述停止和本机朗读。 |
| `src/view.js` | 在内存保留近期关键帧，按时间选取至多 3 帧。用浏览器画布编码 JPEG。只有收到语音转写才随问题提交关键帧。 |

浮窗和输入栏按钮都不会访问聊天控制器。文字指令直接由宿主处理。渲染器通过 `/dsh-sky/v4/wake` 接收事件并交付语音转写，`/dsh-sky/v4/view` 只为已批准的活动任务传输画面。客户端重新连接时不重放开麦事件。关闭浮窗会清除短期文字上下文，图片可能通过 Harness 附件服务落盘。拒绝策略查询失败时停止本机操作。

## 实时音视频与 Rust 构建

插件继续通过 JavaScript 连接 DSH 和 Win32。Rust 负责语音活动检测和画面变化评分。每次共享独立实例化一次无外部导入的 WebAssembly，结束后释放。发布包内含 `media.rs`、`media.wasm` 和已内嵌该模块的客户端，用户无需 Rust。修改 Rust 代码时使用 rustc 1.89.0 和 wasm32-unknown-unknown 标准库，不需要第三方 crate。

```powershell
./scripts/build-dsh-sky-media.ps1
./scripts/build-dsh-sky-media.ps1 -Check
node scripts/build-dsh-sky.js
node scripts/test-dsh-sky.js
```

- `src/stream-audio.js` 通过 AudioWorklet 收集单声道 PCM。宿主不支持该方式时使用已有的 ScriptProcessor。两者均要求设备回声消除，输出轨静音。缓冲过载、设备失联或用户停止时释放采集。
- `src/media.js` 和 `media.rs` 处理 16 kHz PCM，每块 512 样本即 32 毫秒。普通开口门限为连续 3 块，播放中为 4 块。保留最多 10 块开头缓冲，停顿 14 块后分段。这些是算法参数，实际端到端延迟还包括转写、推理和本机语音合成。
- `src/realtime.js` 在同一次收音期间接受新问题。检测到持续语音会停止当时的本机朗读，并请求宿主中止匹配轮次。宿主按任务和轮次隔离 `partial` 与 `interrupt`。取消确认前不会发出下一轮模型请求。模型已完成的文字可能保留在浮窗上下文，已处理的请求仍可能计费。
- `src/stream-speech.js` 收到完整句子后即可朗读，跳过标注坐标并限制总长度。实时模式不需要额外语音提供商。可同时录音和播放，[DeepSeek 转写](https://api-docs.deepseek.com/zh-cn/guides/asr/)仍按段请求。
- `src/view.js` 在每次采样完成 180 毫秒后继续取样。原始窗口像素经 64 × 64 网格评分，优先选择近期的开始帧、变化较大的中间帧和最新帧。默认模型只接收 JPEG 关键帧。启动、计时和画面变化均不会触发推理。普通窗口共享和实时模式共用每次 2 分钟与 8 轮的上限。

## 验收顺序

1. 运行离线测试。保持静音并连续改变画面，确认没有转写、模型请求或朗读。模拟说话后应只提交一次，并包含最新帧。使用合成画面、音频和模型适配器，确认插件没有聊天读写、没有隐式模型回退、没有真实应用操作。用无会话的宿主加载服务和客户端，确认已启用插件的版本。
2. 最小化主窗口，按 Ctrl + Alt + J，确认顶部出现浮窗且主窗口仍最小化。再次按快捷键关闭。确认聊天列表未新增任务。
3. 试用「打开记事本」并取消。确认没有调用模型、启动程序或写入聊天。需要验证实际执行时，使用专门的空白测试应用并单独允许一次。
4. 经使用者同意后才进行真实语音和模型测试。核对转写方式、草稿、连续对话、朗读打断和锁屏停止。单独记录转写和推理的成功率及延迟。
5. 使用不含个人信息的窗口验证共享。测试拒绝、画面变化、切换应用、模型改变和过期标注。即使当次已授权，发生改变时也不应投递点击。

实时音视频可在推理期间插话，但画面和转写有时间间隙。请区分隔离验证和真人实测。反馈问题时提供系统版本、插件版本、模式与匿名复现步骤，勿粘贴私人日志。
