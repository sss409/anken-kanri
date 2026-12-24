// 請求の決まり（0.37.0）：動画を「何月分」にするか（クライアントごと）と、請求書 1 枚ずつの中身（どの動画を入れたか）
// 画面を使わない計算だけを置く。アプリ（app.js・invoice.js）と Claude 連携（claude-link.js）の両方が使う
// util.js（monthOf・shiftMonth）を先に読み込んでおくこと

// ---------- 何月分にするか ----------

// 決め方（settings.billingRules = { クライアント: { by, titleMonth } }）。決めていないクライアントは納期の月
const BILLING_BY = {
  due: '納期の月',
  draft: '初稿を出した月',
  done: '完了した月',
  start: '着手した月',
};

function billingRuleOf(settings, client) {
  const r = settings?.billingRules?.[client] ?? {};
  return { by: BILLING_BY[r.by] ? r.by : 'due', titleMonth: !!r.titleMonth };
}

// 決め方のひとこと（例：初稿を出した月（案件名に「○月」があればその月））
const billingRuleText = (rule) => BILLING_BY[rule.by] + (rule.titleMonth ? '（案件名に「○月」があればその月）' : '');

const monthNumber = (ym) => Number(ym.slice(0, 4)) * 12 + Number(ym.slice(5, 7));

// 案件名の「11月」「2026年11月」を読む。年が無ければ納期にいちばん近い年。「11月23日」のような日付は数えない
function titleMonthOf(title, dueDate) {
  const m = /(?:(\d{4})年\s*)?(?<!\d)(\d{1,2})月(?!\s*\d)/.exec(String(title ?? '').normalize('NFKC'));
  if (!m || Number(m[2]) < 1 || Number(m[2]) > 12) return null;
  const mm = String(Number(m[2])).padStart(2, '0');
  if (m[1]) return `${m[1]}-${mm}`;
  const due = monthOf(dueDate);
  const y = Number(due.slice(0, 4));
  return [y - 1, y, y + 1].map((n) => `${n}-${mm}`)
    .sort((a, b) => Math.abs(monthNumber(a) - monthNumber(due)) - Math.abs(monthNumber(b) - monthNumber(due)))[0];
}

// 決め方どおりの請求月。まだ日付が決まっていない間（初稿の前・完了の前）は納期の月を仮に入れる
function autoBilling(p, settings) {
  const rule = billingRuleOf(settings, p.client);
  const byTitle = rule.titleMonth ? titleMonthOf(p.title, p.dueDate) : null;
  if (byTitle) return { month: byTitle, from: 'title', provisional: false };
  const date = { due: p.dueDate, start: p.startDate, done: p.completedAt, draft: p.draftAt || p.completedAt }[rule.by];
  return { month: monthOf(date || p.dueDate), from: rule.by, provisional: !date };
}

// 手で決めた請求月か。0.36 までの案件には印が無いので、納期の月と違えば手で決めた物とみなす
const isBillingManual = (p) => (p.billingManual == null ? p.billingMonth !== monthOf(p.dueDate) : !!p.billingManual);

const BILLING_WATCH = ['client', 'title', 'startDate', 'dueDate', 'draftAt', 'completedAt', 'status'];

// 案件が変わった時の請求月。手で決めた物・もう請求書に入れた物・関係の無い項目だけ変わった時は動かさない
function withAutoBilling(p, old, settings, billed) {
  const manual = p.billingManual == null ? isBillingManual(old ?? p) : p.billingManual;
  if (!p.dueDate || manual || billed.has(p.id)) return p;
  if (old && BILLING_WATCH.every((k) => (old[k] ?? null) === (p[k] ?? null))) return p;
  const { month } = autoBilling(p, settings);
  return month === p.billingMonth && p.billingManual === false ? p : { ...p, billingMonth: month, billingManual: false };
}

