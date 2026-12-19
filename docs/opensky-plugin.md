# 开发与验证 Opensky 0.4.0

Windows x64 插件随源码按 [MIT 许可证](../LICENSE) 分发。仓库还保留了独立客户端，插件不启动该客户端。运行时使用 Harness 提供的 React、模型、语音、应用拒绝策略和 Windows 版内置的 Koffi。开发插件不需要另装 npm 包。桌面宿主版本为 0.3.0-rc.4，内部扩展接口可能随升级变化。

## 从源码构建

准备 Node.js 24 和 PowerShell，在仓库根目录执行以下命令。

```powershell
node scripts/build-opensky.js
node scripts/test-opensky.js
./scripts/package-opensky.ps1
$file = './dist/Opensky-Harness-0.4.0.zip'
$expected = ((Get-Content -LiteralPath "$file.sha256" -Raw) -split '\s+')[0]
if ((Get-FileHash -Algorithm SHA256 -LiteralPath $file).Hash -ne $expected) {
  throw 'Checksum mismatch'
}
```

构建脚本把 `plugins/opensky/src/` 打成自包含的 `client.js`。测试入口先核对生成物，再运行所有 `test/opensky-*.test.js`。打包脚本逐一校验文件和哈希值，只包含明确列出的文件。按[安装说明](../plugins/opensky/README.md)载入解压后包含清单的目录。升级前请完全退出桌面版。回退时可重新安装保存的上一版包，0.3.0 的指令会写入聊天。

## 架构

| 模块 | 职责 |
| --- | --- |
| `index.mjs`、`wake.mjs` | 在桌面宿主内注册已鉴权的后台路由，持有交互状态、取消信号和原生确认。检测锁屏、关闭和超时。 |
| `native.mjs`、`palette.mjs` | 独立工作线程处理全局键、原生编辑框、字幕、分页和无焦点确认框。只注册一个系统热键。 |
| `engine.mjs`、`actions.mjs` | 对直接指令做本机匹配。打开应用前检查允许的名称、安装信息和拒绝策略。模型、屏幕文字、解说主题和历史不能触发执行。 |
| `inference.mjs` | 直接使用默认模型和 LLM 服务流式推理，最多保留 6 轮文字。禁用工具。模型变更或上下文关闭时放弃迟到结果。 |
| `vision.mjs`、`view-worker.mjs` | 校验活动任务、时限、窗口和帧序号，串行处理取帧与操作。只承认后台从模型回复提取的位置。 |
| `capture.mjs`、`overlay.mjs`、`pointer.mjs` | 采样确认过的前台窗口，绘制临时高亮。点击前重新核对画面和窗口身份，向目标窗口投递一对鼠标消息。 |
| `src/panel.js`、`src/wake.js` | 客户端注册设置和波形按钮。在没有挂载聊天界面时也能响应后台事件。 |
| `src/session.js`、`src/recorder.js`、`src/live.js`、`src/turn.js` | 处理语音目录、录音、分句转写、回声过滤、口述停止和本机朗读。 |
| `src/view.js` | 在内存保留近期关键帧，按时间选取至多 3 帧。用浏览器画布编码 JPEG。自动解说只处理变化帧。 |

浮窗和输入栏按钮都不会访问聊天控制器。文字指令直接由宿主处理。渲染器通过 `/opensky/v4/wake` 接收事件并交付语音转写，`/opensky/v4/view` 只为已批准的活动任务传输画面。客户端重新连接时不重放开麦事件。关闭浮窗会清除短期文字上下文，图片可能通过 Harness 附件服务落盘。拒绝策略查询失败时停止本机操作。

## Rust 是否值得引入

现阶段保留 JavaScript 插件和现有 Win32 工作线程。改写语言不能把分段识别变成实时语音通道，也不能改变默认模型支持的输入类型。全量改写仍要维护 DSH 加载入口、客户端和原生组件的版本匹配、签名和分发。

在 Windows x64、Node.js 24.15.0 下，仅测量 `difference` 函数。输入为两张 1280 × 720 RGBA 合成图，一张全零，另一张上半部字节为 128。预热 40 次，随后 300 次比较的中位耗时约 0.47 毫秒，P95 约 0.61 毫秒。测量不含窗口取帧、跨线程传输、JPEG 编码、语音、网络或模型耗时。采样间隔约 400 毫秒。这不是 Rust 对照实验。

下一轮应先分段测量取帧、编码、转写、首字和首声延迟。如果瓶颈在 Windows 采集、颜色转换或音频缓冲，可单独评估使用 Rust 封装 [Windows Graphics Capture](https://learn.microsoft.com/en-us/windows/uwp/audio-video-camera/screen-capture) 和音频处理的成本。任何新依赖和原生组件需先做打包、授权及兼容性评估。

## 验收顺序

1. 运行离线测试。使用合成画面、音频和模型适配器，确认插件没有聊天读写、没有隐式模型回退、没有真实应用操作。用无会话的宿主加载服务和客户端，确认已启用插件的版本。
2. 最小化主窗口，按 Ctrl + Alt + J，确认顶部出现浮窗且主窗口仍最小化。再次按快捷键关闭。确认聊天列表未新增任务。
3. 试用「打开记事本」并取消。确认没有调用模型、启动程序或写入聊天。需要验证实际执行时，使用专门的空白测试应用并单独允许一次。
4. 经使用者同意后才进行真实语音和模型测试。核对转写方式、草稿、连续对话、朗读打断和锁屏停止。单独记录转写和推理的成功率及延迟。
5. 使用不含个人信息的窗口验证共享。测试拒绝、画面变化、切换应用、模型改变和过期标注。即使当次已授权，发生改变时也不应投递点击。

[Skydive 的公开介绍](https://openai.com/index/meet-skydive/)描述了持续音视频理解。这里的关键帧和分句识别有时间间隙，模型思考期间不能靠说话打断。原生点击也不能保证应用接受。请区分隔离验证和真人实测。反馈问题时提供系统版本、插件版本、模式与匿名复现步骤，勿粘贴私人日志。
