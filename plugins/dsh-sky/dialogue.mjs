import { opensGitHub, parseLaunch } from "./actions.mjs";
import { clickIndex } from "./engine.mjs";

const lead = /^(?:(?:请|麻烦|帮我|给我|先|再)\s*)+/u;
const correction =
  /^(?:(?:等一下|不对|等一等|不是这个|先停一下)[，,。\s]*)?(?:换成|改为|改成|换为|改一下[，,]|重新改为)\s*/u;
const addition =
  /^(?:接着|然后|追加(?:指令)?|再帮我|顺便|接下来|完成后|做完后|再来|再(?=向|往|点|搜|输|翻|滚|切|选))[，,：:\s]*/u;
const command =
  /^(?:(?:在|用)[^，。？！,!?]{1,48}?(?:里面|里|中|内|上)?\s*)?(?:(?:向|往)?[上下左右]?(?:滚动|翻页|滑动)|点击|单击|双击|点开|按下|选择|选中|搜索|查找|填写|输入|键入|切换到|切到|切换至|回到|转到|翻到|下一页|上一页|返回|刷新|打开|复制|粘贴|关闭|新建|保存|发送|删除|整理到|(?:click|scroll|type|find|search|next|previous)\b)/iu;
const question =
  /[?？]|(?:吗|呢|么|如何|怎样|怎么|为什么|是不是|会不会|可不可以|是否|能不能|什么|哪里|在哪|有何|之后会|后会|之前|还是|请问|不要|别点|不用|不许|禁止)/u;
const clarify = {
  kind: "clarify",
  text: "请重新说出完整操作和目标，例如「在微信里搜索李四」。",
};
// Only the current transcript and a bounded, user-spoken search prefix can
// create a task. Model text, screen contents and answers never enter this parser.
export function voiceIntent(raw, previous = "") {
  if (
    typeof raw !== "string" ||
    !raw.trim() ||
    raw.length > 500 ||
    !raw.isWellFormed() ||
    /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(raw)
  )
    throw Error("语音指令无效，请说一句不超过 500 个字符的指令。");
  let text = raw
    .trim()
    .replace(/[。.！!]+$/u, "")
    .trim();
  if (!text) throw Error("没有听清语音指令。");
  const simple = text.replace(/\s/g, "").replace(/^请/, "");
  if (
    /^(?:停止|停|退出|结束|停止收音|结束收音|关闭麦克风|退出操控|停止操控|结束操控|结束会话|结束对话|停止录音|停止语音操控|结束语音操控|退出语音操控)$/u.test(
      simple,
    )
  )
    return { kind: "stop" };
  if (/^(?:停止|结束|取消|关闭)(?:窗口|屏幕)?共享$/u.test(simple))
    return { kind: "unshare" };
  if (
    /^(?:先别点|等一下|等一等|停一下|暂停|暂停一下|暂停操作|暂停任务|先停一下)$/u.test(
      simple,
    )
  )
    return { kind: "pause" };
  if (/^(?:继续|继续操作|继续执行|恢复|恢复操作)$/u.test(simple))
    return { kind: "resume" };
  if (/^(?:取消|算了|取消操作|停止任务|取消任务|不要了|停下)$/u.test(simple))
    return { kind: "cancel" };
  // A recognizer may put the correction into the same segment. In that
  // case never send both the abandoned and replacement search to the model.
  const revised =
    /^((?:在[\p{L}\p{N}._ -]{1,32}?(?:里|中|内)?\s*)?(?:搜索|查找))[^，,。；;]{1,80}[，,。]\s*(?:不对|等一下)?[，,。\s]*(?:改成|换成|改为)\s*([\p{L}\p{N}._ -]{1,64})$/u.exec(
      text.replace(lead, ""),
    );
  if (revised) {
    if (/然后|并且|发送|删除|确认|支付|转账|点击|输入|打开/u.test(revised[2]))
      return clarify;
    return { kind: "control", text: revised[1] + revised[2], append: false };
  }
  text = text.replace(/^(?:请|麻烦)\s*/u, "");
  const append = addition.test(text);
  text = text
    .replace(addition, "")
    .replace(/^(?:等一下|等一等|不对|先停一下)[，,。\s]+/u, "")
    .replace(lead, "");
  const replace = correction.test(text);
  if (replace) text = text.replace(correction, "").replace(lead, "");
  if (!text) return clarify;
  if (clickIndex(text) !== null) return { kind: "mark", text };
  if (parseLaunch(text)) return { kind: "launch", text, append };
  if (
    /^(?:开始|开启|打开)?(?:共享|分享)(?:当前|这个)?(?:窗口|屏幕)|^(?:看一下|看看|看下|查看|分析|解释|描述|识别)(?:当前|这个|一下|我的|这张)?(?:屏幕|画面|窗口|页面|界面|图表)|^(?:标出|标记|框出|圈出|帮我看下)|^(?:屏幕上|画面中|窗口里|这个页面)/u.test(
      text,
    )
  )
    return { kind: "view", text };
  const explicit = /^(?:电脑操作|执行操作|操作电脑)[，,：:\s]*/u;
  const force = explicit.test(text);
  if (
    (!force && question.test(text)) ||
    /^(?:别|不要|不许|禁止|停止|取消)/u.test(text)
  )
    return { kind: "ask", text: raw.trim() };
  if (force) text = text.replace(explicit, "");
  if (force && opensGitHub(text)) return { kind: "launch", text, append };
  if (!text) return clarify;
  if (!force && !command.test(text)) {
    if (!replace) return { kind: "ask", text: raw.trim() };
    // A bare correction can replace search data, never a send/delete operand.
    const search =
      /^((?:在[\p{L}\p{N}._ -]{1,32}?(?:里|中|内)?\s*)?(?:搜索|查找))[^，。；,;]{1,80}$/u.exec(
        previous,
      );
    if (
      !search ||
      !/^[\p{L}\p{N}._ -]{1,64}$/u.test(text) ||
      /然后|并且|发送|删除|确认|支付|转账|点击|输入|打开/u.test(text)
    )
      return clarify;
    text = search[1] + text;
  }
  return {
    kind: "control",
    text,
    append: append && !replace,
    ...(force ? { general: true } : {}),
  };
}

