import {
  firstTaskWindow,
  formTransfer,
  isPageScroll,
  isResultClick,
  opensGitHub,
  parseLaunch,
  windowSelector,
} from "./actions.mjs";
import { clickIndex } from "./engine.mjs";

const lead = /^(?:(?:请|麻烦|你?(?:帮我|帮忙|替我|给我)|先|再)\s*)+/u;
const correction =
  /^(?:(?:等一下|不对|等一等|不是这个|先停一下)[，,。\s]*)?(?:换成|改为|改成|换为|改一下[，,]|重新改为)\s*/u;
const addition =
  /^(?:接着|然后|追加(?:指令)?|再帮我|顺便|接下来|完成后|做完后|再来|再(?=向|往|点|搜|输|翻|滚|切|选|把|将|从|去|找))[，,：:\s]*/u;
const command =
  /^(?:(?:在|用)[^，。？！,!?]{1,48}?(?:里面|里|中|内|上)?\s*)?(?:(?:向|往)?[上下左右]?(?:滚动|翻页|滑动)|点击|单击|双击|点开|按下|选择|选中|搜索|查找|填写|输入|键入|切换到|切到|切换至|回到|转到|翻到|下一页|上一页|返回|刷新|打开|复制|粘贴|关闭|新建|保存|发送|删除|整理到|(?:click|scroll|type|find|search|next|previous)\b)/iu;
const explicit = /^(?:电脑操作|执行操作|操作电脑)[，,：:\s]*/u;
const autonomous = /^自主(?:操控|操作)(?:模式)?([，,。.:：；;！!\s]*)/u;
const polite = /^(?:(?:(?:请|麻烦)你?|你?(?:帮我|帮忙|替我|给我))\s*)+/u;
const question =
  /[?？]|吗|呢|么|如何|怎样|有没有|是不是|会不会|可不可以|行不行|好不好|要不要|可否|是否|能不能|能否|哪里|在哪|有何|后会|之前|还是|请问|如果|假如|假设/u;
const refusal =
  /^(?:不|别|停止|取消|暂停)|(?:先|暂时|现在|这次)(?:不|别)|勿|不要|不用|不许|不能|不可|不想|不准|不需要|禁止|(?:不|别)(?:再|去|把|点|按|打开|操作|执行|动|输入|填|发|删)/u;