// 決め方を変えた後、そのクライアントの案件を決め方どおりの月にそろえる（返り値は月の変わる案件だけ）
function rebillClient(projects, invoices, settings, client) {
  const billed = billedProjectIds(projects, invoices);
  return projects.filter((p) => p.client === client)
    .map((p) => ({ p, np: withAutoBilling(p, null, settings, billed) }))
    .filter(({ p, np }) => p.billingMonth !== np.billingMonth).map(({ np }) => np);
}

// ---------- 消費税（0.65.0） ----------
// 請求書 1 枚の合計に対して計算し、端数は切り捨てる。案件ごとの金額・ディレクタータブは税抜のまま
// Claude 連携（tools/claude-link/anken_bills.py）も同じ計算。直したら両方そろえる

const TAX_RATE = 10;
const TAX_MODES = { none: 'なし', add: '10%を足す', in: '込み（内税）' };

// 設定・見積書・請求の記録の taxMode を読む（無い・知らない値は「なし」）
const taxModeOf = (x) => (Object.hasOwn(TAX_MODES, x?.taxMode ?? '') ? x.taxMode : 'none');

// 請求書・見積書に載せる合計。「なし」の時は tax を付けない（0.64 までの控えと同じ形）
function withTax(sum, mode) {
  if (mode === 'add') {
    const amount = Math.floor((sum * TAX_RATE) / 100);
    return { total: sum + amount, tax: { mode, rate: TAX_RATE, subtotal: sum, amount } };
  }
  if (mode === 'in') {
    const amount = Math.floor((sum * TAX_RATE) / (100 + TAX_RATE));
    return { total: sum, tax: { mode, rate: TAX_RATE, subtotal: sum - amount, amount } };
  }
  return { total: sum };
}

// 用紙と CSV の合計の行（[見出し, 金額]）
function taxLines(d) {
  const t = d.tax;
  if (!t) return [['合計金額', d.total]];
  if (t.mode === 'add') return [['小計', t.subtotal], [`消費税（${t.rate}%）`, t.amount], ['合計金額', d.total]];
  return [['合計金額', d.total], [`うち消費税（${t.rate}%）`, t.amount]];
}

// ---------- 請求のしかた：消費税・インボイス調整費・源泉徴収税額（0.67.0 で計算の順番を変えた） ----------
// クライアントごとに覚える：settings.billOptions = { クライアント: { group, taxMode, withhold, adjust, pct, yen, due } }
//   group＝同じ単価の動画を 1 行にまとめる（決めていなければまとめる）、taxMode＝消費税（無ければ共通の settings.taxMode）、
//   adjust＝インボイス調整費（none／pct＝単価の pct %／amount＝決まった額）、withhold＝源泉徴収税額を引く、due＝お支払期限の決め方
// 計算の順：小計 → インボイス調整費を引く → 消費税 → 合計 → 源泉徴収税額を引く。見積書も同じ
// 0.66 は合計から「消費税の rate %」か「yen 円」を引いていた（adjust が rate／yen）。その時に請求した分は前の計算のまま出す
// Claude 連携（anken_bills.py）も同じ計算。直したら両方そろえる

const ADJUST_MODES = { none: 'なし', pct: '単価の%', amount: '金額', rate: '消費税の割合（0.66）', yen: '金額（0.66）' };
const ADJUST_PCT = 3; // 消費税 10% のうち、相手が控除できない 30%（2026-10〜2028-09）＝税抜の単価の 3%
const OLD_ADJUST_RATE = 30;
const isOldAdjust = (cut) => cut.adjust === 'rate' || cut.adjust === 'yen';

const wholeNumber = (v, fallback, max) => {
  const n = v == null || v === '' ? NaN : Number(v);
  return Number.isFinite(n) ? Math.min(max, Math.max(0, Math.floor(n))) : fallback;
};
// % は小数第 1 位まで
const percentOf = (v, fallback) => {
  const n = v == null || v === '' ? NaN : Number(v);
  return Number.isFinite(n) ? Math.min(100, Math.max(0, Math.floor(n * 10 + 0.5) / 10)) : fallback;
};

