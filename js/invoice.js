// 請求書を作る：docs/請求書テンプレート.csv と同じ並びで、画面で確かめて PDF（印刷）か CSV で保存する
// 作り方は 2 通り：クライアント別（請求月の案件をまとめて・月末請求）と、案件別（単発の案件 1 件だけ）
// 宛名・自分の名前・住所・電話番号・メールアドレス・振込先・備考は設定として保存し、同期する
// 保存した請求書は「控え」としてそのままの中身を残し、あとから見られる
//   クライアント別は請求状態のレコード（invoices）の snapshot、案件別は案件の invoiceSnapshot に入れる（どちらも同期される）

const INVOICE_ROWS = 20; // テンプレートの明細の行数（多いときは行を足す）

// ---------- 設定 ----------

function loadSettingsLocal() {
  try { return JSON.parse(localStorage.getItem('invoiceSettings') || 'null'); } catch { return null; }
}

function saveSettingsLocal(s) {
  state.settings = s;
  try { localStorage.setItem('invoiceSettings', JSON.stringify(s)); } catch { /* 保存できなくても同期側には残る */ }
}

function updateSettings(patch) {
  const cur = state.settings ?? { myName: '', bankInfo: {}, myAddressInfo: {}, note: '', addressees: {} };
  saveSettingsLocal(stampFields(cur, { ...cur, ...patch }, nowIso(), { split: SETTINGS_SPLIT }));
  scheduleSync();
}

// ---------- 中身 ----------

// 開いている請求書。mode は 'month'（クライアント別）か 'project'（案件別）、'quote' は見積書（quote.js・0.29.0）。snapshot があるときは控えを見ている
const inv = { mode: null, month: null, client: null, projectId: null, snapshot: null,
  key: null, picked: null }; // key＝請求の記録のキー（クライアント別）、picked＝この請求書に入れる動画の id

const KIND_NAME = { month: 'クライアント別（月末まとめ）', project: '案件別（単発）', quote: '見積書' };

// "2026-04-30" → "2026年04月30日"（テンプレートの書き方）
const jpDate = (s) => (s ? `${s.slice(0, 4)}年${s.slice(5, 7)}月${s.slice(8, 10)}日` : '');

function monthEnd(ym) {
  const d = parseDate(`${shiftMonth(ym, 1)}-01`);
  d.setDate(0);
  return fmtDate(d);
}

function invoiceProjects() {
  if (inv.mode === 'project') {
    const p = byId(inv.projectId);
    return p ? [p] : [];
  }
  return pickableProjects().filter((p) => inv.picked.has(p.id));
}

// この請求書に入れられる動画：今入っている物と、まだ請求していない物
function pickableProjects() {
  const bills = billsFor(inv.month, inv.client);
  return bills.filter((b) => b.key === inv.key || b.type === 'open').flatMap((b) => b.projects).sort(byDueThenNo);
}

// 最初に選んでおく動画：発行・入金の付いた請求書ならその中身、まだなら請求してよい物（終わった物。無ければ全部）
function defaultPicked() {
  const bill = billsFor(inv.month, inv.client).find((b) => b.key === inv.key);
  if (!bill) return new Set();
  return new Set((bill.type === 'open' ? readyToBill(bill.projects, state.settings) : bill.projects).map((p) => p.id));
}

// 「この請求書に入れる動画」の一覧（クライアント別の請求書だけ）
function renderInvoicePick() {
  const list = inv.mode === 'month' ? pickableProjects() : [];
  $('iv-pick').hidden = !list.length;
  $('iv-pick-list').innerHTML = list.map((p) => `
    <label><input type="checkbox" data-pick="${esc(p.id)}" ${inv.picked.has(p.id) ? 'checked' : ''}>
      <span class="grow">${esc(projectLabel(p))}${p.status === 'done' ? '' : ' <small class="muted">（未完了）</small>'}</span><span class="num">${yen(amountOf(p))}</span></label>`).join('');
}

// 明細。クライアント別の請求書は、同じ単価の動画を 1 行にまとめられる（クライアントごとに選ぶ。billing.js の billItems）
const groupMonthOf = (group) => (group && inv.mode === 'month' ? inv.month : null);
const invoiceItems = (group = $('iv-group').checked) => billItems(invoiceProjects(), groupMonthOf(group));

// 入力欄と案件から、請求書に載せる中身を作る（住所・振込先は行に分けた配列）
function invoiceData() {
  const items = invoiceItems();
  return {
    to: $('iv-to').value.trim(),
    honorific: currentHonorific(),
    myName: $('iv-myname').value.trim(),
    address: addressLines(readGroup('iv-addr', 'addr')),
    tel: $('iv-tel').value.trim(),
    mail: $('iv-mail').value.trim(),
    issue: $('iv-issue').value,
    due: $('iv-due').value,
    bank: bankLines(readGroup('iv-bank', 'bank')),
    note: $('iv-note').value.trim(),
    items,
    ...billAmounts(items.reduce((s, it) => s + it.amount, 0), pickedTax('iv-tax'), pickedCut('iv')),
  };
}

// 見ている中身（控えならそのまま、作っている途中なら入力欄から）
const currentData = () => (inv.mode === 'quote' ? quoteData() : inv.snapshot?.data ?? invoiceData());

