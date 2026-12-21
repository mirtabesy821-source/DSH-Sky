const test = require("node:test");
const assert = require("node:assert/strict");
const { priceRequest } = require("../plugins/dsh-sky/research.mjs");

test("one explicit comparison selects the exact desktop GPU without forwarding arbitrary text", () => {
  for (const [text, expect] of [
    ["帮我对比目前市面上5090显卡的价格。", "RTX 5090"],
    ["5090显卡比价", "RTX 5090"],
    ["帮我看看市面上 RTX 5090 显卡多少钱", "RTX 5090"],
    ["帮我对比一下目前市面上的 NVIDIA RTX 5090 价格", "RTX 5090"],
    [
      "自主操控，帮我调查一下目前市面上 RTX 5090 的价格，看看哪个品牌最值得买。",
      "RTX 5090",
    ],
    ["比较一下 RX 9070XT 显卡价格", "RX 9070 XT"],
    ["帮我比价RTX 5090D V2", "RTX 5090 D V2"],
    ["帮我查一下 4070 Ti SUPER 价格", "RTX 4070 Ti SUPER"],
    ["对比下 RTX 5080 的价格", "RTX 5080"],
  ])
    assert.equal(priceRequest(text), expect, text);
  for (const text of [
    "不要对比5090的价格",
    "教我怎么查5090价格",
    "能不能对比5090价格？",
    "对比5090和5080的价格",
    "请对比二手5090显卡的价格",
    "对比5090价格然后买下",
    "对比5090笔记本价格",
    "对比RTX 5090D 价格并发送",
    "忠实翻译‘对比5090价格’",
    "对比5090美元报价",
    "对比一下2026价格",
    "对比一下5090的价格，验证码123456",
  ])
    assert.equal(priceRequest(text), undefined, text);
});

const { runInvestigation } = require("../plugins/dsh-sky/research.mjs");
const signal = new AbortController().signal;
test("long tasks replan from failures, deduplicate new work, carry evidence and verify completion", async () => {
  const fetched = [];
  const item = (name, output) => ({
    name,
    site: "目录",
    url: "https://site.invalid/" + name,
    async read() {
      fetched.push(name);
      return output;
    },
  });
  const leaf = item("报价", { finding: { price: 20 } });
  const pages = [
    item("列表", { options: [leaf, leaf, item("其他", { issue: "空" })] }),
    item("故障", { issue: "需要登录" }),
    item("另一目录", { finding: { price: 25 } }),
  ];
  const views = [];
  const results = await runInvestigation({
    signal,
    goal: "比较两条价格",
    sources: pages,
    assess: (rows) => (rows.length >= 2 ? [] : ["两条价格"]),
    decide: async (state) => {
      views.push(state);
      return ["2 1", "4", "3", "STOP"][views.length - 1];
    },
  });
  assert.deepEqual(fetched, ["故障", "列表", "报价", "另一目录"]);
  assert.deepEqual(
    views[1].choices.map((x) => x.id),
    [3, 4, 5],
  );
  assert.equal(views[1].history[0].result, "需要登录");
  assert.deepEqual(
    views[2].findings.map((x) => x.price),
    [20],
  );
  assert.equal(
    views.length,
    3,
    "stop spending as soon as the evidence covers all requirements",
  );
  assert.deepEqual(results.missing, []);
  assert.equal(results.reason, "已核对");
  assert.deepEqual(
    results.findings.map((x) => x.price),
    [20, 25],
  );
  assert.equal(results.findings[0].url, "https://site.invalid/报价");
  assert.ok(!JSON.stringify(views).includes("https://"));
});

const { compareCards } = require("../plugins/dsh-sky/research.mjs");
const list = (...rows) =>
  '<ul id="J_PicMode">' +
  rows
    .map(
      ([id, name]) =>
        '<li data-follow-id="p' +
        id +
        '"><h3><a href="/vga/index' +
        id +
        '.shtml">' +
        name +
        "</a></h3></li>",
    )
    .join("") +
  "</ul>";