// 差し引く物の決め方だけを読む（控え・請求の記録・見積書のどれからでも）
const cutOf = (x) => ({
  withhold: !!x?.withhold,
  adjust: Object.hasOwn(ADJUST_MODES, x?.adjust ?? '') ? x.adjust : 'none',
  pct: percentOf(x?.pct, ADJUST_PCT),
  rate: wholeNumber(x?.rate, OLD_ADJUST_RATE, 100),
  yen: wholeNumber(x?.yen, 0, 1e9),
});
const hasCut = (cut) => cut.withhold || cut.adjust !== 'none';

// これから作る請求書の、このクライアントの決め方。0.66 で決めた「消費税の 30%」は、同じくらいの額になる「単価の 3%」に読み替える
const billOptionsOf = (settings, client) => {
  const o = settings?.billOptions?.[client];
  const cut = cutOf(o);
  if (o?.pct == null && o?.rate != null) cut.pct = percentOf(cut.rate / 10, ADJUST_PCT);
  cut.adjust = { rate: 'pct', yen: 'amount' }[cut.adjust] ?? cut.adjust;
  return { group: o?.group !== false, ...cut };
};
const clientTaxMode = (settings, client) => taxModeOf(settings?.billOptions?.[client]?.taxMode ? settings.billOptions[client] : settings);

// 報酬の源泉徴収税額：100 万円まで 10.21%、超えた分は 20.42%。1 円未満は切り捨て
const withholdingOf = (base) => (base <= 1e6 ? Math.floor((base * 1021) / 10000) : Math.floor(((base - 1e6) * 2042) / 10000) + 102100);

// 請求書・見積書 1 枚の額。total は差し引いた後（振り込まれる額）、cut.gross が源泉徴収を引く前の合計、cut.base が調整費を引く前の小計
// 源泉徴収は、調整費を引いた後の額（消費税を分けて書いた時は税抜）にかける
function billAmounts(sum, mode, cut) {
  if (!hasCut(cut)) return withTax(sum, mode);
  if (isOldAdjust(cut)) return oldBillAmounts(sum, mode, cut);
  const adjustAmount = Math.min(sum, { none: 0, pct: Math.floor((sum * Math.round(cut.pct * 10)) / 1000), amount: cut.yen }[cut.adjust]);
  const d = withTax(sum - adjustAmount, mode);
  const withholdAmount = cut.withhold ? withholdingOf(d.tax ? d.tax.subtotal : d.total) : 0;
  return { ...d, total: d.total - withholdAmount, cut: { ...cut, base: sum, gross: d.total, adjustAmount, withholdAmount } };
}

// 0.66 で請求した分の計算（調整費を、消費税を足した後の合計から引く）
function oldBillAmounts(sum, mode, cut) {
  const d = withTax(sum, mode);
  const tax = d.tax ? d.tax.amount : Math.floor((sum * TAX_RATE) / (100 + TAX_RATE));
  const adjustAmount = Math.min(d.total, cut.adjust === 'rate' ? Math.floor((tax * cut.rate) / 100) : cut.yen);
  const withholdAmount = cut.withhold ? withholdingOf(d.tax ? d.tax.subtotal : sum) : 0;
  return { ...d, total: d.total - adjustAmount - withholdAmount, cut: { ...cut, gross: d.total, adjustAmount, withholdAmount } };
}

// 用紙と CSV の合計の行（[見出し, 金額]）。netLabel は源泉徴収を引いた後の行の見出し
const NET_LABEL = '差引ご請求額';
function totalLines(d, netLabel = NET_LABEL) {
  const c = d.cut;
  if (!c) return taxLines(d);
  let lines = taxLines({ ...d, total: c.gross });
  if (isOldAdjust(c)) lines.push([c.adjust === 'rate' ? `インボイス調整費（消費税の${c.rate}%）` : 'インボイス調整費', -c.adjustAmount]);
  else if (c.adjust !== 'none') {
    if (d.tax?.mode === 'add') lines[0] = ['調整後の小計', d.tax.subtotal];
    lines = [['小計', c.base], [c.adjust === 'pct' ? `インボイス調整費（${c.pct}%）` : 'インボイス調整費', -c.adjustAmount], ...lines];
  }
  if (c.withhold) lines.push(['源泉徴収税額', -c.withholdAmount]);
  return c.withhold || isOldAdjust(c) ? [...lines, [netLabel, d.total]] : lines;
}
// 太字にする行（＝請求する額）の見出し
const finalLabel = (d, netLabel = NET_LABEL) => (d.cut && (d.cut.withhold || isOldAdjust(d.cut)) ? netLabel : '合計金額');

