const defaults = {
  readOut: false,
  duplex: false,
  background: true,
  motion: true,
};
const prefix = "dsh-plugin-dsh-sky.preferences.";
// Upgrade only the four persistent display and audio preferences from v0.5.
const legacyPrefix = "dsh-plugin-opensky.preferences.";
const temporary = "无法保存本机偏好，更改仅在本次使用中生效。";

function sameTarget(a, b) {
  return (
    !!a &&
    !!b &&
    a.runtimeId === b.runtimeId &&
    a.id === b.id &&
    a.language === b.language &&
    a.cloud === b.cloud
  );
}

function installPreferences(ctx, React, css, active) {
  const h = React.createElement;
  const listeners = new Set();
  const initial = { ...defaults, direct: false, quick: null };
  let notice = "";
  for (const key of Object.keys(defaults)) {
    try {
      const saved = globalThis.localStorage.getItem(prefix + key);
      const value =
        saved ?? globalThis.localStorage.getItem(legacyPrefix + key);
      if (value === "true" || value === "false") {
        initial[key] = value === "true";
        if (saved === null) {
          try {
            globalThis.localStorage.setItem(prefix + key, value);
          } catch {
            notice = temporary;
          }
        }
      } else if (value !== null) notice = "部分偏好值无效，已使用默认设置。";
    } catch {
      notice = temporary;
      break;
    }
  }
  if (!initial.readOut) initial.duplex = false;
  let state = Object.freeze(initial);
  let bound = null;
  function target() {
    const current = active?.();
    const provider = current?.provider;
    if (
      typeof current?.runtimeId !== "string" ||
      !current.runtimeId ||
      typeof provider?.id !== "string" ||
      !provider.id ||
      typeof provider.cloud !== "boolean" ||
      typeof provider.language !== "string" ||
      !provider.language
    )
      return null;
    const { id, cloud, language } = provider;
    return Object.freeze({ runtimeId: current.runtimeId, id, cloud, language });
  }
  function publish(next) {
    state = Object.freeze(next);
    for (const listener of listeners) listener();
  }
  function save(key, value) {
    if (!Object.hasOwn(defaults, key)) throw Error("未知的本机偏好。");
    if (key === "duplex" && !state.readOut) return;
    const changes = { [key]: value };
    if (key === "readOut" && !value && state.duplex) changes.duplex = false;
    try {
      for (const [flag, enabled] of Object.entries(changes))
        globalThis.localStorage.setItem(prefix + flag, String(enabled));
    } catch {
      notice = temporary;
    }
    publish({ ...state, ...changes });
  }
  const store = {
    getSnapshot: () => state,
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    resetQuick() {
      bound = null;
      if (!state.direct && !state.quick) return;
      const next = { ...state, direct: false, quick: null };
      delete next.directId;
      publish(next);
    },
  };
  function Settings({ close }) {
    const prefs = React.useSyncExternalStore(
      store.subscribe,
      store.getSnapshot,
    );
    const [warning, warn] = React.useState("");
    const shown = target();
    const matches = sameTarget(shown, bound);
    function navigate(voice) {
      const navigation = ctx.get("pluginNavigation");
      if (typeof navigation?.[voice ? "openBundle" : "openItem"] !== "function")
        return warn("无法打开设置，请从 Harness 的插件页进入。");
      close();
      if (voice)
        navigation.openBundle(
          "@deepseek-ai/dsh-experimental-voice-input-bundle",
        );
      else navigation.openItem("ui-cua");
    }
    const button = (label, voice) =>
      h(
        "button",
        {
          type: "button",
          "aria-label": label + "设置",
          onClick: () => navigate(voice),
        },
        label,
        h(
          "svg",
          {
            viewBox: "0 0 16 16",
            width: 14,
            height: 14,
            fill: "none",
            "aria-hidden": true,
          },
          h("path", {
            d: "M4 12L12 4M5 4h7v7",
            stroke: "currentColor",
            strokeWidth: 1.5,
            strokeLinecap: "round",
            strokeLinejoin: "round",
          }),
        ),
      );
    function temporaryChoice(key, enabled) {
      const now = target();
      if (enabled && !sameTarget(shown, now)) {
        store.resetQuick();
        return warn("语音设置已改变，请重新打开 DSH-Sky 后再启用。");
      }
      if (bound && !sameTarget(bound, now)) store.resetQuick();
      const next = { ...state };
      if (key === "direct") {
        next.direct = enabled;
        if (enabled) next.directId = now.runtimeId;
        else delete next.directId;
      } else next.quick = enabled ? now : null;
      bound = next.direct || next.quick ? now : null;
      warn("");
      publish(next);
    }
    const row = (key, title, description, disabled = false) =>
      h(
        "label",
        { className: "dsh-sky-pref-row" },
        h(
          "span",
          null,
          h("strong", null, title),
          h("small", null, description),
        ),
        h("input", {
          type: "checkbox",
          role: "switch",
          name: key,
          "aria-label": title,
          checked: !!prefs[key] && (Object.hasOwn(defaults, key) || matches),
          disabled,
          onChange: (e) =>
            Object.hasOwn(defaults, key)
              ? save(key, e.target.checked)
              : temporaryChoice(key, e.target.checked),
        }),
      );
    return h(
      "div",
      { className: "dsh-sky-preferences" },
      h("style", null, css),
      h(
        "div",
        { className: "dsh-sky-pref-links" },
        h("h2", null, "DSH-Sky"),
        h(
          "span",
          { "data-cloud": shown?.cloud },
          !shown ? "尚未确认转写服务" : shown.cloud ? "云端转写" : "本地转写",
        ),
        button("语音输入", true),
        button("电脑操作", false),
      ),
      h(
        "p",
        null,
        shown?.cloud === false
          ? "录音在本机转写，问题交给 Harness 默认模型。"
          : "选择云端转写时，录音会上传到所选服务，可能产生费用。",
      ),
      notice && h("p", { role: "alert" }, notice),
      warning && h("p", { role: "alert" }, warning),
      h(
        "section",
        null,
        h("h3", null, "语音操控", h("span", null, "Ctrl + Alt + J 停止")),
        h(
          "p",
          null,
          "开启「跨应用继续听」，保持浮窗输入框为空，点「语音操控」并确认。持续收音最多 10 分钟或 120 个语段。说「暂停」「继续」「然后向下滚动」或直接说新目标。需要看画面时说「共享窗口」。",
        ),
        h(
          "p",
          null,
          "插话会暂停后续操作并打断朗读。每次授权只在本会话、同一窗口内复用普通导航权限。敏感操作与坐标点击仍需单独确认。云端转写会上传录音，模型和转写可能计费。",
        ),
      ),
      h(
        "section",
        null,
        h("h3", null, "电脑操作", h("span", null, "Ctrl + Alt + J 停止")),
        h(
          "p",
          null,
          "在浮窗输入任务，点「电脑操作」。留空点击会开麦，按当前设置转写一次。之后只在本机检测人声，再说话就会停止任务。",
        ),
        h(
          "p",
          null,
          "自动定位已打开的窗口。找不到唯一目标时，请在 4 秒内切到目标窗口。核对应用、标题与任务后再授权。明确的简单操作由本机处理，复杂操作用默认模型提供的快速推理选项。",
        ),
        h(
          "p",
          null,
          "模型会收到任务文字、应用名、步骤与控件名。选「仅控件」不发送图片。支持视觉时，选「控件＋画面」会将目标窗口截图一同交给 DeepSeek。画面可能含隐私并被缓存，模型调用可能计费。",
        ),
        h(
          "p",
          { style: { marginBottom: 12 } },
          "授权仅限本次任务，敏感操作和按画面定位的单击会逐次确认。请先核对蓝框位置。执行中移动鼠标、使用键盘或切换窗口会停止任务，已发出的操作无法撤销。",
        ),
      ),
      h(
        "section",
        null,
        h("h3", null, "语音对话"),
        row(
          "readOut",
          "朗读回复",
          "使用本机中文语音朗读连续对话和语音操控的回复。",
        ),
        row(
          "duplex",
          "双工打断",
          (prefs.readOut ? "" : "请先开启朗读。") +
            "朗读时麦克风保持开启，说话即可打断。回声可能触发指令，建议佩戴耳机。",
          !prefs.readOut,
        ),
        row(
          "background",
          "跨应用继续听",
          "允许在 Harness 主窗口外收音。关闭后请先将主窗口切到前台。",
        ),
      ),
      h(
        "section",
        null,
        h(
          "h3",
          null,
          "仅本次运行",
          h("span", null, "重启或切换转写服务后重置"),
        ),
        !shown &&
          h(
            "p",
            null,
            "请先按 Ctrl + Alt + J 打开浮窗，确认转写服务后再启用。",
          ),
        row(
          "direct",
          "说完直接处理",
          "单次录音且输入框为空时，转写完成后直接在后台处理。",
          !shown,
        ),
        row(
          "quick",
          "快捷键开启连续对话",
          "按 Ctrl + Alt + J 直接开麦，逐句在后台处理。再次按下即可结束。",
          !shown,
        ),
      ),
      h(
        "section",
        null,
        h("h3", null, "窗口共享", h("span", null, "2 分钟内最多 8 轮")),
        h(
          "p",
          null,
          "发起共享后，在 4 秒内切到目标窗口，再在系统提示中确认。只共享这一个窗口。",
        ),
        h(
          "p",
          null,
          "「边看边聊」和「实时音视频」只在收到你的语音转写后，才会随问题发送窗口关键帧。画面变化只在本机处理。",
        ),
        h(
          "p",
          null,
          "「实时音视频」使用现有 DeepSeek 视觉模型。确认后持续收音，回答时可随时插话。建议戴耳机。",
        ),
        row(
          "motion",
          "标记画面变化",
          "即时框出变化区域。关闭后仍会标出模型提示的位置。",
        ),
      ),
      h(
        "p",
        null,
        "普通问答在后台使用默认模型，不写入聊天。问答中打开应用、共享时单击标注仍需逐次确认。关闭浮窗会清除上下文，图片可能留在本机附件缓存。",
      ),
    );
  }
  ctx.slots.inject("settings.section", () =>
    ctx.slots.register(
      {
        name: "settings.section",
        id: "dsh-sky",
        order: 35,
        label: () => "DSH-Sky",
      },
      Settings,
    ),
  );
  return store;
}

module.exports = { installPreferences };
