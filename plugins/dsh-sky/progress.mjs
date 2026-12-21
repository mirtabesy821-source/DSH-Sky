import { createHmac, randomBytes } from "node:crypto";

const actions = new Set(["click", "point", "type", "scroll", "switch"]);
function count(tally, action) {
  tally[action] = (tally[action] ?? 0) + 1;
}

// Recognize only unambiguous, literal, single-window lists. Never interpret
// a substring of quoted input or conditional prose as a requested click.
function orderedLabels(goal, tag) {
  const text = goal.trim().replace(/。$/, "");
  const list = /^(?:依次|按顺序)\s*(?:点击|单击)(.+)$/u.exec(text);
  const parts = list
    ? list[1].split("、").map((label) => "点击" + label)
    : text.split(/[，,;；]/);
  if (parts.length < 2 || parts.length > 16) return [];
  const labels = new Set();
  for (const part of parts) {
    const match =
      /^(?:先|然后|再)?(?:点击|单击)\s*(?:「([^「」]{1,64})」|“([^“”]{1,64})”|([\p{L}\p{N}][\p{L}\p{N} ._-]{0,63}))$/u.exec(
        part.trim(),
      );
    if (!match) return [];
    labels.add(tag(match[1] ?? match[2] ?? match[3]));
  }
  return labels.size === parts.length ? [...labels] : [];
}

// Only locally acknowledged actions enter this summary. It never supplies
// permissions, executable steps or evidence for the result verifier.
export function createProgress(goal) {
  const key = randomBytes(32);
  const tag = (value) => createHmac("sha256", key).update(value).digest("hex");
  let history = track(tag, orderedLabels(goal, tag));
  function active() {
    if (!history) throw Error("Task progress has already been cleared");
    return history;
  }
  return {
    record: (receipt) => active().record(receipt),
    observe: (view) => active().observe(view),
    snapshot: () => history?.snapshot(),
    clear() {
      history = undefined;
      key.fill(0);
    },
  };
}

function track(tag, labels) {
  function appKey(app) {
    if (typeof app !== "string" || !app.trim() || app.length > 128)
      throw TypeError("Invalid application in task progress");
    return tag(app.toLowerCase());
  }
  const receiptSteps = [];
  let origin;
  const apps = new Map();
  const receipts = {};
  const otherApps = {};
  const stages = [];
  const views = [];
  let total = 0;
  let currentApp;
  let currentKey;
  let lastAction;
  let changes = 0;
  let unchanged = 0;
  let lastChangeAt;
  let observedAt;
  let revisitedAfter;
  return {
    record({ app, action, label }) {
      if (!actions.has(action)) throw TypeError("Invalid action receipt");
      const id = appKey(app);
      origin ??= id;
      if (!apps.has(id) && apps.size < 6) apps.set(id, { id: apps.size + 1 });
      const entry = apps.get(id);
      currentKey = id;
      currentApp = entry?.id ?? 0;
      lastAction = action;
      revisitedAfter = undefined;
      total++;
      if (
        action === "click" &&
        id === origin &&
        receiptSteps.length < labels.length &&
        typeof label === "string" &&
        tag(label) === labels[receiptSteps.length]
      )
        receiptSteps.push(total);
      count(receipts, action);
      count(entry ?? otherApps, action);
    },
    observe({ app, changed, view }) {
      if (changed !== undefined && typeof changed !== "boolean")
        throw TypeError("Invalid task observation");
      const id = appKey(app);
      if (typeof view === "string" && view) {
        const fingerprint = tag(id + view);
        if (views.at(-1)?.fingerprint !== fingerprint) {
          const prior = views.findLast((v) => v.fingerprint === fingerprint);
          revisitedAfter =
            prior && prior.step < total ? total - prior.step : undefined;
          if (views.length === 8) views.shift();
          views.push({ fingerprint, step: total });
        } else views.at(-1).step = total;
      }
      // Loading can resolve during a read-only wait. Count at most one
      // transition per receipt, never treating an app switch as a change.
      if (!total || changed === undefined || lastAction === "switch") return;
      if (currentKey !== id) return;
      if (changed === true && lastChangeAt !== total) {
        changes++;
        unchanged = 0;
        lastChangeAt = total;
        if (stages.length < 4)
          stages.push({ step: total, app: currentApp, action: lastAction });
      } else if (changed === false && observedAt !== total) unchanged++;
      observedAt = total;
    },
    snapshot() {
      if (!total) return;
      return {
        total,
        receipts: { ...receipts },
        byApp: Array.from(apps.values(), (entry) => ({ ...entry })),
        currentApp,
        ...(Object.keys(otherApps).length && { otherApps: { ...otherApps } }),
        changes,
        unchanged,
        ...(revisitedAfter && { revisitedAfter }),
        ...(labels.length && {
          orderedClicks: {
            count: labels.length,
            receiptSteps: [...receiptSteps],
          },
        }),
        ...(changes && {
          lastChangeAt,
          stages: stages.map((stage) => ({ ...stage })),
        }),
      };
    },
  };
}
