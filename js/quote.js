// 見積書（0.29.0）
// 見積タブで作り、一覧（下書き・送った・受注・見送り）で見る。1 件 1 レコードで IndexedDB の quotes に入れ、同期する。
// 用紙・ページ分け・PDF・CSV は請求書の画面（invoice.js）を mode 'quote' で使い回す。
// 明細は単価設定タブのクライアントの単価から行を足せて、品名・数量・単価は自由に直せる。
// 「受注して案件を作る」で、クライアント・種類・単価・本数を入れた案件の登録画面を開く。
// レコード：{ id, client, to, honorific, subject, issue, validUntil, items: [{ name, qty, price, kind?, unit? }],
//            taxMode, cut: { withhold, adjust, pct, yen }, note, status: 'draft'|'sent'|'won'|'lost', projectIds: [], createdAt, updatedAt, deletedAt? }

const QUOTE_STATUS = [['draft', '下書き'], ['sent', '送った'], ['won', '受注'], ['lost', '見送り']];
const QUOTE_STATUS_LABEL = Object.fromEntries(QUOTE_STATUS);
const QUOTE_VALID_DAYS = 30; // 有効期限は見積日から 30 日（あとから直せる）

const quoteUi = { filter: 'all', id: null };

const currentQuote = () => state.quotes.get(quoteUi.id) ?? null;
const liveQuotes = () => [...state.quotes.values()]
  .filter((q) => !q.deletedAt)
  .sort((a, b) => (b.issue ?? '').localeCompare(a.issue ?? '') || (b.createdAt ?? '').localeCompare(a.createdAt ?? ''));
const quoteAmount = (it) => (Number(it.price) || 0) * (Number(it.qty) || 0);
const quoteTotal = (q) => billAmounts(q.items.reduce((s, it) => s + quoteAmount(it), 0), taxModeOf(q), cutOf(q.cut)).total;
// クライアントごとの請求のしかた（請求書の画面で決めた物）を、見積書の初めの値にする
const quoteBilling = (client) => ({ taxMode: clientTaxMode(state.settings, client), cut: cutOf(billOptionsOf(state.settings, client)) });
const quoteTitle = (q) => `${q.subject || '見積書'}　${q.client || '（クライアント未入力）'}`;
const quoteIsEmpty = (q) => !q.client && !q.subject && !q.note && !q.items.some((it) => it.name || it.price != null);

// ---------- 保存 ----------

let quoteTimer = null;

// 入れたらすぐ手元の中身を変え、IndexedDB と同期は少し待ってまとめて書く
function changeQuote(patch, { now = false } = {}) {
  const q = currentQuote();
  if (!q) return null;
  const next = stampFields(q, { ...q, ...patch }, nowIso());
  state.quotes.set(next.id, next);
  clearTimeout(quoteTimer);
  if (now) writeQuote(next.id);
  else quoteTimer = setTimeout(() => writeQuote(next.id), 400);
  return next;
}

async function writeQuote(id) {
  const q = state.quotes.get(id);
  if (!q) return;
  await saveQuote(q);
  scheduleSync();
}

function flushQuote() {
  if (!quoteTimer) return;
  clearTimeout(quoteTimer);
  quoteTimer = null;
  if (quoteUi.id) writeQuote(quoteUi.id);
}

async function putQuote(q) {
  const next = stampFields(state.quotes.get(q.id), q, nowIso());
  state.quotes.set(next.id, next);
  await saveQuote(next);
  scheduleSync();
  return next;
}

// ---------- 用紙に載せる中身（invoice.js の currentData から呼ぶ） ----------