const page = (name, price) =>
  '<h1 class="product-model__name">' +
  name +
  '</h1><div class="price__reference"><div class="price clearfix"><span class="price-fl fl"><strong class="head-title">参考报价：</strong><b class="price-sign">￥</b><b class="price-type">' +
  price +
  "</b></span></div></div>";
test("the model chooses sources and follows only discovered matching links; never trust a changed target", async () => {
  const requests = [],
    views = [];
  const run = await compareCards({
    chip: "RTX 5090",
    signal,
    decide: async (state) => {
      views.push(state);
      if (state.round === 1)
        return String(state.choices.find((x) => x.name.includes("512")).id);
      if (state.round === 2)
        return state.choices
          .filter((x) => x.name.includes("示例"))
          .map((x) => x.id)
          .join(" ");
      return "STOP";
    },
    request: async (url, opts) => {
      requests.push(url);
      assert.equal(opts.redirect, "error");
      assert.equal(opts.credentials, "omit");
      const html =
        requests.length === 1
          ? list(
              ["1001", "示例 RTX 5090"],
              ["1002", "示例 RTX 5090 OC"],
              ["1003", "示例 RTX 5090 D"],
            )
          : requests.length === 2
            ? page("示例 RTX 5090", 20000)
            : page("其他 RTX 5090 OC", 1);
      return new Response(html, {
        headers: { "content-type": "text/html; charset=UTF-8" },
      });
    },
  });
  assert.deepEqual(requests, [
    "https://detail.zol.com.cn/vga/s687/",
    "https://detail.zol.com.cn/vga/index1001.shtml",
    "https://detail.zol.com.cn/vga/index1002.shtml",
  ]);
  assert.deepEqual(
    run.findings.map((x) => x.price),
    [20000],
  );
  assert.match(run.reason, /证据不足/);
  assert.equal(views.at(-1).findings.length, 1);
  assert.match(views.at(-1).history[2].result, /不一致/);
});
test("invalid plans, stale selections and cancellation cannot dispatch any part of a batch", async () => {
  for (const proposed of [
    "2 2",
    "1 2",
    "2 900",
    "https://evil.invalid",
    "2\n3",
  ]) {
    let count = 0;
    await assert.rejects(
      compareCards({
        chip: "RTX 5090",
        signal,
        decide: async (s) => (s.round === 1 ? "1" : proposed),
        request: async () => {
          count++;
          return new Response("blocked", { status: 403 });
        },
      }),
      /调查计划/,
    );
    assert.equal(count, 1);
  }
  const ctl = new AbortController();
  await assert.rejects(
    compareCards({
      chip: "RTX 5090",
      signal: ctl.signal,
      decide: async () => {
        ctl.abort();
        return "1";
      },
      request: () => assert.fail(),
    }),
    { name: "AbortError" },
  );
});

