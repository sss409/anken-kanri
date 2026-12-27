// カレンダータブの「時間線」（0.50.0・横スクロールは 0.51.0）
// 1 件を 1 行にして、着手日から納期までを横の線で出す。上から納期が近い順。
// 見える日数は TL_DAYS の段で拡大・縮小し、選んだ段はこの端末に残る（app.js の prefGet / prefSet）

const TL_DAYS = [90, 60, 45, 30, 21, 14, 10, 7, 5]; // 左が縮小、右が拡大

const timeline = {
  left: null, // 左端に見えている日（今日から何日目か・小数あり）。null は最初の位置
  wheel: 0, // Ctrl＋ホイールの回した量のたまり
  view: null, // 今並べている物 { start, days, shown, dayPx }
};

const isTimeline = () => prefGet('calMode', 'timeline') !== 'month';

function tlLevel() {
  const i = TL_DAYS.indexOf(Number(prefGet('calDays', '')));
  return i >= 0 ? i : TL_DAYS.indexOf(isNarrow() ? 14 : 30);
}

// 進行中は全部。完了済みは、見えている期間にかかる行だけ tlSync が出す（古い物で埋まらないように）
function tlItems() {
  return state.projects
    .filter((p) => p.status === 'active' || state.showDoneOnCal)
    .sort((a, b) => byDueThenNo(a, b) || a.startDate.localeCompare(b.startDate));
}

// 横に動かせる範囲。案件が全部入る幅で、前後 1 年まで（日付の打ち間違いで広がりすぎないように）
function tlRange(items) {
  const today = todayStr();
  const min = (a, b) => (a < b ? a : b);
  const max = (a, b) => (a > b ? a : b);
  let start = addDays(today, -90);
  let end = addDays(today, 120);
  for (const p of items) {
    start = min(start, addDays(p.startDate, -7));
    end = max(end, addDays(p.dueDate, 14));
  }
  start = max(start, addDays(today, -365));
  end = min(end, addDays(today, 365));
  return { start, end, days: diffDays(start, end) + 1 };
}

// 上の日付。1 日の幅（px）に合わせて、毎日・週ごと・2 週ごとに間引く
function tlScale({ start, days }, dayPx) {
  const today = todayStr();
  let grid = '';
  let labels = '';
  for (let i = 0; i < days; i++) {
    const day = addDays(start, i);
    const d = parseDate(day);
    const left = (i / days) * 100;
    const monday = d.getDay() === 1;
    if (d.getDay() % 6 === 0) grid += `<i class="we" style="left:${left}%;width:${100 / days}%"></i>`;
    if (dayPx >= 24 || monday) grid += `<i class="line" style="left:${left}%"></i>`;
    if (day === today) grid += `<i class="now" style="left:${left}%;width:${100 / days}%"></i>`;

    const md = `${d.getMonth() + 1}/${d.getDate()}`;
    let text = '';
    if (dayPx >= 58) text = shortDate(day);
    else if (dayPx >= 24) text = i === 0 || d.getDate() === 1 ? md : String(d.getDate());
    else if (monday && (dayPx * 7 >= 38 || Math.floor(diffDays('2024-01-01', day) / 7) % 2 === 0)) text = md;
    if (day === today) text = dayPx >= 24 ? text : '今日';
    else if (dayPx < 24 && Math.abs(diffDays(today, day)) * dayPx < 34) text = ''; // 「今日」と重なる所は出さない
    if (text) labels += `<span class="${day === today ? 'now' : ''}" style="left:${left}%;${dayPx >= 24 ? `width:${100 / days}%` : ''}">${text}</span>`;
  }
  return { grid, labels };
}

function tlBar(p, { start, days, end }) {
  if (p.dueDate < start || p.startDate > end) return '';
  const from = p.startDate < start ? start : p.startDate;
  const to = p.dueDate > end ? end : p.dueDate;
  const left = (diffDays(start, from) / days) * 100;
  const width = Math.max(1, diffDays(from, to) + 1) / days * 100;
  return `<span class="tl-bar" style="left:${left}%;width:${width}%"></span>`;
}

