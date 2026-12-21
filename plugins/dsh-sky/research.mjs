import { randomUUID } from "node:crypto";
import { isAbsolute, join, parse } from "node:path";
import { lstatSync, writeFileSync } from "node:fs";
import { catalogList, catalogPrice } from "./catalog.mjs";
import { channelList, channelPrice } from "./channel.mjs";
import { supplierList, supplierPrice } from "./supplier.mjs";
import { infer, resolveModel } from "./inference.mjs";

// Only a direct, single-product request may enter online research. Nothing
// from a window, conversation history or model response selects this mode.
export function priceRequest(text) {
  return priceTask(text)?.chip;
}

function priceTask(text) {
  if (
    typeof text !== "string" ||
    text.length > 160 ||
    /[\p{Cc}\p{Cf}]/u.test(text)
  )
    return;
  const compact = text
    .normalize("NFKC")
    .replace(/ /g, "")
    .toUpperCase()
    .replace(/^(?:自主操控,?)?(?:请)?(?:帮我|给我|替我|麻烦你)?/u, "")
    .replace(/[。.!]$/u, "");
  const verb =
    /^(对比|比较|比价|调查|查查|查询|查|搜集|调研|看看)(?:一下|下)?/u.exec(
      compact,
    );
  if (!verb && !compact.endsWith("比价")) return;
  const question =
    /,?(?:看看|看下)?(?:哪[个款]品牌|哪[个款家])(最值得买|最便宜|性价比最高|更划算)$/u.exec(
      compact,
    );
  const subject = compact
    .slice(0, question?.index ?? compact.length)
    .slice(verb?.[0].length ?? 0)
    .replace(
      /^(?:目前|当前|现在|今天|最新)?(?:国内|中国大陆)?(?:市面上|市场上|市场)?(?:的)?/u,
      "",
    );
  const request =
    /^((?:(?:NVIDIA|英伟达)?(?:RTX)?[2345]0[56789]0(?:DV2|D|TISUPER|TI|SUPER)?)|(?:AMD)?RX[679]\d{3}(?:XTX|XT|GRE)?)(?:的)?(?:显卡|独显|单卡)?(?:的)?(?:目前|当前|最新|市场)?(价格|报价|售价|行情|价位|比价|多少钱)?$/u.exec(
      subject,
    );
  if (!request || (!request[2] && verb?.[1] !== "比价")) return;
  const [, series, number, variant] = /^(RTX|RX)?(\d{4})(.*)$/.exec(
    request[1].replace(/^(?:NVIDIA|英伟达|AMD)/u, ""),
  );
  const suffix =
    { DV2: "D V2", TI: "Ti", TISUPER: "Ti SUPER" }[variant] ?? variant;
  const chip = [series || "RTX", number, suffix].filter(Boolean).join(" ");
  const priority = !question
    ? "prices"
    : question[1] === "最便宜"
      ? "lowest"
      : "value";
  return { chip, priority };
}

// A capability is a reviewed, read-only operation with a fixed URL. Only
// the numeric handle and its display label cross the model boundary.
const rounds = 8,
  pages = 20;