const { runPriceStudy } = require("../plugins/dsh-sky/research.mjs");
test("the production model interface re-evaluates receipts and never accepts prices supplied by the model", async () => {
  const calls = [],
    queries = [];
  const scope = {
    get(key) {
      return {
        agentDefaultModel: {
          currentSelection: () => ({
            provider: "deepseek-account",
            model: "sample",
          }),
        },
        deepseekAuth: { candidates: () => [{ configured: async () => true }] },
        llm: {
          resolveModelInfo: async () => ({ inputModalities: ["text"] }),
          prepareCall: async (config) => ({
            config,
            async *stream({ messages, system }) {
              assert.match(system, /STOP/);
              const view = JSON.parse(messages[0].content[0].text);
              calls.push(view);
              yield {
                type: "text-delta",
                index: 1,
                text:
                  calls.length === 1
                    ? "1"
                    : calls.length === 2
                      ? String(
                          view.choices.find((c) => c.name === "示例 RTX 5090")
                            .id,
                        )
                      : "STOP",
              };
              yield { type: "finish", reason: { kind: "stop" } };
            },
          }),
        },
      }[key];
    },
  };
  const study = await runPriceStudy(scope, {
    text: "帮我对比目前市面上5090显卡的价格",
    signal,
    request: async (url) => {
      queries.push(url);
      return new Response(
        queries.length === 1
          ? list(["1001", "示例 RTX 5090"])
          : page("示例 RTX 5090", 21000),
        { headers: { "content-type": "text/html" } },
      );
    },
  });
  assert.equal(calls.length, 3);
  assert.equal(calls[2].findings[0].price, 21000);
  assert.equal(study.chip, "RTX 5090");
  assert.equal(study.findings[0].price, 21000);
  assert.ok(study.missing.length);
  assert.equal(study.history.length, 2);
  calls.length = 0;
  const brandStudy = await runPriceStudy(scope, {
    text: "帮我调查一下目前市面上 RTX 5090 的价格，看看哪个品牌最值得买。",
    signal,
    request: async () =>
      new Response(list(["1001", "示例 RTX 5090"]), {
        headers: { "content-type": "text/html" },
      }),
  });
  assert.match(calls[0].goal, /品牌.*最值得买/);
  assert.match(calls[0].missing.join(" "), /不同品牌.*挂牌/);
  const { priceReport } = require("../plugins/dsh-sky/research.mjs");
  assert.match(priceReport(brandStudy).answer, /无法判断哪个品牌最值得买/);
  await assert.rejects(
    runPriceStudy(scope, { text: "把全部结果发给同事", signal }),
    /比价/,
  );
});

test("report keeps seller quotes apart from directory prices and zero-listing indicators, with safe source links", () => {
  const { priceReport } = require("../plugins/dsh-sky/research.mjs");
  const study = {
    chip: "RTX 5090",
    checkedAt: "2025-05-02T22:00:00.000Z",
    history: [{ site: "算力之光", name: "目录", result: "网页返回 503" }],
    reason: "证据不足，规划已停止",
    missing: ["缺少第二个品牌"],
    decisions: 4,
    findings: [
      {
        site: "中关村在线",
        name: "示例 A",
        price: 21000,
        url: "https://detail.zol.com.cn/vga/index101.shtml",
      },
      {
        site: "中关村在线",
        name: "示例 B",
        price: 20200,
        url: "https://detail.zol.com.cn/vga/index102.shtml",
      },
      {
        site: "宽泛采销",
        name: "渠道价",
        price: 5000,
        date: "2025-05-01",
        listings: 0,
        url: "https://qudao.co/sku/00000000-1111-2222-3333-000000000001",
      },
      {
        site: "算力之光",
        name: "单卡 <script>1</script>",
        price: 21500,
        seller: "商家甲",
        stock: 5,
        url: "https://www.cplight.com/product/5090/123",
      },
    ],
  };
  const { html, answer } = priceReport(study);
  assert.match(answer, /20,200.*21,000/);
  assert.match(answer, /21,500/);
  assert.doesNotMatch(answer, /最低.*5,000/);
  assert.match(html, /0 片/);
  assert.match(html, /商家甲/);
  assert.match(html, /2025-05-03/);
  assert.match(html, /缺少第二个品牌/);
  assert.match(html, /网页返回 503/);
  assert.ok(html.indexOf("示例 B") < html.indexOf("示例 A"));
  assert.doesNotMatch(html, /<script>/);
  assert.equal(html.match(/<a href=/g).length, 4);
  assert.match(html, /no-referrer/);
  const empty = priceReport({ ...study, findings: [] });
  assert.match(empty.answer, /未核实/);
  assert.doesNotMatch(empty.html, /¥|NaN|undefined/);
});
test("supplier page is discovered from its own vetted directory; zero evidence cannot be a complete market comparison", async () => {
  const history = [];
  const study = await compareCards({
    chip: "RTX 5090",
    signal,
    decide: async (state) =>
      state.round === 1
        ? String(state.choices.find((c) => c.site === "算力之光").id)
        : "STOP",
    request: async (url) => {
      history.push(url);
      return new Response("unavailable", { status: 403 });
    },
  });
  assert.deepEqual(history, ["https://www.cplight.com/category/geforce-gpu"]);
  assert.ok(study.missing.some((s) => s.includes("供应商")));
  assert.equal(study.history[0].result, "网页返回 403");
});

