// くり返しの案件（0.55.0）
// 決まり（毎週・N 週ごと・毎月第◯◯曜日・毎月◯日）を設定の recurring に残し、納期が来て 1 件終わるごとに次の案件を足し続ける。
//   settings.recurring = { 決まりの id: { id, kind, every, days, nths, dates, from, until, lead, ahead, template, active, removed, createdAt } }
//   settings.recurDone = { 決まりの id: 'YYYY-MM-DD' }  ここまでの納期は足し終えた（止める・再開と書き合わないように別に持つ）
// 足した案件の id は「rp-決まりの id-納期」に決まる。2 台で同時に足しても同じ案件になり、二重にならない。
// 消した案件（ゴミ箱）は、同じ id があるので足し直さない。

const RECUR_KIND_LABEL = { weekly: '週', monthlyNth: '毎月（第◯ ◯曜日）', monthlyDay: '毎月（日付）' };
const RECUR_NTH_LABEL = { 1: '第1', 2: '第2', 3: '第3', 4: '第4', 5: '最終' };
const RECUR_LAST_DAY = 32;       // 毎月の「末日」
const RECUR_SCAN_DAYS = 800;     // 次の納期を探す日数の上限
const RECUR_MAX_ADD = 60;        // 1 回に足す件数の上限
const RECUR_BACK_DAYS = 14;      // アプリを開かなかった間の分は、この日数前までの納期だけ足す
const RECUR_WEEK_ORDER = [1, 2, 3, 4, 5, 6, 0];

// ---------- 決まりの日付 ----------

// その週の月曜日
function mondayOf(dateStr) {
  const wd = parseDate(dateStr).getDay();
  return addDays(dateStr, -((wd + 6) % 7));
}

// その日が決まりの納期か
function recurMatches(rule, d) {
  const dt = parseDate(d);
  const wd = dt.getDay();
  const date = dt.getDate();
  const lastDay = new Date(dt.getFullYear(), dt.getMonth() + 1, 0).getDate();
  if (rule.kind === 'weekly') {
    if (!rule.days?.includes(wd)) return false;
    const weeks = Math.floor(diffDays(mondayOf(rule.from), d) / 7);
    return weeks >= 0 && weeks % Math.max(1, rule.every || 1) === 0;
  }
  if (rule.kind === 'monthlyNth') {
    if (!rule.days?.includes(wd)) return false;
    const nth = Math.ceil(date / 7);
    return !!rule.nths?.includes(nth) || (!!rule.nths?.includes(5) && date + 7 > lastDay);
  }
  if (rule.kind === 'monthlyDay') return !!rule.dates?.includes(date) || (!!rule.dates?.includes(RECUR_LAST_DAY) && date === lastDay);
  return false;
}

// start（含む）から先の納期を、limit 件か end（含む）まで
function recurDues(rule, start, { limit = RECUR_MAX_ADD, end = null } = {}) {
  const out = [];
  const first = start < rule.from ? rule.from : start;
  for (let i = 0, d = first; i < RECUR_SCAN_DAYS && out.length < limit; i++, d = addDays(d, 1)) {
    if (end && d > end) break;
    if (rule.until && d > rule.until) break;
    if (recurMatches(rule, d)) out.push(d);
  }
  return out;
}

// 今、足しておく納期：今日から先に ahead 件（＋開かなかった間の少し前の分）。もう足し終えた日の後だけ
function recurDuesToAdd(rule, done, today) {
  const ahead = recurDues(rule, today, { limit: Math.max(1, rule.ahead || 1) });
  if (!ahead.length) return [];
  const backFrom = addDays(today, -RECUR_BACK_DAYS);
  const start = done ? addDays(done, 1) : rule.from;
  return recurDues(rule, start < backFrom ? backFrom : start, { end: ahead[ahead.length - 1] });
}

const recurProjectId = (ruleId, due) => `rp-${ruleId}-${due}`;

// くり返しの案件名：入れた名前の後ろに納期の日付を付ける（名前が空なら日付だけ）
function recurTitle(title, due) {
  const d = parseDate(due);
  const md = `${d.getMonth() + 1}/${d.getDate()}`;
  return title ? `${title} ${md}` : md;
}