const discussion =
  /^(?:["'“‘「『]|解释|分析|描述|示范|教我|告诉我|演示)|(?:他|她|别人|有人|上面)说|(?:解释|分析)一下|的(?:方法|含义|教程|步骤|意思)/u;
const report =
  /^(?:引用|转述|示例)|(?:页面|网页|屏幕|窗口|上面|按钮)(?:上|里|中)?(?:写着|说|提示)|(?:搜索|输入|查找)[框栏][里中内上]?(?:有|显示|是)|(?:用户|对方|同事)说|(?:找到|点击|打开|关闭|输入|删除)[了过]|没(?:有)?反应|失败了|出错了|^找到.+了$/u;
const quoted = /「[^」]*」|『[^』]*』|“[^”]*”|‘[^’]*’|"[^"]*"|'[^']*'/gu;
const delegation = /^(?:请|麻烦|你?(?:帮我|替我|给我|帮忙))/u;
const interfaceReference =
  /网页|网站|页面|界面|窗口|这页|屏幕|浏览器|菜单|工具栏|侧栏|图标|按钮|标签页|选项卡|对话框|列表|输入框|搜索框/u;
const readOnlyRequest =
  /看一下|看下|看看|总结|摘要|归纳|复述|举例|介绍|讲|说明|翻译|朗读|解读|评价|建议|比较|解释|教我|告诉我|分析|描述|聊天|笑话/u;
const observeFirst = /^(?:看|查看|读取|识别)/u;
const clarify = {
  kind: "clarify",
  text: "请重新说出完整操作和目标，例如「在微信里搜索李四」。",
};

// Recognize the request to act, not a sequence of button names. Leave the
// object, destination and any visual description together for the planner.
function desktopGoal(text) {
  const monitored = /^持续观察[，,：:\s]+(.+)$/u.exec(text);
  if (monitored) {
    const goal = monitored[1];
    if (goal.startsWith("持续观察") || readOnlyRequest.test(goal)) return false;
    return (
      command.test(goal.replace(/^在当前窗口[，,：:\s]*/u, "")) ||
      desktopGoal(goal)
    );
  }
  if (
    /^(?:(?:在)?当前窗口[，,：:\s]*)?(?:右键|双击|按下|长按|拖动|(?:把|将).+拖(?:动到|到|至))/u.test(
      text,
    )
  )
    return true;
  if (isResultClick(text)) return true;
  if (/^(?:点一下|点选|按一下|往[上下]翻|向[上下]翻).+/u.test(text))
    return true;
  if (
    /^(?:把|将|从).+?(?:填[入进到]|写[入进到]|粘贴到|复制到|整理到).+/u.test(
      text,
    )
  )
    return true;
  if (/^(?:把|将).+/u.test(text))
    return /填写|输入|粘贴|复制|选中|打开|关掉|关闭|切到|切换到|滚动|翻到|[上下]翻|[拉滚]到[顶底]部|点一下|点开|按一下/u.test(
      text,
    );
  const find =
    /^([去到在从用][^，,。；;]{1,48}?)?(?:找到|找出|找一下|定位到|搜一下)(.+)$/u.exec(
      text,
    );
  if (!find) return false;
  // "找到" alone is also ordinary speech. Require a UI target, an action,
  // or an explicit app scope recognized by the local name parser.
  if (
    /点击|点一下|打开|选中|切换|按钮|图标|链接|菜单|选项卡|输入框|搜索框/u.test(
      find[2],
    )
  )
    return true;
  return (
    !!find[1] &&
    (!!firstTaskWindow(text) || windowSelector(text).kind !== "manual")
  );
}

function validRequest(raw) {
  return (
    typeof raw === "string" &&
    raw.trim() &&
    raw.length <= 500 &&
    raw.isWellFormed() &&
    !/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(raw)
  );
}

// Single-shot and typed tasks have no previous turn. An absent prefix
// leaves ordinary control unchanged. A rejected prefix must stop the task.
export function autonomousGoal(raw) {
  if (!validRequest(raw)) return null;
  const text = raw.trim().replace(polite, "");
  if (!autonomous.test(text)) return undefined;
  const plan = voiceIntent(text);
  if (plan.kind !== "control") return null;
  return text.replace(autonomous, "");
}

// Only the current transcript and a bounded, user-spoken search prefix can
// create a task. Model text, screen contents and answers never enter this parser.
export function voiceIntent(raw, previous = "") {
  if (!validRequest(raw))
    throw Error("语音指令无效，请说一句不超过 500 个字符的指令。");
  let text = raw
    .trim()
    .replace(/[。.！!]+$/u, "")
    .trim();
  if (!text) throw Error("没有听清语音指令。");
  const simple = text
    .replace(/\s/g, "")
    .replace(polite, "")
    .replace(explicit, "")
    .replace(autonomous, "")
    .replace(polite, "");
  if (
    /^(?:停止|停|退出|结束|停止收音|结束收音|关闭麦克风|退出操控|停止操控|结束操控|结束会话|结束对话|停止录音|(?:停止|结束|退出)(?:语音操控|自主(?:操控|操作)(?:模式)?))$/u.test(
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
  text = text.replace(/^(?:请|麻烦)你?\s*/u, "");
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
  const pageScroll = isPageScroll(text);
  if (
    !pageScroll &&
    !isResultClick(text) &&
    /^(?:开始|开启|打开)?(?:共享|分享)(?:当前|这个)?(?:窗口|屏幕)|^(?:看一下|看看|看下|查看|分析|解释|描述|识别)(?:当前|这个|一下|我的|这张)?(?:屏幕|画面|窗口|页面|界面|图表)|^(?:标出|标记|框出|圈出|帮我看下)|^(?:屏幕上|画面中|窗口里|这个页面)/u.test(
      text,
    )
  )
    return { kind: "view", text };
  const prefix = autonomous.exec(text);
  const force = !!prefix || explicit.test(text);
  if (prefix) text = text.slice(prefix[0].length);
  else if (force) text = text.replace(explicit, "");
  const request = force ? text.replace(polite, "") : text;
  if (!request || (force && autonomous.test(request))) return clarify;
  // A prefix selects a planner. It does not override a refusal or turn
  // quoted speech, a hypothetical or a request for help into an action.
  const instruction = request.replace(quoted, "…");
  // Speech recognition can omit the comma. In that case require a direct
  // action in the remaining words before selecting autonomous control.
  if (prefix) {
    const task = instruction.replace(lead, "");
    // A request to look is read-only unless the same utterance also
    // specifies an action. Quoted words have already been masked.
    if (observeFirst.test(task)) {
      const next =
        /^[^，,。；;…]+?(?:[，,。；;]\s*(?:然后|接着|再)?|然后|接着|再|(?=把|将))\s*(.+)$/u.exec(
          task,
        )?.[1];
      if (
        !next ||
        (!command.test(next) &&
          !desktopGoal(next) &&
          !/^(?:填|写)[入进到].+/u.test(next))
      )
        return { kind: "ask", text: raw.trim() };
    } else if (
      (!prefix[1] ||
        instruction !== request ||
        readOnlyRequest.test(instruction)) &&
      !isPageScroll(task) &&
      !command.test(task) &&
      !desktopGoal(task)
    )
      return { kind: "ask", text: raw.trim() };
  }
  if (
    question.test(text) ||
    // Only an exact form request uses “分别填” in the affirmative.
    refusal.test(
      formTransfer(request) ? request.replace("分别填", "填") : request,
    ) ||
    discussion.test(request) ||
    report.test(instruction)
  )
    return { kind: "ask", text: raw.trim() };
  if (force && opensGitHub(text)) return { kind: "launch", text, append };
  // A recognizer may put the correction into the same segment. In that
  // case never send both the abandoned and replacement search to the model.
  const revised =
    /^((?:在[\p{L}\p{N}._ -]{1,32}?(?:里|中|内)?\s*)?(?:搜索|查找))[^，,。；;]{1,80}[，,。]\s*(?:不对|等一下)?[，,。\s]*(?:改成|换成|改为)\s*([\p{L}\p{N}._ -]{1,64})$/u.exec(
      text,
    );
  const general = force || (!pageScroll && desktopGoal(instruction));
  if (revised) {
    if (/然后|并且|发送|删除|确认|支付|转账|点击|输入|打开/u.test(revised[2]))
      return clarify;
    text = revised[1] + revised[2];
  } else if (!general && !pageScroll && !command.test(instruction)) {
    if (!replace) {
      const request = raw.trim();
      if (
        delegation.test(request) &&
        interfaceReference.test(instruction) &&
        instruction === text &&
        !readOnlyRequest.test(text)
      )
        return { kind: "ask", text: request, checkControl: true };
      return { kind: "ask", text: request };
    }
    // A bare correction can replace search data, never a send/delete operand.
    // Autonomous control applies only to the utterance that requested it.
    const search =
      /^((?:在[\p{L}\p{N}._ -]{1,32}?(?:里|中|内)?\s*)?(?:搜索|查找))[^，。；,;]{1,80}$/u.exec(
        previous.replace(/^自主操控，/u, ""),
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
    text: prefix ? "自主操控，" + text : text,
    append: append && !replace,
    ...(general ? { general: true } : {}),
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
      case "DSH_SKY_TASK_BLOCKED":
        return "当前步骤无法继续，请说明下一步";
      case "DSH_SKY_TASK_UNVERIFIED":
        return "无法确认结果，请先核对窗口";
      case "DSH_SKY_SOURCE_UNVERIFIED":
        return "来源内容无法核实，未填写，请具体说明要复制哪一项";
      case "DSH_SKY_REPEATED_ACTION":
        return "已停止重复操作，请检查当前进度";
      case "DSH_SKY_PAGE_LOADING":
        return "网页仍在加载，请稍后再试";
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
  reviewIntent,
  isResearch,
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
    let reportTurn = id;
    const work = tail
      .then(async () => {
        await beforeAction();
        // An unresolved request supersedes old work like a question. A new
        // speech edge retires it until this turn has its own physical approval.
        if (plan.checkControl && !extra && !shared()) {
          const decision = await reviewIntent(plan.text, local);
          local.throwIfAborted();
          if (decision === "decline") return { answer: "未操作电脑，仍在听。" };
          if (decision === "control") {
            if (shared() || held || turn !== id) throw invalid();
            plan = { kind: "control", text: plan.text, general: true };
            group.controllable = true;
          } else if (decision !== "ask") throw invalid();
        }
        const answer = await perform(plan, {
          signal: local,
          beforeAction,
          extra,
          isHeld: () => !!held,
          active: () => !local.aborted && !held && reportTurn === turn,
        });
        local.throwIfAborted();
        if (typeof answer !== "string" || !answer.trim())
          throw Error("操作未返回有效结果。");
        return reportTurn === turn ? { answer } : stale;
      })
      .catch((error) => {
        if (!local.aborted) {
          // Cancel this batch before any queued action can acquire the gate.
          // A newer speech edge owns its own pause and must not be released.
          group.abort();
          const reason = taskFailure(plan, error);
          if (!reason) throw error;
          if (batch === group) batch = undefined;
          if (reportTurn !== turn && received) previous = "";
          group.failure =
            reason +
            (reportTurn === turn
              ? "。本次任务已停止，仍在听。"
              : "。后续操作已取消，仍在听。");
        }
        // Queued turns share one cancellation. Only the newest may speak.
        return !ended && !signal.aborted && reportTurn === turn && group.failure
          ? { answer: group.failure }
          : stale;
      })
      .finally(() => {
        depth--;
        if (batch === group && depth === 0) batch = undefined;
      });
    // A resumed study can finish much later than its original utterance.
    // Hand the existing promise to the new turn without restarting any work.
    group.resumeReport = plan.research
      ? () => {
          reportTurn = turn;
          return work;
        }
      : undefined;
    tail = work.then(
      () => undefined,
      () => undefined,
    );
    return work;
  }
  async function submit(id, text) {
    if (ended || id !== turn || received || !held) throw invalid();
    received = true;
    // Match the entire utterance before corrections or continuation prefixes
    // are stripped. A study shares the pause gate but no desktop privileges.
    const plan =
      validRequest(text) && isResearch?.(text)
        ? { kind: "control", research: true, text }
        : voiceIntent(text, previous);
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
      if (batch?.resumeReport) return batch.resumeReport();
      return {
        answer: running ? "已继续。" : "没有待继续的操作，请说出新指令。",
      };
    }
    if (plan.kind === "cancel" || plan.kind === "clarify") {
      retire();
      previous = "";
      return { answer: plan.text || "已取消当前操作，仍在听。" };
    }
    if (plan.kind === "control" && !plan.research) previous = plan.text;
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
