// 日付は "YYYY-MM-DD"、月は "YYYY-MM" の文字列で扱う

const pad = (n) => String(n).padStart(2, '0');

function fmtDate(d) {
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

function parseDate(s) {
  const [y, m, d] = s.split('-').map(Number);
  return new Date(y, m - 1, d);
}

const todayStr = () => fmtDate(new Date());
const monthOf = (dateStr) => dateStr.slice(0, 7);

function addDays(dateStr, n) {
  const d = parseDate(dateStr);
  d.setDate(d.getDate() + n);
  return fmtDate(d);
}

// b - a（日数）
function diffDays(a, b) {
  return Math.round((parseDate(b) - parseDate(a)) / 86400000);
}

function shiftMonth(ym, n) {
  const [y, m] = ym.split('-').map(Number);
  const d = new Date(y, m - 1 + n, 1);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}`;
}

function monthLabel(ym) {
  const [y, m] = ym.split('-').map(Number);
  return `${y}年${m}月`;
}

const WEEK = ['日', '月', '火', '水', '木', '金', '土'];

function shortDate(dateStr) {
  const d = parseDate(dateStr);
  return `${d.getMonth() + 1}/${d.getDate()}(${WEEK[d.getDay()]})`;
}

const yen = (n) => '¥' + Math.round(n).toLocaleString('ja-JP');

const KIND_LABEL = { short: 'ショート', long: 'ロング' };

// 単価の数え方：1本あたり（今まで）か、1分あたり（横動画の尺で払う案件）
const isPerMinute = (p) => p.priceUnit === 'minute';
// 尺は分単位で数える（1分に満たない分は切り捨て：12分30秒 → 12分）
const minutesOf = (p) => Math.floor(Number(p.minutes) || 0);
// 単価に掛ける数：1本あたりなら本数、1分あたりなら「1本の尺（分）× 本数」
const unitsOf = (p) => (isPerMinute(p) ? minutesOf(p) * p.count : p.count);
// 追加料金（切り抜き選定料金など）：[{ name, price, qty }]
const extrasOf = (p) => (Array.isArray(p.extras) ? p.extras : []);
const extrasAmountOf = (p) => extrasOf(p).reduce((s, x) => s + (Number(x.price) || 0) * (Number(x.qty) || 0), 0);
// 編集代（単価 × 本数、または 単価 × 尺 × 本数）
const baseAmountOf = (p) => p.unitPrice * unitsOf(p);
// 請求する金額＝編集代＋追加料金
const amountOf = (p) => baseAmountOf(p) + extrasAmountOf(p);
// 担当編集者に払う委託費（委託単価 × 本数、1分あたりの案件は委託単価も 1分あたり）。委託単価が無い案件は 0
const editorFeeOf = (p) => (Number(p.feeUnit) || 0) * unitsOf(p);
// 一部の業務の外注（サムネイル・テロップなど）：[{ work, to, amount }]。金額はその案件で払う合計
const outsourcesOf = (p) => (Array.isArray(p.outsources) ? p.outsources : []);
const outsourceAmountOf = (p) => outsourcesOf(p).reduce((s, x) => s + (Number(x.amount) || 0), 0);
// 案件で払うお金の合計＝担当編集者の委託費＋外注費（純利益＝請求額 − これ）
const feeOf = (p) => editorFeeOf(p) + outsourceAmountOf(p);
// 「¥5,000 × 3本」「¥1,000/分 × 12分」「¥1,000/分 × 12分 × 2本」
function priceFormula(p) {
  if (!isPerMinute(p)) return `${yen(p.unitPrice)} × ${p.count}本`;
  return `${yen(p.unitPrice)}/分 × ${minutesOf(p)}分${p.count > 1 ? ` × ${p.count}本` : ''}`;
}

function esc(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  }[c]));
}

// クライアント名から毎回同じ色を作る
function clientHue(name) {
  let h = 0;
  for (const ch of name) h = (h * 31 + ch.codePointAt(0)) >>> 0;
  return (h * 137) % 360;
}

// 選んだ色（#rrggbb）の上に載せる文字の色。白と黒のうち、はっきり読める方
function textOn(hex) {
  const [r, g, b] = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255).map((c) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
  return 0.2126 * r + 0.7152 * g + 0.0722 * b > 0.179 ? '#000000' : '#ffffff';
}

// クライアントの色 → style。#rrggbb は選んだ色のまま（0.44.0）、数は色相だけ（0.43.0 までに選んだ色と、名前から作る色）
const isHexColor = (c) => /^#[0-9a-f]{6}$/i.test(c);
const colorStyle = (c) => (isHexColor(c) ? `--pick:${c};--pick-text:${textOn(c)}` : `--hue:${Number(c) || 0}`);

const newId = () =>
  (crypto.randomUUID ? crypto.randomUUID() : Date.now().toString(36) + Math.random().toString(36).slice(2));

// 案件名の中の番号（#12・⑬・第3話・１２ など、最初に出る数）。無ければ null（0.33.0）
function titleNo(title) {
  const m = String(title ?? '').normalize('NFKC').match(/\d+/);
  return m ? Number(m[0]) : null;
}
// 納期の順。納期が同じなら案件名の番号の小さい順（番号の無い物は後ろ）、次に案件名
function byDueThenNo(a, b) {
  const d = (a.dueDate ?? '').localeCompare(b.dueDate ?? '');
  if (d) return d;
  const na = titleNo(a.title), nb = titleNo(b.title);
  if (na !== nb) return na == null ? 1 : nb == null ? -1 : na - nb;
  return String(a.title ?? '').localeCompare(String(b.title ?? ''), 'ja', { numeric: true });
}

// ---------- 項目ごとの変えた時刻（0.39.0） ----------
// どの記録（案件・請求書・作業枠・見積書・設定）にも fieldAt = { 項目: 変えた時刻 } を残し、同期で項目ごとに新しい方を選ぶ（sync.js の mergeRecord）。
// '*' は「この時刻に丸ごと入れ替えた」の印（読み込み）。設定のクライアントごとの物は「clientPrices/クライアント名」のように 1 段下まで分ける

const FIELD_META = new Set(['id', 'key', 'createdAt', 'updatedAt', 'changedBy', 'fieldAt']);
// 1 段下（クライアントごとなど）まで分けて合わせる設定。振込先・住所は半分ずつ混ざると困るので 1 かたまりのまま
const SETTINGS_SPLIT = new Set(['addressees', 'honorifics', 'billOptions', 'clientPrices', 'clientColors', 'clientLinks', 'clientIcons', 'clientIconFrom', 'clientFolders', 'clientVideos', 'billingRules', 'fileNameRules', 'recurring', 'recurDone']);
const NO_SPLIT = new Set();

const isPlainObject = (v) => !!v && typeof v === 'object' && !Array.isArray(v);

// 並び順に左右されない文字列（中身が同じかを比べる）
function stableJson(v) {
  return JSON.stringify(v ?? null, (k, x) => (isPlainObject(x) ? Object.fromEntries(Object.keys(x).sort().map((n) => [n, x[n]])) : x));
}

// prev より必ず後になる時刻（端末の時計がずれていても、後から変えた方が負けないように）
const laterThan = (prev, now) => (!prev || prev < now ? now : new Date(new Date(prev).getTime() + 1).toISOString());

// 2 つの記録にある項目の名前（split に入っている項目は「項目/下の名前」に分ける）
function fieldNames(a, b, split = NO_SPLIT) {
  const names = [];
  for (const k of new Set([...Object.keys(a), ...Object.keys(b)])) {
    if (FIELD_META.has(k)) continue;
    const pair = [a[k], b[k]];
    if (split.has(k) && pair.some(isPlainObject) && pair.every((v) => v == null || isPlainObject(v))) {
      for (const n of new Set(pair.flatMap((v) => Object.keys(v ?? {})))) names.push(`${k}/${n}`);
    } else names.push(k);
  }
  return names;
}

const splitName = (name) => { const i = name.indexOf('/'); return i < 0 ? [name] : [name.slice(0, i), name.slice(i + 1)]; };
const fieldValue = (r, name) => { const [k, n] = splitName(name); return n === undefined ? r[k] : r[k]?.[n]; };

// 記録の項目の印。fieldAt の '#' は、最後に印を付けた時の updatedAt。
// どの印よりも updatedAt が後なら、印を知らない古い版（0.38 以前）が変えた記録なので、丸ごと変えた（'*'）と見なす
function stampsOf(r) {
  const marks = r?.fieldAt ?? {};
  const times = Object.values(marks);
  return times.length && times.every((t) => t < (r.updatedAt ?? '')) ? { '*': r.updatedAt } : marks;
}

// その項目を変えた時刻（印が無ければ ''）
function fieldStamp(r, name) {
  let at = '';
  for (const [k, t] of Object.entries(stampsOf(r))) {
    if (t > at && (k === '*' || k === name || k.startsWith(`${name}/`) || name.startsWith(`${k}/`))) at = t;
  }
  return at;
}

// 記録を書き換えた時に呼ぶ：変わった項目に時刻を付ける。at は変えた時刻（Claude のパッチは now より前のことがある）
// 新しく作った記録には項目の印を付けない（作った時刻＝updatedAt で足りる）
function stampFields(old, next, now, { at = now, split = NO_SPLIT } = {}) {
  if (!old) return { ...next, updatedAt: now };
  const fieldAt = { ...stampsOf(old) };
  for (const name of fieldNames(old, next, split)) {
    if (stableJson(fieldValue(old, name)) !== stableJson(fieldValue(next, name))) fieldAt[name] = laterThan(fieldStamp(old, name), at);
  }
  const updatedAt = laterThan(old.updatedAt, now);
  return { ...next, fieldAt: { ...fieldAt, '#': updatedAt }, updatedAt };
}