function quoteData() {
  const q = currentQuote();
  const s = state.settings ?? {};
  const items = (q?.items ?? [])
    .filter((it) => it.name || it.price != null)
    .map((it, i) => ({ no: i + 1, name: it.name, qty: Number(it.qty) || 0, unit: rowUnit(it), price: Number(it.price) || 0, amount: quoteAmount(it) }));
  return {
    to: q?.to ?? '',
    honorific: q?.honorific ?? '様',
    subject: q?.subject ?? '',
    myName: s.myName ?? '',
    address: addressLines(s.myAddressInfo ?? (s.myAddress ? { city: s.myAddress.replace(/\s*\n\s*/g, ' ') } : {})),
    tel: s.myTel ?? '',
    mail: s.myMail ?? '',
    issue: q?.issue ?? '',
    due: q?.validUntil ?? '',
    bank: [],
    note: q?.note ?? '',
    items,
    ...billAmounts(items.reduce((sum, it) => sum + it.amount, 0), taxModeOf(q), cutOf(q?.cut)),
  };
}

// ファイル名：見積書_件名_自分の名前_宛名様（件名が無ければクライアント名）
function quoteFileName(d) {
  return applyNameRule('見積書_{件名}_{自分の名前}_{宛名}', {
    件名: d.subject || currentQuote()?.client || '',
    自分の名前: d.myName || '自分の名前',
    宛名: d.to ? `${d.to}${honorificOf(d)}` : '',
  });
}

function checkQuote(d) {
  if (!d.items.length) { alert('明細を 1 行以上入れてください'); return false; }
  if (!d.to) { alert('宛名を入れてください'); $('qt-to').focus(); return false; }
  return true;
}

// PDF・CSV を保存したら、下書きは「送った」にする
function quoteSaved() {
  const q = currentQuote();
  if (!q || q.status !== 'draft') return;
  changeQuote({ status: 'sent', sentAt: todayStr() }, { now: true });
  renderQuoteStatus();
  showToast('見積書を「送った」にしました', null);
}

// ---------- 見積書の画面 ----------

function newQuote() {
  const today = todayStr();
  const q = {
    id: newId(), client: '', to: '', honorific: '様', subject: '', issue: today, validUntil: addDays(today, QUOTE_VALID_DAYS),
    ...quoteBilling(''), items: [], note: '', status: 'draft', projectIds: [], createdAt: nowIso(), updatedAt: nowIso(),
  };
  state.quotes.set(q.id, q); // 何も入れずに閉じたら捨てる（closeQuote）
  openQuote(q.id);
  if (!isNarrow()) $('qt-client').focus();
}

function openQuote(id) {
  const q = state.quotes.get(id);
  if (!q) return;
  quoteUi.id = id;
  Object.assign(inv, { mode: 'quote', month: monthOf(q.issue || todayStr()), client: q.client, projectId: null, snapshot: null });
  $('qt-client').value = q.client;
  $('qt-to').value = q.to;
  for (const b of $('qt-honorific').querySelectorAll('button')) b.classList.toggle('active', b.dataset.honorific === (q.honorific ?? '様'));
  $('qt-subject').value = q.subject ?? '';
  $('qt-issue').value = q.issue ?? '';
  $('qt-valid').value = q.validUntil ?? '';
  $('qt-note').value = q.note ?? '';
  setTax('qt-tax', taxModeOf(q));
  showCut('qt', cutOf(q.cut));
  renderQuoteItems();
  renderQuotePresets();
  renderQuoteItemEditor();
  renderQuoteStatus();
  openView(quoteTitle(q));
}

// 請求書の画面を閉じる時（closeInvoice）に呼ぶ。何も入れていない新しい見積書は残さない
function closeQuote() {
  const q = currentQuote();
  flushQuote();
  if (q && quoteIsEmpty(q)) {
    state.quotes.delete(q.id);
    // 一度でも書いた物は、別の窓・端末で生き返らないよう消した印を付けて残す（0.29.1）
    if (q.updatedAt) saveQuote(stampFields(q, { ...q, deletedAt: nowIso() }, nowIso()));
  }
  quoteUi.id = null;
  if (state.tab === 'quotes') renderQuotes();
}

