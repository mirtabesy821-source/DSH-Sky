# 开发与验证 Opensky 插件

插件以 [MIT 许可证](../LICENSE) 随源码分发，保留上游版权声明。这个仓库还包含独立客户端。只开发插件时无需安装或启动独立客户端，也无需开通模型账号。

## 从源码构建

准备 Node.js 24 和 PowerShell 5.1 或更高版本。从仓库根目录运行以下命令。

```powershell
node scripts/build-opensky.js
node scripts/test-opensky.js
./scripts/package-opensky.ps1
```

测试入口先比较生成物和源码，再运行所有 `test/opensky-*.test.js`。运行时复用 Harness 的 React、会话、转写和电脑操作服务，以及其 Windows 发行版内置的 Koffi。仓库不分发这些第三方运行时文件。支持范围为 **Windows x64、DeepSeek Harness Desktop 0.3.0-rc.4**。宿主升级后请复核插件加载、会话事件、内置语音和键盘服务。

打包脚本只收录明确列出的源码、运行文件、许可证和使用说明。输出在 `dist/`。解压后把 `opensky/` 放在稳定路径，按[安装说明](../plugins/opensky/README.md)加载。检查下载文件时，可用下面的命令比较摘要。摘要只用于文件完整性检查。

```powershell
$file = './dist/Opensky-Harness-0.3.0.zip'
$expected = ((Get-Content -LiteralPath "$file.sha256" -Raw) -split '\s+')[0]
if ((Get-FileHash -Algorithm SHA256 -LiteralPath $file).Hash -ne $expected) {
  throw 'Checksum mismatch'
}
```

## 代码入口

| 文件 | 责任 |
| --- | --- |
| [index.mjs](../plugins/opensky/index.mjs) | 按消息标识收窄当前轮工具，阻止已过期插话调用工具。 |
| [native.mjs](../plugins/opensky/native.mjs) | 专用 Windows 线程、固定全局热键、非激活置顶浮条、按键注销和窗口销毁。 |
| [wake.mjs](../plugins/opensky/wake.mjs) 和 [src/wake.js](../plugins/opensky/src/wake.js) | 复用桌面版认证通道传输唤醒事件和固定状态。旧事件不在连接恢复后重放。 |
| [src/panel.js](../plugins/opensky/src/panel.js) 和 [src/preferences.js](../plugins/opensky/src/preferences.js) | 注册输入栏、快捷键和系统设置页。磁盘只保存四个布尔偏好。 |
| [src/recorder.js](../plugins/opensky/src/recorder.js) | 内存录音、停顿和静音判断、16 kHz 单声道 PCM WAV、设备释放。 |
| [src/live.js](../plugins/opensky/src/live.js) | 会话和转写校验、听说并发、检测到用户开口时取消本机朗读、拦截疑似回声。 |
| [vision.mjs](../plugins/opensky/vision.mjs) 和 [view-worker.mjs](../plugins/opensky/view-worker.mjs) | 检查会话模型、桌面指示器、确认状态和有效期。按图块检测变化，拒绝过期标注。 |
| [capture.mjs](../plugins/opensky/capture.mjs) 和 [overlay.mjs](../plugins/opensky/overlay.mjs) | 本地确认、复核前台窗口身份、PrintWindow 单窗口取样和可穿透标注。 |
| [src/view.js](../plugins/opensky/src/view.js) | 在内存中选择时间有序的 JPEG 关键帧，限制请求频率，处理模型返回的整数坐标。 |
| [src/session.js](../plugins/opensky/src/session.js) 和 [src/turn.js](../plugins/opensky/src/turn.js) | 核对前台主会话、请求标识、轮次、待执行消息、回复结束和本机语音。 |

客户端修改应落在 `src/`。重新生成并一并提交 `client.js`。不要把开发用的个人 Harness 配置、录音、真实会话、桌面截图或登录信息放进测试样例。

## 发布前验证

| 场景 | 通过条件 |
| --- | --- |
| 冷启动和停用 | 标准模式显示波形图标，原生语音按钮仍可用。停用插件并退出后，全局键和状态浮条释放。 |
| 全局唤醒 | 切到不含敏感内容的空白窗口，按 Ctrl + Alt + J。Harness 回到前台，默认不会开麦。 |
| 授权和转写 | 先检查本地或云端标识。更改转写方式后，旧录音不会改发给新服务。禁用电脑操作后无法发送。 |
| 两轮与插话 | 用无副作用的示例连续下达两条指令，同一会话能接续。执行中插话只影响预期轮次，错轮时不会继续调用电脑操作。 |
| 停止与失联 | 核验热键、浮条、面板和连按两次 Esc。停止后设备释放，迟到的转写不提交。检查断开服务、锁屏和睡眠。 |
| 本机朗读 | 只选择本地中文语音。默认朗读结束后再收音。开启双工时验证重叠收音、打断、首音保留和疑似回声拦截。 |
| 系统设置 | 波形图标进入设置，朗读关闭时双工不可选。换会话后不能自动开麦或单句直发。 |
| 共享窗口 | 取消确认不取帧。确认后只取原窗口。重复画面不重复解说。模型、窗口或位置改变即停止，按全局键释放采集。 |
| 屏幕标注 | 在不同 DPI 下检查标注位置和鼠标穿透，过期的回复不能在新画面上画框。共享轮次应拒绝全部工具。 |

实际录音、模型调用和电脑操作需要使用者明确同意。测试时关闭无关应用，不使用真实付款、删除操作或对外消息。停止接口按会话工作，已发生的操作无法撤销。提交和停止同时发生时要核对队列。

报告问题时，请提供 Windows 和 Harness 版本、插件版本、模式、可匿名复现的步骤及预期结果。提交修复时附能复现问题的测试。安全问题按[安全说明](../SECURITY.md#opensky-native-plugin)处理，勿在公开讨论中粘贴私人日志。