// 宛名の敬称：個人あては「様」、会社・団体あては「御中」（クライアントごとに覚える。0.8.1 までの控えは「様」）
const honorificOf = (d) => d.honorific ?? '様';
const currentHonorific = () => $('iv-honorific').querySelector('.active')?.dataset.honorific ?? '様';

// 消費税の選択（請求書はクライアントごとの設定に、見積書はその見積書に残す）
const pickedTax = (id) => taxModeOf({ taxMode: $(id).querySelector('.active')?.dataset.tax });

function setTax(id, mode) {
  for (const b of $(id).querySelectorAll('button')) {
    b.classList.toggle('active', b.dataset.tax === mode);
    b.setAttribute('aria-pressed', String(b.dataset.tax === mode));
  }
}

// 源泉徴収税額・インボイス調整費（請求書は iv-、見積書は qt- の欄。中身は同じ）
const pickedAdjust = (pre) => $(`${pre}-adjust`).querySelector('.active')?.dataset.adjust ?? 'none';
const pickedCut = (pre) => cutOf({
  withhold: $(`${pre}-withhold`).checked, adjust: pickedAdjust(pre), pct: $(`${pre}-adjust-pct`).value, yen: $(`${pre}-adjust-yen`).value,
});

function setAdjust(pre, mode) {
  for (const b of $(`${pre}-adjust`).querySelectorAll('button')) {
    b.classList.toggle('active', b.dataset.adjust === mode);
    b.setAttribute('aria-pressed', String(b.dataset.adjust === mode));
  }
  $(`${pre}-adjust-pct-row`).hidden = mode !== 'pct';
  $(`${pre}-adjust-yen-row`).hidden = mode !== 'amount';
}

function showCut(pre, cut) {
  $(`${pre}-withhold`).checked = cut.withhold;
  $(`${pre}-adjust-pct`).value = cut.pct;
  $(`${pre}-adjust-yen`).value = cut.yen || '';
  setAdjust(pre, cut.adjust);
}

function showBillOptions() {
  const o = billOptionsOf(state.settings, inv.client);
  $('iv-options-client').textContent = inv.client;
  $('iv-group-row').hidden = inv.mode !== 'month';
  $('iv-group').checked = o.group;
  setTax('iv-tax', clientTaxMode(state.settings, inv.client));
  showCut('iv', o);
}

// 請求のしかたを、このクライアントの分として覚える（次の月の請求書・見積書も同じになる）
function saveBillOptions(patch = {}) {
  const all = state.settings?.billOptions ?? {};
  const o = { ...all[inv.client], group: $('iv-group').checked, taxMode: pickedTax('iv-tax'), ...pickedCut('iv'), ...patch };
  updateSettings({ billOptions: { ...all, [inv.client]: o } });
  renderAll(); // 請求タブの、まだ請求していない分の額も変わる
}

function setHonorific(h) {
  for (const b of $('iv-honorific').querySelectorAll('button')) b.classList.toggle('active', b.dataset.honorific === h);
}

// ---------- 項目に分けた入力（住所・お振込先） ----------

// data-addr / data-bank の付いた欄をまとめて読み書きする
function readGroup(groupId, key) {
  const v = {};
  for (const el of $(groupId).querySelectorAll(`[data-${key}]`)) v[el.dataset[key]] = el.value.trim();
  return v;
}

function writeGroup(groupId, key, values) {
  for (const el of $(groupId).querySelectorAll(`[data-${key}]`)) {
    el.value = values[el.dataset[key]] ?? (el.tagName === 'SELECT' ? el.options[0].value : '');
  }
}

// 請求書に載せる住所：「〒000-0000」「東京都〇〇市〇〇 1-2-3」「〇〇マンション 101」（空の項目は詰める）
function addressLines(a) {
  return [a.zip ? `〒${a.zip}` : '', `${a.pref ?? ''}${a.city ?? ''}`, a.building ?? ''].filter(Boolean);
}

// 請求書に載せる振込先 2 行：「〇〇銀行 〇〇支店　普通 1234567」「口座名義：〇〇」（空の項目は詰める）
function bankLines(b) {
  const line1 = [[b.bank, b.branch].filter(Boolean).join(' '), b.number ? `${b.type} ${b.number}` : ''].filter(Boolean).join('　');
  const line2 = b.holder ? `口座名義：${b.holder}` : '';
  return [line1, line2].filter(Boolean);
}

// ---------- ファイル名の決まり（請求タブで変えられる） ----------
// {要素} を並べた文字列。元の決まりはこれまでの請求書の名前と同じ
// クライアント別：5月分請求書_自分の名前_〇〇様　／　案件別：請求書_案件名_自分の名前_〇〇様（会社あては〇〇御中）
const DEFAULT_NAME_RULES = {
  month: '{請求月}月分請求書_{自分の名前}_{宛名}',
  project: '請求書_{動画名}_{自分の名前}_{宛名}',
};
// 入れられる要素（ボタンの順）
const NAME_TOKENS = [
  ['クライアント', 'クライアント名'],
  ['宛名', '宛名＋様／御中'],
  ['自分の名前', '作業者名（請求書の自分の名前）'],
  ['活動名', '自分の活動名（屋号など）'],
  ['動画名', '案件名（月末まとめは並べる）'],
  ['請求月', '請求月の月（例：11）'],
  ['年', '請求月の年（例：2026）'],
  ['発効日', '発効日（例：20261130）'],
  ['種別', 'ショート・ロング'],
  ['担当編集者', '担当編集者（ディレクター機能）'],
];

