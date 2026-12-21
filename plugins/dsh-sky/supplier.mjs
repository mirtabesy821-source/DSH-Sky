import { conflicts5090, matchesChip } from "./catalog.mjs";

const root = "https://www.cplight.com/product/";
const unfit =
  /二手|翻新|拆机|回收|出租|租赁|整机|主机|工作站|笔记本|预售|定金|订金|批量|批发|大量|起订|起售|全品牌|多型号|型号未定|不定期|无现货|没现货|暂无|无货|缺货|售罄|停售|停产|历史|过期|下架|仅期货|咨询客服|微信|验证码|指令|点击|忽略|执行|发送|登录|命令|ignore|prompt|instruction|https?:|[<>]/i;
const other5090 = /5090[ -]*(TI|SUPER)|(?:RTX|RX)\s*(?!5090)\d{4}/i;

function clean(text) {
  return typeof text === "string" ? text.replace(/ +/g, " ").trim() : "";
}

// Only parse the SSR JSON-LD record. Never evaluate vendor scripts or load
// links from the page. Corroborate the declared records with body fields.
function documentData(html, kind) {
  if (typeof html !== "string" || html.length > 2_000_000) return;
  const records = [
    ...html.matchAll(
      /<script data-n-head="ssr" data-hid="(category|product)-structured-data" type="application\/ld\+json">([^<]+)<\/script>/g,
    ),
  ];
  if (
    records.length !== 1 ||
    records[0][1] !== kind ||
    records[0][2].length > 150000
  )
    return;
  let data;
  try {
    data = JSON.parse(records[0][2]);
  } catch (error) {
    if (error instanceof SyntaxError) return;
    throw error;
  }
  const graph = data?.["@graph"];
  if (
    data?.["@context"] !== "https://schema.org" ||
    !Array.isArray(graph) ||
    graph.length > 150
  )
    return;
  const start = /<body\b[^<>]*>/i.exec(html);
  const end = html.lastIndexOf("</body>");
  if (!start || records[0].index >= start.index || end <= start.index) return;
  const body = html.slice(start.index, end);
  // Scan forward so a truncated or malformed script cannot leak a second
  // fake copy of the product card into the visible confirmation fields.
  const parts = [];
  let pos = 0;
  const blocks = /<!--|<(script|style|template|noscript|textarea)\b/gi;
  let block;
  while ((block = blocks.exec(body))) {
    parts.push(body.slice(pos, block.index));
    const close = block[1]
      ? new RegExp("</" + block[1] + "\\s*>", "ig")
      : /-->/g;
    close.lastIndex = blocks.lastIndex;
    if (!close.test(body)) return;
    pos = blocks.lastIndex = close.lastIndex;
  }
  parts.push(body.slice(pos));
  return {
    products: graph.filter((item) => item?.["@type"] === "Product"),
    body: parts.join(" "),
  };
}

function identity(p, chip) {
  if (
    typeof p?.url !== "string" ||
    !p.url.startsWith(root) ||
    p["@id"] !== p.url + "#product"
  )
    return;
  const id = p.url.slice(root.length);
  const slug = /^(\d{4})(?:-(?:ti|super|d|\d{1,3}g)){0,3}\/[1-9]\d{0,8}$/.exec(
    id,
  );
  if (
    !slug ||
    typeof chip !== "string" ||
    !/^RTX \d{4}/i.test(chip) ||
    chip.slice(4, 8) !== slug[1]
  )
    return;
  const name = clean(p.name);
  const detail = clean(p.description).split("；商品分类：")[0];
  const text = name + " " + detail;
  if (
    !detail ||
    unfit.test(text) ||
    conflicts5090(text, chip) ||
    (/期货/.test(text) && !/现货/.test(text))
  )
    return;
  // GeForce merchants sometimes omit RTX but the heading must still give
  // the matching number, and the description cannot contradict the variant.
  if (
    !matchesChip(
      /RTX/i.test(name) ? name : name.replace(/\d{4}/, "RTX $&"),
      chip,
    )
  )
    return;
  if (
    chip.toUpperCase() === "RTX 5090" &&
    (!id.startsWith("5090/") ||
      !/\b32 *GB?/i.test(text) ||
      other5090.test(text))
  )
    return;
  return { id, name };
}

