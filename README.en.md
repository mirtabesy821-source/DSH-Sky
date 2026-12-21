# <img src="plugins/dsh-sky/icon.svg" width="36" alt=""> DSH-Sky

[简体中文](README.md) · **English**　|　[Quick start](#quick-start) · [Autonomous control](#autonomous-control) · [Voice control](#voice-control) · [Permissions and privacy](#permissions-and-privacy) · [Development](#development)

**Tell DeepSeek what you want to do on your PC, by voice or text.** DSH-Sky is a Windows plugin for DeepSeek Harness. It uses controls and approved images to decide what to do next, from searching a site and opening a result to copying a short piece of text between apps. You can interrupt a task, change the goal or take over.

Windows x64 · Built for DeepSeek Harness Desktop `0.3.0-rc.4` · Plugin `0.14.0-beta.2` · [MIT](LICENSE)

> **Press <kbd>Ctrl</kbd> + <kbd>Alt</kbd> + <kbd>J</kbd> to open the floating bar. Press it again during a session to stop and close the bar.** Harness can stay minimized. The plugin does not read or modify your Harness chat history.

## Quick start

1. **Choose a model.** Select a DeepSeek account model or an official DeepSeek API model in [DeepSeek Harness Desktop](https://www.deepseek.com/harness/en/). Choose one that accepts images if the task depends on colors, icons or page layout.
2. **Install the plugin.** [Download the main branch ZIP](https://github.com/mirtabesy821-source/DSH-Sky/archive/refs/heads/main.zip) and extract it. In **Plugins**, install a third-party plugin from the absolute path to [`plugins/dsh-sky`](plugins/dsh-sky). Look for `package.json`, `cordis.patch.yml` and `dsh-sky.exe` in the same folder. Keep it in place because Harness links to it. The bundled executable runs without Rust or npm.
3. **Enable DSH-Sky** and the built-in **自动电脑操作** (computer use) plugin. Enable **语音输入** (voice input) for speech. Restart Harness if prompted.

**Try a typed command first.** Open a long article in a single Chrome window. Under **Settings → DSH-Sky → 默认入口** (default mode), choose **单次电脑操作** (single computer task). Press the shortcut, paste the Chinese command below and select **操作** (run). It asks Chrome to scroll down one screen.

> 在 Chrome 中向下滚动一屏

Check the target window and approve access to the controls. Scrolling does not require screenshots. Any button that includes **记住** (remember) also saves ordinary access to this app. Switch back to **连续语音操控** (continuous voice control) when you want to speak.

[Installation and upgrades](plugins/dsh-sky/README.md#安装) · [Troubleshooting](plugins/dsh-sky/README.md#排查) · [All modes](plugins/dsh-sky/README.md#在浮窗里能做什么) *(in Chinese)*

## Autonomous control

Type a task in single computer task mode or say it during continuous voice control. **Start with `自主操控` to approve routine actions once for the task.** Open each app first and leave only one matching window per app. Check the task and the list of apps on the approval card. If the model accepts images, you have two options.

| What the plugin can inspect | Choose | Useful for |
| --- | --- | --- |
| Control names, roles and states | 仅控件 (controls only) | Finding a named button, switching tabs, scrolling |
| Controls and screenshots of the target window | 控件＋画面 (controls and images) | Locating an icon, choosing a result by position, checking page changes |

Approval covers only the confirmed windows and expires when the task ends. **Sending, paying, deleting, clicking by coordinates and actions with unclear consequences still require separate review or are blocked.** Omit `自主操控` for per-app permissions. The model can still plan one step at a time.

### Browser tasks

In Chrome or Edge, open a site with one empty search field and a single button labeled “搜索” or “Search”. This command asks Chrome to search for “keyboard shortcuts”, click Search, open the first result and scroll down one screen. Choose **控件＋画面**.

> 自主操控，在 Chrome 搜索「快捷键」，然后点击搜索按钮，点击第一条搜索结果，再向下滚动一屏

If the site shows results as you type, omit `点击搜索按钮`. Filling a field alone does not press Enter. To select results 1 through 10 by position, keep the top of the list visible. Duplicate links, moving targets or a page that keeps loading can interrupt the task. Check the link and page before trying again.

### Passing text between apps

This command asks the plugin to read a project name in Chrome and enter it in Notepad.

> 自主操控，把 Chrome 里的项目名填进记事本

Click inside an empty Notepad editor first, then return to Chrome with the project name in view. The plugin reads the source twice independently. With controls only, the source text must also appear in a control label.

If both readings agree and there is one identifiable, focused, empty field, task approval can cover one verbatim transfer of up to 48 characters of non-sensitive text.

**Fill several fields.** If the source shows static labels such as 项目名：Atlas and 项目编号：P-42, open a form with empty editors bearing the same names. Try “把 Chrome 里的项目名、项目编号分别填入 Form.exe 的同名字段” with the actual destination app. The plugin reads the source twice locally, asks before each write and checks the resulting values.

### How completion is checked

Simple navigation can run locally. When a task needs planning, DeepSeek selects one action based on the current window. The plugin observes the result before asking for the next step. When the model proposes completion, the plugin checks for a dispatched action and a change in the window, then requests a separate read-only review against the original goal. If the evidence is inconclusive, the result stays unverified. The plugin does not automatically repeat clicks or typing.

Computer tasks can continue until completion. Each acknowledged action resets a five-minute inactivity timer. The plugin can read a temporarily empty window again without repeating input. It stops on inactivity, a repeated proposal in the same view or an uncertain outcome. Long tasks may incur additional model charges. Press **Ctrl + Alt + J** to stop.

### Read-only research

[Price research](plugins/dsh-sky/README.md#显卡比价) currently covers mainland Chinese prices for one desktop graphics card model at a time. With separate approval, DeepSeek uses the prices collected so far to choose pages from a fixed set of public sources. The plugin saves prices, links and missing information in a local HTML report and shows the path in the bar. This works without controlling a browser. Listed prices may differ from final prices.

## Voice control

Continuous voice control is the default. Enable **跨应用继续听** (keep listening across apps) and use a microphone with echo cancellation. Press the shortcut or select the waveform button in Harness. On first use, check the transcription service and listening scope, then select **允许并开始** (allow and start).

<img src="docs/media/dsh-sky-listening-en.png" alt="Listening bar with a stop button on the right" width="234"> &nbsp; <img src="docs/media/dsh-sky-standby-en.png" alt="Standby bar with the microphone off and a button to start again" width="234">

Starting Harness leaves the microphone off. **Opening continuous voice control again turns on the microphone immediately if the saved consent, recognizer and language still match.** Speak when the bar shows “Listening”. A session lasts up to 10 minutes or 120 speech segments.

| Goal | What to do |
| --- | --- |
| Show a window | Say `共享窗口`, switch to the target within four seconds and confirm. Ask a question or have the model highlight a button. Clicking a highlight requires separate approval. |
| Add a step or change the goal | Wait for the task to start. Say `然后向下滚动` to scroll down afterward, or give a complete new task to replace it. |
| Pause or cancel | Say `暂停` to pause and `继续` to resume. Say `取消任务` to clear the task and queue while keeping the microphone on. |
| Stop sharing | Say `结束共享`. You can keep asking questions. |
| Stop immediately | Click the voice bar or its stop button to end the task, turn off the microphone and stop sharing. The standby bar stays visible. **Ctrl + Alt + J** also closes the bar. |

The spoken command `停止` takes effect after transcription. Stopping cannot undo clicks, text input or network requests already sent. [Voice commands and interruptions](plugins/dsh-sky/README.md#语音操控) *(in Chinese)*

## Permissions and privacy

- **Audio.** Local SenseVoice transcribes on your computer. Cloud transcription sends recordings to DeepSeek and can pick up bystanders. The selected model may receive the transcript in either case.
- **Windows.** Controls-only access takes no screenshots. The model may still receive the task, app names and control labels. Image access lasts for the current task or sharing session. The model may receive screenshots and Harness may cache them. Cloud transcription, planning and verification can incur charges.
- **Revocation.** In **Settings → DSH-Sky**, revoke voice consent or remove a grant under **已授权应用** (authorized apps). A saved ordinary grant applies to other windows and browser profiles of the same program. Harness denials still apply.

[Permissions and data flow](SECURITY.md#dsh-sky-native-plugin) · [Window sharing and click limits](plugins/dsh-sky/README.md#窗口共享与点击)

## Development

The plugin lives in [`plugins/dsh-sky`](plugins/dsh-sky). The [session manager](plugins/dsh-sky/wake.mjs) handles activation and cancellation. The [controller](plugins/dsh-sky/control.mjs) coordinates model requests, windows and permissions. The [Rust backend](plugins/dsh-sky/backend/src/task.rs) tracks progress. Actions run through Windows UI Automation or the built-in Harness computer use service.

Run the offline plugin tests from the repository root with Node.js 24. No npm dependencies are required.

```sh
node scripts/test-dsh-sky.js
```

[Build and verification guide](docs/dsh-sky-plugin.md) · [Contributing](CONTRIBUTING.md) · [Third-party notices](plugins/dsh-sky/THIRD-PARTY.txt)

DSH-Sky is independently developed and based on Opensky v0.9.2 by Saad Kamal and contributors. It retains the [original copyright and MIT license](LICENSE).