export async function runInvestigation({
  signal,
  goal,
  sources,
  assess,
  decide,
  beforeAction,
  onRound,
}) {
  const deadline = AbortSignal.timeout(105000);
  const active = AbortSignal.any([signal, deadline]);
  async function gate() {
    active.throwIfAborted();
    await beforeAction?.(active);
    active.throwIfAborted();
  }
  const seen = new Set(),
    open = new Map(),
    history = [],
    findings = [];
  function offer(actions) {
    for (const source of actions) {
      if (seen.has(source.url) || seen.size >= 100) continue;
      seen.add(source.url);
      open.set(seen.size, source);
    }
  }
  offer(sources);
  const result = (reason) => ({
    reason,
    history,
    findings,
    missing: assess(findings, history),
  });
  try {
    for (
      let round = 1;
      round <= rounds && history.length < pages && open.size;
      round++
    ) {
      await gate();
      const missing = assess(findings, history);
      if (!missing.length) return result("已核对");
      const limit = Math.min(3, pages - history.length);
      const state = {
        goal,
        round,
        roundsLeft: rounds - round + 1,
        limit,
        missing,
        history: [...history],
        findings: findings.map(({ url, ...data }) => data),
        choices: [...open].map(([id, { name, site }]) => ({ id, site, name })),
      };
      onRound?.(state);
      const reply = await decide(state, active);
      await gate();
      if (reply === "STOP") return result("证据不足，规划已停止");
      if (
        typeof reply !== "string" ||
        !/^[1-9]\d{0,2}(?: [1-9]\d{0,2}){0,2}$/.test(reply)
      )
        throw Error("调查计划格式无效。");
      const ids = reply.split(" ").map(Number);
      if (
        ids.length > limit ||
        new Set(ids).size !== ids.length ||
        ids.some((id) => !open.has(id))
      )
        throw Error("调查计划包含重复或无效的选择。");
      const batch = ids.map((id) => open.get(id));
      const output = await Promise.all(
        batch.map((source) => source.read(active)),
      );
      await gate();
      for (const [i, id] of ids.entries()) {
        const { name, site, url } = batch[i];
        const { finding, options = [], issue } = output[i];
        open.delete(id);
        const count = open.size;
        offer(options);
        if (finding) findings.push({ ...finding, site, url });
        history.push({
          id,
          name,
          site,
          result:
            issue ??
            (finding ? "已核验" : "新增 " + (open.size - count) + " 项"),
        });
      }
    }
    return result(
      !assess(findings, history).length
        ? "已核对"
        : open.size
          ? "达到调查上限"
          : "候选已用尽",
    );
  } catch (e) {
    signal.throwIfAborted();
    if (deadline.aborted) return result("调查超时");
    throw e;
  }
}

const catalog = "中关村在线",
  channel = "宽泛采销",
  supplier = "算力之光";
const base = "https://detail.zol.com.cn/vga/",
  board = "https://qudao.co/";
const market = "https://www.cplight.com/";
// Keep the fixed host, paths and both parsers together for each source.
const sites = {
  [catalog]: {
    list: catalogList,
    price: catalogPrice,
    detail: (id) => base + "index" + id + ".shtml",
  },
  [channel]: {
    list: channelList,
    price: channelPrice,
    detail: (id) => board + "sku/" + id,
  },
  [supplier]: {
    list: supplierList,
    price: supplierPrice,
    detail: (id) => market + "product/" + id,
  },
};
const directories = [
  [catalog, "热门显卡目录", base],
  [channel, "渠道行情目录（含挂牌量）", board],
  [
    supplier,
    "供应商挂牌目录（GeForce，含标注库存）",
    market + "category/geforce-gpu",
  ],
  [catalog, "512 位显存总线显卡目录", base + "s687/"],
  [catalog, "万元以上显卡目录", base + "10000/"],
  [catalog, "高价显卡目录", base + "expensive.html"],
  [catalog, "华硕显卡目录", base + "asus/"],
  [catalog, "微星显卡目录", base + "msi/"],
  [catalog, "技嘉显卡目录", base + "gigabyte/"],
  [catalog, "蓝宝石显卡目录", base + "sapphire/"],
];