const stale = Object.freeze({ superseded: true });
const invalid = () => Error("语音轮次已失效，请重新开始。");

// Recover only from known task-level failures. Never use an exception's
// own text as a caption, or convert cancellation into a successful answer.
function taskFailure(plan, error) {
  if (!(error instanceof Error) || error.name !== "Error") return;
  if (plan.kind === "control") {
    switch (error.code) {
      case "DSH_SKY_WINDOW_UNAVAILABLE":
        return "未能读取目标窗口";
      case "DSH_SKY_TARGET_AMBIGUOUS":
        return "找到多个同名控件，请说明位置";
      case "DSH_SKY_TARGET_MISSING":
        return "没有找到指定控件，请换个名称";
    }
  }
  if (error.code !== undefined) return;
  if (plan.kind === "launch") {
    const app = parseLaunch(plan.text);
    if (
      app?.id === "github" &&
      error.message === "请切换到一个可共享的普通应用窗口后重试。"
    )
      return "请将已授权的 Chrome 或 Edge 切到前台";
    if (
      app &&
      error.message ===
        "Windows 未能打开" + app.label + "，请检查应用安装状态。"
    )
      return "未能打开应用，请检查安装状态";
    return;
  }
  if (plan.kind !== "control") return;
  switch (error.message) {
    case "搜索框已有内容，未覆盖。":
      return "搜索框已有内容，未覆盖";
    case "无法确定目标应用，已停止。":
    case "请明确说明要切换到的应用。":
    case "所选窗口与指定目标不符。":
      return "找不到指定应用，请说出应用和窗口";
    case "窗口标题无法完整显示，请更换窗口。":
    case "窗口尺寸不支持，请调整后重试。":
    case "后台按钮被遮挡，已停止。":
      return "请调整目标窗口或切到前台";
    case "此窗口没有可安全使用的辅助功能控件。":
    case "没有可用控件，请换用支持画面的模型并选择「控件＋画面」。":
      return "窗口没有可用控件";
    case "窗口没有可用控件或控件过多，请缩小操作范围。":
    case "窗口控件信息过长，请缩小操作范围。":
    case "窗口控件过多，已停止。":
      return "请缩小窗口中的操作范围";
    case "目标控件缺失或重名，已停止跨应用操作。":
    case "未找到指定的导航目标，未点击。":
    case "未找到唯一匹配的普通 Office 选项卡，已停止。":
    case "模型未确定当前导航控件，有序任务未完成。":
    case "无法唯一确认指定的普通导航控件，已停止。":
      return "找不到唯一目标，请说出更具体的位置";
  }
}

