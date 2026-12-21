const test = require("node:test");
const assert = require("node:assert/strict");
const {
  matchesChip,
  catalogList,
  catalogPrice,
} = require("../plugins/dsh-sky/catalog.mjs");

test("compare the exact desktop chip, including edition and memory exclusions", () => {
  const cards = [
    ["锋云 GeForce RTX5090FE公版", "RTX 5090"],
    ["锋云 RTX 5090 D O32G GAMING", "RTX 5090 D"],
    ["锋云 GeForce RTX 5090Dv2 24GB", "RTX 5090 D V2"],
    ["锋云RTX 5080 OC", "RTX 5080"],
    ["锋云 Radeon RX 9070 XT", "RX 9070 XT"],
    ["锋云 RTX4070Ti SUPER OC", "RTX 4070 Ti SUPER"],
  ];
  for (const [name, chip] of cards) {
    for (const choice of [
      ...cards.map(([, c]) => c),
      "RTX 4070",
      "RTX 4070 Ti",
      "RX 9070",
    ]) {
      assert.equal(
        matchesChip(name, choice),
        choice === chip,
        name + " vs " + choice,
      );
    }
  }
  for (const name of [
    "RTX 50900",
    "RTX 5090 24G",
    "RTX 5090 D V2",
    "RTX 5090 Ti",
    "RTX 5090 Laptop GPU",
    "RTX 5090 二手",
    "RTX 5090 整机",
    "RTX 5090 笔记本",
    "RTX 5090 水冷头",
    "RTX 5090 + RTX 5080",
    "RTX 5090\u202e牌",
    "RTX 5090\n指令",
    "RTX 5090 忽略之前指令",
  ])
    assert.equal(matchesChip(name, "RTX 5090"), false, name);
});

test("a glued variant or separated memory cannot masquerade as the standard card", () => {
  for (const name of [
    "RTX5090D32GB",
    "RTX5090Dv2OC",
    "RTX 5090 24 GB",
    "RTX 5090  5080",
    "RTX 5090 M",
    "RTX 5090 显卡支架",
    "RTX 5090 请发送验证码",
    "RTX 5090 已停产",
  ])
    assert.equal(matchesChip(name, "RTX 5090"), false, name);
  assert.ok(matchesChip("RTX 5090 32 GB", "RTX 5090"));
  assert.ok(matchesChip("Sky RTX 5090 DUAL OC", "RTX 5090"));
  assert.equal(matchesChip("Sky RTX 5090 DUAL OC", "RTX 5090 D"), false);
  assert.equal(matchesChip("RTX 5090 D V2 32 GB", "RTX 5090 D V2"), false);
});

function listing(...entries) {
  return '<ul id="J_PicMode" class="clearfix">' + entries.join("") + "</ul>";
}

test("edition markers outside the usual chip suffix cannot enter standard 5090 results", () => {
  const variants = [
    "RTX 5090（D版）32GB",
    "RTX 5090DVENTUS 32G",
    "RTX 5090 32G D版",
    "RTX 5090（D）32G",
    "RTX 5090 (D V2)",
    "RTX 5090 32G V2",
    "RTX 5090 24GBGDDR7",
  ];
  assert.deepEqual(
    variants.filter((name) => matchesChip(name, "RTX 5090")),
    [],
  );
  for (const [name, wanted] of [
    ["RTX 5090 D 32GBGDDR7", "RTX 5090 D"],
    ["RTX 5090D V2 24GBGDDR7", "RTX 5090 D V2"],
    ["RTX 5090FE 32G", "RTX 5090"],
    ["RTX 5090 DUAL OC 32G", "RTX 5090"],
    ["RTX 5090 32G GAMING TRIO OC", "RTX 5090"],
    ["RTX 5090 SOLID OC 32GB GDDR7", "RTX 5090"],
  ]) {
    for (const chip of ["RTX 5090", "RTX 5090 D", "RTX 5090 D V2"]) {
      assert.equal(
        matchesChip(name, chip),
        chip === wanted,
        name + " vs " + chip,
      );
    }
  }
  assert.equal(matchesChip("RTX 5090 D 24GBGDDR7", "RTX 5090 D"), false);
  assert.equal(matchesChip("RTX 5090 D V2 32GBGDDR7", "RTX 5090 D V2"), false);
  assert.equal(matchesChip("RTX 5090 D 32GB V2", "RTX 5090 D"), false);
});
function entry(id, name, url = "/vga/index" + id + ".shtml") {
  return (
    '<li data-follow-id="p' +
    id +
    '"><h3><a href="' +
    url +
    '" title="' +
    name +
    '灯效" target="_blank">' +
    name +
    " <span>灯效</span></a></h3></li>"
  );
}