// 納期までの日数と案件名の欄は左に貼り付き、線だけが横に動く。線が画面の外にある時は、その欄の脇に日付を出す
function tlRow(p, range) {
  const done = p.status === 'done';
  const cls = `tl-row ${done ? 'done' : dueBadge(p).cls}`;
  const from = diffDays(range.start, p.startDate);
  const to = Math.max(from, diffDays(range.start, p.dueDate)) + 1;
  return `<button class="${cls}" data-open-detail="${p.id}" data-from="${from}" data-to="${to}" title="${esc(calTip(p))}" style="${clientStyle(p.client)}">
    ${dueHtml(p, 'tl-due')}
    <span class="tl-name"><span class="kind-mark ${p.kind}">${p.kind === 'short' ? 'S' : 'L'}</span><span class="client-chip">${esc(p.client)}</span><span class="tl-title">${esc(p.title || '（案件名なし）')}</span><span class="tl-off left">◂ ${shortDate(p.dueDate)}</span></span>
    <span class="tl-track">${tlBar(p, range)}</span>
    <span class="tl-end"><span class="tl-off right">${shortDate(p.startDate)} 着手 ▸</span></span>
  </button>`;
}

function renderTimeline() {
  const level = tlLevel();
  const shown = TL_DAYS[level];
  const box = $('timeline');
  $('tl-zoom').value = level;
  $('tl-zoom').setAttribute('aria-valuetext', `${shown}日分`);
  $('tl-days').textContent = `${shown}日分`;
  $('tl-out').disabled = level === 0;
  $('tl-in').disabled = level === TL_DAYS.length - 1;

  const items = tlItems();
  if (!items.length) {
    timeline.view = null;
    $('cal-label').textContent = '';
    box.innerHTML = '<p class="empty">進行中の案件はありません。</p>';
    return;
  }
  const left = timeline.left ?? -Math.max(1, Math.floor(shown / 10)); // 最初は今日の少し前から
  const top = box.scrollTop;
  const range = tlRange(items);
  box.innerHTML = `<div class="tl-head"><span class="tl-due">納期まで</span><span class="tl-name">案件（納期が近い順）</span><span class="tl-track"></span></div>
    <div class="tl-body"><div class="tl-grid"><span class="tl-track"></span></div>${items.map((p) => tlRow(p, range)).join('')}</div>`;
  // 1 日の幅は、並べた後の本当の幅で決める（縦のスクロールバーの分を除くため）
  box.style.setProperty('--tl-view', `${box.clientWidth}px`);
  const side = (sel) => box.querySelector(`.tl-head ${sel}`).offsetWidth; // スマホ幅では 0
  const dayPx = Math.max(1, box.clientWidth - side('.tl-name') - side('.tl-due')) / shown;
  box.style.setProperty('--tl-w', `${dayPx * range.days}px`);
  const { grid, labels } = tlScale(range, dayPx);
  box.querySelector('.tl-head .tl-track').innerHTML = labels;
  box.querySelector('.tl-grid .tl-track').innerHTML = grid;
  timeline.view = { ...range, shown, dayPx };
  box.scrollLeft = (left + diffDays(range.start, todayStr())) * dayPx;
  box.scrollTop = top;
  tlSync();
}

// 横に動いた後の位置に、見出しの期間と「画面の外」の印を合わせる
function tlSync() {
  const v = timeline.view;
  if (!v) return;
  const box = $('timeline');
  const from = box.scrollLeft / v.dayPx;
  const to = from + v.shown;
  const first = addDays(v.start, Math.round(from));
  $('cal-label').textContent = `${shortDate(first)} 〜 ${shortDate(addDays(first, v.shown - 1))}`;
  for (const row of box.querySelectorAll('.tl-row')) {
    row.classList.toggle('off-l', Number(row.dataset.to) <= from + 0.05);
    row.classList.toggle('off-r', Number(row.dataset.from) >= to - 0.05);
  }
}

// at は動かさない所（見えている幅の 0〜1）。無ければ今日、今日が見えていなければまん中
function tlZoomTo(level, at) {
  const next = Math.min(TL_DAYS.length - 1, Math.max(0, level));
  const v = timeline.view;
  if (v) {
    const left = $('timeline').scrollLeft / v.dayPx - diffDays(v.start, todayStr());
    const now = -left / v.shown;
    const keep = at ?? (now >= 0 && now < 1 ? now : 0.5);
    timeline.left = left + keep * (v.shown - TL_DAYS[next]);
  }
  prefSet('calDays', String(TL_DAYS[next]));
  renderTimeline();
}