// 決まりを短い文に（例：毎週 月・木／2週ごと 水／毎月 第2・最終 金曜／毎月 10日・末日）
function recurPatternText(rule) {
  const days = RECUR_WEEK_ORDER.filter((w) => rule.days?.includes(w)).map((w) => WEEK[w]).join('・');
  if (rule.kind === 'weekly') return `${(rule.every || 1) === 1 ? '毎週' : `${rule.every}週ごと`} ${days}`;
  if (rule.kind === 'monthlyNth') return `毎月 ${[1, 2, 3, 4, 5].filter((n) => rule.nths?.includes(n)).map((n) => RECUR_NTH_LABEL[n]).join('・')} ${days}曜`;
  return `毎月 ${[...(rule.dates ?? [])].sort((a, b) => a - b).map((n) => (n === RECUR_LAST_DAY ? '末日' : `${n}日`)).join('・')}`;
}

// ---------- 設定に残す ----------

const recurRules = () => Object.values(state.settings?.recurring ?? {}).filter((r) => r && !r.removed);
const recurDoneOf = (id) => state.settings?.recurDone?.[id] ?? null;

function putRecurRule(rule) {
  updateSettings({ recurring: { ...(state.settings?.recurring ?? {}), [rule.id]: rule } });
}

function setRecurDone(id, date, { force = false } = {}) {
  if (!force && (recurDoneOf(id) ?? '') >= date) return;
  updateSettings({ recurDone: { ...(state.settings?.recurDone ?? {}), [id]: date } });
}

// ---------- 案件を足す ----------

let recurFilling = false;

// 決まりごとに、足りない案件を足す。何度呼んでも同じ（もうある案件・消した案件は足さない）
async function fillRecurring() {
  if (recurFilling || !state.settings) return 0;
  recurFilling = true;
  let added = 0;
  try {
    const today = todayStr();
    for (const rule of recurRules().filter((r) => r.active !== false)) {
      const dues = recurDuesToAdd(rule, recurDoneOf(rule.id), today);
      for (const due of dues) {
        const id = recurProjectId(rule.id, due);
        if (byId(id) || state.deleted.has(id)) continue;
        await upsert(recurProject(rule, due));
        added++;
      }
      if (dues.length) setRecurDone(rule.id, dues[dues.length - 1]);
    }
  } finally {
    recurFilling = false;
  }
  return added;
}

function recurProject(rule, due) {
  return {
    ...rule.template, id: recurProjectId(rule.id, due), recurId: rule.id,
    title: recurTitle(rule.template.title, due), startDate: addDays(due, -(rule.lead || 0)), dueDate: due,
    billingMonth: monthOf(due), billingManual: false, status: 'active', completedAt: null, createdAt: nowIso(),
  };
}

// 止める：まだ手を付けていない先の案件も消すか聞く（消した物はゴミ箱から戻せる）
async function stopRecurRule(id) {
  const rule = state.settings?.recurring?.[id];
  if (!rule) return;
  const future = state.projects.filter((p) => p.recurId === id && p.status === 'active' && !p.stage && p.dueDate >= todayStr());
  const drop = future.length && confirm(`先に入れてある、まだ手を付けていない ${future.length} 件（${future.map((p) => shortDate(p.dueDate)).join('・')}）も消しますか？\n（消した案件はゴミ箱に入り、「再開」すると戻ります）`);
  // 止めた時に消した物は覚えておき、再開した時に戻す
  putRecurRule({ ...rule, active: false, stoppedIds: drop ? future.map((p) => p.id) : [] });
  if (drop) for (const p of future) await remove(p.id);
}

async function resumeRecurRule(id) {
  const rule = state.settings?.recurring?.[id];
  if (!rule) return;
  putRecurRule({ ...rule, active: true, stoppedIds: [] });
  // 止めた時に消した案件のうち、納期がまだ来ていない物をゴミ箱から戻す
  for (const pid of rule.stoppedIds ?? []) {
    const d = state.deleted.get(pid);
    if (d?.project && !byId(pid) && d.project.dueDate >= todayStr()) await upsert({ ...d.project });
  }
  setRecurDone(id, addDays(todayStr(), -1), { force: true }); // 止めていた間の分は足さず、今日から先を足し直す
  await fillRecurring();
}

function removeRecurRule(id) {
  const rule = state.settings?.recurring?.[id];
  if (!rule || !confirm(`くり返し「${rule.template.title || rule.template.client}（${recurPatternText(rule)}）」を消します。\n今まで入った案件はそのまま残ります`)) return;
  putRecurRule({ ...rule, active: false, removed: true });
}

// ---------- 入力フォーム ----------

const recurForm = { on: false, kind: 'weekly', every: 1, days: new Set(), nths: new Set(), dates: new Set() };

function setRecurOn(on) {
  recurForm.on = on && !state.editingId;
  for (const b of $('f-repeat').querySelectorAll('button')) b.classList.toggle('active', (b.dataset.repeat === 'recur') === recurForm.on);
  $('f-repeat-box').hidden = !recurForm.on;
  $('f-once-dates').hidden = recurForm.on;
  renderRecurForm();
}