// 請求書 1 枚の差し引き：まだ請求していない分は今の設定、請求した分はその時の扱いのまま
const billCut = (b, settings) => cutOf(b.type === 'open' ? billOptionsOf(settings, b.client) : b.cut);
const billAmountOf = (b, sum, settings) => billAmounts(sum, billTaxMode(b, settings), billCut(b, settings)).total;

// お支払期限の決め方 due = { m: 何か月後, d: 日（0 は末日） }。決めていなければ翌月の末日。baseMonth は請求月（案件別は作る日の月）
function dueDateOf(settings, client, baseMonth) {
  const r = settings?.billOptions?.[client]?.due;
  const ok = Number.isInteger(r?.m) && r.m >= 0 && r.m <= 12 && Number.isInteger(r?.d) && r.d >= 0 && r.d <= 31;
  const ym = shiftMonth(baseMonth, ok ? r.m : 1);
  const last = new Date(Number(ym.slice(0, 4)), Number(ym.slice(5, 7)), 0).getDate();
  return `${ym}-${String(ok && r.d ? Math.min(r.d, last) : last).padStart(2, '0')}`;
}

// 入れた期限から決め方を読む（請求月より前・1 年より後は覚えない）
function dueRuleOf(baseMonth, due) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(due ?? '')) return null;
  const m = monthNumber(due) - monthNumber(baseMonth);
  if (m < 0 || m > 12) return null;
  const last = new Date(Number(due.slice(0, 4)), Number(due.slice(5, 7)), 0).getDate();
  const d = Number(due.slice(8, 10));
  return { m, d: d === last ? 0 : d };
}

// ---------- 明細 ----------

const projectLabel = (p) => p.title || `${KIND_LABEL[p.kind]}動画編集`;
const GROUP_KIND = { short: 'shorts', long: '横動画' };

// 1 案件 1 行。1分あたりの案件は「数量＝尺の合計（分）・単価＝1分あたり」
function projectItem(p) {
  const kind = KIND_LABEL[p.kind];
  const perMin = isPerMinute(p);
  const what = perMin ? `${kind}・${minutesOf(p)}分${p.count > 1 ? `×${p.count}本` : ''}` : kind;
  return {
    name: p.title ? `${p.title}（${what}）` : perMin ? `${projectLabel(p)}（${minutesOf(p)}分${p.count > 1 ? `×${p.count}本` : ''}）` : projectLabel(p),
    qty: unitsOf(p), price: p.unitPrice, amount: baseAmountOf(p),
  };
}

// 請求書の明細。groupMonth（"2026-12"）を渡すと、同じ種類・同じ単価の動画が 2 件以上ある時に
// 「12月分動画制作費 shorts」の 1 行にまとめ、数量を本数の合計にする。同じ追加料金も 1 行にまとめる
function billItems(projects, groupMonth = null) {
  const extraItem = (p, x) => ({
    name: p.title ? `${x.name}（${p.title}）` : x.name, qty: x.qty, price: x.price, amount: (Number(x.price) || 0) * (Number(x.qty) || 0),
  });
  let rows = projects.flatMap((p) => [
    { key: isPerMinute(p) || !Number(p.unitPrice) ? null : `v|${p.kind}|${Number(p.unitPrice)}`, name: `${Number(groupMonth?.slice(5, 7))}月分動画制作費 ${GROUP_KIND[p.kind]}`, item: projectItem(p) },
    ...extrasOf(p).map((x) => ({ key: `x|${x.name}|${Number(x.price) || 0}`, name: x.name, item: extraItem(p, x) })),
  ]);
  const size = new Map();
  if (groupMonth) for (const { key } of rows) if (key) size.set(key, (size.get(key) ?? 0) + 1);
  // まとめる時は、動画の行を先に、追加料金を後に置く
  if ([...size.values()].some((n) => n > 1)) rows = [...rows.filter((r) => !r.key?.startsWith('x|')), ...rows.filter((r) => r.key?.startsWith('x|'))];
  const made = new Map();
  const items = [];
  for (const { key, name, item } of rows) {
    if (!((size.get(key) ?? 0) > 1)) { items.push(item); continue; }
    const g = made.get(key);
    if (g) { g.qty += Number(item.qty) || 0; g.amount += item.amount; continue; }
    const first = { ...item, name, qty: Number(item.qty) || 0 };
    made.set(key, first);
    items.push(first);
  }
  return items.map((it, i) => ({ no: i + 1, ...it }));
}