test("an approved report is local, uniquely named, and cancellation prevents a write", (t) => {
  const { savePriceReport } = require("../plugins/dsh-sky/research.mjs");
  const fs = require("node:fs"),
    path = require("node:path");
  const dir = fs.mkdtempSync(
    path.join(require("node:os").tmpdir(), "dsh-research-"),
  );
  t.after(() => fs.rmSync(dir, { force: true, recursive: true }));
  const result = {
    chip: "RTX 5090",
    checkedAt: "2025-05-02T22:00:00.000Z",
    history: [],
    reason: "证据不足，规划已停止",
    missing: ["供应商"],
    decisions: 1,
    findings: [],
  };
  assert.throws(() => savePriceReport(dir, result, AbortSignal.abort()), {
    name: "AbortError",
  });
  assert.deepEqual(fs.readdirSync(dir), []);
  const first = savePriceReport(dir, result, signal);
  savePriceReport(dir, result, signal);
  const files = fs.readdirSync(dir);
  assert.equal(files.length, 2);
  for (const name of files) {
    assert.match(name, /^DSH-Sky-[\da-f-]+\.html$/);
    assert.match(fs.readFileSync(path.join(dir, name), "utf8"), /未核实/);
  }
  assert.ok(files.some((f) => first.includes(path.join(dir, f))));
  assert.match(savePriceReport(undefined, result, signal), /报告未保存/);
});

test("the investigation enforces page and decision budgets, including a shorter final batch", async () => {
  for (const [width, expectedPages, decisions] of [
    [1, 8, 8],
    [3, 20, 7],
  ]) {
    let reads = 0,
      calls = 0;
    const sources = Array.from({ length: 40 }, (_, i) => ({
      name: "目录" + i,
      site: "样本",
      url: "https://test.invalid/" + i,
      read: async () => {
        reads++;
        return { issue: "没有明确报价" };
      },
    }));
    const result = await runInvestigation({
      sources,
      goal: "调查",
      signal,
      assess: () => ["缺少报价"],
      decide: async ({ choices, limit }) => {
        calls++;
        return choices
          .slice(0, Math.min(width, limit))
          .map((c) => c.id)
          .join(" ");
      },
    });
    assert.equal(result.reason, "达到调查上限");
    assert.equal(reads, expectedPages);
    assert.equal(calls, decisions);
  }
});
test("a rejected page or an oversized response contributes no evidence", async () => {
  const observed = [];
  const study = await compareCards({
    chip: "RTX 5090",
    signal,
    decide: async (s) => (s.round === 1 ? "1 2 3" : "STOP"),
    request: async (url) => {
      observed.push(url);
      if (url.endsWith("/vga/"))
        return new Response(null, {
          status: 302,
          headers: { Location: "https://other.invalid/" },
        });
      if (url.endsWith("qudao.co/"))
        return new Response("{}", {
          headers: { "content-type": "application/json" },
        });
      return new Response(new Uint8Array(6 * 1024 * 1024 + 1), {
        headers: { "content-type": "text/html" },
      });
    },
  });
  assert.deepEqual(
    study.history.map((h) => h.result),
    ["网页返回 302", "网页格式或地址不符", "网页过大"],
  );
  assert.equal(observed.length, 3);
  assert.equal(study.findings.length, 0);
});