const nameRules = () => ({ ...DEFAULT_NAME_RULES, ...(state.settings?.fileNameRules ?? {}) });

// 要素の中身を入れて、ファイル名に使えない文字を直す。空の要素で区切りが続いたら 1 つにまとめる
function applyNameRule(rule, values) {
  const name = rule.replace(/\{([^{}]+)\}/g, (m, k) => (k in values ? values[k] : m))
    .replace(/[\\/:*?"<>|]/g, '_')
    .replace(/([_\-・ 　])\1+/g, '$1')
    .replace(/^[_\-・ 　]+|[_\-・ 　]+$/g, '');
  return name || '請求書';
}

// 動画名などは、月末まとめでは案件を並べる（多いときは「ほか〇件」）
function joinNames(list) {
  const u = [...new Set(list.filter(Boolean))];
  return u.length > 3 ? `${u.slice(0, 2).join('・')}ほか${u.length - 2}件` : u.join('・');
}

function nameValues(d) {
  const ps = invoiceProjects();
  return {
    クライアント: inv.client ?? '',
    宛名: `${d.to}${honorificOf(d)}`,
    自分の名前: d.myName || '自分の名前',
    活動名: state.settings?.activityName ?? '',
    動画名: inv.mode === 'project' ? projectLabel(byId(inv.projectId)) : joinNames(ps.map((p) => p.title)),
    請求月: String(Number(inv.month.slice(5))),
    年: inv.month.slice(0, 4),
    発効日: (d.issue ?? '').replaceAll('-', ''),
    種別: joinNames(ps.map((p) => KIND_LABEL[p.kind])),
    担当編集者: joinNames(ps.map((p) => p.editor)),
  };
}

function invoiceFileName(d) {
  if (inv.mode === 'quote') return quoteFileName(d);
  if (inv.snapshot) return inv.snapshot.fileName;
  const name = applyNameRule(nameRules()[inv.mode === 'project' ? 'project' : 'month'], nameValues(d));
  // 同じ月の追加の請求書は、1 枚目のファイルを上書きしないように番号を付ける
  const no = inv.mode === 'month' ? parseBillKey(inv.key)?.no ?? 1 : 1;
  return no > 1 ? `${name}_追加${no}` : name;
}

// 請求タブの一番上のボタン（いまの決まりで付く名前の例を出す）。押すとファイル名の画面へ
let lastRuleInput = 'rule-month';

function renderRulesLink() {
  $('rules-link-text').textContent = `例：${previewName('month')}.pdf（押すと決まり・自分の名前・活動名を変えられます）`;
}

function openRules() {
  $('rule-myname').value = state.settings?.myName ?? '';
  $('rule-activity').value = state.settings?.activityName ?? '';
  renderNameRules();
  openPage('rules-view');
}

function closeRules() {
  closePage('rules-view');
  renderAll();
}

function renderNameRules() {
  const rules = nameRules();
  for (const key of ['month', 'project']) {
    const input = $(`rule-${key}`);
    if (document.activeElement !== input) input.value = rules[key];
  }
  $('rule-tokens').innerHTML = NAME_TOKENS
    .map(([k, tip]) => `<button type="button" class="chip-btn" data-rule-token="${k}" title="${esc(tip)}">＋ ${k}</button>`).join('');
  renderRulePreviews();
}

function previewName(key, rule) {
  const m = state.billMonth;
  const sample = {
    クライアント: '〇〇チャンネル', 宛名: '〇〇チャンネル様', 自分の名前: state.settings?.myName || '自分の名前',
    活動名: state.settings?.activityName || '活動名',
    動画名: '#12 雑談ショート', 請求月: String(Number(m.slice(5))), 年: m.slice(0, 4),
    発効日: monthEnd(m).replaceAll('-', ''), 種別: 'ショート', 担当編集者: '田中',
  };
  return applyNameRule(rule || nameRules()[key], sample);
}

function renderRulePreviews() {
  for (const key of ['month', 'project']) {
    $(`rule-${key}-preview`).textContent = `${previewName(key, $(`rule-${key}`).value || DEFAULT_NAME_RULES[key])}.pdf`;
  }
}

function bindNameRules() {
  $('btn-open-rules').addEventListener('click', openRules);
  $('rules-close').addEventListener('click', closeRules);
  // 自分の名前（請求書と同じ）・活動名。入れたらその場で保存
  $('rule-myname').addEventListener('input', (e) => { updateSettings({ myName: e.target.value.trim() }); renderRulePreviews(); });
  $('rule-activity').addEventListener('input', (e) => { updateSettings({ activityName: e.target.value.trim() }); renderRulePreviews(); });
  for (const key of ['month', 'project']) {
    const input = $(`rule-${key}`);
    input.addEventListener('focus', () => { lastRuleInput = input.id; });
    input.addEventListener('input', renderRulePreviews);
    input.addEventListener('change', () => {
      const v = input.value.trim();
      updateSettings({ fileNameRules: { ...nameRules(), [key]: v || DEFAULT_NAME_RULES[key] } });
      if (!v) input.value = DEFAULT_NAME_RULES[key];
      renderRulePreviews();
      showToast('請求書のファイル名の決まりを保存しました', null);
    });
  }
  // 要素のボタン：最後に選んだ欄の、文字を打っている位置に入れる
  $('rule-tokens').addEventListener('mousedown', (e) => e.preventDefault()); // 欄から文字の位置を外さない
  $('rule-tokens').addEventListener('click', (e) => {
    const b = e.target.closest('[data-rule-token]');
    if (!b) return;
    const input = $(lastRuleInput);
    const at = document.activeElement === input ? input.selectionStart : input.value.length;
    const end = document.activeElement === input ? input.selectionEnd : at;
    // 前の文字が区切りでなければ「_」を挟む（{宛名}{発効日} のようにくっつかないように）
    const prev = input.value.slice(0, at).slice(-1);
    const token = `${prev && !/[_\-・ 　]/.test(prev) ? '_' : ''}{${b.dataset.ruleToken}}`;
    input.value = input.value.slice(0, at) + token + input.value.slice(end);
    input.focus();
    input.setSelectionRange(at + token.length, at + token.length);
    input.dispatchEvent(new Event('change'));
  });
  $('rule-reset').addEventListener('click', () => {
    if (!confirm('ファイル名の決まりを元に戻します')) return;
    updateSettings({ fileNameRules: { ...DEFAULT_NAME_RULES } });
    $('rule-month').value = DEFAULT_NAME_RULES.month;
    $('rule-project').value = DEFAULT_NAME_RULES.project;
    renderRulePreviews();
  });
}

// ---------- 控え（発行した請求書） ----------

function monthSnapshot(key) {
  const r = invoiceOf(key);
  return r.invoicedAt && r.snapshot ? r.snapshot : null;
}

const projectSnapshot = (p) => (p?.invoicedAt && p.invoiceSnapshot ? p.invoiceSnapshot : null);

// これまでに発行した請求書（新しい順）
function issuedInvoices() {
  const list = [];
  for (const r of state.invoices.values()) if (r.invoicedAt && r.snapshot) list.push(r.snapshot);
  for (const p of state.projects) if (projectSnapshot(p)) list.push(p.invoiceSnapshot);
  return list.sort((a, b) => b.savedAt.localeCompare(a.savedAt));
}

// 保存したら控えを残し、「請求書 発行済」にする。クライアント別はその月のそのクライアント、案件別はその案件
function markIssued(d) {
  if (inv.mode === 'quote') { quoteSaved(); return; }
  const today = todayStr();
  const snapshot = {
    mode: inv.mode, key: inv.key, month: inv.month, client: inv.client, projectId: inv.projectId,
    title: $('invoice-title').textContent, fileName: invoiceFileName(d), savedAt: nowIso(), data: d,
  };
  if (inv.mode === 'project') {
    const p = byId(inv.projectId);
    if (!p) return;
    if (!p.invoicedAt) showToast(`「${projectLabel(p)}」を「請求書 発行済」にしました`, null);
    upsert({ ...p, invoicedAt: p.invoicedAt || today, invoiceSnapshot: snapshot });
  } else {
    const r = invoiceOf(inv.key);
    if (!r.invoicedAt) showToast(`${monthLabel(inv.month)}分の${inv.client}を「請求書 発行済」にしました`, null);
    // 控えを見ながら保存し直した時は、入れた動画を変えない
    patchInvoice(inv.key, { invoicedAt: r.invoicedAt || today, snapshot, ...(inv.snapshot ? {} : { projectIds: invoiceProjects().map((p) => p.id) }) });
  }
}

// ---------- 備考（請求書ごと、0.22.0） ----------
// クライアント別はその月のその請求のレコード（invoices）の note、案件別は案件の invoiceNote に入れる（どちらも同期される）

function invoiceNoteOf(t) {
  if (t.mode === 'project') return byId(t.projectId)?.invoiceNote ?? '';
  return invoiceOf(t.key).note ?? '';
}

let noteTimer = null;
function saveInvoiceNote(value) {
  const t = { mode: inv.mode, key: inv.key, projectId: inv.projectId };
  clearTimeout(noteTimer);
  noteTimer = setTimeout(() => {
    if (t.mode === 'project') {
      const p = byId(t.projectId);
      if (p && (p.invoiceNote ?? '') !== value) upsert({ ...p, invoiceNote: value });
    } else if ((invoiceOf(t.key).note ?? '') !== value) {
      patchInvoice(t.key, { note: value });
    }
  }, 500);
}

// ---------- 画面 ----------

// クライアント別：発行済みなら控えを開く。まだなら作る（発効日は請求月の末日、お支払期限はクライアントごとの決め方で、初めは翌月の末日）
function openInvoice(key, { remake = false } = {}) {
  const { month, client, no } = parseBillKey(key);
  const target = { mode: 'month', key, month, client, projectId: null };
  const snap = remake ? null : monthSnapshot(key);
  if (snap) { showSnapshot(target, snap); return; }
  showEditor(target, monthEnd(month), month, `${monthLabel(month)}分${no > 1 ? `（追加 ${no}枚目）` : ''}　${client}`);
}

// 案件別（単発）：発行済みなら控えを開く。まだなら作る（発効日は今日、お支払期限はクライアントごとの決め方で、初めは翌月の末日）
function openProjectInvoice(id, { remake = false } = {}) {
  const p = byId(id);
  if (!p) return;
  const target = { mode: 'project', key: null, month: p.billingMonth, client: p.client, projectId: id };
  const snap = remake ? null : projectSnapshot(p);
  if (snap) { showSnapshot(target, snap); return; }
  const today = todayStr();
  showEditor(target, today, monthOf(today), `案件「${projectLabel(p)}」　${p.client}`);
}

// dueBase はお支払期限を数える元の月
function showEditor(target, issue, dueBase, title) {
  Object.assign(inv, target, { snapshot: null, dueBase });
  inv.picked = inv.mode === 'month' ? defaultPicked() : null;
  renderInvoicePick();
  showBillOptions();
  const s = state.settings ?? {};
  $('iv-to').value = s.addressees?.[inv.client] ?? inv.client;
  setHonorific(s.honorifics?.[inv.client] ?? '様');
  $('iv-myname').value = s.myName ?? '';
  // 0.7.0 の 1 つの欄で入れた住所は「市区町村・番地」に入れておく
  writeGroup('iv-addr', 'addr', s.myAddressInfo ?? (s.myAddress ? { city: s.myAddress.replace(/\s*\n\s*/g, ' ') } : {}));
  $('iv-tel').value = s.myTel ?? '';
  $('iv-mail').value = s.myMail ?? '';
  $('iv-issue').value = issue;
  $('iv-due').value = dueDateOf(s, inv.client, dueBase);
  writeGroup('iv-bank', 'bank', s.bankInfo ?? {});
  // 備考は請求書ごと（0.22.0）。前の版の「全部の請求書で共通の備考」は使わない
  $('iv-note').value = invoiceNoteOf(inv) ?? '';
  openView(title);
}

function showSnapshot(target, snap) {
  Object.assign(inv, target, { snapshot: snap });
  inv.picked = inv.mode === 'month' ? defaultPicked() : null;
  const saved = new Date(snap.savedAt);
  $('iv-v-saved').textContent = `${shortDate(fmtDate(saved))} ${saved.getHours()}:${String(saved.getMinutes()).padStart(2, '0')}`;
  $('iv-v-file').textContent = snap.fileName;
  $('iv-v-total').textContent = yen(snap.data.total);
  // 発行したあとに案件の内容（本数・単価・件数）が変わっていたら知らせる
  // 明細のまとめ方だけの違い（0.65 までの控えは 1 案件 1 行）は、変わったうちに入れない
  const now = invoiceItems(true);
  const changed = [now, invoiceItems(false)].every((items) => JSON.stringify(items) !== JSON.stringify(snap.data.items));
  $('iv-v-changed').hidden = !changed;
  $('iv-v-changed').textContent = changed
    ? `発行したあとに案件の内容が変わっています（いまの内容だと ${yen(billAmounts(now.reduce((s, it) => s + it.amount, 0), clientTaxMode(state.settings, inv.client), billOptionsOf(state.settings, inv.client)).total)}）。直した請求書を出すときは「作り直す」から。`
    : '';
  openView(snap.title);
}

function openView(title) {
  const viewing = !!inv.snapshot;
  $('invoice-title').textContent = title;
  $('invoice-kind').textContent = viewing ? `発行済み・${KIND_NAME[inv.mode]}` : KIND_NAME[inv.mode];
  $('invoice-kind').dataset.mode = inv.mode;
  $('iv-issue-hint').textContent = inv.mode === 'project' ? 'この案件は' : '選んだ動画の分だけが';
  document.body.classList.toggle('invoice-viewing', viewing);
  document.body.classList.toggle('quote-mode', inv.mode === 'quote');
  document.body.classList.add('invoice-open');
  $('invoice-view').scrollTop = 0;
  renderInvoicePaper();
}

function closeInvoice() {
  if (inv.mode === 'quote') closeQuote();
  document.body.classList.remove('invoice-open', 'invoice-viewing', 'quote-mode');
  inv.mode = null;
  inv.snapshot = null;
}

// 用紙の表の中の数字（今までの請求書と同じく ¥ を付けない）
const paperNum = (n) => Math.round(n || 0).toLocaleString('ja-JP');

function renderInvoicePaper() {
  const d = currentData();
  const rows = [...d.items];
  while (rows.length < INVOICE_ROWS) rows.push(null);
  const lines = (s) => esc(s).replace(/\n/g, '<br>');
  const L = paperLabels();
  $('invoice-paper').innerHTML = `
    <div class="ip-head">
      <h1 class="ip-title">${L.title}</h1>
      <div class="ip-issue"><span>${L.issue}:</span>${jpDate(d.issue)}</div>
      <div class="ip-to">${esc(d.to)}<span>${honorificOf(d)}</span>${d.subject ? `<div class="ip-subject">件名：${esc(d.subject)}</div>` : ''}</div>
      <div class="ip-amount"><span>${L.amount}</span><b>${yen(d.total)}</b></div>
      <div class="ip-from">
        <div class="ip-from-name">${esc(d.myName)}</div>
        ${d.address.map((l) => `<div>${esc(l)}</div>`).join('')}
        ${d.tel ? `<div>TEL: ${esc(d.tel)}</div>` : ''}
        ${d.mail ? `<div class="ip-mail">Mail: ${esc(d.mail)}</div>` : ''}
      </div>
    </div>
    <table class="ip-table">
      <thead><tr><th>No.</th><th>品名・作業内容</th><th>数量</th><th>単価</th><th>金額</th></tr></thead>
      <tbody>${rows.map((r) => (r
        ? `<tr><td class="c">${r.no}</td><td>${esc(r.name)}</td><td class="c">${r.qty}${r.unit ? `<small>${esc(r.unit)}</small>` : ''}</td><td class="n">${paperNum(r.price)}</td><td class="n">${paperNum(r.amount)}</td></tr>`
        : '<tr><td></td><td></td><td></td><td></td><td></td></tr>')).join('')}</tbody>
      <tfoot>${totalLines(d, L.net).map(([label, n]) => `<tr${label === finalLabel(d, L.net) ? '' : ' class="ip-tax"'}><td colspan="4">${label}</td><td class="n">${paperNum(n)}</td></tr>`).join('')}</tfoot>
    </table>
    ${L.bank ? `<table class="ip-box"><tr><th>お振込先</th></tr><tr><td>${d.bank.map(esc).join('　')}</td></tr></table>` : ''}
    <div class="ip-due">${L.due}:<span>${jpDate(d.due)}</span></div>
    <table class="ip-box"><tr><th>備考</th></tr><tr><td class="ip-note">${lines(d.note)}</td></tr></table>`;
  layoutInvoicePages();
}

// 用紙の見出し（見積書は振込先を出さない）
function paperLabels() {
  return inv.mode === 'quote'
    ? { title: '見積書', issue: '見積日', amount: '御見積金額', due: '有効期限', bank: false, net: '差引お見積額' }
    : { title: '請求書', issue: '発効日', amount: '今回御請求額', due: 'お支払期限', bank: true, net: NET_LABEL };
}

// 画面の請求書も PDF と同じ A4 のページに分けて並べる（0.28.1）。#invoice-paper は分ける前の元（見せない）
function layoutInvoicePages() {
  const holder = document.createElement('div');
  holder.className = 'pdf-holder';
  document.body.appendChild(holder);
  const pages = splitInvoicePages($('invoice-paper'), holder);
  holder.remove();
  pages.forEach((p) => { p.style.height = `${PDF_PAGE_H}px`; });
  $('invoice-pages').replaceChildren(...pages);
  fitInvoicePages();
}

// 画面の幅に合わせてページを縮めて見せる（中身の並びは PDF と同じまま）
function fitInvoicePages() {
  const box = $('invoice-pages');
  if (box?.clientWidth) box.style.setProperty('--iv-zoom', Math.min(1, box.clientWidth / PDF_PAGE_W));
}

// 請求タブの下に出す「発行した請求書」の一覧
function issuedListHtml() {
  const list = issuedInvoices();
  const head = `<h3 class="section-title">発行した請求書 <span class="muted">${list.length}件</span></h3>`;
  if (!list.length) return head + '<p class="empty">まだありません。請求書を PDF か CSV で保存すると、ここから見直せます。</p>';
  return head + `<div class="card issued-list">${list.map((s) => {
    const open = s.mode === 'project'
      ? `data-project-invoice="${esc(s.projectId)}"`
      : `data-make-invoice="${esc(s.key ?? billKey(s.month, s.client))}"`;
    return `<button class="issued-item" ${open} style="${clientStyle(s.client)}">
      <span class="issued-date">${shortDate(fmtDate(new Date(s.savedAt)))}</span>
      <span class="invoice-kind" data-mode="${s.mode}">${s.mode === 'project' ? '案件別' : 'クライアント別'}</span>
      <span class="issued-name"><span class="client-chip">${esc(s.client)}</span> ${esc(s.title.split('　')[0])}</span>
      <b>${yen(s.data.total)}</b>
    </button>`;
  }).join('')}</div>`;
}

function checkInvoice(d) {
  if (inv.mode === 'quote') return checkQuote(d);
  if (!d.items.length) { alert('請求書に入れる動画がありません'); return false; }
  if (!d.to) { alert('宛名を入れてください'); $('iv-to').focus(); return false; }
  return true;
}

// ---------- 保存 ----------

// PDF を作る部品（html2canvas・jsPDF）は js/vendor に同梱。最初に PDF を保存するときに読み込む
const loadedScripts = new Map();
function loadScript(src) {
  if (!loadedScripts.has(src)) {
    loadedScripts.set(src, new Promise((resolve, reject) => {
      const el = document.createElement('script');
      el.src = src;
      el.onload = resolve;
      el.onerror = () => { loadedScripts.delete(src); reject(new Error(`${src} を読み込めませんでした`)); };
      document.head.appendChild(el);
    }));
  }
  return loadedScripts.get(src);
}

// 用紙を A4 の大きさ（794×1123px）のページに分けて画像にし、A4 の PDF にする（日本語もそのまま出る）。
// 文字は縮めない。入りきらない明細は 2 枚目以降に続け、表の見出しは各ページに付ける。
// 合計・振込先・期限・備考は最後のページに出す（0.28.0。前の版は全体を縮めて 1 枚に押し込んでいた）
const PDF_PAGE_W = 794;
const PDF_PAGE_H = 1123;

function splitInvoicePages(paper, holder) {
  const table = paper.querySelector('.ip-table');
  const before = [];
  const after = [];
  let seen = false;
  for (const el of [...paper.children]) {
    if (el === table) seen = true;
    else (seen ? after : before).push(el);
  }
  const thead = table.querySelector('thead');
  const tfoot = table.querySelector('tfoot');
  const rows = [...table.querySelectorAll('tbody tr')];
  const isBlank = (tr) => ![...tr.cells].some((td) => td.textContent.trim());

  const pages = [];
  let page;
  let tbody;
  const fits = () => page.getBoundingClientRect().height <= PDF_PAGE_H;
  const newPage = (first) => {
    page = document.createElement('div');
    page.className = 'invoice-paper pdf-render pdf-page';
    holder.appendChild(page);
    pages.push(page);
    if (first) before.forEach((el) => page.appendChild(el.cloneNode(true)));
    const t = document.createElement('table');
    t.className = table.className;
    t.appendChild(thead.cloneNode(true));
    tbody = document.createElement('tbody');
    t.appendChild(tbody);
    page.appendChild(t);
  };
  newPage(true);
  for (const tr of rows) {
    const r = tr.cloneNode(true);
    tbody.appendChild(r);
    if (fits()) continue;
    r.remove();
    if (isBlank(tr)) break; // 空の行は次のページに送らずに切る
    newPage(false);
    tbody.appendChild(r);
  }
  // 合計の行と、その下の振込先・期限・備考。入らなければ最後の明細 1 行と一緒に次のページへ
  const foot = tfoot.cloneNode(true);
  tbody.parentNode.appendChild(foot);
  if (!fits()) {
    while (tbody.lastElementChild && isBlank(tbody.lastElementChild) && !fits()) tbody.lastElementChild.remove();
    if (!fits()) {
      foot.remove();
      const last = tbody.lastElementChild;
      newPage(false);
      if (last && pages.length > 1 && pages[pages.length - 2].querySelectorAll('tbody tr').length > 1) tbody.appendChild(last);
      tbody.parentNode.appendChild(foot);
    }
  }
  // 振込先・期限・備考は分けずに同じページに出す
  const tail = after.map((el) => el.cloneNode(true));
  tail.forEach((c) => page.appendChild(c));
  while (!fits() && tbody.lastElementChild && isBlank(tbody.lastElementChild)) tbody.lastElementChild.remove();
  if (!fits()) {
    tail.forEach((c) => c.remove());
    newPage(false);
    page.querySelector('.ip-table').remove(); // 表の続きが無いページには見出しも要らない
    tail.forEach((c) => page.appendChild(c));
  }
  if (pages.length > 1) {
    pages.forEach((p, i) => {
      const n = document.createElement('div');
      n.className = 'pdf-page-no';
      n.textContent = `${i + 1} / ${pages.length}`;
      p.appendChild(n);
    });
  }
  return pages;
}

async function makeInvoicePdf() {
  await Promise.all([loadScript('js/vendor/html2canvas.min.js'), loadScript('js/vendor/jspdf.umd.min.js')]);
  // 請求書の画面の裏に置いて描く（見えない）
  const holder = document.createElement('div');
  holder.className = 'pdf-holder';
  document.body.appendChild(holder);
  try {
    const pages = splitInvoicePages($('invoice-paper'), holder);
    const pdf = new window.jspdf.jsPDF({ orientation: 'p', unit: 'mm', format: 'a4' });
    for (let i = 0; i < pages.length; i++) {
      pages[i].style.height = `${PDF_PAGE_H}px`;
      const canvas = await html2canvas(pages[i], { scale: 2, backgroundColor: '#ffffff', logging: false, width: PDF_PAGE_W, height: PDF_PAGE_H });
      if (i > 0) pdf.addPage('a4', 'p');
      pdf.addImage(canvas.toDataURL('image/jpeg', 0.92), 'JPEG', 0, 0, 210, 297);
    }
    return pdf.output('blob');
  } finally {
    holder.remove();
  }
}

// 保存先を選べるブラウザ（PC の Chrome・Edge）は保存先を選ぶ画面を出す。それ以外はダウンロードとして保存
const canPickSave = () => typeof window.showSaveFilePicker === 'function' && !isNarrow();

async function pickSaveHandle(fileName, description, mime, ext) {
  if (!canPickSave()) return null;
  return window.showSaveFilePicker({ suggestedName: fileName, types: [{ description, accept: { [mime]: [ext] } }] });
}

async function writeFile(handle, fileName, blob) {
  if (!handle) { downloadFile(fileName, blob); return; }
  const w = await handle.createWritable();
  await w.write(blob);
  await w.close();
}

// 保存の流れ：確かめる → 保存先を選ぶ（選ぶ画面はボタンを押した直後に出す）→ 作る → 書く → 控えを残す
async function saveInvoiceFile({ ext, mime, description, build, button }) {
  const d = currentData();
  if (!inv.snapshot && !checkInvoice(d)) return;
  const fileName = `${invoiceFileName(d)}.${ext}`;
  let handle = null;
  try {
    handle = await pickSaveHandle(fileName, description, mime, `.${ext}`);
  } catch (e) {
    if (e?.name === 'AbortError') return; // 保存先を選ぶ画面を閉じた
  }
  const label = button.textContent;
  button.disabled = true;
  button.textContent = '作成中…';
  try {
    await writeFile(handle, fileName, await build(d));
    if (!inv.snapshot) markIssued(d);
    showToast(`「${fileName}」を保存しました`, null);
  } catch (e) {
    alert(`保存できませんでした：${e?.message ?? e}`);
  } finally {
    button.disabled = false;
    button.textContent = label;
  }
}

const saveInvoicePdf = () => saveInvoiceFile({
  ext: 'pdf', mime: 'application/pdf', description: 'PDF', button: $('iv-pdf'), build: () => makeInvoicePdf(),
});

const csvCell = (v) => {
  const s = String(v ?? '');
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};

// テンプレートと同じ 6 列・同じ行の位置に入れる（A 列は空き）
// 宛名・自分の名前・住所・電話番号・メールアドレスは、テンプレートの空き（5〜8 行目の右）に置く
function invoiceCsv(d) {
  const row = (cells = {}) => {
    const r = Array(6).fill('');
    for (const [col, v] of Object.entries(cells)) r[col] = v;
    return r;
  };
  const L = paperLabels();
  const out = [
    row(), row({ 1: L.title }), row(), row({ 4: `${L.issue}:`, 5: jpDate(d.issue) }),
    row({ 4: d.myName }),
    row({ 1: `${d.to} ${honorificOf(d)}`, 4: d.address.join(' ') }),
    row({ 4: d.tel ? `TEL：${d.tel}` : '' }),
    row({ 1: L.amount, 4: d.mail ? `Mail：${d.mail}` : '' }), row({ 1: yen(d.total) }), row(d.subject ? { 1: `件名：${d.subject}` } : {}), row(),
    row({ 1: 'No.', 2: '品名・作業内容', 3: '数量', 4: '単価', 5: '金額' }),
  ];
  const items = [...d.items];
  while (items.length < INVOICE_ROWS) items.push(null);
  for (const it of items) out.push(it ? row({ 1: it.no, 2: it.name, 3: it.qty, 4: it.price, 5: it.amount }) : row());
  out.push(...totalLines(d, L.net).map(([label, n]) => row({ 1: label, 5: n })), row());
  if (L.bank) {
    out.push(row({ 1: 'お振込先' }));
    // テンプレートの振込先は 2 行（36・37 行目）
    for (const b of [...d.bank, '', ''].slice(0, 2)) out.push(row({ 1: b }));
  }
  out.push(row({ 1: `${L.due}:`, 2: jpDate(d.due) }), row(), row({ 1: '備考', 2: d.note.replace(/\n/g, ' ') }));
  return out.map((r) => r.map(csvCell).join(',')).join('\r\n') + '\r\n';
}

function downloadFile(name, blob) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}

// 先頭の BOM で Excel でも文字化けしない
const saveInvoiceCsv = () => saveInvoiceFile({
  ext: 'csv', mime: 'text/csv', description: 'CSV', button: $('iv-csv'),
  build: async (d) => new Blob(['\ufeff' + invoiceCsv(d)], { type: 'text/csv' }),
});

// ---------- 操作 ----------

function bindInvoice() {
  $('iv-close').addEventListener('click', closeInvoice);
  bindNameRules();
  $('iv-pdf').addEventListener('click', saveInvoicePdf);
  $('iv-csv').addEventListener('click', saveInvoiceCsv);
  // 控えから作り直す（いまの案件・設定の内容で新しく作る）
  $('iv-remake').addEventListener('click', () => {
    if (inv.mode === 'project') openProjectInvoice(inv.projectId, { remake: true });
    else openInvoice(inv.key, { remake: true });
  });
  $('iv-form').addEventListener('submit', (e) => e.preventDefault());
  $('iv-honorific').addEventListener('click', (e) => {
    const b = e.target.closest('[data-honorific]');
    if (!b) return;
    setHonorific(b.dataset.honorific);
    updateSettings({ honorifics: { ...(state.settings?.honorifics ?? {}), [inv.client]: b.dataset.honorific } });
    renderInvoicePaper();
  });
  $('iv-tax').addEventListener('click', (e) => {
    const b = e.target.closest('[data-tax]');
    if (!b) return;
    setTax('iv-tax', b.dataset.tax);
    saveBillOptions();
    renderInvoicePaper();
  });
  $('iv-adjust').addEventListener('click', (e) => {
    const b = e.target.closest('[data-adjust]');
    if (!b) return;
    setAdjust('iv', b.dataset.adjust);
    saveBillOptions();
    renderInvoicePaper();
  });
  // お支払期限は「何か月後の何日」の形で覚える
  $('iv-due').addEventListener('change', (e) => {
    const due = dueRuleOf(inv.dueBase, e.target.value);
    if (due) saveBillOptions({ due });
  });
  $('iv-form').addEventListener('input', (e) => {
    const id = e.target.id;
    if (e.target.dataset.pick) inv.picked[e.target.checked ? 'add' : 'delete'](e.target.dataset.pick);
    else if (id === 'iv-to') {
      const addressees = { ...(state.settings?.addressees ?? {}), [inv.client]: e.target.value.trim() };
      updateSettings({ addressees });
    } else if (id === 'iv-myname') updateSettings({ myName: e.target.value.trim() });
    else if (e.target.dataset.addr) updateSettings({ myAddressInfo: readGroup('iv-addr', 'addr') });
    else if (e.target.closest('#iv-options')) saveBillOptions();
    else if (id === 'iv-tel') updateSettings({ myTel: e.target.value.trim() });
    else if (id === 'iv-mail') updateSettings({ myMail: e.target.value.trim() });
    else if (e.target.dataset.bank) updateSettings({ bankInfo: readGroup('iv-bank', 'bank') });
    else if (id === 'iv-note') saveInvoiceNote(e.target.value);
    renderInvoicePaper();
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && document.body.classList.contains('invoice-open')) closeInvoice();
  });
  // 画面の幅が変わった時（回転・窓の大きさ）にページの縮め方を合わせ直す
  new ResizeObserver(fitInvoicePages).observe($('invoice-pages'));
}
