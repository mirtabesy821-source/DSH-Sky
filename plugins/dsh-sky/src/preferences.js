const defaults = {
  mode: "unified",
  readOut: false,
  duplex: false,
  background: true,
  motion: true,
};
const modes = {
  unified: [
    "连续语音操控",
    "首次授权后，主动唤起即开麦。点语音栏停止任务并关麦。待机时点「点击开始」重新唤起，点 × 收起。",
  ],
  text: ["文字问答", "输入问题后提交，在浮窗查看回复。"],
  mic: ["单次语音输入", "点「语音输入」说一句话。默认先检查转写，再提交问题。"],
  live: ["连续问答", "点「连续问答」后逐句提问。"],
  view: ["边看边聊", "在浮窗发起共享，确认目标窗口后逐句提问。"],
  realtime: [
    "实时音视频",
    "确认共享和收音后可随时插话。此模式只看画面，不操作电脑。",
  ],
  control: [
    "单次电脑操作",
    "输入任务后点「操作」。留空点击会开麦转写一次，再次说话会停止任务。",
  ],
};
const controlModes = {
  full: [
    "全部权限",
    "首次授权应用后，支持的操作无需逐步确认，包括高风险操作。授权涵盖后续必要的窗口截图，DeepSeek 可能接收、缓存这些截图并收取费用。",
  ],
  auto: [
    "自动审查（默认）",
    "授权后自动执行低风险操作。高风险或无法判定风险的操作会被直接拦截。截图须另选，仅限本次任务。",
  ],
  manual: ["无授权", "不沿用已记住的授权，每步操作都需手动确认。"],
};
function validMode(mode) {
  return typeof mode === "string" && Object.hasOwn(modes, mode);
}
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

