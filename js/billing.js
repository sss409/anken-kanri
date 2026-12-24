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

// 控え（発行した請求書）の税の扱い
const snapshotTaxMode = (snap) => taxModeOf({ taxMode: snap?.data?.tax?.mode });

// 請求書 1 枚の税の扱い：まだ請求していない分は今の設定、請求した分はその時の扱いのまま
const billTaxMode = (b, settings) => (b.type === 'open' ? taxModeOf(settings) : b.taxMode ?? 'none');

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
      taxMode: r.invoicedAt && r.snapshot ? snapshotTaxMode(r.snapshot) : taxModeOf(r) });
  }
  for (const p of rest.filter((x) => x.invoicedAt || x.paidAt)) {
    bills.push({ type: 'project', key: null, projectId: p.id, month, client, projects: [p], invoicedAt: p.invoicedAt ?? null, paidAt: p.paidAt ?? null,
      taxMode: p.invoicedAt ? snapshotTaxMode(p.invoiceSnapshot) : 'none' });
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
    return nr;
  }
  // 請求した時の税の扱いを残す（あとで設定を変えても、請求した額は変わらない）
  const mode = patch.snapshot ? snapshotTaxMode(patch.snapshot) : isActiveInvoice(r) ? taxModeOf(r) : taxModeOf(settings);
  if (mode !== taxModeOf(r)) nr.taxMode = mode;
  if (!Array.isArray(nr.projectIds)) nr.projectIds = readyToBill(projects, settings).map((p) => p.id);
  return nr;
}