// ‹ › は、見えている日数の半分ずつ動かす
function tlMove(dir) {
  const v = timeline.view;
  if (v) $('timeline').scrollBy({ left: dir * Math.round(v.shown / 2) * v.dayPx, behavior: 'smooth' });
}

// マウスでつかんで動かす（指はブラウザのスクロールに任せる）
function bindTimelineDrag(box) {
  let drag = null;
  let moved = false;
  box.addEventListener('pointerdown', (e) => {
    moved = false;
    if (e.pointerType !== 'mouse' || e.button !== 0 || e.target === box) return; // box そのものはスクロールバー
    drag = { x: e.clientX, y: e.clientY, left: box.scrollLeft, top: box.scrollTop };
  });
  window.addEventListener('pointermove', (e) => {
    if (!drag) return;
    if (!(e.buttons & 1)) { drag = null; box.classList.remove('dragging'); return; }
    const dx = e.clientX - drag.x;
    const dy = e.clientY - drag.y;
    if (!moved && Math.hypot(dx, dy) < 6) return;
    moved = true;
    box.classList.add('dragging');
    box.scrollLeft = drag.left - dx;
    box.scrollTop = drag.top - dy;
  });
  window.addEventListener('pointerup', () => {
    drag = null;
    box.classList.remove('dragging');
    setTimeout(() => { moved = false; }, 0);
  });
  // 動かした後に離しても、詳細は開かない
  box.addEventListener('click', (e) => { if (moved) { e.preventDefault(); e.stopPropagation(); } }, true);
}

function bindTimeline() {
  $('cal-mode').addEventListener('click', (e) => {
    const b = e.target.closest('[data-cal-mode]');
    if (b) { prefSet('calMode', b.dataset.calMode); renderCalendar(); }
  });
  $('tl-zoom').max = TL_DAYS.length - 1;
  $('tl-zoom').addEventListener('input', (e) => tlZoomTo(Number(e.target.value)));
  $('tl-out').addEventListener('click', () => tlZoomTo(tlLevel() - 1));
  $('tl-in').addEventListener('click', () => tlZoomTo(tlLevel() + 1));
  const box = $('timeline');
  bindTimelineDrag(box);
  box.addEventListener('scroll', () => {
    const v = timeline.view;
    if (!v || !box.clientWidth) return; // 別のタブにいる間は覚えた位置を変えない
    timeline.left = box.scrollLeft / v.dayPx - diffDays(v.start, todayStr());
    tlSync();
  }, { passive: true });
  box.addEventListener('wheel', (e) => {
    if (!e.ctrlKey) {
      // 日数・案件名の上では縦（ブラウザ任せ）、線と日付の上では横に動かす。横に回した分（タッチパッド・Shift）もブラウザ任せ
      if (e.shiftKey || Math.abs(e.deltaX) > Math.abs(e.deltaY) || e.target.closest('.tl-due, .tl-name')) return;
      e.preventDefault();
      box.scrollLeft += e.deltaY * (e.deltaMode === 1 ? 33 : e.deltaMode === 2 ? box.clientWidth : 1);
      return;
    }
    e.preventDefault(); // ページ全体の拡大にしない
    timeline.wheel += e.deltaY;
    if (Math.abs(timeline.wheel) < 60) return;
    const step = timeline.wheel < 0 ? 1 : -1;
    timeline.wheel = 0;
    const r = box.querySelector('.tl-head .tl-name')?.getBoundingClientRect();
    const v = timeline.view;
    const at = v ? (e.clientX - (r.width ? r.right : box.getBoundingClientRect().left)) / (v.shown * v.dayPx) : 0.5;
    tlZoomTo(tlLevel() + step, Math.min(1, Math.max(0, at)));
  }, { passive: false });
  let timer = null;
  window.addEventListener('resize', () => {
    clearTimeout(timer);
    timer = setTimeout(() => { if (state.tab === 'calendar' && isTimeline()) renderTimeline(); }, 150);
  });
}