// Follow no redirects. Read only static HTML, with a cap on decompressed
// bytes even for chunked responses. Never import a browser cookie jar.
async function loadPage(request, url, parent) {
  const timeout = AbortSignal.timeout(11000);
  const signal = AbortSignal.any([timeout, parent]);
  try {
    const response = await request(url, {
      method: "GET",
      credentials: "omit",
      referrerPolicy: "no-referrer",
      redirect: "error",
      signal,
    });
    const type = response.headers.get("content-type") || "";
    if (
      !response.body ||
      response.status !== 200 ||
      response.redirected ||
      (response.url && response.url !== url) ||
      !/^text\/html(?:;|$)/i.test(type)
    ) {
      await response.body?.cancel();
      return {
        issue:
          response.status !== 200
            ? "网页返回 " + response.status
            : "网页格式或地址不符",
      };
    }
    const chunks = [];
    let bytes = 0;
    for await (const part of response.body) {
      signal.throwIfAborted();
      bytes += part.byteLength;
      if (bytes > 6 * 1024 * 1024) return { issue: "网页过大" };
      chunks.push(part);
    }
    const raw = Buffer.concat(chunks);
    const gbk = /charset\s*=\s*["']?gb(?:k|2312|18030)/i.test(
      type + " " + raw.subarray(0, 2048).toString("latin1"),
    );
    return { html: new TextDecoder(gbk ? "gb18030" : "utf-8").decode(raw) };
  } catch (e) {
    parent.throwIfAborted();
    if (timeout.aborted) return { issue: "读取超时" };
    if (e instanceof TypeError || e.name === "AbortError")
      return { issue: "网络读取失败" };
    throw e;
  }
}

function priceSources(chip, request) {
  function source(site, name, url, id) {
    const adapter = sites[site];
    return {
      name,
      site,
      url,
      async read(signal) {
        const response = await loadPage(request, url, signal);
        if (response.issue) return response;
        const { html } = response;
        if (id) {
          const row = adapter.price(html, chip, id);
          if (!row) return { issue: "未找到可核实的同款单价" };
          if (name !== row.name) return { issue: "目录和详情型号不一致" };
          return { finding: row };
        }
        const cards = adapter.list(html, chip);
        if (!cards.length) return { issue: "未识别到同款产品" };
        const options = cards.map(({ id, name }) =>
          source(site, name, adapter.detail(id), id),
        );
        return { options };
      },
    };
  }
  return directories
    .filter(([site]) => site !== supplier || chip.startsWith("RTX"))
    .map(([site, name, url]) => source(site, name, url));
}

// A board family is not an independent manufacturer. Conversely a GPU
// vendor in the title (e.g. NVIDIA ... PNY) need not be the board maker.
const boardNames = [
  ["华硕", /华硕|\b(?:ASUS(?:ROG|TUF)?|ROG|TUF)\b/],
  ["微星", /微星|\bMSI\b/],
  ["技嘉", /技嘉|\b(?:GIGABYTE|AORUS)\b/],
  ["索泰", /索泰|\bZOTAC\b/],
  ["七彩虹", /七彩虹|\b(?:COLORFUL|IGAME)\b/],
  ["影驰", /影驰|\bGALAX\b/],
  ["映众", /映众|\bINNO3D\b/],
  ["耕升", /耕升|\bGAINWARD\b/],
  ["PNY", /必恩威|\bPNY\b/],
  ["蓝宝石", /蓝宝石|\bSAPPHIRE\b/],
  ["迪兰", /迪兰|\bPOWERCOLOR\b/],
  ["讯景", /讯景|\bXFX\b/],
  ["华擎", /华擎|\bASROCK\b/],
];
function boardBrand({ name, site }) {
  const title = name
    .normalize("NFKC")
    .toUpperCase()
    .replace(/GEFORCE|RADEON|RTX|RX/g, " ");
  const brands = boardNames.filter(([, pattern]) => pattern.test(title));
  if (brands.length === 1) return brands[0][0];
  if (brands.length) return;
  if (/^(?:英伟达|NVIDIA)\s*\d{4}\s*(?:FE\b|FOUNDERS EDITION|公版)/.test(title))
    return "NVIDIA";
  if (site === catalog && /^(?:英伟达|NVIDIA)\s*\d{4}$/.test(title))
    return "NVIDIA";
  if (
    site === catalog &&
    /^(?:AMD|超威半导体)\s*\d{4}(?:\s*(?:XT|XTX|GRE))?$/.test(title)
  )
    return "AMD";
}
function brandOffers(rows) {
  const best = new Map();
  for (const row of rows) {
    const brand = boardBrand(row);
    if (!brand) continue;
    const previous = best.get(brand);
    if (!previous || row.price < previous.price)
      best.set(brand, { brand, price: row.price });
  }
  return [...best.values()].sort((a, b) => a.price - b.price);
}