function resetRecurForm() {
  Object.assign(recurForm, { kind: 'weekly', every: 1, days: new Set(), nths: new Set(), dates: new Set() });
  $('f-repeat-kind').value = 'weekly-1';
  $('f-repeat-from').value = todayStr();
  $('f-repeat-until').value = '';
  $('f-repeat-lead').value = 2;
  $('f-repeat-ahead').value = 2;
  setRecurOn(false);
}

// 入力欄から決まりを作る（id・中身はまだ無い）
function recurRuleFromForm() {
  return {
    kind: recurForm.kind, every: recurForm.every,
    days: [...recurForm.days], nths: [...recurForm.nths], dates: [...recurForm.dates],
    from: $('f-repeat-from').value || todayStr(), until: $('f-repeat-until').value || '',
    lead: Math.max(0, Math.floor(Number($('f-repeat-lead').value) || 0)), ahead: Math.max(1, Number($('f-repeat-ahead').value) || 1),
  };
}

// 決まりの入れ忘れ（無ければ null）
function recurFormError(rule) {
  if (rule.kind !== 'monthlyDay' && !rule.days.length) return '納期の曜日を選んでください';
  if (rule.kind === 'monthlyNth' && !rule.nths.length) return '第何週かを選んでください';
  if (rule.kind === 'monthlyDay' && !rule.dates.length) return '納期の日付を選んでください';
  if (rule.until && rule.until < rule.from) return '「いつまで」が「いつから」より前になっています';
  if (!Number.isInteger(Number($('f-repeat-lead').value)) || Number($('f-repeat-lead').value) < 0) return '着手日は納期の何日前かを、0以上の整数で入れてください';
  if (!recurDues(rule, rule.from, { limit: 1 }).length) return 'この期間に、決まりに合う納期がありません';
  return null;
}

function renderRecurForm() {
  const k = recurForm.kind;
  $('f-repeat-days-field').hidden = k === 'monthlyDay';
  $('f-repeat-nths-field').hidden = k !== 'monthlyNth';
  $('f-repeat-dates-field').hidden = k !== 'monthlyDay';
  for (const b of $('f-repeat-days').querySelectorAll('[data-wd]')) b.classList.toggle('active', recurForm.days.has(Number(b.dataset.wd)));
  for (const b of $('f-repeat-nths').querySelectorAll('[data-nth]')) b.classList.toggle('active', recurForm.nths.has(Number(b.dataset.nth)));
  for (const b of $('f-repeat-dates').querySelectorAll('[data-date]')) b.classList.toggle('active', recurForm.dates.has(Number(b.dataset.date)));
  const rule = recurRuleFromForm();
  const err = recurFormError(rule);
  const el = $('f-repeat-preview');
  if (err) { el.textContent = err; return; }
  const first = recurDuesToAdd(rule, null, todayStr());
  const next = recurDues(rule, first.length ? addDays(first[first.length - 1], 1) : rule.from, { limit: 3 });
  el.innerHTML = `<b>${esc(recurPatternText(rule))}</b>。今は <b>${first.length} 件</b>（納期 ${esc(first.map(shortDate).join('・'))}）を入れ、`
    + `納期が来て 1 件終わるごとに次を足します${next.length ? `（次は ${esc(next.map(shortDate).join('・'))}…）` : ''}。`
    + `${rule.until ? `${esc(shortDate(rule.until))}まで` : '終わりの日は無し（止めるまで続きます）'}。案件名の後ろに納期の日付が付きます`;
}