function renderQuoteItems() {
  const q = currentQuote();
  if (!q) return;
  $('qt-items').innerHTML = q.items.length
    ? q.items.map((it, i) => `
      <div class="qt-item" data-qi="${i}">
        <input data-qk="name" value="${esc(it.name ?? '')}" placeholder="品名・作業内容" aria-label="品名・作業内容">
        <span class="yen-input"><input data-qk="price" type="number" min="0" step="100" inputmode="numeric" value="${it.price ?? ''}" placeholder="単価" aria-label="単価"></span>
        <span class="qty-input qt-qty" data-unit="${esc(rowUnit(it))}"><input data-qk="qty" type="number" min="0" step="1" inputmode="numeric" value="${it.qty ?? 1}" aria-label="数量"></span>
        <button type="button" class="btn-remove" data-qi-remove aria-label="この行を消す">消す</button>
      </div>`).join('')
    : '<p class="iv-hint">下のボタンで行を足してください。</p>';
}

// 数量の後ろの文字（よく使う項目は自分で決めた単位）
const rowUnit = (it) => it.unitLabel || (it.unit === 'minute' ? '分' : it.kind ? '本' : '回');

// ---------- 見積のよく使う項目（0.30.0。基本料金・演出・フルテロップ・演者人数など。設定に入れて同期する） ----------
const QUOTE_UNITS = ['式', '本', '人', '回', '分', '時間', '点', '件'];
const DEFAULT_QUOTE_ITEMS = [
  { name: '基本料金', price: null, unit: '式' },
  { name: '演出', price: null, unit: '式' },
  { name: 'フルテロップ', price: null, unit: '本' },
  { name: '演者人数', price: null, unit: '人' },
];
const quoteItems = () => state.settings?.quoteItems ?? DEFAULT_QUOTE_ITEMS;

function setQuoteItems(items) {
  updateSettings({ quoteItems: items });
  renderQuoteItemEditor();
  renderQuotePresets();
}

function renderQuoteItemEditor() {
  const unitOptions = (cur) => QUOTE_UNITS.concat(QUOTE_UNITS.includes(cur) || !cur ? [] : [cur])
    .map((u) => `<option${u === cur ? ' selected' : ''}>${esc(u)}</option>`).join('');
  const items = quoteItems();
  $('qt-item-list').innerHTML = items.length ? items.map((it, i) => `
    <div class="qt-def" data-qdef="${i}">
      <input data-qdef-key="name" value="${esc(it.name)}" aria-label="項目の名前">
      <span class="yen-input"><input data-qdef-key="price" type="number" min="0" step="100" inputmode="numeric" value="${it.price ?? ''}" placeholder="単価" aria-label="単価"></span>
      <select data-qdef-key="unit" aria-label="単位">${unitOptions(it.unit)}</select>
      <button type="button" class="btn-remove" data-qdef-remove aria-label="「${esc(it.name)}」を消す" title="消す（見積書に入れた行はそのまま残ります）">消す</button>
    </div>`).join('') : '<p class="iv-hint">まだありません。下の欄から登録してください。</p>';
  $('qt-item-add-unit').innerHTML = unitOptions($('qt-item-add-unit').value || '式');
}