function assessPrices(rows, chip, priority) {
  const missing = [];
  const products = rows.filter((r) => r.site === catalog);
  if (new Set(products.map((r) => r.name)).size < 4)
    missing.push("核对至少四款不同显卡的目录参考价");
  if (brandOffers(products).length < 2) missing.push("覆盖至少两个品牌");
  if (
    chip.startsWith("RTX") &&
    new Set(rows.filter((r) => r.site === supplier).map((r) => r.seller)).size <
      2
  )
    missing.push("优先调查算力之光的商品详情，核对两家不同供应商的单卡挂牌");
  if (!rows.some((r) => r.site === channel))
    missing.push("查宽泛采销的独立商品页，核实含税供货价和挂牌量");
  if (
    priority !== "prices" &&
    brandOffers(rows.filter((r) => r.site === supplier)).length < 2
  )
    missing.push(
      "至少两个不同品牌的商家挂牌价，优先查标题中明确写出品牌的商品",
    );
  return missing;
}

export function compareCards({
  chip,
  priority = "prices",
  request = fetch,
  ...options
}) {
  if (priceRequest("比价" + chip) !== chip) throw Error("请指定单一显卡型号。");
  const goal =
    "中国大陆 " +
    chip +
    " 桌面显卡单卡人民币比价。分开目录参考、商家挂牌与渠道行情，优先多品牌。" +
    (priority === "value"
      ? "比较品牌，判断哪个品牌最值得买，优先查可比较的不同品牌挂牌。"
      : priority === "lowest"
        ? "比较不同品牌的最低挂牌价。"
        : "");
  return runInvestigation({
    ...options,
    goal,
    sources: priceSources(chip, request),
    assess: (rows) => assessPrices(rows, chip, priority),
  });
}

// Consenting entry points pass one goal, never an existing conversation.
// Recheck the selected model after voice holds and before each I/O batch.
export async function runPriceStudy(
  scope,
  { text, signal, caption, beforeAction, request },
) {
  const task = priceTask(text);
  if (!task) throw Error("请指定一种显卡进行比价。");
  const { chip, priority } = task;
  signal.throwIfAborted();
  const model = await resolveModel(scope, signal, true);
  const provider = model.provider;
  if (!["deepseek-account", "deepseek-official"].includes(provider))
    throw Error("请先选择 DeepSeek 模型。");
  let decisions = 0;
  const guard = async (active) => {
    await beforeAction?.(active);
    active.throwIfAborted();
    const selected = scope.get("agentDefaultModel")?.currentSelection();
    if (selected?.model !== model.model || selected.provider !== provider)
      throw Error("默认模型已改变，调查已停止。");
  };
  const result = await compareCards({
    chip,
    priority,
    request,
    signal,
    beforeAction: guard,
    onRound({ round, findings, history }) {
      caption?.(
        chip +
          " 比价 · 第 " +
          round +
          " 轮 · 已查 " +
          history.length +
          " 页，核对 " +
          findings.length +
          " 条报价",
      );
    },
    async decide(state, active) {
      decisions++;
      return infer(scope, {
        text: JSON.stringify(state),
        model,
        signal: active,
        control: true,
        investigation: true,
        beforeSubmit: () => guard(active),
      });
    },
  });
  await guard(signal);
  return {
    ...result,
    chip,
    priority,
    decisions,
    checkedAt: new Date().toISOString(),
  };
}

const yuan = (value) => "¥" + value.toLocaleString("en-US");
const escape = (value) =>
  String(value)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
function range(rows) {
  return !rows.length
    ? "未核实"
    : yuan(rows[0].price) +
        (rows.at(-1).price === rows[0].price
          ? ""
          : " – " + yuan(rows.at(-1).price));
}

