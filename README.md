# <img src="plugins/dsh-sky/icon.svg" width="36" alt=""> DSH-Sky

**简体中文** · [English](README.en.md)　|　[快速开始](#快速开始) · [实测数据](#跨应用实测) · [技术路线](#技术路线) · [对比 Skydive](#与-skydive-对比) · [参与开发](#参与开发)

**在 DeepSeek Harness 里，用一句话操作多个 Windows 应用。** 按 <kbd>Ctrl</kbd> + <kbd>Alt</kbd> + <kbd>J</kbd> 唤起桌面浮窗。你可以让它切换 Excel 和 Word 的选项卡，也可以共享一个窗口，问「这个按钮在哪？」让它直接框出来。Harness 可以保持最小化，插件不会读取聊天记录或往聊天窗口发消息。

Windows x64 · DeepSeek Harness Desktop `0.3.0-rc.4` · 插件 `0.9.0-beta.4` · [MIT](LICENSE)

[![DSH-Sky 实测计时回放，依次切换 Excel 和 Word 的七个选项卡，含最终核验共 9.497 秒](docs/media/dsh-sky-replay.gif)](docs/media/dsh-sky-replay.mp4)

[下载 MP4](docs/media/dsh-sky-replay.mp4) · [逐步数据 CSV](docs/benchmarks/dsh-sky/office.csv) · [测试方法与复算](docs/benchmarks/dsh-sky/README.md)

上图按最终构建第一轮实测的时间戳制作，展示从提交任务到最终核验的 **9.497 秒**。视频结尾停留约 2.5 秒供读数。全程为计时动画，未录制桌面。每一步都由 DeepSeek Flash 选择选项卡。

## 快速开始

1. 在 [DeepSeek Harness 桌面版](https://www.deepseek.com/harness/zh/) 配好 DeepSeek 账号模型或官方 API 模型。下载并解压本仓库，或使用本地检出的源码。本项目目前在私有仓库验证，尚未公开发布。
2. 在「插件」页安装第三方插件，选择 [`plugins/dsh-sky`](plugins/dsh-sky) 的绝对路径。确认目录内有 `package.json`、`cordis.patch.yml` 和 `dsh-sky.exe`。安装后保留这个目录，Harness 通过链接加载。随附的程序可直接运行，无需安装 Rust。
3. 启用 **DSH-Sky**。操作应用需要内置「自动电脑操作」，语音需要「语音输入」。按提示重启，打开「设置 → DSH-Sky」调整朗读和打断选项。默认不开麦。
4. 按 **Ctrl + Alt + J**，输入「打开记事本」并回车，点「取消」即可试用本机确认流程。要在应用里执行任务，输入指令后点 **电脑操作**。再次按快捷键可停止，已经发出的动作无法撤回。

**试一次跨应用导航。** 在中文版 Excel 和 Word 中各打开一份空白文件，把两个窗口并排放好，让功能区保持可见。复制下面这行，点「电脑操作」，逐个核对应用和窗口。有模式选项时选「仅控件」，只有任务授权时选「仅允许本次任务」。

```text
在 EXCEL.EXE 点击表示数据的选项卡，然后在 WINWORD.EXE 点击表示视图的选项卡，然后在 EXCEL.EXE 点击表示审阅的选项卡
```

| 想做什么 | 从哪里开始 | 操作条件 |
| --- | --- | --- |
| 提问或启动常用应用 | 输入后按回车 | 回复留在浮窗。明确的启动指令在本机匹配，每次确认。 |
| 连续点击、滚动或填写 | 电脑操作 | 常规导航可连续执行。敏感操作和视觉坐标逐次确认。每个任务最多 16 步、2 分钟。 |
| 请它标出按钮再单击 | 边看边聊 | 说「请框出搜索按钮」，再说「点击标注」。位置复核通过并经你确认后单击一次。 |
| 边看边问，随时插话 | 实时音视频 | 在设置里开启「跨应用继续听」，点击后 4 秒内切到目标窗口，核对窗口和麦克风授权。只回答和标注，每次最多 2 分钟、8 轮。 |

**隐私与费用**　仅控件模式不截图。需要模型时，会发送任务、应用名和控件标签，其中可能包含隐私。画面模式需要支持图片的模型和单独授权，图片可能留在 Harness 附件缓存中。语音可选本机 SenseVoice 或 [DeepSeek 云端转写](https://api-docs.deepseek.com/zh-cn/guides/asr/)，后者会上传录音。转写和模型调用可能计费。[完整使用说明](plugins/dsh-sky/README.md) · [权限与数据流](SECURITY.md#dsh-sky-native-plugin)

## 跨应用实测

**4 轮共 28 步，全部核验通过。24 个跨应用间隔中，18 个落在 0.5–1 秒。** 单台 Windows 电脑，两个已打开、预先授权的真实 Office 窗口，使用离线样本。每一步都让 DeepSeek Flash 从 8 个真实候选中选一个，关闭深度思考、麦克风和截图。测试只覆盖指定的七步选项卡导航。

| beta.4 计时范围 | 样本数 | 平均 | 0.5–1 秒内 |
| --- | ---: | ---: | ---: |
| 提交任务 → Excel 首步回执 | 4 | 3.709 秒 | 0/4 |
| 第一次从 Excel 切到 Word | 4 | 1.612 秒 | 0/4 |
| 两个窗口都读过后，第 3–7 步 | 20 | 0.810 秒 | 18/20 |
| **全部跨应用间隔，第 2–7 步** | **24** | **0.944 秒** | **18/24** |

全部跨应用间隔的中位数为 **0.807 秒**，P95 为 **1.598 秒**，最慢 **2.037 秒**。同一路线在 beta.3 的两轮中平均为 1.733 秒。首次切换仍偏慢，尚未稳定达到每步 1 秒以内。

计时取相邻两次执行回执之差，界面可能还在绘制。应用启动、手动授权等待和每轮约 1.522 秒的 MCP 预热另计。早期开发构建有 6 轮在第二步中断，详见[测试记录](docs/benchmarks/dsh-sky/README.md)。这些数据无法预测视觉操作、文档编辑或其他应用的速度。

## 技术路线

**Harness 管授权，DeepSeek 选动作，Rust 核对目标和进度。** 插件直接调用宿主的模型服务。JavaScript 负责全局快捷键、浮窗、模型请求与取消。每个电脑操作任务都有独立的 Rust 子进程，通过标准输入输出与插件交换 JSON。插件接入 Harness 内置的电脑操作服务（CUA MCP），遵守现有拒绝列表，应用授权随任务结束失效。

```mermaid
flowchart TD
    A["浮窗 · 电脑操作"] --> B["DSH 授权应用并绑定窗口"]
    B --> C["CUA 读取控件 · 按需获取已授权画面"]
    C --> D{"明确且唯一的简单指令？"}
    D -->|是| E["Rust 本机规划"]
    D -->|否| F["DeepSeek 选择当前动作"]
    E --> G["核对窗口、目标、风险与接管状态"]
    F --> G
    G -->|符合原生条件的按钮或选项卡| H["Rust · Windows UI Automation"]
    G -->|输入、滚动及视觉操作等| I["DSH · CUA MCP"]
    H --> J["检查执行回执"]
    I --> J
    J -->|还有下一步| C
    J -->|完成或结果不明| K["停止"]
```

- **按能力选择执行方式。** 仅控件模式下，任何获准应用中可唯一定位、具备对应能力的按钮或选项卡，都可以使用原生 `Invoke` 或 `Select`。中文版 Word、Excel、PowerPoint 还可在首次完整读取后，只刷新已绑定的一组选项卡。每次仍要复核窗口与控件身份。[任务调度](plugins/dsh-sky/control.mjs) · [UIA 实现](plugins/dsh-sky/backend/src/uia.rs)
- **有序任务由本机记进度。** Rust 解析最多 8 条有序导航指令，按回执推进。模型只选当前一步。Office 选项卡还会在回访或结束时核对选中状态。普通点击的回执只说明动作已投递。结果不明就停，不换通道重放点击。[任务状态](plugins/dsh-sky/backend/src/task.rs) · [窗口适配](plugins/dsh-sky/cua-window.mjs)
- **语音和画面单独处理。** 实时音视频模式用 Rust 编译的 WebAssembly 在本机检测说话和画面变化。等到语音问题转写完成，才提交最多 3 张关键帧。回答按句朗读，插话能打断生成和播放。快速闪过的提示可能漏掉。[媒体模块](plugins/dsh-sky/media.rs) · [语音交互](plugins/dsh-sky/src/realtime.js)

## DeepSeek 与 DSH 集成的难点

绕开聊天窗口后，插件要自己维护任务状态。假设 DeepSeek 还在选「数据」，用户已经换了窗口，旧答案即使选对了按钮也不能直接执行。插件在本机绑定任务、窗口和控件，每次投递前重新核对。宿主升级时，还要重新验证内部接口。[后台服务](plugins/dsh-sky/wake.mjs) · [模型调用](plugins/dsh-sky/inference.mjs)

| 难点 | 当前做法与剩余问题 |
| --- | --- |
| 模型很快，为什么操作还要等？ | 第 3–7 步平均 810 毫秒，模型决策占 297 毫秒。读取控件用去 166 毫秒，复核与执行用去 274 毫秒，其他检查、切换与记录占 73 毫秒。首次进入 Word，光读取就要约 816 毫秒。预连接可以省去部分握手时间，首次完整观察仍必不可少。 |
| 模型提前说「完成」怎么办？ | 对符合条件的有序导航，只有尚未投递、目标唯一且重新观察一致时才允许再判断一次，可能多一次计费。收到明确停止指令或动作结果不明时即停。 |
| 切换焦点和用户接管如何区分？ | Windows 聚焦也可能改变最后输入时间。Office 交接时临时检查设备通知头，不读按键值或鼠标坐标。检测到物理输入、额外通知或无关窗口就停。其他软件产生完全相同的通知时仍可能误判。[交接逻辑](plugins/dsh-sky/backend/src/handoff.rs) |
| 为什么不能边说半句边执行？ | 当前接入按语段转写，模型按请求接收文字和图片。实时问答可以边听边读。语音控制要等首段指令转写完成，之后再开口会打断任务。 |

## 与 Skydive 对比

对照 [OpenAI 的 Skydive 使用指南](https://learn.chatgpt.com/docs/features/skydive)和[技术介绍](https://openai.com/index/meet-skydive/)。下表比较公开能力，双方未在同一台设备上做计时对测。

| 场景 | DSH-Sky beta.4 | OpenAI Skydive |
| --- | --- | --- |
| 入口 | Windows x64 的 DeepSeek Harness 后台插件 | macOS 和 Windows 的 ChatGPT 桌面版 |
| 画面 | 仅控件可全程不截图。视觉操作按需取目标窗口截图，实时问答每轮最多 3 帧 | 持续接收桌面视频，动作进行中仍能观察画面 |
| 语音与执行 | 分段转写，实时问答能插话。电脑操作需要单独启动 | 语音直达模型，可以在指令还没说完时开始操作 |
| 改变主意 | 接管后停止，修改目标需重新提交 | 执行中可以继续说话或输入指令，调整任务方向 |
| 屏幕标注 | 框出最多 3 个位置，按模式提供确认单击 | 可以在屏幕上叠加文字、绘图和标注 |

OpenAI 的响应测试从画面出现新信息计到点击。本项目测量指定路线上的连续回执间隔。两种计时起点不同，无法据此估算速度比例。

## 参与开发

在仓库根目录使用 Node.js 24 运行插件测试，无需安装独立客户端的依赖。

```sh
node scripts/test-dsh-sky.js
```

[构建、打包与验证](docs/dsh-sky-plugin.md) · [贡献指南](CONTRIBUTING.md) · [安全说明](SECURITY.md#dsh-sky-native-plugin) · [第三方许可](plugins/dsh-sky/THIRD-PARTY.txt)

欢迎补充不同应用、系统缩放和窗口遮挡下的复现案例。请附上 Harness 版本、控件类型、操作步骤与预期结果，移除个人文档、录音和密钥。下一步优先验证首次读取提速、非 Office 应用的可靠性，以及从语音结束到界面实际变化的延迟。

<a name="download"></a><a name="build-from-source"></a><a name="choose-a-connection"></a><a name="local-commands"></a><a name="opensky-vs-openai-skydive"></a><a name="frequently-asked-questions"></a>

**上游与许可**　基于 [Saad Kamal 和贡献者的 Opensky v0.9.2](https://github.com/saadkamal/opensky/tree/v0.9.2)，保留 [MIT 许可与原作者版权](LICENSE)。独立客户端的[下载](OPENSKY.md#download)、[构建](OPENSKY.md#build-from-source)、[连接方式](OPENSKY.md#choose-a-connection)、[本地命令](OPENSKY.md#local-commands)、[对比](OPENSKY.md#opensky-vs-openai-skydive)和[常见问题](OPENSKY.md#frequently-asked-questions)见 [Opensky 原版说明](OPENSKY.md)。