function bindRecurForm() {
  $('f-repeat').addEventListener('click', (e) => {
    const b = e.target.closest('[data-repeat]');
    if (b) setRecurOn(b.dataset.repeat === 'recur');
  });
  $('f-repeat-kind').addEventListener('change', () => {
    const [kind, every] = $('f-repeat-kind').value.split('-');
    recurForm.kind = kind;
    recurForm.every = Number(every) || 1;
    renderRecurForm();
  });
  const toggle = (set, v) => { if (set.has(v)) set.delete(v); else set.add(v); renderRecurForm(); };
  $('f-repeat-days').addEventListener('click', (e) => { const b = e.target.closest('[data-wd]'); if (b) toggle(recurForm.days, Number(b.dataset.wd)); });
  $('f-repeat-nths').addEventListener('click', (e) => { const b = e.target.closest('[data-nth]'); if (b) toggle(recurForm.nths, Number(b.dataset.nth)); });
  $('f-repeat-dates').addEventListener('click', (e) => { const b = e.target.closest('[data-date]'); if (b) toggle(recurForm.dates, Number(b.dataset.date)); });
  $('f-repeat-quick').addEventListener('click', (e) => {
    const b = e.target.closest('[data-until]');
    if (!b) return;
    const k = b.dataset.until;
    $('f-repeat-until').value = k === 'none' ? '' : monthEnd(shiftMonth(monthOf(todayStr()), Number(k)));
    renderRecurForm();
  });
  for (const id of ['f-repeat-from', 'f-repeat-until', 'f-repeat-lead', 'f-repeat-ahead']) $(id).addEventListener('input', renderRecurForm);
  // 毎月◯日のボタン（1〜31・末日）
  $('f-repeat-dates').innerHTML = [...Array(31)].map((_, i) => `<button type="button" data-date="${i + 1}">${i + 1}</button>`).join('')
    + `<button type="button" data-date="${RECUR_LAST_DAY}" class="wide">末日</button>`;
}

// フォームの中身から決まりを作り、最初の案件を足す。足した件数を返す
async function addRecurFromForm(value) {
  const id = newId();
  const template = { ...value };
  for (const k of ['startDate', 'dueDate', 'billingMonth', 'billingManual', 'progress', 'projectFile', 'recur']) delete template[k];
  const rule = { id, ...recurRuleFromForm(), template, active: true, createdAt: nowIso() };
  putRecurRule(rule);
  return fillRecurring();
}

// ---------- 設定画面の一覧 ----------

function renderRecurList() {
  const rules = recurRules().sort((a, b) => (b.createdAt ?? '').localeCompare(a.createdAt ?? ''));
  $('recur-count').textContent = rules.length ? `${rules.length}件` : '';
  $('recur-list').innerHTML = rules.length ? rules.map((r) => {
    const on = r.active !== false;
    const next = on ? recurDues(r, todayStr(), { limit: 1 })[0] : null;
    const t = r.template;
    return `<li style="${clientStyle(t.client)}" class="${on ? '' : 'stopped'}">
      <span class="trash-main"><span class="trash-title"><span class="client-chip">${esc(t.client)}</span> ${esc(t.title) || '<span class="muted">（案件名なし）</span>'}</span>
        <small class="muted">${esc(recurPatternText(r))} ・ 着手は納期の${r.lead || 0}日前 ・ 先に${r.ahead || 1}件 ・ ${esc(shortDate(r.from))}から${r.until ? `${esc(shortDate(r.until))}まで` : ''}
        ${on ? (next ? ` ・ 次の納期 ${esc(shortDate(next))}` : ' ・ もう納期はありません') : ' ・ <b>止めています</b>'}</small></span>
      <span class="recur-btns">
        ${on ? `<button type="button" class="ghost small" data-recur-stop="${esc(r.id)}">止める</button>` : `<button type="button" class="ghost small" data-recur-resume="${esc(r.id)}">再開</button>`}
        <button type="button" class="btn-remove" data-recur-remove="${esc(r.id)}">消す</button>
      </span>
    </li>`;
  }).join('') : '<li class="muted small-empty">くり返しの案件はありません。「＋ 案件を追加」の「くり返し」で作れます</li>';
}

function bindRecurList() {
  $('recur-list').addEventListener('click', async (e) => {
    const b = e.target.closest('[data-recur-stop],[data-recur-resume],[data-recur-remove]');
    if (!b) return;
    if (b.dataset.recurStop) await stopRecurRule(b.dataset.recurStop);
    else if (b.dataset.recurResume) await resumeRecurRule(b.dataset.recurResume);
    else removeRecurRule(b.dataset.recurRemove);
    renderRecurList();
  });
}

// 一覧の札：くり返しで入った案件
function recurTag(p) {
  const rule = p.recurId ? state.settings?.recurring?.[p.recurId] : null;
  if (!rule) return '';
  return `<span class="recur-tag" title="くり返し：${esc(recurPatternText(rule))}${rule.active === false ? '（止めています）' : ''}。設定の「くり返しの案件」で止められます">↻ ${esc(recurPatternText(rule))}</span>`;
}

// 日をまたいだ時・アプリに戻った時にも足す
function watchRecurring() {
  let day = todayStr();
  const check = () => { if (todayStr() !== day) { day = todayStr(); fillRecurring(); } };
  document.addEventListener('visibilitychange', () => { if (!document.hidden) { day = todayStr(); fillRecurring(); } });
  setInterval(check, 60_000);
}