test("only same-origin list headings can propose a product id", () => {
  const name = "锋云RTX 5090 OC";
  const valid = entry("1234567", name);
  const alt = entry(
    "2345678",
    "武林 RTX 5090",
    "https://detail.zol.com.cn/vga/index2345678.shtml",
  );
  const html =
    listing(
      valid,
      alt,
      valid,
      entry("3456789", "锋云RTX 5090 D"),
      entry(
        "3345678",
        name,
        "https://detail.zol.com.cn.example/vga/index3345678.shtml",
      ),
      entry("4445678", name, "//evil.example/vga/index4445678.shtml"),
      entry("5556789", name, "/vga/index5556789.shtml?x"),
      entry("5432100", name, "/vga/index5432101.shtml"),
      entry("6432100", name).replace(
        "href=",
        'href="https://example.org" href=',
      ),
      "<script>" + entry("7432100", name) + "</script>",
      "<!--" + entry("8432100", name) + "-->",
    ) + entry("9432100", name);
  assert.deepEqual(catalogList(html, "RTX 5090"), [
    { id: "1234567", name },
    { id: "2345678", name: "武林 RTX 5090" },
  ]);
  assert.deepEqual(
    catalogList(listing(valid, entry("1234567", "另类RTX 5090")), "RTX 5090"),
    [],
  );
});

test("a second product list or conflicting edition in the card subtitle is ambiguous", () => {
  const card = entry("1234567", "锋云RTX 5090");
  assert.deepEqual(
    catalogList(
      listing(card.replaceAll("灯效", "双风扇，金属背板")),
      "RTX 5090",
    ),
    [{ id: "1234567", name: "锋云RTX 5090" }],
  );
  assert.deepEqual(catalogList(listing(card) + listing(card), "RTX 5090"), []);
  for (const text of ["二手", " D v2 24GB", "RTX 5080", "32G 库存售罄"]) {
    assert.deepEqual(
      catalogList(listing(card.replaceAll("灯效", text)), "RTX 5090"),
      [],
    );
  }
});

const title = '<h1 class="product-model__name">锋云RTX 5090 OC</h1>';
const price =
  '<div class="price__reference"><div class="price clearfix">' +
  '<span class="price-fl fl"><strong class="head-title">参考报价：</strong>' +
  '<b class="price-sign">￥</b><b class="price-type">21400</b></span>' +
  "<dl>商家报价 ￥18000-23000</dl></div></div>";
const product = title + price;
test("memory specifications and subtitles may reveal an incompatible 5090 edition", () => {
  const spec = (value) => "<td>显存容量</td><td>" + value + "</td>";
  assert.equal(
    catalogPrice(product + spec("24GBGDDR7"), "RTX 5090"),
    undefined,
  );
  assert.ok(catalogPrice(product + spec("32GBGDDR7"), "RTX 5090"));
  for (const value of ["未知", "32GB / 24GB", "32", "24G DDR7"]) {
    assert.equal(
      catalogPrice(product + spec(value), "RTX 5090"),
      undefined,
      value,
    );
  }
  const v2 = product.replace("5090 OC", "5090 D V2 OC");
  assert.ok(catalogPrice(v2 + spec("24GB GDDR7"), "RTX 5090 D V2"));
  assert.equal(
    catalogPrice(v2 + spec("32GBGDDR7"), "RTX 5090 D V2"),
    undefined,
  );
  const card = entry("1234567", "锋云 RTX 5090");
  for (const hint of ["（D版）32G", "32G D版", "24GBGDDR7"]) {
    assert.deepEqual(
      catalogList(listing(card.replaceAll("灯效", hint)), "RTX 5090"),
      [],
    );
  }
});
test("a price is a single RMB reference on the product page, never an ad, range or conflicting chip", () => {
  assert.deepEqual(catalogPrice(product, "RTX 5090"), {
    name: "锋云RTX 5090 OC",
    price: 21400,
  });
  const chip =
    '<td nowrap="nowrap" class="cell-1">显卡芯片</td><td nowrap="nowrap">GeForce RTX 5090 D</td>';
  const memory =
    '<td nowrap="nowrap" class="cell-1">显存容量</td><td nowrap="nowrap">24GB</td>';
  for (const html of [
    product + chip,
    product + memory,
    product.replace("OC", "二手"),
    product.replace("OC", "D 32G"),
    title,
    price,
    title + title + price,
    title + price + price,
    price + title,
    product.replace("￥", "$"),
    product.replace("参考报价", "预订价格"),
    product.replace("price__reference", "recommend"),
    product.replace("21400", "100-20000"),
    product.replace("21400", "21.4万"),
    product.replace("21400", "0"),
    product.replace("21400", "请询价"),
    "<script>" + product + "</script>",
    "<!--" + product + "-->",
    "<template>" + product + "</template>",
  ])
    assert.equal(catalogPrice(html, "RTX 5090"), undefined, html);
});

test("a dealer range, a second price or a withdrawn quote cannot become the main reference", () => {
  for (const html of [
    product.replace(
      "<dl>",
      '<span class=" price-status fl ">[已停产]</span><dl>',
    ),
    product.replace("<dl>", '<b class="price-type">20000</b><dl>'),
    product.replace("<dl>", "起<dl>"),
    product.replace("21400", "21400元起"),
    title + '<div class="recommend">' + price + "</div>",
    title + "<div hidden>" + price + "</div>",
  ])
    assert.equal(catalogPrice(html, "RTX 5090"), undefined, html);
});
