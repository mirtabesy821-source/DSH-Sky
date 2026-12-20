# <img src="plugins/dsh-sky/icon.svg" width="36" alt=""> DSH-Sky

[简体中文](README.md) · **English**　|　[Quick start](#quick-start) · [Voice control](#voice-control) · [Benchmarks](#cross-app-benchmarks) · [Architecture](#architecture) · [Skydive comparison](#comparison-with-skydive) · [Contributing](#contributing)

**Ask questions, share a window and control Windows apps in one DeepSeek Harness voice session.** Press <kbd>Ctrl</kbd> + <kbd>Alt</kbd> + <kbd>J</kbd> to open a small desktop bar. Choose 语音操控 (voice control) to add a step or change targets mid-task. Ask to share a window and confirm it to get visual guidance. Harness can stay minimized. The plugin neither reads chat history nor posts to your conversations.

Windows x64 · DeepSeek Harness Desktop `0.3.0-rc.4` · Plugin `0.10.0-beta.1` · [MIT](LICENSE)

[![Timing replay of seven tab selections alternating between Excel and Word, including final verification at 9.497 seconds](docs/media/dsh-sky-replay.gif)](docs/media/dsh-sky-replay.mp4)

[Download MP4](docs/media/dsh-sky-replay.mp4) · [Step timings (CSV)](docs/benchmarks/dsh-sky/office.csv) · [Method and calculations](docs/benchmarks/dsh-sky/README.md#english)

This animation follows the first run of the final **0.9.0-beta.4** build from submission to verification in **9.497 seconds**. It uses measured event times and holds the final frame for about 2.5 seconds. No desktop footage was recorded. DeepSeek Flash chose the tab at every step.

## Quick start

1. Configure a DeepSeek account model or an official DeepSeek API model in [DeepSeek Harness Desktop](https://www.deepseek.com/harness/en/). Extract the repository ZIP or use a local checkout. This build is in private testing.
2. In **Plugins**, install a third-party plugin from the absolute path to [`plugins/dsh-sky`](plugins/dsh-sky). Check that it contains `package.json`, `cordis.patch.yml` and `dsh-sky.exe`. Keep the directory in place. Harness links to it. The bundled binary runs without a Rust installation.
3. Enable **DSH-Sky**. Enable the built-in computer use plugin for actions and voice input for speech. Restart if prompted. Open **Settings → DSH-Sky** to configure readback and interruptions. The microphone starts off.
4. Press **Ctrl + Alt + J**, type `打开记事本` (open Notepad), press Enter and cancel the confirmation to try the local flow. For one-off actions inside an app, type a task and select **电脑操作** (computer control). Press the shortcut again to stop. Actions already sent cannot be undone.

## Voice control

Leave 跨应用继续听 (keep listening across apps) enabled in **Settings → DSH-Sky**. It is enabled by default. Use a microphone with echo cancellation and enable 朗读回复 for optional local readback. Open the bar with an empty field. Once the recognizer appears, click **语音操控** at the top, review the provider and cost notice, and confirm. Wait for the listening indicator.

- **Append or replace**　Say `在微信里搜索张三` (search for Zhang San in WeChat). Once the task starts, say `然后向下滚动` (then scroll down) to queue another step, or `换成李四` (change to Li Si) to replace the search term. For other changes, give the full new command. Completed actions remain in effect.
- **Interrupt**　Speech onset holds further actions and interrupts readback. Say `暂停` to pause, `继续` to resume, or `取消` to cancel the task and keep listening. The task timer keeps running while paused. Speaking during a confirmation dismisses that prompt.
- **Look at a window**　Say `共享窗口` (share a window) or `看看屏幕` (look at the screen), then confirm one window. Ask for a highlight. Saying `点击标注` (click the highlight) requires separate approval. Say `结束共享` (stop sharing) or give a new computer command to end sharing first.

A session lasts up to **10 minutes or 120 speech segments**. Each control task still allows 2 minutes and 16 steps. Speaking again during transcription can replace the previous segment. Say `停止` to end the session or press **Ctrl + Alt + J** for an immediate stop. Cloud transcription uploads speech segments, including possible bystander speech. Controls-only consent can carry over for eligible navigation in the same window within the session. It never carries over to images, typing or sensitive actions. [Command guide in Chinese](plugins/dsh-sky/README.md#语音操控)

## Other entry points

**Try switching apps.** The bar and ordered navigation commands currently use Chinese. In Chinese-language Excel and Word, open one blank file each and arrange the windows side by side with both ribbons visible. Paste the line below, select **电脑操作**, then check each app and window. Choose **仅控件** (controls only) when offered, or **仅允许本次任务** (allow for this task) when the dialog only offers task consent. The sequence selects Excel Data, Word View and Excel Review.

```text
在 EXCEL.EXE 点击表示数据的选项卡，然后在 WINWORD.EXE 点击表示视图的选项卡，然后在 EXCEL.EXE 点击表示审阅的选项卡
```

| Goal | Entry point | What to expect |
| --- | --- | --- |
| Ask a question or launch an app | Press Enter | Answers stay in the bar. Recognized launch requests run locally after confirmation. |
| Navigate, scroll or fill a field | 电脑操作 · Computer control | Ordinary navigation can continue across steps. Sensitive actions and visual coordinates require individual approval. Each task allows up to 16 steps and 2 minutes. |
| Find a button and click it | 边看边聊 · Window Q&A | Ask it to highlight the search button, then say `点击标注`. A single click requires your approval and a fresh check of the window. |
| Ask questions and interrupt a reply | 实时音视频 · Live audio and video | Enable 跨应用继续听 (keep listening across apps) in settings. Switch to the target within four seconds and review window and microphone access. Answers and annotations only, up to 2 minutes or 8 turns. |

**Privacy and cost**　Controls-only mode skips screenshots. Model requests include the task, app name and control labels, which can contain private text. Visual access needs a model that accepts images and separate consent. Harness may cache images locally. Choose local SenseVoice or [DeepSeek cloud transcription](https://api-docs.deepseek.com/guides/asr/), which uploads recordings. Transcription and model calls may incur charges. [Full guide in Chinese](plugins/dsh-sky/README.md) · [Permissions and data flow](SECURITY.md#dsh-sky-native-plugin)

## Cross-app benchmarks

These controls-only measurements come from **0.9.0-beta.4**. End-to-end latency with a human speaker in the new voice mode remains unmeasured.

**All 28 selections across four runs were verified. Of the 24 cross-app intervals, 18 took 0.5–1 second.** On one Windows PC, two preapproved Office windows were already open with offline test documents. DeepSeek Flash chose from eight real controls at each step with reasoning off. The test covered one fixed seven-tab route with no screenshots or microphone input.

| beta.4 timing | Samples | Mean | Within 0.5–1 s |
| --- | ---: | ---: | ---: |
| Submit task → first Excel receipt | 4 | 3.709 s | 0/4 |
| First switch from Excel to Word | 4 | 1.612 s | 0/4 |
| Both windows already observed, steps 3–7 | 20 | 0.810 s | 18/20 |
| **All cross-app intervals, steps 2–7** | **24** | **0.944 s** | **18/24** |

The median cross-app interval was **0.807 s**, P95 **1.598 s** and the slowest **2.037 s**. Two runs of beta.3 averaged 1.733 s on the same route. Opening the second app’s control tree still takes time. Subsecond switching remains inconsistent.

Intervals measure the time between successive action receipts. The UI may still be rendering. App launch, human approval time and about 1.522 s of MCP warm-up per run are excluded. Six earlier development runs stopped at step two. [See the test record](docs/benchmarks/dsh-sky/README.md#english). These timings do not predict performance on visual tasks, document editing or other apps.

## Architecture

**Harness manages permissions, DeepSeek chooses actions and Rust verifies targets and progress.** The plugin calls the host’s model service directly. JavaScript manages the shortcut, bar, model requests and cancellation. Each control task gets a dedicated Rust process that exchanges JSON with the plugin over standard input and output. The plugin connects to Harness’s built-in computer use server (CUA MCP), respects the existing deny list and closes the connection after each task. Session navigation consent stays in memory only.

```mermaid
flowchart TD
    A["Computer control or an action in voice control"] --> B["DSH authorizes the app and binds the window"]
    B --> C["CUA reads controls and requests approved images as needed"]
    C --> D{"Simple command with one match?"}
    D -->|Yes| E["Local Rust plan"]
    D -->|No| F["DeepSeek selects one action"]
    E --> G["Check window, target, risk and user input"]
    F --> G
    G -->|Eligible buttons and tabs| H["Rust · Windows UI Automation"]
    G -->|Typing, scrolling, visual actions| I["DSH · CUA MCP"]
    H --> J["Check the action receipt"]
    I --> J
    J -->|More steps| C
    J -->|Done or uncertain| K["Stop"]
```

- **Pause first, then interpret the new utterance.** Speech detection holds further actions. Once DSH returns a transcript, the plugin distinguishes questions, screen sharing, additions and replacements locally. Replacement waits for the old task to shut down. Only user transcripts supply action intent. [Speech capture](plugins/dsh-sky/src/unified-audio.js) · [Dialogue scheduler](plugins/dsh-sky/dialogue.mjs)
- **Pick the executor by control capability.** In controls-only mode, native `Invoke` or `Select` can handle uniquely identified buttons or tabs in any authorized app that exposes the right pattern. Chinese Word, Excel and PowerPoint can refresh just the bound ribbon tabs after a full initial read. Every dispatch still checks window and control identity. [Controller](plugins/dsh-sky/control.mjs) · [UIA implementation](plugins/dsh-sky/backend/src/uia.rs)
- **Track progress locally.** Rust parses up to eight ordered navigation requests and advances on receipts. The model chooses one step at a time. Office navigation also checks the selected tab on a return visit or at the end. For ordinary clicks a receipt only confirms dispatch. An ambiguous result stops the task without replaying a click. [Task state](plugins/dsh-sky/backend/src/task.rs) · [Window adapter](plugins/dsh-sky/cua-window.mjs)
- **Process speech and images separately.** In live mode, Rust compiled to WebAssembly detects speech and screen changes locally. A transcribed question triggers submission of up to three keyframes. Readback starts sentence by sentence. Speaking can interrupt generation and playback. Brief pop-ups can escape sampling. [Media module](plugins/dsh-sky/media.rs) · [Voice interaction](plugins/dsh-sky/src/realtime.js)

## Where DeepSeek and DSH integration gets difficult

Working outside chat means the plugin owns task state. Suppose DeepSeek is choosing the Data tab when you switch windows. Even a correct answer may now target the wrong document. The plugin binds each action to a task, window and control, then rechecks them before dispatch. Host upgrades require revalidating internal interfaces. [Background service](plugins/dsh-sky/wake.mjs) · [Model adapter](plugins/dsh-sky/inference.mjs)

| Question | Design trade-off |
| --- | --- |
| Why wait if the model is fast? | Of the 810 ms average for steps 3–7, decisions took 297 ms, observation 166 ms, validation and dispatch 274 ms, and other checks, switching and logging 73 ms. The first Word observation alone averaged 816 ms. Preconnecting saves some setup time, but the initial read still has to happen. |
| What if the model declares success early? | Eligible ordered navigation permits one extra decision only before dispatch, with a unique target and an unchanged fresh observation. That call may cost extra. An explicit stop or uncertain dispatch ends the task. |
| Did Windows change focus or did the user take over? | Focusing an Office window can advance the last-input timestamp. During handoff the plugin briefly checks device headers without reading key values or cursor coordinates. Physical input, extra events or unrelated windows stop the task. Identical software-generated signals may still be misclassified. [Handoff logic](plugins/dsh-sky/backend/src/handoff.rs) |
| Can it act halfway through a spoken command? | This integration transcribes speech in segments and sends text and images per request. Voice control keeps listening during execution. Speech detection can pause the next action, but adding or replacing a task requires the transcript. |

## Comparison with Skydive

This compares documented behavior from [OpenAI’s Skydive guide](https://learn.chatgpt.com/docs/features/skydive) and [technical overview](https://openai.com/index/meet-skydive/). We have no head-to-head timing test on the same hardware.

| Experience | DSH-Sky 0.10.0-beta.1 | OpenAI Skydive |
| --- | --- | --- |
| Access | Background plugin for DeepSeek Harness on Windows x64 | ChatGPT desktop app on macOS and Windows |
| Screen | Controls-only tasks skip screenshots. Visual actions use an on-demand window image. Live Q&A takes up to three frames per turn. | Continuous desktop video, including while actions are running |
| Voice and actions | Segmented transcription for questions, approved sharing and actions in one session | Streams voice to the model and can start acting mid-instruction |
| Change of plan | Pause, append or replace by voice. Manual takeover interrupts the task. | Steer a running task with speech or text |
| Annotations | Highlight up to three locations and approve a click in supported modes | Overlay text, drawings and annotations |

OpenAI measures the response from new visual information to a click. This project times consecutive action receipts on an ordered route. These measurements cannot establish which product is faster.

## Contributing

Run the plugin checks from the repository root with Node.js 24. This command runs without the standalone client’s dependencies.

```sh
node scripts/test-dsh-sky.js
```

[Build and packaging guide in Chinese](docs/dsh-sky-plugin.md) · [Contributing guide](CONTRIBUTING.md) · [Security](SECURITY.md#dsh-sky-native-plugin) · [Third-party notices](plugins/dsh-sky/THIRD-PARTY.txt)

Reports from other apps, display scales and overlapping windows are welcome. Include the Harness version, control type, steps and expected result. Remove personal documents, recordings and secrets. Next priorities are faster initial reads, reliability outside Office and measuring the delay from the end of speech to a visible UI change.

**Credits and license**　Based on [Opensky v0.9.2 by Saad Kamal and contributors](https://github.com/saadkamal/opensky/tree/v0.9.2), with the [MIT license and original copyright](LICENSE). The [original Opensky guide](OPENSKY.md) covers the standalone client, its downloads and demos.
