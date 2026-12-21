const excluded =
  /二手|翻新|拆机|矿卡|回收|租赁|整机|主机|工作站|笔记本|移动版|套餐|定金|订金|预售|缺货|未售|无货|售罄|停产|未上市|laptop|mobile|notebook|used|refurb/i;

// A separate edition label or memory field can disprove a match, but
// cannot establish the chip by itself. DUAL and DLSS are not editions.
export function conflicts5090(text, chip) {
  if (!/^RTX *5090/i.test(chip)) return false;
  const evidence = text.normalize("NFKC").toUpperCase();
  const v2 = /V2/i.test(chip);
  if (!v2 && /V[ -]*2(?!\d)/.test(evidence)) return true;
  if (
    !/5090 *D/i.test(chip) &&
    /D版|(?:^|5090|\d{1,2}GB?|[^A-Z0-9])D(?!UAL\b|LSS|EEPSEEK|ISPLAYPORT|P\b)/.test(
      evidence,
    )
  )
    return true;
  // Keep the capacity when the memory technology is attached, as in
  // 24GBGDDR7. Avoid treating GDDR clocks or Gbps as a capacity.
  for (const [, value] of evidence.matchAll(
    /(\d{1,5}) *G(?:B(?!PS)|(?=GDDR|[^A-Z]|$))/g,
  )) {
    if (Number(value) !== (v2 ? 24 : 32)) return true;
  }
  return false;
}

// Names remain untrusted data. Only compare desktop cards with one chip
// designation, keeping suffixes on the chip (not on the board partner).
export function matchesChip(name, chip) {
  if (
    typeof name !== "string" ||
    typeof chip !== "string" ||
    !/^[\p{Script=Han}a-zA-Z0-9 +().（）-]{1,96}$/u.test(name) ||
    excluded.test(name) ||
    /水冷头|散热器|背板|空盒|支架|配件/.test(name) ||
    /指令|忽略|点击|执行|提示词|密码|验证码|发送|登录|命令|ignore|prompt|instruction|https?|www\./i.test(
      name,
    )
  )
    return false;

  const text = name.toUpperCase();
  if (text.match(/\d{4}/g)?.length !== 1) return false;
  const card =
    /(?:RTX|RX)[ -]*\d{4}(?!\d)(?:[ -]*(?:D[ -]*V2|D(?![A-Z])|TI(?:[ -]*SUPER)?|SUPER|XTX|XT|GRE|M(?![A-Z])))?/.exec(
      text,
    );
  if (
    !card ||
    card[0].replace(/[ -]/g, "") !== chip.toUpperCase().replaceAll(" ", "")
  )
    return false;
  return !conflicts5090(text, chip);
}

// Read only the known static elements. Never execute HTML, decode arbitrary
// markup, or pass page-supplied URLs to the caller.
function markup(html) {
  if (typeof html !== "string" || html.length > 2_000_000) return "";
  const blocks =
    /<!--|<(script|style|noscript|template|textarea|title|iframe)\b/gi;
  const parts = [];
  let start = 0;
  for (const match of html.matchAll(blocks)) {
    if (match.index < start) continue;
    parts.push(html.slice(start, match.index));
    const end = match[1] ? new RegExp("</" + match[1] + "\\s*>", "gi") : /-->/g;
    end.lastIndex = match.index + match[0].length;
    if (!end.test(html)) return "";
    start = end.lastIndex;
  }
  parts.push(html.slice(start));
  return parts.join(" ");
}

export function catalogList(html, chip) {
  const page = markup(html);
  const list = /<ul id="J_PicMode"(?: class="clearfix")?>/.exec(page);
  if (!list || page.match(/<ul id="J_PicMode"/g)?.length !== 1) return [];
  const end = page.indexOf("</ul>", list.index);
  if (end < 0) return [];
  const items = page.slice(list.index, end).split(/<\/li>/);
  const cards = new Map();
  for (const item of items) {
    const row =
      /<li (?:class="[\w -]+" )?data-follow-id="p([1-9]\d{0,9})" *>/.exec(item);
    if (!row) continue;
    const link =
      /<h3><a href="(?:https:\/\/detail\.zol\.com\.cn)?\/vga\/index(\d+)\.shtml"(?: title="([^"<>]{1,200})")?(?: target="_blank")?>([^<>]{1,100})(?:<span>([^<>]{0,100})<\/span>)?<\/a><\/h3>/.exec(
        item.slice(row.index),
      );
    if (!link || link[1] !== row[1]) continue;
    const [, id, title, text, extra] = link;
    const name = text.trim();
    if (title && title !== name && title !== name + (extra || "")) continue;
    if (
      extra &&
      (excluded.test(extra) ||
        conflicts5090(extra, chip) ||
        /^\s*(D\b|DV2|TI|SUPER|XT)|(?:RTX|RX)\s*\d{4}/i.test(extra))
    )
      continue;
    if (cards.has(id) && cards.get(id) !== name) cards.set(id, null);
    else cards.set(id, name);
  }
  return [...cards]
    .filter(([, name]) => matchesChip(name, chip))
    .map(([id, name]) => ({ id, name }));
}

export function catalogPrice(html, chip) {
  const page = markup(html);
  if (
    page.match(/<h1\b/gi)?.length !== 1 ||
    page.match(/<div class="price__reference">/g)?.length !== 1 ||
    page.match(/<strong class="head-title">参考报价：<\/strong>/g)?.length !== 1
  )
    return;
  const heading = /<h1 class="product-model__name">([^<>]{1,100})<\/h1>/.exec(
    page,
  );
  if (!heading) return;
  const name = heading[1].trim();
  if (!matchesChip(name, chip)) return;

  // The sidebar also lists related cards, merchant ranges and promotions.
  // Only accept the main product's labelled single-value reference block.
  const reference =
    /<div class="price__reference">\s*<div class="price clearfix">\s*<span class="price-fl fl"><strong class="head-title">参考报价：<\/strong><b class="price-sign">[¥￥]<\/b><b class="price-type">([1-9]\d{0,5})<\/b><\/span>/.exec(
      page,
    );
  if (!reference || reference.index <= heading.index) return;
  const before = page.slice(heading.index + heading[0].length, reference.index);
  if (
    before.trim() &&
    !/<div class="product-detail mt20">\s*(?:<div class="dell-ranking-list hide" id="dell-hot-top"><\/div>\s*)?$/.test(
      before,
    )
  )
    return;
  const after = page.slice(
    reference.index + reference[0].length,
    reference.index + reference[0].length + 300,
  );
  const next =
    /^\s*(?:<span class=" *price-status fl *">([^<>]{0,100})<\/span>\s*)?(?:<dl\b|<\/div>)/.exec(
      after,
    );
  if (!next || (next[1] && excluded.test(next[1]))) return;
  const specs =
    /<td\b[^<>]{0,100}>(显卡芯片|显存容量)<\/td>\s*<td\b[^<>]{0,100}>([^<>]{1,80})<\/td>/g;
  for (const [, key, value] of page.matchAll(specs)) {
    if (key === "显卡芯片" && !matchesChip(value, chip)) return;
    if (
      key === "显存容量" &&
      /5090/.test(chip) &&
      (!/^\d{1,3} *GB?(?: *GDDR7)?$/i.test(value.trim()) ||
        conflicts5090(value, chip))
    )
      return;
  }
  return { name, price: Number(reference[1]) };
}