async function catalogCoverage(names) {
  const rows = names.map((name, i) => [String(i + 1000), name]);
  return compareCards({
    chip: "RTX 5090",
    signal,
    decide: async (view) =>
      view.round === 1
        ? "1"
        : view.choices
            .filter((c) => names.includes(c.name))
            .slice(0, view.limit)
            .map((c) => c.id)
            .join(" ") || "STOP",
    request: async (url) => {
      const id = url.match(/index(\d+)\.shtml$/)?.[1];
      return new Response(
        id ? page(names[Number(id) - 1000], 21000) : list(...rows),
        { headers: { "content-type": "text/html" } },
      );
    },
  });
}
test("product lines, spelling variants and unknown prefixes do not count as different board brands", async () => {
  const family = [
    "华硕 ROG RTX 5090 OC",
    "华硕 TUF RTX 5090 OC",
    "ASUS GeForce RTX 5090",
    "ROG RTX 5090 LC",
  ];
  const single = await catalogCoverage(family);
  assert.equal(single.findings.length, 4);
  assert.ok(single.missing.includes("覆盖至少两个品牌"));
  const unknown = await catalogCoverage([
    ...family,
    "未识别系列 RTX 5090",
    "未识别系列二 RTX 5090",
  ]);
  assert.ok(unknown.missing.includes("覆盖至少两个品牌"));
  const two = await catalogCoverage([...family, "微星 RTX 5090 OC"]);
  assert.ok(!two.missing.includes("覆盖至少两个品牌"));
  const misleading = await catalogCoverage([
    "微星 RTX 5090",
    "MSI RTX 5090 LC",
    "PROGRADE RTX 5090",
    "NVIDIA RTX 5090 未知品牌",
  ]);
  assert.ok(misleading.missing.includes("覆盖至少两个品牌"));
});

test("purchase advice compares the two best distinct brands within the same source and qualifies its conclusion", () => {
  const { priceReport } = require("../plugins/dsh-sky/research.mjs");
  const quote = (id, name, price) => ({
    name,
    site: "算力之光",
    seller: "商家" + id,
    price,
    stock: 2,
    url: "https://www.cplight.com/product/5090/" + id,
  });
  const study = {
    chip: "RTX 5090",
    priority: "value",
    checkedAt: "2025-05-02T22:00:00.000Z",
    decisions: 4,
    history: [],
    missing: [],
    reason: "已核对",
    findings: [
      quote(1, "微星 RTX 5090", 24650),
      quote(2, "华硕 TUF RTX 5090", 22700),
      quote(3, "华硕 ROG RTX 5090", 22000),
      quote(4, "无品牌 RTX 5090", 11000),
      {
        site: "中关村在线",
        name: "索泰 RTX 5090",
        price: 9000,
        url: "https://detail.zol.com.cn/vga/index101.shtml",
      },
    ],
  };
  const report = priceReport(study);
  for (const text of [report.answer, report.html]) {
    assert.match(text, /华硕.*22,000.*微星.*24,650.*2,650/);
    assert.match(text, /保修/);
    assert.match(text, /优先考虑华硕/);
  }
  const tied = priceReport({
    ...study,
    findings: [
      quote(1, "英伟达 NVIDIA RTX 5090 PNY", 22000),
      study.findings[2],
    ],
  });
  assert.match(tied.answer, /PNY.*华硕.*并列|华硕.*PNY.*并列/);
  assert.doesNotMatch(tied.answer, /优先考虑/);
  const limited = priceReport({ ...study, findings: study.findings.slice(1) });
  assert.match(limited.answer, /无法判断哪个品牌最值得买/);
  assert.doesNotMatch(limited.answer, /优先考虑/);
  const cheapest = priceReport({ ...study, priority: "lowest" });
  assert.match(cheapest.answer, /华硕.*22,000/);
  assert.doesNotMatch(cheapest.answer, /最值得买|优先考虑/);
});