// 控え（発行した請求書）の税の扱い
const snapshotTaxMode = (snap) => taxModeOf({ taxMode: snap?.data?.tax?.mode });

// 請求書 1 枚の税の扱い：まだ請求していない分は今の設定、請求した分はその時の扱いのまま
const billTaxMode = (b, settings) => (b.type === 'open' ? clientTaxMode(settings, b.client) : b.taxMode ?? 'none');

// ---------- 請求書 1 枚ずつ ----------
// 請求の記録（invoices）のキー：1 枚目は「YYYY-MM|クライアント」（今まで通り）、追加の請求書は「YYYY-MM|クライアント|2」…
// 発行か入金の付いた記録には、入れた動画を projectIds に残す。あとから増えた動画は未請求のまま残る

const billKey = (month, client, no = 1) => `${month}|${client}${no > 1 ? `|${no}` : ''}`;

function parseBillKey(key) {
  const m = /^(\d{4}-\d{2})\|(.+?)(?:\|(\d+))?$/.exec(key ?? '');
  return m ? { month: m[1], client: m[2], no: Number(m[3] ?? 1) } : null;
}

const blankInvoice = (key) => {
  const { month, client } = parseBillKey(key);
  return { key, month, client, invoicedAt: null, paidAt: null };
};

// 発行か入金が付いている記録（＝中身が決まった請求書）
const isActiveInvoice = (r) => !!(r && (r.invoicedAt || r.paidAt));

// その記録に入っている動画。projectIds の無い昔の記録は、その月・そのクライアントの全部
function projectsOfInvoice(r, projects) {
  const { month, client } = parseBillKey(r.key) ?? r;
  const inMonth = projects.filter((p) => p.billingMonth === month && p.client === client);
  if (!Array.isArray(r.projectIds)) return inMonth;
  const ids = new Set(r.projectIds);
  return inMonth.filter((p) => ids.has(p.id));
}

// もう請求書に入っている案件の id（案件別に発行した物も）
function billedProjectIds(projects, invoices) {
  const ids = new Set(projects.filter((p) => p.invoicedAt || p.paidAt).map((p) => p.id));
  for (const r of invoices) if (isActiveInvoice(r)) for (const p of projectsOfInvoice(r, projects)) ids.add(p.id);
  return ids;
}

