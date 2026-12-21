import { createHash } from "node:crypto";

// Bind only an explicit, single-control goal to a provider-reported flag.
// Missing flags and multi-step requests stay with the ordinary planner.
export function stateRequest(text) {
  const match =
    /^(?:请|帮我)?(?:在当前窗口[，,\s]*)?(开启|启用|关闭|禁用|勾选|取消勾选|展开|收起|选中)\s*(?:「([^「」]{1,64})」|“([^“”]{1,64})”|([\p{L}\p{N}][\p{L}\p{N} _-]{0,63}))。?$/u.exec(
      text,
    );
  if (!match) return;
  const verb = match[1];
  return {
    name: match[2] ?? match[3] ?? match[4],
    flag:
      verb === "选中"
        ? "selected"
        : /展开|收起/.test(verb)
          ? "expanded"
          : "checked",
    value: !/关闭|禁用|取消勾选|收起/.test(verb),
  };
}

export function reportedState(screen, goal, binding) {
  if (!goal) return;
  const hits = screen.nodes.filter((n) => n.name === goal.name);
  if (hits.length !== 1) return;
  const [{ id, role }] = hits;
  if (binding && (id !== binding.id || role !== binding.role)) return;
  const flag = screen.states?.find((s) => s.id === id)?.[goal.flag];
  if (typeof flag === "boolean")
    return { id, role, matched: flag === goal.value };
}

// A stale refusal, completion claim or unreadable response ends this task.
// This test can only discard a reply. Rust still validates each fresh plan.
export function replaceable(reply) {
  if (typeof reply !== "string" || reply.length > 4096) return false;
  let obj;
  try {
    obj = JSON.parse(reply);
  } catch {
    return false;
  }
  if (!obj || obj.status !== undefined) return false;
  const fields = Object.keys(obj).length;
  if (obj.action === "point")
    return (
      fields === 4 &&
      [obj.x, obj.y].every((n) => Number.isInteger(n) && n >= 0 && n < 1000) &&
      typeof obj.label === "string" &&
      !!obj.label.trim()
    );
  if (!Number.isSafeInteger(obj.node) || obj.node < 0) return false;
  return (
    (obj.action === "click" && fields === 2) ||
    (obj.action === "scroll" &&
      fields === 3 &&
      [-3, -1, 1, 3].includes(obj.lines)) ||
    (obj.action === "type" &&
      fields === 3 &&
      typeof obj.text === "string" &&
      !!obj.text.trim())
  );
}

export function planningNodes(screen) {
  if (!screen.states?.length) return screen.nodes;
  const states = new Map(screen.states.map(({ id, ...flags }) => [id, flags]));
  return screen.nodes.map((node) => ({ ...node, ...states.get(node.id) }));
}

// Unlike the model's change indicator, this binding includes the private
// node ids. Never execute an index against a replaced or reordered tree.
export function observationKey(screen) {
  if (
    typeof screen.layoutKey !== "string" ||
    !/^[a-f0-9]{64}$/.test(screen.layoutKey)
  )
    throw Error("无法核对窗口布局，持续观察已停止。");
  const { nodes, states, bounds, frame } = screen;
  return createHash("sha256")
    .update(
      JSON.stringify([
        nodes,
        states,
        screen.layoutKey,
        bounds?.x,
        bounds?.y,
        bounds?.width,
        bounds?.height,
        frame?.width,
        frame?.height,
      ]),
    )
    .update(frame?.data ?? "")
    .digest("hex");
}

// Poll only during an explicitly monitored planning/verification call.
// The MCP adapter and the Rust guard each own a single request pipe. Keep
// sample reads and the model's pre-submit access checks strictly serialized.
export async function monitoredDecision({ run, read, check, signal, key }) {
  const failed = Promise.withResolvers();
  let tail = Promise.resolve(),
    timer,
    stopped = false,
    stale = false;
  function serial(fn) {
    tail = tail.then(async () => {
      signal.throwIfAborted();
      return fn();
    });
    return tail;
  }
  function schedule() {
    if (stopped || signal.aborted || stale) return;
    timer = setTimeout(() => {
      serial(async () => {
        if (!stopped) stale = observationKey(await read()) !== key;
      }).then(schedule, failed.reject);
    }, 350);
  }
  const stop = () => {
    stopped = true;
    clearTimeout(timer);
  };
  signal.addEventListener("abort", stop, { once: true });
  schedule();
  let reply,
    staleSubmission = false;
  async function beforeSubmit() {
    await serial(check);
    // A visual request has separate attachment and submission gates.
    // The view can change between them. Neither gate may use a stale view.
    if (stale || stopped) {
      staleSubmission = true;
      throw Error("窗口变化，已取消提交。");
    }
  }
  try {
    reply = await Promise.race([run(beforeSubmit), failed.promise]);
  } catch (error) {
    if (!staleSubmission) throw error;
  } finally {
    stop();
    signal.removeEventListener("abort", stop);
    await tail;
  }
  signal.throwIfAborted();
  if (staleSubmission) return { latestKey: key };
  const latest = await read();
  const latestKey = observationKey(latest);
  if (!stale && latestKey === key) return { reply };
  return { latestKey, reply };
}