// 行を足すボタン：クライアントの単価（単価設定タブ）→ よく使う項目 → 追加料金の項目（単価タブ）→ 自由に足す
function quotePresets() {
  const q = currentQuote();
  const cp = q?.client ? clientPrice(q.client) : null;
  const list = [];
  const short = cp?.short ?? (q?.client ? lastPrice(q.client, 'short') : null);
  list.push({ label: 'ショート', price: short, row: { name: 'ショート動画編集', kind: 'short', unit: 'video', price: short ?? null, qty: 1 } });
  if (cp?.long != null || cp?.longMin == null) {
    const long = cp?.long ?? (q?.client ? lastPrice(q.client, 'long') : null);
    list.push({ label: 'ロング', price: long, row: { name: 'ロング動画編集', kind: 'long', unit: 'video', price: long ?? null, qty: 1 } });
  }
  if (cp?.longMin != null) {
    list.push({ label: 'ロング（1分あたり）', price: cp.longMin, perMin: true, row: { name: 'ロング動画編集（1分あたり）', kind: 'long', unit: 'minute', price: cp.longMin, qty: 10 } });
  }
  for (const it of quoteItems()) {
    list.push({ label: it.name, price: it.price, unitLabel: it.unit, row: { name: it.name, price: it.price ?? null, qty: 1, unitLabel: it.unit || '式' } });
  }
  for (const it of extraItems()) list.push({ label: it.name, price: it.price, row: { name: it.name, price: it.price ?? null, qty: 1 } });
  return list;
}

function renderQuotePresets() {
  $('qt-presets').innerHTML = quotePresets().map((p, i) =>
    `<button type="button" class="chip-btn" data-qpreset="${i}">＋ ${esc(p.label)}${p.price != null ? ` <small>${yen(p.price)}${p.perMin ? '/分' : p.unitLabel && p.unitLabel !== '式' ? `/${esc(p.unitLabel)}` : ''}</small>` : ''}</button>`).join('')
    + '<button type="button" class="chip-btn other" data-qpreset="free">＋ 自由に足す</button>';
}

function renderQuoteStatus() {
  const q = currentQuote();
  if (!q) return;
  $('qt-status').innerHTML = QUOTE_STATUS.map(([k, label]) =>
    `<button type="button" data-qstatus="${k}" class="${q.status === k ? 'active' : ''}">${label}</button>`).join('');
  const linked = (q.projectIds ?? []).map((id) => byId(id)).filter(Boolean);
  $('qt-linked').hidden = !linked.length;
  $('qt-linked').textContent = linked.length ? `この見積書から作った案件：${linked.map((p) => (p.title ? `${p.title}（${KIND_LABEL[p.kind]}）` : KIND_LABEL[p.kind])).join('・')}` : '';
}

// 用紙と見出しを今の中身に合わせる
function refreshQuotePaper() {
  const q = currentQuote();
  if (!q) return;
  $('invoice-title').textContent = quoteTitle(q);
  renderInvoicePaper();
}

// ---------- 受注 ----------

// 見積りを「受注」にして、案件の登録画面を開く（保存した案件は見積書の projectIds に入る：app.js の onSubmit）
function winQuote() {
  const q = currentQuote();
  if (!q) return;
  if (!q.client) { alert('クライアントを入れてください'); $('qt-client').focus(); return; }
  const next = changeQuote({ status: 'won', wonAt: q.wonAt ?? todayStr() }, { now: true });
  closeInvoice();
  openProjectFromQuote(next);
}

// ---------- 見積タブ ----------

function renderQuotes() {
  const all = liveQuotes();
  const count = (k) => all.filter((q) => q.status === k).length;
  $('quote-filter').innerHTML = [['all', 'すべて', all.length], ...QUOTE_STATUS.map(([k, l]) => [k, l, count(k)])]
    .map(([k, l, n]) => `<button type="button" class="chip-btn ${quoteUi.filter === k ? 'on' : ''}" data-qfilter="${k}">${l} <small>${n}</small></button>`).join('');
  const list = quoteUi.filter === 'all' ? all : all.filter((q) => q.status === quoteUi.filter);
  if (!list.length) {
    $('quote-list').innerHTML = `<p class="empty">${all.length ? 'この状態の見積書はありません。' : 'まだ見積書がありません。「＋ 新しい見積書」から作れます。'}</p>`;
    return;
  }
  $('quote-list').innerHTML = `<div class="card issued-list">${list.map((q) => `
    <button class="issued-item quote-item" data-quote-id="${esc(q.id)}" style="${q.client ? clientStyle(q.client) : ''}">
      <span class="issued-date">${q.issue ? shortDate(q.issue) : ''}</span>
      <span class="quote-status" data-status="${q.status}">${QUOTE_STATUS_LABEL[q.status] ?? ''}</span>
      <span class="issued-name">${q.client ? `<span class="client-chip">${esc(q.client)}</span> ` : ''}${esc(q.subject || '見積書')}${q.projectIds?.length ? ` <small class="muted">案件 ${q.projectIds.length}件</small>` : ''}</span>
      <b>${yen(quoteTotal(q))}</b>
    </button>`).join('')}</div>`;
}