// その月・そのクライアントの請求書の並び：発行・入金の付いた請求書 → 案件別の請求書 → まだ請求していない分
// 返り値の 1 枚: { type: 'month'|'project'|'open', key, projectId, month, client, projects, invoicedAt, paidAt }
function billsOf(projects, invoices, month, client) {
  const recs = [...invoices].map((r) => ({ r, k: parseBillKey(r.key) }))
    .filter(({ k }) => k && k.month === month && k.client === client).sort((a, b) => a.k.no - b.k.no);
  let rest = projects.filter((p) => p.billingMonth === month && p.client === client);
  const bills = [];
  const used = new Set();
  for (const { r, k } of recs) {
    if (!isActiveInvoice(r)) continue;
    used.add(k.no);
    const mine = projectsOfInvoice(r, rest);
    if (!mine.length) continue;
    const ids = new Set(mine.map((p) => p.id));
    rest = rest.filter((p) => !ids.has(p.id));
    const single = mine.every((p) => p.invoicedAt) ? mine.map((p) => p.invoicedAt).sort().at(-1) : null;
    bills.push({ type: 'month', key: r.key, projectId: null, month, client, projects: mine, invoicedAt: r.invoicedAt || single, paidAt: r.paidAt ?? null,
      taxMode: r.invoicedAt && r.snapshot ? snapshotTaxMode(r.snapshot) : taxModeOf(r),
      cut: cutOf(r.invoicedAt && r.snapshot ? r.snapshot.data?.cut : r.billCut) });
  }
  for (const p of rest.filter((x) => x.invoicedAt || x.paidAt)) {
    bills.push({ type: 'project', key: null, projectId: p.id, month, client, projects: [p], invoicedAt: p.invoicedAt ?? null, paidAt: p.paidAt ?? null,
      taxMode: p.invoicedAt ? snapshotTaxMode(p.invoiceSnapshot) : 'none', cut: cutOf(p.invoicedAt ? p.invoiceSnapshot?.data?.cut : null) });
  }
  rest = rest.filter((p) => !p.invoicedAt && !p.paidAt);
  if (rest.length) {
    let no = 1;
    while (used.has(no)) no += 1;
    bills.push({ type: 'open', key: billKey(month, client, no), projectId: null, month, client, projects: rest, invoicedAt: null, paidAt: null });
  }
  return bills;
}

// その月・そのクライアントの、まだ請求していない動画
const openProjects = (projects, invoices, month, client) =>
  billsOf(projects, invoices, month, client).find((b) => b.type === 'open')?.projects ?? [];

// 今、請求書に入れてよい動画（決め方の日が来た物）。1 本も無ければ全部
function readyToBill(projects, settings) {
  const ready = projects.filter((p) => p.status === 'done' || (billingRuleOf(settings, p.client).by === 'draft' && p.draftAt));
  return ready.length ? ready : projects;
}

// 発行・入金が付いたのに中身（projectIds）の無い記録を、今その月にある動画で固定する（0.36 までの記録・古い版が付けた物）
// 時刻は元の 1 ミリ秒だけ後にする（ほかの端末の本当に新しい変更には負けるように）
function freezeInvoices(projects, invoices) {
  return invoices.map((r) => {
    if (!isActiveInvoice(r) || Array.isArray(r.projectIds) || !parseBillKey(r.key)) return r;
    const at = new Date(new Date(r.updatedAt || 0).getTime() + 1).toISOString();
    const taken = new Set(invoices.filter((x) => x !== r && isActiveInvoice(x) && Array.isArray(x.projectIds)).flatMap((x) => x.projectIds));
    return { ...r, projectIds: projectsOfInvoice(r, projects).filter((p) => !taken.has(p.id)).map((p) => p.id), updatedAt: at };
  });
}

// 発行・入金を書き換えた後の形。両方とも未に戻ったら中身を外して「未請求」に戻す
function withInvoicePatch(r, patch, projects, settings) {
  const nr = { ...r, ...patch };
  if (!isActiveInvoice(nr)) {
    nr.projectIds = null;
    if (nr.taxMode) nr.taxMode = null;
    if (nr.billCut) nr.billCut = null;
    return nr;
  }
  // 請求した時の税の扱いを残す（あとで設定を変えても、請求した額は変わらない）
  const client = parseBillKey(r.key)?.client;
  const mode = patch.snapshot ? snapshotTaxMode(patch.snapshot) : isActiveInvoice(r) ? taxModeOf(r) : clientTaxMode(settings, client);
  if (mode !== taxModeOf(r)) nr.taxMode = mode;
  const cut = cutOf(patch.snapshot ? patch.snapshot.data?.cut : isActiveInvoice(r) ? r.billCut : billOptionsOf(settings, client));
  if (hasCut(cut) || r.billCut) nr.billCut = hasCut(cut) ? cut : null;
  if (!Array.isArray(nr.projectIds)) nr.projectIds = readyToBill(projects, settings).map((p) => p.id);
  return nr;
}
