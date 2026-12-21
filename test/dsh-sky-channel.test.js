const assert = require("node:assert/strict");
const test = require("node:test");
const { channelList, channelPrice } = require("../plugins/dsh-sky/channel.mjs");

const id = "aaaaaaaa-1111-4222-8333-444444444444";
const name = "测试牌 GeForce RTX 5090 32GB 测试版";
const chip = "RTX 5090";
const link = '<a class="font-bold" href="/sku/' + id + '">' + name + "</a>";
const main = (text) => '<main class="flex-1">' + text + "</main>";

test("only visible, unambiguous channel product links can identify a board", () => {
  assert.deepEqual(channelList(main(link + link), chip), [{ id, name }]);
  for (const html of [
    link + main(""),
    main(link + link.replace("测试版", "样品版")),
    main(link.replace(id, id.toUpperCase())),
    main(link.replace(id, id + "?next=1")),
    main(link.replace("/sku/", "https://example.invalid/sku/")),
    main(link.replace("href=", 'href="/other" href=')),
    main(link.replace("5090", "5090 D")),
    main("<script>" + link + "</script>"),
    main("<!--" + link + "-->"),
    main("<template>" + link + "</template>"),
    main('<div class="hidden"><div>' + link + "</div></div>"),
    main('<div aria-hidden="true">' + link + "</div>"),
    main('<div style="display:none">' + link + "</div>"),
    main("<div hidden>" + link + "</div>"),
    main("<details>" + link + "</details>"),
    main('<div style="opacity:0">' + link + "</div>"),
    main("<a data-title='" + link + "'>标签</a>"),
    main('<a href="/other">' + link + "</a>"),
  ])
    assert.deepEqual(channelList(html, chip), [], html);
});

const pair = (k, v) =>
  "<div><span>" + k + "</span><span>" + v + "</span></div>";
const quote =
  "<article>" +
  link +
  "<span>2024-08-01</span>" +
  "<div><span></span><span>供货价 (含税)</span></div>" +
  pair("监测日期", "2024-09-13") +
  pair("参考均价", "¥2万") +
  pair("供货价 (含税)", "¥<!-- -->2.73万") +
  pair("需求价 (含税)", "¥2.99万") +
  pair("挂牌量", "0<!-- --> <!-- -->片") +
  "</article>";
test("the channel price is the dated supply quote, including zero listings", () => {
  const expected = { name, price: 27300, date: "2024-09-13", listings: 0 };
  assert.deepEqual(channelPrice(main(quote), chip, id), expected);
  assert.equal(
    channelPrice(main(quote), chip, id.replace("aa", "bb")),
    undefined,
  );
  assert.deepEqual(
    channelPrice(
      main(quote.replace("2.73万", "9876").replace("0<!--", "12<!--")),
      chip,
      id,
    ),
    { ...expected, price: 9876, listings: 12 },
  );
  for (const item of [
    quote + quote,
    quote.replace(link, ""),
    quote.replace("5090", "5090 D"),
    quote.replace("监测日期", "挂牌日期"),
    quote.replace("09-13", "02-30"),
    quote.replace("挂牌量", "库存"),
    quote.replace("片", "台"),
    quote.replace("¥<!-- -->", "$"),
    quote.replaceAll("含税", "未税"),
    quote.replace("2.73万", "0"),
    quote.replace("2.73万", "100-200"),
    quote.replace("2.73万", "2.73005万"),
    quote.replace("2.73万", "暂无"),
    quote.replace("挂牌量", "供货价 (含税)"),
    quote.replace(
      "监测日期",
      "监测日期</span></div></article><article><div><span>监测日期",
    ),
    "<div hidden>" + quote + "</div>",
    "<script>" + quote + "</script>",
  ])
    assert.equal(channelPrice(main(item), chip, id), undefined, item);
});
