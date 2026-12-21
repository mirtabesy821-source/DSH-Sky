# <img src="plugins/dsh-sky/icon.svg" width="36" alt=""> DSH-Sky

[简体中文](README.md) · **English**　|　[Quick start](#quick-start) · [Voice control](#voice-control) · [Validation and benchmarks](#validation-and-benchmarks) · [Architecture](#architecture) · [Skydive comparison](#comparison-with-skydive) · [Contributing](#contributing)

**Tell DeepSeek Harness what to do and change direction mid-task.** DSH-Sky is a Windows background plugin. Ask a question, share one window, have it highlight a button and continue working across apps in the same voice session. Harness can stay minimized. The plugin leaves your chats untouched.

Windows x64 · DeepSeek Harness Desktop `0.3.0-rc.4` · Plugin `0.14.0-beta.2` · [MIT](LICENSE)

> **Press <kbd>Ctrl</kbd> + <kbd>Alt</kbd> + <kbd>J</kbd> or click the waveform in the Harness input area.** On first use, review the transcription provider, listening scope and possible charges on the white consent card. Select **允许并开始** (Allow and start). Speak when the bar shows “Listening”. Each time you open continuous voice control, the microphone starts immediately if the provider and language still match your saved consent.

<img src="docs/media/dsh-sky-listening-en.png" alt="Compact listening bar with five level bars, microphone status and a stop button" width="234"> &nbsp; <img src="docs/media/dsh-sky-standby-en.png" alt="White standby bar with the microphone off, a start control and a close button" width="234">

The five bars on the left track microphone volume and settle when it’s quiet. Background noise can move them too, so movement alone cannot confirm transcription. The animation uses only a local volume reading from 0 to 31. [Watch the demo with a synthetic signal](docs/media/dsh-sky-voice-level.gif)

**Click the active voice bar or its stop button to enter standby.** This ends the task, turns off the microphone, stops sharing and clears temporary permissions. Saved app grants remain in place. Select **Click to start** or press the shortcut to reopen the current default mode. Select **×** to dismiss the bar.

## Try one continuous session

Open a long test document with a visible search button and no private content. The bar and voice commands below use Chinese. Say one line at a time and review the target window when prompted.

| Say | What happens |
| --- | --- |
| `共享窗口` · Share a window | Switch to the target within four seconds. Sampling starts after you confirm. |
| `请框出搜索按钮` · Highlight the search button | The model receives your question and selected keyframes and tries to mark the button. |
| `点击标注` · Click the highlight | For multiple highlights, specify one, such as `点击第一个标注` (click the first). A click requires separate approval and a fresh screen check. |
| `向下滚动` · Scroll down | Sharing ends before the plugin requests control of the window. The microphone stays on. |
| `停止` · Stop | After transcription, the session ends, the bar closes and the plugin clears temporary permissions. |

**Prefer typing?** In **Settings → DSH-Sky → 默认入口** (Default mode), choose **文字问答** (Text Q&A). [See the other modes](#other-entry-points)

## Quick start

1. Configure a DeepSeek account model or an official DeepSeek API model in [DeepSeek Harness Desktop](https://www.deepseek.com/harness/en/). Window sharing requires a model that accepts images. This build is in private testing.
2. Extract the repository ZIP or use a local checkout. In **Plugins**, install a third-party plugin from the absolute path to [`plugins/dsh-sky`](plugins/dsh-sky). Look for `package.json`, `cordis.patch.yml` and `dsh-sky.exe`. Harness links to this directory, so keep it in place. The bundled binary runs without a Rust installation.
3. Enable **DSH-Sky**, **语音输入** (Voice input) and **自动电脑操作** (Computer use). Restart if prompted. Use a microphone with echo cancellation. Headphones help prevent feedback.
4. In **Settings → DSH-Sky**, keep **连续语音操控** (Continuous voice control) as the default mode. It requires **跨应用继续听** (Keep listening across apps). For spoken replies, enable **朗读回复** and install a local Chinese voice.

**Manage microphone access**　Launching Harness leaves the microphone off. Declining the first prompt closes the bar. A change of transcription service or language requires fresh consent. Choose **Settings → DSH-Sky → 撤销语音授权** (Revoke voice consent) to stop the current session and require confirmation next time. Window sharing, app access and sensitive actions need separate approval. [Installation and troubleshooting in Chinese](plugins/dsh-sky/README.md#安装)

## Voice control

**Wait for the first command to start before adding another.** Speech detection pauses further actions and interrupts readback. The plugin interprets your next instruction after transcription. Speaking again while the previous segment is still being transcribed can replace it. Speaking during an action confirmation dismisses that prompt.

**In ordinary mode, describe the goal.** Try `帮我找到右上角蓝色的下载按钮并点击它` (find and click the blue download button at the top right) or `把浏览器里当前项目的名字填进记事本` (enter the current project name from the browser into Notepad). Open the relevant windows first and review requests for app and image access. The second example requires an empty, writable editor in Notepad. Check the proposed text before approving the write.

**For autonomous control of one task, start with `自主操控`.** Speak the full command or type it in **单次电脑操作** (Single computer task). Settings also shows an example.

> 自主操控，把浏览器里当前项目的名字填进记事本

1. Open the relevant windows first. Each app needs a unique target window. Review the full task and app list in the native prompt. Choose **仅控件** (controls only) or, with an image-capable model, **控件＋画面** (controls and images).
2. Approval covers only the windows checked in advance and expires with the task. Even remembered apps require this confirmation. It creates no persistent grants.
3. The plugin can navigate and click within this scope. On request, it can transfer eligible low-risk text into a single focused, empty editor. High-risk actions, clicks with unclear effects and coordinate clicks still need individual review. Unsafe steps stop the task.

**Check the full transcript when asked to confirm your intent.** The local rules may miss a request such as `帮我调大网页上的字` (make the text on this page larger). When no window is shared, the plugin can send just that transcript to DeepSeek to classify the intent. If it identifies an action request, click to approve the original wording in the native prompt to proceed. Declining leaves the microphone on. Ordinary questions stay read-only.

**If transcription fails, the microphone stays on.** The bar shows the reason and interrupted tasks stay paused. For temporary errors such as timeouts or rate limits, the plugin makes up to two more attempts with the same recognizer. Each cloud attempt may incur a charge. Speaking again or stopping cancels pending retries. Retrying transcription never repeats a model prompt or desktop action.

**Open the GitHub home page.** Say `打开谷歌浏览器` (open Chrome) and review the first app prompt. Once Chrome is in the foreground, say `打开 GitHub` (open GitHub) as a separate command. The plugin checks the identity and authorization of the foreground Chrome or Edge browser before asking it to open `https://github.com/`. This command accepts no other URL and does not sign you in. The browser chooses the profile and tab. Check the browser to confirm the page loaded.

**Click a link on the page.** Say `点击 GitHub` (click GitHub) to look for a link or button named GitHub on the current page. A unique match that qualifies as ordinary navigation can proceed directly. If the window is temporarily unreadable or a named control is missing or ambiguous, voice control ends the task, clears queued instructions and keeps listening. Check the page and give a fresh command.

| Intent | Say or press | Result |
| --- | --- | --- |
| Append a step | `然后向下滚动` · Then scroll down | Let the current task continue and queue the scroll after it. |
| Replace a search term | During `在微信里搜索张三` (search for Zhang San in WeChat), say `换成李四` (change to Li Si) | Drop pending steps and search for Li Si. For other changes, give the full new instruction. |
| Pause and resume | `暂停` → `继续` | Hold pending actions while the task timer keeps running. |
| Cancel work | `取消` or `停止任务` | Clear the task and queue. Listening and any active share continue. |
| Stop sharing | `结束共享` | Release the window and keep listening. |
| Stop and stay in standby | Click the active voice bar or its stop button | End the session immediately and leave the start control visible. Actions already sent cannot be undone. |
| Stop and dismiss | Press **Ctrl + Alt + J** during a session | Close the bar immediately. Locking the PC, putting it to sleep or revoking voice consent also closes the bar. Listening never resumes automatically. |

**App access**　Choosing **记住** saves a local grant for supported launches, reading controls, navigation and search. The grant covers all windows and browser profiles using that executable. The plugin checks the target window again after navigation or relaunch. A different executable path or file fingerprint requires fresh consent. Revoke a grant in **Settings → DSH-Sky → 已授权应用** (Authorized apps) to end the current session. Harness denials still apply. Screenshot access is task-specific. Sensitive actions and coordinate clicks need individual approval.

**Limits**　A session lasts up to **10 minutes or 120 speech segments**. Each task allows **2 minutes and 16 steps**, each share **2 minutes and 8 turns**. [Full command guide in Chinese](plugins/dsh-sky/README.md#语音操控)

**Privacy and cost**　Choose local SenseVoice or [DeepSeek cloud transcription](https://api-docs.deepseek.com/guides/asr/). Cloud transcription uploads audio segments that may include bystanders. Controls-only mode skips screenshots. Model requests may still contain the task, app name and control labels. Images need separate consent and may remain in the Harness attachment cache. Transcription and model calls may incur charges. [Permissions and data flow](SECURITY.md#dsh-sky-native-plugin)

## Other entry points

Choose a mode in **Settings → DSH-Sky → 默认入口** (Default mode). The next activation shows a single row for the selected mode. Click its button to start. Choose **连续语音操控** to return to continuous voice control.

| Mode | How to use it |
| --- | --- |
| 文字问答 · Text Q&A | Type a question and press Enter or click **发送** (Send). The plugin matches explicit app launch requests locally and checks the app’s identity against your saved approval. |
| 单次语音输入 · Single voice input | Click **语音输入** and speak once. By default, you can edit the transcript before submitting it. |
| 连续问答 · Continuous Q&A | Click **连续问答** and ask one question at a time. Recording pauses while the model generates a reply. |
| 边看边聊 · Window Q&A | Approve a shared window, request a highlight and say `点击标注`. A single click requires your approval and a fresh position check. |
| 实时音视频 · Live audio and video | Enable **跨应用继续听**. Click to start, switch to the target within four seconds and review window and microphone access. Interruptions are supported. This mode only answers questions and annotates the window. |
| 单次电脑操作 · Single computer task | Enter a task and click **操作** (Run). With speech enabled and the field empty, the button starts one spoken task. Speaking again interrupts it. |

**Let DeepSeek plan one step at a time.** For tasks that describe an appearance, depend on page state or transfer information across windows, the model uses current controls and any approved window image to choose one action. The plugin observes the result before the next decision. In ordinary mode, approve image access separately for each app. Common navigation and Office tabs can take a shortcut. The prefixes `电脑操作`, `执行操作` and `操作电脑` request model planning under ordinary permissions.

**When switching windows**, the planner can request only an open app named in your goal. To carry a value such as a project name, the plugin can keep a single-line `note` of up to 96 characters for later model requests in this task. Ordinary mode requires approval for each write while the note is present. Under autonomous control, only the first write after a switch can use the task approval for a transfer. The editor must also have an eligible label and the text must match the note exactly, up to 48 characters.

**If a task is blocked or its result is unverified**, voice control ends the task, clears queued steps and keeps listening. Check the window and give a fresh command.

**Try switching apps.** In Chinese-language Excel and Word, open one blank file each and arrange the windows side by side with both ribbons visible. Set the default mode to **单次电脑操作**, open the bar, paste the line below and click **操作**. Check each app and window. On first use you can choose **记住 · 仅控件** (remember the app, controls only). The sequence selects Excel Data, Word View and Excel Review.

```text
在 EXCEL.EXE 点击表示数据的选项卡，然后在 WINWORD.EXE 点击表示视图的选项卡，然后在 EXCEL.EXE 点击表示审阅的选项卡
```

## Validation and benchmarks

### GPU price research

Use Ctrl+Alt+J and enter or say `帮我对比目前市面上 5090 显卡的价格` in single computer control or continuous voice control. After one explicit review, DeepSeek chooses batches of public pages and revises its plan based on verified findings. The local HTML report separates seller listings, catalog references and channel indicators for a single RTX or RX desktop GPU in mainland China. See [sources and limits](plugins/dsh-sky/README.md#显卡比价).

Append `看看哪个品牌最值得买` to compare the lowest supplier listing for each identified board brand. The report explains gaps and does not pick a winner from catalog references alone, ambiguous brands or tied prices.

On 21 December 2026 an isolated Harness SDK run loaded the installed 0.14.0-beta.1 plugin. DeepSeek Flash made five decisions over 15 pages on three sites. It found three listings from two sellers, five catalog references and two channel indicators with no listings. The investigation took about 4.6 seconds excluding startup and approval. The test read public pages directly and did not exercise live microphone input or physical approval.

### Public website tests in 0.13.0-beta.7

On the [Python search page](https://docs.python.org/3/search.html), try `自主操控，在 Chrome 搜索「help built-in」，然后点击搜索按钮，点击第一条搜索结果，再向下滚动一屏` with window images enabled for this task. The site needs a standard search box, a search button and a scrollable document.

DeepSeek Flash and the Rust backend selected [help](https://docs.python.org/3/builtins/functions.html#help) as the first result in isolated Chrome and Edge sessions. The document moved down 650 pixels. In early tests, the independent check sometimes returned uncertain despite the same measured displacement. After updating the check, we loaded beta.7 from the Harness installation for one Chrome run. The model chose to focus the field, enter the query, submit, open the first result and scroll. The vertical position changed from 14944 to 15594 and the independent check passed. One run cannot establish a success rate.

The shorter query `help` produced duplicate labels. The desktop policy required individual review for `calendar` and Django’s `Pagination`. Both completed in a separate read-only test of the planner. A browser driver supplied the controls and dispatched actions. Physical approval, Windows accessibility and desktop input remain untested. Public results can change.

### Browser control in 0.13.0-beta.5

In Chrome or Edge, try `把当前网页往下翻一屏` (scroll down one page) or `在 Chrome 的搜索框里输入“rust book”` (fill a focused empty search field). Request submission separately. To choose the second search result, say `点击第二条搜索结果` and allow the window image for this task. Check the proposed label because the model can misread ads or ordering.

Headless Chrome and Edge each ran a local fixture with delays of 0, 550 and 1450 ms. All six runs filled and submitted once, then scrolled down and up to the expected positions. The test used the packaged Rust backend with simulated window APIs and decisions. Separately, DeepSeek Flash initially missed the second result on a synthetic page with an ad. Both examples reached review with the correct link after improving the ordering and prompt. Public sites and physical Windows input remain untested.

### Autonomous control in 0.13.0-beta.4

Offline cases cover [voice prefixes and cancellation](test/dsh-sky-dialogue.test.js), [task approval and window switches](test/dsh-sky-control.test.js) and [limits on text transfers](plugins/dsh-sky/backend/src/task.rs). DeepSeek Flash independently read the project name twice from a randomized blue card. In a simulated form with Notes and Project name fields, it filled Project name and verified the result against the original image. The test used the packaged Rust backend with simulated windows, input and one approval. Physical approval and live desktop entry remain untested for this version. A second run exposed an unnecessary window switch. The same case passed after separating entry from result inspection. The measurements below apply to the earlier versions listed.

### Task interpretation and result checks in 0.12.0-beta.1

Offline tests used simulated windows and model responses to check [spoken requests and interruptions](test/dsh-sky-dialogue.test.js), [intent confirmation](test/dsh-sky-unified-host.test.js) and [planning and verification](test/dsh-sky-control.test.js).

### Floating panels and browser navigation in 0.11.0-beta.3

This version fixes a bug that could crash Harness if Windows unloaded a graphics library before a panel redrew after idle time. The [offscreen check](scripts/smoke-dsh-sky-text.mjs) triggers garbage collection in a worker and checks the loaded libraries before the first draw, a redraw and shutdown. Offline checks for `打开 GitHub` cover command handling and the request to the browser. They do not test live page loading.

### Activation and consent in 0.10.0-beta.2

**405 offline plugin tests passed.** An isolated Harness profile exercised first-use consent, a second explicit activation and revocation with simulated input. The check stopped before audio capture and made no live model calls.

[First-use prompt in Chinese](docs/media/dsh-sky-consent-zh.png) · [Activation and revocation tests](test/dsh-sky-unified-host.test.js) · [Consent storage tests](test/dsh-sky-voice-consent.test.js) · [Verification steps in Chinese](docs/dsh-sky-plugin.md#验收顺序)

### Voice control in 0.10.0-beta.1

[This build](https://github.com/mirtabesy821-source/DSH-Sky/commit/6dbe36c377514b65e30c4f11f4cbe3d8def7d222) passed **385 offline plugin tests**. The plugin entry point and settings page were also checked in Harness Desktop on Windows. Tests drove the Rust speech detector with synthetic audio and simulated transcription, model responses and app windows. End-to-end latency from a human voice command to a visible UI change remains unmeasured.

[Speech and interruptions](test/dsh-sky-unified-audio.test.js) · [Append, replace and pause](test/dsh-sky-dialogue.test.js) · [Sharing, consent and stale requests](test/dsh-sky-unified-host.test.js)

### Cross-app benchmarks

**0.9.0-beta.4 · Controls-only navigation**　This timing replay covers the Excel and Word test on that version. DeepSeek Flash chose the tab at every step. The microphone was off.

[![Timing replay of seven tab selections alternating between Excel and Word, including final verification at 9.497 seconds](docs/media/dsh-sky-replay.gif)](docs/media/dsh-sky-replay.mp4)

[Download MP4](docs/media/dsh-sky-replay.mp4) · [Step timings (CSV)](docs/benchmarks/dsh-sky/office.csv) · [Method and calculations](docs/benchmarks/dsh-sky/README.md#english)

The first run took **9.497 seconds** from submission to final verification. The animation uses recorded event times and holds the last frame for about 2.5 seconds. No desktop footage was recorded.

**All 28 selections across four runs were verified. Of the 24 cross-app intervals, 18 took 0.5–1 second.** On one Windows PC, two preapproved Office windows were already open with offline test documents. DeepSeek Flash chose from eight real controls at each step with reasoning off. The test covered one fixed seven-tab route with no screenshots or microphone input.

| 0.9.0-beta.4 timing | Samples | Mean | Within 0.5–1 s |
| --- | ---: | ---: | ---: |
| Submit task → first Excel receipt | 4 | 3.709 s | 0/4 |
| First switch from Excel to Word | 4 | 1.612 s | 0/4 |
| Both windows already observed, steps 3–7 | 20 | 0.810 s | 18/20 |
| **All cross-app intervals, steps 2–7** | **24** | **0.944 s** | **18/24** |

The median cross-app interval was **0.807 s**, P95 **1.598 s** and the slowest **2.037 s**. Two runs of 0.9.0-beta.3 averaged 1.733 s on the same route. Opening the second app’s control tree still takes time. Subsecond switching remains inconsistent.

Intervals measure the time between successive action receipts. The UI may still be rendering. App launch, human approval time and about 1.522 s of MCP warm-up per run are excluded. Six earlier development runs stopped at step two. [See the test record](docs/benchmarks/dsh-sky/README.md#english). These timings do not predict performance on visual tasks, document editing or other apps.

## Architecture

**Harness manages permissions, DeepSeek chooses actions and Rust verifies targets and progress.** The plugin calls the host’s model service directly. JavaScript manages the shortcut, bar, model requests and cancellation. Each control task gets a dedicated Rust process that exchanges JSON with the plugin over standard input and output. The plugin connects to Harness’s built-in computer use server (CUA MCP), respects the existing deny list and closes the connection after each task. The desktop profile stores [app grants](plugins/dsh-sky/app-grants.mjs) separately on this device.

```mermaid
flowchart TD
    A["Computer control or an action in voice control"] --> B["DSH authorizes the app and binds the window"]
    B --> C["CUA reads controls and requests approved images as needed"]
    C --> D{"Simple command with one match?"}
    D -->|Yes| E["Local Rust plan"]
    D -->|No| F["DeepSeek selects one action"]
    E --> G["Check window, target, risk and user input"]
    F --> G
    G -->|Eligible buttons, tabs and search fields| H["Rust · Windows UI Automation"]
    G -->|Typing, scrolling, visual actions| I["DSH · CUA MCP"]
    H --> J["Check the action receipt"]
    I --> J
    J -->|Next step or fresh observation| C
    F -->|Claims completion| L["Check for a change after acting, then verify in a separate read-only call"]
    L --> K["End this task"]
    J -->|Shortcut finished or uncertain receipt| K
    F -->|Blocked or insufficient evidence| K
```

- **Pause first, then interpret the new utterance.** The plugin first checks each transcript locally for questions, sharing, additions and replacements. The intent classifier can only trigger a one-time prompt. The user's own words supply the goal. Replacement waits for the old task to shut down. [Speech capture](plugins/dsh-sky/src/unified-audio.js) · [Dialogue scheduler](plugins/dsh-sky/dialogue.mjs)
- **Pick the executor by control capability.** In controls-only mode, native `Invoke` or `Select` can handle uniquely identified buttons or tabs in any authorized app that exposes the right pattern. In Chrome and Edge, native text entry checks twice that the unique, focused search field is empty before writing. Chinese Word, Excel and PowerPoint can refresh just the bound ribbon tabs after a full initial read. Every dispatch still checks window and control identity. [Controller](plugins/dsh-sky/control.mjs) · [UIA implementation](plugins/dsh-sky/backend/src/uia.rs)
- **Track progress locally.** Rust parses up to eight ordered navigation requests and advances on receipts. The model chooses one step at a time. Office navigation also checks the selected tab on a return visit or at the end. For ordinary clicks a receipt only confirms dispatch. An ambiguous result stops the task without replaying a click. [Task state](plugins/dsh-sky/backend/src/task.rs) · [Window adapter](plugins/dsh-sky/cua-window.mjs)
- **Process speech and images separately.** In live mode, Rust compiled to WebAssembly detects speech and screen changes locally. A transcribed question triggers submission of up to three keyframes. Readback starts sentence by sentence. Speaking can interrupt generation and playback. Brief pop-ups can escape sampling. [Media module](plugins/dsh-sky/media.rs) · [Voice interaction](plugins/dsh-sky/src/realtime.js)

## Where DeepSeek and DSH integration gets difficult

Working outside chat means the plugin owns task state. Suppose DeepSeek is choosing the Data tab when you switch windows. Even a correct answer may now target the wrong document. The plugin binds each action to a task, window and control, then rechecks them before dispatch. Host upgrades require revalidating internal interfaces. [Background service](plugins/dsh-sky/wake.mjs) · [Model adapter](plugins/dsh-sky/inference.mjs)

| Question | Design trade-off |
| --- | --- |
| Why wait if the model is fast? | Steps 3–7 averaged 810 ms in the 0.9.0-beta.4 Office test. Decisions took 297 ms, observation 166 ms, validation and dispatch 274 ms, and other checks, switching and logging 73 ms. The first Word observation alone averaged 816 ms. Preconnecting saves some setup time, but the initial read still has to happen. |
| What if the model declares success early? | General planning requires an action and a fresh observation showing a change in controls or pixels. A separate read-only model call checks the original goal against the current view. A visual transfer in autonomous mode can also use the approved source image. Insufficient evidence stops the task. Ordered controls-only navigation allows one extra decision before dispatch with a unique target and an unchanged fresh observation. Extra calls may incur charges. |
| Did Windows change focus or did the user take over? | Focusing an Office window can advance the last-input timestamp. During handoff the plugin briefly checks device headers without reading key values or cursor coordinates. Physical input, extra events or unrelated windows stop the task. Identical software-generated signals may still be misclassified. [Handoff logic](plugins/dsh-sky/backend/src/handoff.rs) |
| Can it act halfway through a spoken command? | This integration transcribes speech in segments and sends text and images per request. Voice control keeps listening during execution. Speech detection can pause the next action, but adding or replacing a task requires the transcript. |

## Comparison with Skydive

This compares documented behavior from [OpenAI’s Skydive guide](https://learn.chatgpt.com/docs/features/skydive) and [technical overview](https://openai.com/index/meet-skydive/). We have no head-to-head timing test on the same hardware.

| Experience | DSH-Sky 0.14.0-beta.2 | OpenAI Skydive |
| --- | --- | --- |
| Access | Background plugin for DeepSeek Harness on Windows x64 | ChatGPT desktop app on macOS and Windows |
| Screen | Controls-only tasks skip screenshots. Visual actions use an on-demand window image. Live Q&A takes up to three frames per turn. | Continuous desktop video, including while actions are running |
| Voice and actions | After first-use approval, activation starts listening. Questions, sharing and tasks use segmented transcription in one session. | Streams voice to the model and can start acting mid-instruction |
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
