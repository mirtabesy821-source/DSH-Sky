import { matchesChip } from "./catalog.mjs";

// Read only the static main area. Drop charts, hydration payloads and
// non-rendered subtrees before identifying links or labelled value pairs.
function visibleMain(html) {
  if (typeof html !== "string" || html.length > 4_000_000) return "";
  const token =
    /<\/?([a-z][\w:-]{0,50})(?=[\s/>])(?:[^"'<>]|"[^"]*"|'[^']*')*>/iy;
  const stack = [];
  const parts = [];
  let main = false;
  let found = false;
  let hidden = 0;
  for (let i = 0; i < html.length;) {
    if (html[i] !== "<") {
      const end = html.indexOf("<", i);
      if (end < 0) break;
      if (main && !hidden) parts.push(html.slice(i, end));
      i = end;
      continue;
    }
    if (html.startsWith("<!--", i)) {
      const end = html.indexOf("-->", i + 4);
      if (end < 0) return "";
      if (main && !hidden) parts.push(" ");
      i = end + 3;
      continue;
    }
    if (html.slice(i, i + 15).toLowerCase() === "<!doctype html>") {
      i += 15;
      continue;
    }
    token.lastIndex = i;
    const match = token.exec(html);
    if (!match || stack.length > 96) return "";
    const raw = match[0];
    const tag = match[1].toLowerCase();
    i = token.lastIndex;
    if (raw.startsWith("</")) {
      if (stack.pop() !== tag) return "";
      if (hidden) {
        if (hidden > stack.length) hidden = 0;
      } else if (tag === "main") main = false;
      else if (main) parts.push("</" + tag + ">");
      continue;
    }
    if (/^(script|style|textarea|iframe|title|noscript)$/.test(tag)) {
      const close = new RegExp("</" + tag + "\\s*>", "gi");
      close.lastIndex = i;
      if (!close.test(html)) return "";
      i = close.lastIndex;
      continue;
    }
    if (
      /^(meta|link|img|br|hr|input|area|base|embed|source|track|wbr|col)$/.test(
        tag,
      )
    )
      continue;
    if (tag === "a" && stack.includes("a")) return "";
    stack.push(tag);
    if (hidden) continue;
    if (
      /^(head|svg|template|select|object|details|dialog)$/.test(tag) ||
      /\s(?:hidden\b|aria-hidden\s*=\s*["']?true\b)|\bclass\s*=\s*["'](?:[^"']*\s)?(?:hidden|invisible|sr-only|opacity-0)(?=["'\s])|(?:display\s*:\s*none|visibility\s*:\s*hidden|opacity\s*:\s*0(?![.\d]))/i.test(
        raw,
      )
    ) {
      hidden = stack.length;
    } else if (tag === "main") {
      if (found) return "";
      main = found = true;
    } else if (main)
      parts.push(
        tag === "a" && !raw.slice(1, -1).match(/[<>]/) ? raw : "<" + tag + ">",
      );
  }
  return stack.length ? "" : parts.join("");
}

function productLinks(page) {
  return page.matchAll(
    /<a (?:class="[^"<>]{1,300}" )?href="\/sku\/([a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})">([^<>]{1,100})<\/a>/g,
  );
}

export function channelList(html, chip) {
  const cards = new Map();
  for (const [, id, label] of productLinks(visibleMain(html))) {
    const name = label.trim();
    cards.set(id, cards.has(id) && cards.get(id) !== name ? null : name);
  }
  return [...cards]
    .filter(([, name]) => matchesChip(name, chip))
    .map(([id, name]) => ({ id, name }));
}

export function channelPrice(html, chip, id) {
  const page = visibleMain(html);
  if (page.match(/<article>/g)?.length !== 1) return;
  const article = /<article>([\s\S]*?)<\/article>/.exec(page)?.[1];
  if (!article) return;
  const [link, extra] = productLinks(article);
  const name = link?.[2].trim();
  if (extra || !link || link[1] !== id || !matchesChip(name, chip)) return;

  // The legend also says 供货价 (含税), but it has no paired value.
  const fields = new Map();
  const rows =
    /<div>\s*<span>(监测日期|供货价 \(含税\)|挂牌量)<\/span>\s*<span>([^<>]{1,40})<\/span>\s*<\/div>/g;
  for (const row of article.matchAll(rows)) {
    if (row.index < link.index || fields.has(row[1])) return;
    fields.set(row[1], row[2].trim());
  }
  const date = fields.get("监测日期");
  const amount = /^¥\s*([1-9]\d{0,5})(?:\.(\d{1,4}))?(万)?$/.exec(
    fields.get("供货价 (含税)"),
  );
  const count = /^(0|[1-9]\d{0,6})\s*片$/.exec(fields.get("挂牌量"));
  if (!amount || !count || (amount[2] && !amount[3])) return;
  if (
    !/^20\d\d-\d\d-\d\d$/.test(date) ||
    !Number.isFinite(Date.parse(date)) ||
    new Date(date).toISOString().slice(0, 10) !== date
  )
    return;
  const price = amount[3]
    ? Number(amount[1] + (amount[2] || "").padEnd(4, "0"))
    : Number(amount[1]);
  if (price > 999999) return;
  return { name, price, date, listings: Number(count[1]) };
}