// A speech edge closes the dispatch gate before recognition. An explicit
// append releases that very same operation. Replacement aborts it and waits
// for its cleanup before preparing the new window. Never replay a receipt.
export function createDialogue({
  signal,
  perform,
  cancelApproval,
  shared = () => false,
}) {
  let turn = 0,
    received = false,
    ended = false,
    held,
    pending,
    previous = "",
    batch;
  let tail = Promise.resolve(),
    depth = 0;
  function release() {
    const saved = held;
    held = undefined;
    saved?.resolve();
  }
  function retire() {
    batch?.abort();
    batch = undefined;
    cancelApproval();
    release();
  }
  function stop() {
    ended = true;
    pending = undefined;
    previous = "";
    retire();
  }
  signal.addEventListener("abort", stop, { once: true });
  function edge(id) {
    signal.throwIfAborted();
    if (ended || !Number.isSafeInteger(id) || id !== turn + 1 || id > 120)
      throw invalid();
    turn = id;
    received = false;
    pending = undefined;
    held ??= Promise.withResolvers();
    if (cancelApproval() || (batch && !batch.controllable)) {
      batch?.abort();
      batch = undefined;
    }
    return !!batch?.controllable;
  }
  function execute(id, plan, extra) {
    if (!plan.append || !batch?.controllable) retire();
    if (depth >= 6) throw Error("待处理的语音指令过多，已停止。");
    const group = (batch ??= new AbortController());
    group.controllable = plan.kind === "control";
    const local = AbortSignal.any([signal, group.signal]);
    async function beforeAction(child = local) {
      while (held) {
        local.throwIfAborted();
        child.throwIfAborted();
        const wait = held.promise;
        await new Promise((resolve, reject) => {
          const abort = () => reject(child.reason || local.reason);
          child.addEventListener("abort", abort, { once: true });
          wait.then(() => {
            child.removeEventListener("abort", abort);
            resolve();
          });
        });
      }
      local.throwIfAborted();
      child.throwIfAborted();
    }
    depth++;
    release();
    const work = tail
      .then(async () => {
        await beforeAction();
        const answer = await perform(plan, {
          signal: local,
          beforeAction,
          extra,
          isHeld: () => !!held,
          active: () => !local.aborted && !held && id === turn,
        });
        local.throwIfAborted();
        if (typeof answer !== "string" || !answer.trim())
          throw Error("操作未返回有效结果。");
        return id === turn ? { answer } : stale;
      })
      .catch((error) => {
        if (!local.aborted) {
          // Cancel this batch before any queued action can acquire the gate.
          // A newer speech edge owns its own pause and must not be released.
          group.abort();
          const reason = taskFailure(plan, error);
          if (!reason) throw error;
          if (batch === group) batch = undefined;
          if (id !== turn && received) previous = "";
          group.failure =
            reason +
            (id === turn
              ? "。本次任务已停止，仍在听。"
              : "。后续操作已取消，仍在听。");
        }
        // Queued turns share one cancellation. Only the newest may speak.
        return !ended && !signal.aborted && id === turn && group.failure
          ? { answer: group.failure }
          : stale;
      })
      .finally(() => {
        depth--;
        if (batch === group && depth === 0) batch = undefined;
      });
    tail = work.then(
      () => undefined,
      () => undefined,
    );
    return work;
  }
  async function submit(id, text) {
    if (ended || id !== turn || received || !held) throw invalid();
    received = true;
    const plan = voiceIntent(text, previous);
    if (plan.kind === "stop") {
      stop();
      return { answer: "已结束语音操控。", ended: true };
    }
    if (plan.kind === "pause") {
      if (!batch?.controllable) {
        release();
        return { answer: "当前没有可暂停的动作。" };
      }
      return { answer: "已暂停。" };
    }
    if (plan.kind === "resume") {
      const running = !!batch?.controllable;
      release();
      return {
        answer: running ? "已继续。" : "没有待继续的操作，请说出新指令。",
      };
    }
    if (plan.kind === "cancel" || plan.kind === "clarify") {
      retire();
      previous = "";
      return { answer: plan.text || "已取消当前操作，仍在听。" };
    }
    if (plan.kind === "control") previous = plan.text;
    else if (plan.kind !== "unshare") previous = "";
    if (
      plan.kind === "unshare" ||
      (shared() && ["control", "launch"].includes(plan.kind))
    ) {
      retire();
      pending = { id, plan, method: "voiceRelease" };
      return { release: true };
    }
    if (plan.kind === "mark" && !shared()) {
      retire();
      return { answer: "请先说「共享窗口」，再让我标出目标。" };
    }
    if (
      plan.kind === "view" ||
      (shared() && ["ask", "mark"].includes(plan.kind))
    ) {
      retire();
      await tail;
      if (id !== turn || ended) return stale;
      pending = { id, plan, method: "voiceView" };
      return { view: true };
    }
    return execute(id, plan);
  }
  async function complete(method, id, extra) {
    if (id < turn) return stale;
    if (
      ended ||
      !pending ||
      id !== turn ||
      pending.id !== id ||
      method !== pending.method
    )
      throw invalid();
    const { plan } = pending;
    pending = undefined;
    if (method === "voiceRelease") {
      if (shared()) throw invalid();
      if (plan.kind === "unshare")
        return { answer: "已结束窗口共享，仍在听。" };
    } else if (!shared()) throw invalid();
    return execute(id, plan, extra);
  }
  return {
    edge,
    submit,
    complete,
    expectView: () => pending?.method === "voiceView",
  };
}