// ---------- 操作 ----------

function bindQuotes() {
  $('btn-new-quote').addEventListener('click', newQuote);
  $('quote-filter').addEventListener('click', (e) => {
    const b = e.target.closest('[data-qfilter]');
    if (!b) return;
    quoteUi.filter = b.dataset.qfilter;
    renderQuotes();
  });
  $('quote-list').addEventListener('click', (e) => {
    const b = e.target.closest('[data-quote-id]');
    if (b) openQuote(b.dataset.quoteId);
  });

  const f = $('qt-form');
  f.addEventListener('submit', (e) => e.preventDefault());
  f.addEventListener('input', (e) => {
    const t = e.target;
    const q = currentQuote();
    if (!q) return;
    if (t.id === 'qt-client') {
      const client = t.value.trim();
      // 宛名が空か、前のクライアントのままなら、新しいクライアントの宛名・敬称に合わせる
      const s = state.settings ?? {};
      const prevTo = s.addressees?.[q.client] ?? q.client;
      const patch = { client };
      if (!q.to || q.to === prevTo) {
        patch.to = s.addressees?.[client] ?? client;
        patch.honorific = s.honorifics?.[client] ?? q.honorific ?? '様';
        $('qt-to').value = patch.to;
        for (const b of $('qt-honorific').querySelectorAll('button')) b.classList.toggle('active', b.dataset.honorific === patch.honorific);
      }
      // 消費税・調整費・源泉徴収も、まだ手で変えていなければ新しいクライアントの決め方に合わせる
      if (stableJson({ taxMode: taxModeOf(q), cut: cutOf(q.cut) }) === stableJson(quoteBilling(q.client))) {
        Object.assign(patch, quoteBilling(client));
        setTax('qt-tax', patch.taxMode);
        showCut('qt', patch.cut);
      }
      changeQuote(patch);
      inv.client = client;
      renderQuotePresets();
    } else if (t.id === 'qt-to') changeQuote({ to: t.value.trim() });
    else if (t.id === 'qt-subject') changeQuote({ subject: t.value.trim() });
    else if (t.id === 'qt-issue') changeQuote({ issue: t.value });
    else if (t.id === 'qt-valid') changeQuote({ validUntil: t.value });
    else if (t.id === 'qt-note') changeQuote({ note: t.value });
    else if (t.closest('#qt-options')) changeQuote({ cut: pickedCut('qt') });
    else if (t.dataset.qk) {
      const i = Number(t.closest('[data-qi]').dataset.qi);
      const items = q.items.map((it) => ({ ...it }));
      const k = t.dataset.qk;
      items[i][k] = k === 'name' ? t.value : t.value === '' ? null : Number(t.value);
      changeQuote({ items });
    } else return;
    refreshQuotePaper();
  });
  $('qt-honorific').addEventListener('click', (e) => {
    const b = e.target.closest('[data-honorific]');
    if (!b) return;
    for (const x of $('qt-honorific').querySelectorAll('button')) x.classList.toggle('active', x === b);
    changeQuote({ honorific: b.dataset.honorific });
    refreshQuotePaper();
  });
  $('qt-tax').addEventListener('click', (e) => {
    const b = e.target.closest('[data-tax]');
    if (!b) return;
    setTax('qt-tax', b.dataset.tax);
    changeQuote({ taxMode: b.dataset.tax });
    refreshQuotePaper();
  });
  $('qt-adjust').addEventListener('click', (e) => {
    const b = e.target.closest('[data-adjust]');
    if (!b) return;
    setAdjust('qt', b.dataset.adjust);
    changeQuote({ cut: pickedCut('qt') });
    refreshQuotePaper();
  });
  $('qt-items').addEventListener('click', (e) => {
    const b = e.target.closest('[data-qi-remove]');
    const q = currentQuote();
    if (!b || !q) return;
    const i = Number(b.closest('[data-qi]').dataset.qi);
    changeQuote({ items: q.items.filter((_, j) => j !== i) });
    renderQuoteItems();
    refreshQuotePaper();
  });
  $('qt-presets').addEventListener('click', (e) => {
    const b = e.target.closest('[data-qpreset]');
    const q = currentQuote();
    if (!b || !q) return;
    const row = b.dataset.qpreset === 'free' ? { name: '', price: null, qty: 1 } : { ...quotePresets()[Number(b.dataset.qpreset)].row };
    changeQuote({ items: [...q.items, row] });
    renderQuoteItems();
    refreshQuotePaper();
    // 足した行の、まだ入っていない所から打ち始められるように
    const line = $('qt-items').lastElementChild;
    line?.querySelector(row.name ? (row.price == null ? '[data-qk="price"]' : '[data-qk="qty"]') : '[data-qk="name"]')?.focus();
  });
  // よく使う項目の登録・直し・消す
  $('qt-item-add').addEventListener('click', () => {
    const name = $('qt-item-add-name').value.trim();
    if (!name) { $('qt-item-add-name').focus(); return; }
    const raw = $('qt-item-add-price').value;
    setQuoteItems([...quoteItems(), { name, price: raw === '' ? null : Math.max(0, Number(raw) || 0), unit: $('qt-item-add-unit').value || '式' }]);
    $('qt-item-add-name').value = '';
    $('qt-item-add-price').value = '';
    showToast(`見積の項目「${name}」を登録しました`, null);
  });
  $('qt-item-add-name').addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); $('qt-item-add').click(); } });
  $('qt-item-list').addEventListener('change', (e) => {
    const input = e.target.closest('[data-qdef-key]');
    if (!input) return;
    const i = Number(input.closest('[data-qdef]').dataset.qdef);
    const key = input.dataset.qdefKey;
    const value = key === 'price' ? (input.value === '' ? null : Math.max(0, Number(input.value) || 0)) : input.value.trim();
    if (key === 'name' && !value) { renderQuoteItemEditor(); return; } // 名前は空にしない
    setQuoteItems(quoteItems().map((it, j) => (j === i ? { ...it, [key]: value } : it)));
  });
  $('qt-item-list').addEventListener('click', (e) => {
    const b = e.target.closest('[data-qdef-remove]');
    if (!b) return;
    const i = Number(b.closest('[data-qdef]').dataset.qdef);
    setQuoteItems(quoteItems().filter((_, j) => j !== i));
  });
  $('qt-status').addEventListener('click', (e) => {
    const b = e.target.closest('[data-qstatus]');
    if (!b) return;
    changeQuote({ status: b.dataset.qstatus }, { now: true });
    renderQuoteStatus();
  });
  $('qt-win').addEventListener('click', winQuote);
  $('qt-delete').addEventListener('click', async () => {
    const q = currentQuote();
    if (!q) return;
    if (!quoteIsEmpty(q) && !confirm(`見積書「${q.subject || q.client || '見積書'}」を消します`)) return;
    clearTimeout(quoteTimer);
    quoteTimer = null;
    // 同期先で生き返らないように、消した印を付けて残す
    await putQuote({ ...q, deletedAt: nowIso() });
    closeInvoice();
    showToast('見積書を消しました', null);
  });
}