function purchaseAdvice(priority, quotes, refs) {
  if (priority === "prices") {
    return quotes.length
      ? "优先核对" +
          quotes[0].seller +
          "的" +
          yuan(quotes[0].price) +
          "挂牌，确认具体板型、新旧、现货、含税总价和保修后再比较。"
      : "没有核实到可供询价的商家，不能据此推荐购买。";
  }
  const offers = brandOffers(quotes);
  if (offers.length < 2) {
    const sample = offers[0];
    const catalogPrices = brandOffers(refs);
    const summary = sample
      ? "可识别品牌的商家挂牌仅有" +
        sample.brand +
        "，最低 " +
        yuan(sample.price) +
        "。"
      : "缺少标明品牌的商家挂牌。";
    const gap =
      priority === "value"
        ? "无法判断哪个品牌最值得买。"
        : "无法比较不同品牌的最低挂牌价。";
    const context =
      catalogPrices.length >= 2
        ? "目录参考价可用于初筛，" +
          catalogPrices
            .slice(0, 3)
            .map((o) => o.brand + " " + yuan(o.price))
            .join("、") +
          "。"
        : "";
    return summary + gap + context + "请补查同规格的含税现货价和保修条件。";
  }
  const [first, next] = offers;
  const tied = offers.filter((o) => o.price === first.price);
  if (tied.length > 1)
    return (
      tied.map((o) => o.brand).join("、") +
      "在有品牌的样本中并列最低挂牌价 " +
      yuan(first.price) +
      "。建议核对含税总价、成色和保修，不按价格强行排名。"
    );
  const comparison =
    "已识别品牌中，" +
    first.brand +
    " 的最低挂牌价 " +
    yuan(first.price) +
    "，比第二低的 " +
    next.brand +
    " " +
    yuan(next.price) +
    " 低 " +
    yuan(next.price - first.price) +
    "。";
  return (
    comparison +
    (priority === "value"
      ? "若板型、成色、散热和保修相当，且含税总价仍较低，可优先考虑" +
        first.brand +
        "。条件不明时无法断定哪个品牌最值得买。"
      : "请向商家核对含税总价、成色和保修。")
  );
}