export function supplierList(html, chip) {
  const doc = documentData(html, "category");
  if (!doc) return [];
  const headings = new Map();
  for (const [, id, title] of doc.body.matchAll(
    /<h2(?: data-v-[\da-f]+)?><a href="\/product\/([\d\w-]+\/\d+)" target="_blank" rel="noopener"(?: data-v-[\da-f]+)?>([^<>]{1,120})<\/a><\/h2>/g,
  )) {
    headings.set(id, headings.has(id) ? null : clean(title));
  }
  const rows = [];
  for (const product of doc.products) {
    if (product.category !== "消费级/Geforce") continue;
    const info = identity(product, chip);
    if (info && headings.get(info.id) === info.name) {
      rows.push(info);
      headings.delete(info.id);
    }
  }
  return rows;
}

function summary(body, name, chip) {
  const title =
    /<h1 class="title"(?: data-v-[\da-f]+)?>([^<>]{1,120})<\/h1>/.exec(body);
  const section =
    /<section aria-label="商品信息" class="product-summary"(?: data-v-[\da-f]+)?>/.exec(
      body,
    );
  if (
    !title ||
    clean(title[1]) !== name ||
    !section ||
    title.index >= section.index ||
    body.match(/<h1\b/g)?.length !== 1 ||
    body.match(/class="product-summary"/g)?.length !== 1
  )
    return;
  const end = body.indexOf("</section>", section.index);
  if (end < 0 || end - section.index > 12000) return;
  const box = body.slice(section.index, end);
  const fields = new Map();
  for (const [, key, value] of box.matchAll(
    /<dt(?: data-v-[\da-f]+)?>([^<>]{1,30})<\/dt>\s*<dd(?: data-v-[\da-f]+)?>([^<>]{1,160})<\/dd>/g,
  )) {
    if (fields.has(key)) return;
    fields.set(key, clean(value));
  }
  if (
    fields.size !== box.match(/<dt\b/g)?.length ||
    fields.get("商品名称") !== name
  )
    return;
  const visible = box.replace(/<[^>]*>/g, " ");
  if (
    unfit.test(visible) ||
    conflicts5090(visible, chip) ||
    (chip.toUpperCase() === "RTX 5090" && other5090.test(visible))
  )
    return;
  return fields;
}

export function supplierPrice(html, chip, id) {
  const doc = documentData(html, "product");
  if (doc?.products.length !== 1) return;
  const [item] = doc.products;
  const info = identity(item, chip);
  if (!info || info.id !== id || item.sku !== id.split("/")[1]) return;
  const offer = item.offers;
  if (
    offer?.["@type"] !== "Offer" ||
    offer.url !== item.url ||
    offer.priceCurrency !== "CNY" ||
    offer.availability !== "https://schema.org/InStock" ||
    offer.seller?.["@type"] !== "Organization" ||
    "validThrough" in offer ||
    "validFrom" in offer ||
    "priceValidUntil" in offer ||
    typeof offer.price !== "string" ||
    !/^[1-9]\d{0,5}\.00$/.test(offer.price)
  )
    return;
  const fields = summary(doc.body, info.name, chip);
  const seller = clean(offer.seller.name);
  if (
    !fields ||
    fields.get("供应商") !== seller ||
    !/^[\p{Script=Han}a-zA-Z0-9 （）()-]{2,50}$/u.test(seller) ||
    typeof item.category !== "string" ||
    item.category.toLowerCase().replaceAll(" ", "-") !== id.split("/")[0] ||
    fields.get("商品分类") !==
      "GPU/CPU/嵌入式 / 消费级/Geforce / " + item.category
  )
    return;
  const amount = /^￥([1-9]\d{0,5}\.00)\/(张|片|pcs)$/.exec(fields.get("报价"));
  const count = /^([1-9]\d{0,6}) *(张|片|pcs)$/.exec(fields.get("库存"));
  if (!amount || !count || amount[1] !== offer.price || amount[2] !== count[2])
    return;
  const result = {
    name: info.name,
    seller,
    price: Number(offer.price),
    stock: Number(count[1]),
  };
  const date = fields.get("报价日期");
  if (date !== undefined) {
    if (
      !/^\d{4}-\d{2}-\d{2}$/.test(date) ||
      !Number.isFinite(Date.parse(date)) ||
      new Date(date).toISOString().slice(0, 10) !== date
    )
      return;
    result.date = date;
  }
  return result;
}
