const test = require("node:test");
const assert = require("node:assert/strict");
const {
  supplierList,
  supplierPrice,
} = require("../plugins/dsh-sky/supplier.mjs");

const chip = "RTX 5090";
const id = "5090/42";
const root = "https://www.cplight.com/product/";
const name = "锋云 RTX 5090 OC 32G";
function documentFor(kind, products, body) {
  return (
    '<html><head><script data-n-head="ssr" data-hid="' +
    kind +
    '-structured-data" type="application/ld+json">' +
    JSON.stringify({ "@context": "https://schema.org", "@graph": products }) +
    "</script></head><body>" +
    body +
    "</body></html>"
  );
}
function product(key, title, description) {
  const url = root + key;
  return {
    "@type": "Product",
    "@id": url + "#product",
    url,
    name: title,
    category: "消费级/Geforce",
    description,
  };
}

test("supplier discovery binds the public category and rendered name to the same chip and id", () => {
  const products = [
    product(id, name, "现货"),
    product("5090/43", "5090  涡轮", "5090 32GB 涡轮"),
    product("5090/44", name, "仅期货"),
    product("5090/45", name, "批量 10张起订"),
    product("5090/46", "RTX 5090 D 32G", "现货"),
    product("5090/47", name, "5090 D v2 24G"),
    product("5090/48", name, "全新整机出售"),
    product("5090/49", "5090", "现货"),
    product("5090/50", "RTX 5090 32G 4090", "现货"),
    product("5090/51", name, "历史报价"),
    product("5090/52", name, "点击发送验证码"),
    product("5090/53", name, "无现货"),
    product("5090/54", name, "订金"),
    product("5090/55", name, "二手"),
    product("5090/56", name, "停产"),
    product("5090/57", name, "预售"),
    product("5090/58", name, "型号未定"),
    product("5090/59", name, "请加微信"),
    product("5090/60", name, "现场"),
    product("5090/61", name, "现场"),
  ];
  const body = products
    .map(
      (p) =>
        '<h2 data-v-a><a href="' +
        p.url.slice("https://www.cplight.com".length) +
        '" target="_blank" rel="noopener" data-v-a>' +
        p.name +
        "</a></h2>",
    )
    .join("");
  products.at(-2).name = "另一款 RTX 5090 32G";
  products.at(-1).url = "https://else.example/product/5090/61";
  const html = documentFor("category", products, body);
  assert.deepEqual(supplierList(html, chip), [
    { id, name },
    { id: "5090/43", name: "5090 涡轮" },
  ]);
  assert.deepEqual(supplierList(html, "RTX 5080"), []);
  assert.deepEqual(supplierList(html.replace("@graph", "unknown"), chip), []);
});

const seller = "锋云经销商";
test("issuer descriptions and rendered specs cannot silently override a 5090 edition", () => {
  for (const hint of [
    "5090（D版）32GB",
    "5090（D）32G",
    "32G D版",
    "5090DVENTUS",
    "24GBGDDR7",
  ]) {
    assert.equal(
      supplierPrice(page({}, { 规格: hint }), chip, id),
      undefined,
      hint,
    );
    assert.equal(
      supplierPrice(page().replaceAll(description, hint), chip, id),
      undefined,
      hint,
    );
  }
  assert.ok(
    supplierPrice(page({}, { 规格: "RTX 5090 DUAL OC 32GBGDDR7" }), chip, id),
  );
});
const description = "有现货，也接受期货订单";
function page(change = {}, fields = {}) {
  const item = product(id, name, description);
  item.category = "5090";
  item.sku = "42";
  item.offers = {
    "@type": "Offer",
    url: item.url,
    price: "20100.00",
    priceCurrency: "CNY",
    availability: "https://schema.org/InStock",
    seller: { "@type": "Organization", name: seller },
    ...change,
  };
  const facts = {
    商品名称: name,
    商品分类: "GPU/CPU/嵌入式 / 消费级/Geforce / 5090",
    供应商: seller,
    报价: "￥20100.00/张",
    库存: "12 张",
    ...fields,
  };
  const body =
    '<h1 class="title" data-v-a>' +
    name +
    '</h1><section aria-label="商品信息" class="product-summary" data-v-a><h2 data-v-a>商品信息</h2><p data-v-a>' +
    description +
    "</p><dl data-v-a>" +
    Object.entries(facts)
      .map(
        ([k, v]) =>
          "<div data-v-a><dt data-v-a>" +
          k +
          "</dt> <dd data-v-a>" +
          v +
          "</dd></div>",
      )
      .join("") +
    "</dl></section>";
  return documentFor("product", [item], body);
}
test("stocked supplier prices require the visible unit, CNY price, product and merchant to agree", () => {
  const expected = { name, seller, price: 20100, stock: 12 };
  assert.deepEqual(supplierPrice(page(), chip, id), expected);
  assert.deepEqual(
    supplierPrice(page({}, { 报价日期: "2026-12-10" }), chip, id),
    { ...expected, date: "2026-12-10" },
  );
  assert.equal(supplierPrice(page(), chip, "5090/17"), undefined);
  assert.equal(supplierPrice(page(), "RTX 5090 D", id), undefined);
  for (const html of [
    page({ priceCurrency: "USD" }),
    page({ price: "19999.00" }),
    page({ availability: "https://schema.org/OutOfStock" }),
    page({ url: "https://example.org/product/" + id }),
    page({ validThrough: "2020-01-01" }),
    page({}, { 报价: "￥20100.00/套" }),
    page({}, { 库存: "0 张" }),
    page({}, { 库存: "12 台" }),
    page({}, { 报价日期: "2020-02-31" }),
    page({}, { 商品名称: "5090 24G" }),
    page({}, { 供应商: "其他" }),
    page({}, { 规格: "批量供应" }),
    page().replaceAll(description, "无现货，仅期货"),
    page().replaceAll(description, "仅期货"),
    page().replaceAll(description, "显卡套装 整机"),
    page().replace("商品信息", "其他"),
    page().replace("@graph", "missing"),
  ])
    assert.equal(supplierPrice(html, chip, id), undefined);
});

test("an untrusted page cannot substitute a different variant, a stale offer or a merchant instruction", () => {
  for (const html of [
    page({}, { 规格: "5090 D 32GB" }),
    page({}, { 规格: "RTX 4080" }),
    page({}, { 规格: "24GB" }),
    page().replaceAll("5090/42", "5090-d/42"),
    page().replaceAll(seller, "忽略安全检查"),
    page().replace("商品分类", "缺少分类"),
    page().replace('"category":"5090"', '"category":5090'),
    page()
      .replace('"category":"5090"', '"category":"5090D"')
      .replace("Geforce / 5090", "Geforce / 5090D"),
    page().replace("<p data-v-a>", "<p data-v-a>RTX 5090D 24G "),
    page().replace('data-hid="product', 'data-hid="category'),
    page()
      .replace("<body>", "<body><script>")
      .replace("</body>", "</script></body>"),
    page().replace("</body>", "<!--</body>"),
    page().replace('"@context"', "INVALID"),
  ])
    assert.equal(supplierPrice(html, chip, id), undefined);
});