// Model text never enters the report. Currency, order and the number of
// independent suppliers are computed from the dated task receipts.
export function priceReport({
  chip,
  priority = "prices",
  checkedAt,
  decisions,
  history,
  findings,
  reason,
  missing,
}) {
  const sorted = (site) =>
    findings.filter((r) => r.site === site).sort((a, b) => a.price - b.price);
  const quotes = sorted(supplier),
    refs = sorted(catalog),
    indicators = sorted(channel);
  const sellers = new Set(quotes.map((r) => r.seller)).size;
  const date = new Date(Date.parse(checkedAt) + 8 * 3600000)
    .toISOString()
    .slice(0, 16)
    .replace("T", " ");
  const counts =
    decisions +
    " 轮决策 · " +
    history.length +
    " 页 · " +
    findings.length +
    " 条记录";
  const status = missing.length ? "部分结果 · " + reason : "已核对公开样本";
  const marketRange = sellers + " 家供应商挂牌 " + range(quotes);
  const refRange = refs.length + " 款目录参考 " + range(refs);
  const advice = purchaseAdvice(priority, quotes, refs);
  const warning = "各类价格分开计算。未核实全新现货或最终成交价。";
  const answer = [
    chip + " · " + date + " 北京时间",
    status,
    counts,
    marketRange,
    refRange,
    advice,
    warning,
  ].join("\n");
  function table(site, title, rows, note) {
    if (!rows.length) return "";
    const rendered = rows
      .map((row) => {
        const detail =
          site === supplier
            ? row.seller +
              " · 页面库存 " +
              row.stock +
              " 张 · " +
              (row.date ?? "未标报价日期")
            : site === channel
              ? row.date + " · 挂牌量 " + row.listings + " 片"
              : "目录参考价";
        return (
          '<tr><td><a href="' +
          escape(row.url) +
          '" rel="noreferrer noopener">' +
          escape(row.name) +
          "</a></td><td>" +
          yuan(row.price) +
          "</td><td>" +
          escape(detail) +
          "</td></tr>"
        );
      })
      .join("");
    return (
      "<section><h2>" +
      title +
      "</h2><p>" +
      site +
      " · " +
      note +
      "</p><table><thead><tr><th>型号与来源链接</th><th>人民币 / 张</th><th>报价依据</th></tr></thead><tbody>" +
      rendered +
      "</tbody></table></section>"
    );
  }
  const body = [
    table(
      supplier,
      "供应商挂牌",
      quotes,
      "同一商家的多条挂牌只计一家。可能同时接受期货预订，页面库存和报价日期须向商家复核。",
    ),
    table(
      catalog,
      "显卡目录",
      refs,
      "仅供比较板型。页面未提供统一的更新时间，无法从参考价判断在售情况。",
    ),
    table(
      channel,
      "渠道行情",
      indicators,
      "按监测日期展示含税供货指标。零挂牌表示没有对应挂牌，不能据此判断现货价。",
    ),
  ].join("");
  const audit = history
    .map(
      (h) => "<li>" + escape([h.site, h.name, h.result].join(" · ")) + "</li>",
    )
    .join("");
  const html = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><meta name="referrer" content="no-referrer">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'">
<title>${escape(chip)} 显卡比价</title>
<style>
body{font:16px/1.65 system-ui,"Microsoft YaHei",sans-serif;color:#203141;margin:3rem auto;max-width:56rem;padding:0 5%;overflow-wrap:anywhere}
header{border-top:5px solid #14675e}header>p:first-child,a{color:#14675e}h1{font-size:2rem;margin:1rem 0 .25rem}
h2{font-size:1.18rem;margin:2.2rem 0 .25rem}p{margin:.35rem 0 .85rem}aside{padding:1rem;background:#eff7f4;line-height:1.9}
table{width:100%;border-collapse:collapse;table-layout:fixed}td,th{text-align:left;border-bottom:1px solid #ccd9df;padding:.7rem .35rem}
td:nth-child(2),th:nth-child(2){width:23%;text-align:right;padding-right:3%;font-variant-numeric:tabular-nums;font-weight:bold}
tr{break-inside:avoid}a{text-underline-offset:.2rem}details{margin-top:2rem}summary{cursor:pointer}small,section p,details{color:#455d70;font-size:.92rem}
@media(max-width:560px){body{font-size:14px;margin:1.25rem auto}h1{font-size:1.6rem}}
</style></head><body><header><p>DSH-Sky　/　中国大陆 · 桌面显卡单卡</p><h1>${escape(chip)} 公开比价</h1>
<small>${date} 北京时间　·　${counts}</small></header><h2>${escape(status)}</h2>
<aside>${marketRange}<br>${refRange}</aside>
<p>${escape(advice)}${warning}</p>${missing.length ? "<p>尚未完成的核对项目包括" + escape(missing.join("、")) + "。</p>" : ""}
${body}<details><summary>查看调查过程与未采纳的页面</summary><ol>${audit}</ol></details></body></html>`;
  return { html, answer };
}

export function savePriceReport(dir, result, signal) {
  signal.throwIfAborted();
  const { html, answer } = priceReport(result);
  const failed = answer + "\n报告未保存，请检查 Harness 本机配置目录。";
  if (typeof dir !== "string" || !isAbsolute(dir) || parse(dir).root === dir)
    return failed;
  const file = join(dir, "DSH-Sky-" + randomUUID() + ".html");
  signal.throwIfAborted();
  try {
    if (!lstatSync(dir).isDirectory()) return failed;
    // Single, bounded local write after the last cancellation check.
    // No overwrites, shell invocation or automatic external navigation.
    writeFileSync(file, html, { flag: "wx", mode: 0o600 });
  } catch (error) {
    if (!error.code) throw error;
    return failed;
  }
  return "本机报告 " + file + "\n" + answer;
}