function installPreferences(
  ctx,
  React,
  css,
  active,
  revoke,
  revokeApp,
  changeMode,
) {
  const h = React.createElement;
  const listeners = new Set();
  const initial = { ...defaults, direct: false, consent: "off" };
  let notice = "";
  for (const key of Object.keys(defaults)) {
    try {
      const saved = globalThis.localStorage.getItem(prefix + key);
      if (key === "mode") {
        if (validMode(saved)) initial.mode = saved;
        else if (saved !== null) {
          initial.mode = "text";
          notice = "默认入口无效，请重新选择。当前使用文字问答。";
        }
        continue;
      }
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
      } else if (value !== null) {
        initial[key] = false;
        if (key === "background") initial.mode = "text";
        notice = "部分偏好值无效，已关闭对应选项。请重新设置。";
      }
    } catch {
      // The host may remember a grant even if the renderer cannot read a later opt-out.
      initial.mode = "text";
      initial.background = false;
      notice = "无法读取本机偏好。已切换到文字问答并关闭跨应用收音。";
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
    if (
      !Object.hasOwn(defaults, key) ||
      (key === "mode" ? !validMode(value) : typeof value !== "boolean")
    )
      throw Error("无效的本机偏好。");
    if (key === "duplex" && !state.readOut) return;
    const changes = { [key]: value };
    if (key === "readOut" && !value && state.duplex) changes.duplex = false;
    try {
      for (const [name, next] of Object.entries(changes))
        globalThis.localStorage.setItem(prefix + name, String(next));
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
    // The desktop host alone grants access. Never restore this status from localStorage.
    setConsent(consent) {
      if (!["off", "cloud", "local"].includes(consent))
        throw Error("无效的语音授权状态。");
      if (consent !== state.consent) publish({ ...state, consent });
    },
    setControlMode(controlMode) {
      if (
        typeof controlMode !== "string" ||
        !Object.hasOwn(controlModes, controlMode)
      )
        controlMode = null;
      if (controlMode !== state.controlMode) publish({ ...state, controlMode });
    },
    setApps(apps) {
      if (
        !Array.isArray(apps) ||
        apps.length > 64 ||
        !apps.every(
          (a) =>
            typeof a?.id === "string" &&
            /^[a-f0-9]{64}$/.test(a.id) &&
            typeof a.app === "string" &&
            a.app.length <= 132,
        )
      )
        apps = null;
      if (JSON.stringify(state.apps) !== JSON.stringify(apps))
        publish({ ...state, apps });
    },
    resetQuick() {
      bound = null;
      if (!state.direct) return;
      const next = { ...state, direct: false };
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
    const [revoking, setRevoking] = React.useState(false);
    const shown = target();
    const matches = sameTarget(shown, bound);
    const blocked = prefs.mode === "unified" && !prefs.background;
    async function chooseControlMode(event, mode) {
      if (
        !event.isTrusted ||
        !state.controlMode ||
        state.changingControlMode ||
        state.controlMode === mode
      )
        return;
      publish({ ...state, changingControlMode: true });
      warn("");
      try {
        store.setControlMode(await changeMode(mode));
        if (state.controlMode && state.controlMode !== mode)
          warn("后台未确认所选权限，请核对当前模式。");
      } catch {
        store.setControlMode(null);
      } finally {
        publish({ ...state, changingControlMode: false });
      }
    }
    async function removeApp(id) {
      if (revoking) return;
      setRevoking(true);
      warn("");
      try {
        store.setApps(await revokeApp(id));
      } catch {
        warn("未能确认撤销应用授权，请检查后台连接后重试。");
      } finally {
        setRevoking(false);
      }
    }
    async function forget() {
      if (revoking || state.consent === "off") return;
      setRevoking(true);
      warn("");
      try {
        await revoke();
        store.setConsent("off");
      } catch {
        warn("未能确认撤销语音授权。请检查后台服务后重试。");
      } finally {
        setRevoking(false);
      }
    }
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
    function directChoice(enabled) {
      const now = target();
      if (enabled && !sameTarget(shown, now)) {
        store.resetQuick();
        return warn("语音设置已改变，请重新打开 DSH-Sky 后再启用。");
      }
      const next = { ...state, direct: enabled };
      if (enabled) next.directId = now.runtimeId;
      else delete next.directId;
      bound = enabled ? now : null;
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
              : directChoice(e.target.checked),
        }),
      );
    const authorized = prefs.consent !== "off";
    const service = prefs.consent === "cloud" ? "云端转写" : "本地转写";
    return h(
      "div",
      { className: "dsh-sky-preferences" },
      h("style", null, css),
      h(
        "div",
        { className: "dsh-sky-pref-links" },
        h("h2", null, "DSH-Sky"),
        button("语音输入", true),
        button("电脑操作", false),
      ),
      notice && h("p", { role: "alert" }, notice),
      warning && h("p", { role: "alert" }, warning),
      h(
        "section",
        { "aria-label": "唤起与授权" },
        h(
          "label",
          { className: "dsh-sky-pref-row" },
          h(
            "span",
            null,
            h("strong", null, "默认入口"),
            h("small", null, "Ctrl + Alt + J 唤起或停止"),
          ),
          h(
            "select",
            {
              name: "mode",
              "aria-label": "默认入口",
              value: prefs.mode,
              onChange: (e) => save("mode", e.target.value),
            },
            Object.entries(modes).map(([id, [label]]) =>
              h("option", { key: id, value: id }, label),
            ),
          ),
        ),
        h(
          "p",
          {
            role: blocked ? "alert" : "status",
            className: "dsh-sky-pref-hint",
          },
          blocked
            ? "连续语音操控需要开启「跨应用继续听」。也可以改用文字问答。"
            : modes[prefs.mode][1],
        ),
        h(
          "div",
          { className: "dsh-sky-pref-row" },
          h(
            "span",
            { role: "status" },
            h(
              "strong",
              null,
              authorized ? "连续收音已授权 · " + service : "连续收音未授权",
            ),
            h(
              "small",
              null,
              authorized
                ? "撤销会结束当前任务，下次唤起时再询问。"
                : "首次进入连续语音操控时确认。启动 Harness 不会开麦。",
            ),
          ),
          h(
            "button",
            {
              type: "button",
              "aria-label": "撤销语音授权",
              disabled: !authorized || revoking,
              onClick: forget,
            },
            revoking ? "正在撤销…" : "撤销语音授权",
          ),
        ),
        row(
          "background",
          "跨应用继续听",
          "允许切到其他应用时收音。关闭会停止连续语音操控。",
        ),
      ),
      h(
        "p",
        null,
        "更换转写服务或语言后需重新确认。云端转写会上传录音，转写和模型调用可能计费。",
      ),
      h(
        "section",
        { "aria-label": "语音与画面" },
        row(
          "readOut",
          "朗读回复",
          "用本机中文语音朗读回答。连续语音操控时可直接插话。",
        ),
        row(
          "duplex",
          "双工打断",
          (prefs.readOut ? "" : "请先开启朗读。") +
            "连续问答和边看边聊时，朗读中也能开口打断。建议戴耳机。",
          !prefs.readOut,
        ),
        row(
          "direct",
          "单次语音输入后直接处理",
          shown
            ? (shown.cloud ? "云端转写" : "本地转写") +
                "后跳过检查。重启或切换服务时重置。"
            : "先唤起浮窗确认转写服务。仅本次运行有效。",
          !shown,
        ),
        row(
          "motion",
          "标记画面变化",
          "共享时框出变化区域。关闭后仍会标出模型提示的位置。",
        ),
      ),
      h(
        "section",
        { "aria-label": "电脑操作权限", role: "radiogroup" },
        h("h3", null, "电脑操作权限"),
        h(
          "p",
          null,
          "切换模式会停止当前任务，清除原模式的专属授权。首次使用应用或扩大授权范围时，需在原生浮窗确认。语音和窗口共享需单独授权。",
        ),
        prefs.controlMode === null
          ? h("p", { role: "alert" }, "未能确认电脑操作权限，请检查后台连接。")
          : !prefs.controlMode &&
              h("p", { role: "status" }, "正在读取电脑操作权限…"),
        Object.entries(controlModes).map(([mode, [title, description]]) =>
          h(
            "label",
            { className: "dsh-sky-pref-row", key: mode },
            h(
              "span",
              null,
              h("strong", null, title),
              h("small", null, description),
            ),
            h("input", {
              type: "radio",
              name: "controlMode",
              value: mode,
              checked: prefs.controlMode === mode,
              disabled: !prefs.controlMode || !!prefs.changingControlMode,
              onChange: (event) => chooseControlMode(event, mode),
            }),
          ),
        ),
      ),
      h(
        "section",
        { "aria-label": "应用授权" },
        h("h3", null, "已记住的应用"),
        h(
          "p",
          null,
          "授权按应用的可执行文件区分，适用于该程序的所有窗口，包括不同的浏览器配置。旧授权不会自动升级为全部权限。撤销会结束当前会话，下次使用时重新询问。",
        ),
        prefs.apps === null
          ? h(
              "p",
              { role: "alert" },
              "无法读取应用授权，请检查 Harness 配置目录。",
            )
          : !prefs.apps?.length
            ? h(
                "small",
                null,
                prefs.apps ? "还没有记住的应用。" : "正在读取应用授权…",
              )
            : prefs.apps.map(({ app, id }) => {
                const duplicate = prefs.apps.some(
                  (a) =>
                    a.id !== id && a.app.toLowerCase() === app.toLowerCase(),
                );
                const label = duplicate ? app + " · " + id.slice(0, 8) : app;
                return h(
                  "div",
                  { className: "dsh-sky-pref-row", key: id },
                  h("span", null, label),
                  h(
                    "button",
                    {
                      type: "button",
                      "aria-label": "撤销 " + label + " 的授权",
                      disabled: revoking,
                      onClick: () => removeApp(id),
                    },
                    "撤销",
                  ),
                );
              }),
      ),
      h(
        "details",
        null,
        h("summary", null, "语音指令和操作权限"),
        h(
          "p",
          null,
          "连续收音最多 10 分钟或 120 个语段，也可能录入旁人的声音。说「暂停」会保留收音，说「停止」结束会话。插话可打断朗读并暂停后续操作。",
        ),
        h(
          "p",
          null,
          "说「共享窗口」后，在 4 秒内切到目标窗口并确认。每次最多共享 2 分钟或提问 8 轮，只有提问时才向模型发送画面。说「结束共享」即可停止共享。",
        ),
        h("h3", null, "电脑操作"),
        h(
          "p",
          null,
          "说出或输入「自主操控，把浏览器里的项目名填进记事本」。每条任务都会重新核对窗口，按所选权限模式执行。",
        ),
        h(
          "p",
          null,
          "自动定位已打开的窗口。若目标不明确，请在 4 秒内切到目标窗口。授权前核对应用、标题和任务。",
        ),
        h(
          "p",
          null,
          "模型可收到任务文字、应用名、步骤和控件名。「仅控件」不发送图片。「控件＋画面」可将窗口截图发给 DeepSeek，画面可能含隐私并被缓存。",
        ),
        h(
          "p",
          null,
          "执行中移动鼠标、使用键盘或切换窗口会停止任务，已发出的操作无法撤销。普通问答不写入聊天，关闭浮窗会清除上下文。",
        ),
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
