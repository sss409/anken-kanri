// カレンダータブの「時間線」（0.50.0）
// 1 件を 1 行にして、着手日から納期までを横の線で出す。上から納期が近い順。
// 見える日数は TL_DAYS の段で拡大・縮小し、選んだ段はこの端末に残る（app.js の prefGet / prefSet）

const TL_DAYS = [90, 60, 45, 30, 21, 14, 10, 7, 5]; // 左が縮小、右が拡大

const timeline = {
  shift: 0, // 今日を基準に、見ている範囲を何日ずらしたか
  wheel: 0, // Ctrl＋ホイールの回した量のたまり
};

const isTimeline = () => prefGet('calMode', 'timeline') !== 'month';

function tlLevel() {
  const i = TL_DAYS.indexOf(Number(prefGet('calDays', '')));
  return i >= 0 ? i : TL_DAYS.indexOf(isNarrow() ? 14 : 30);
}

// 見えている範囲。今日の少し前から始める
function tlWindow() {
  const days = TL_DAYS[tlLevel()];
  const start = addDays(todayStr(), timeline.shift - Math.max(1, Math.floor(days / 10)));
  return { start, days, end: addDays(start, days - 1) };
}

// 進行中は見えている範囲の外でも全部出す。完了済みは範囲にかかる物だけ（古い物で埋まらないように）
function tlItems({ start, end }) {
  return state.projects
    .filter((p) => p.status === 'active' || (state.showDoneOnCal && p.startDate <= end && p.dueDate >= start))
    .sort((a, b) => byDueThenNo(a, b) || a.startDate.localeCompare(b.startDate));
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
  if (p.dueDate < start) return `<span class="tl-off left">◂ ${shortDate(p.dueDate)}</span>`;
  if (p.startDate > end) return `<span class="tl-off right">${shortDate(p.startDate)} 着手 ▸</span>`;
  const from = p.startDate < start ? start : p.startDate;
  const to = p.dueDate > end ? end : p.dueDate;
  const cls = `tl-bar ${p.startDate < start ? 'cont-l' : ''} ${p.dueDate > end ? 'cont-r' : ''}`;
  const left = (diffDays(start, from) / days) * 100;
  const width = Math.max(1, diffDays(from, to) + 1) / days * 100;
  return `<span class="${cls}" style="left:${left}%;width:${width}%"></span>`;
}

function tlRow(p, win) {
  const done = p.status === 'done';
  const badge = done ? { cls: '', text: '完了' } : dueBadge(p);
  const cls = `tl-row ${done ? 'done' : ''} ${badge.cls}`;
  return `<button class="${cls}" data-edit="${p.id}" title="${esc(calTip(p))}" style="${clientStyle(p.client)}">
    <span class="tl-name"><span class="kind-mark ${p.kind}">${p.kind === 'short' ? 'S' : 'L'}</span><span class="client-chip">${esc(p.client)}</span><span class="tl-title">${esc(p.title || '（案件名なし）')}</span></span>
    <span class="tl-track">${tlBar(p, win)}</span>
    <span class="tl-due"><b>${badge.text}</b><small>${shortDate(p.dueDate)}</small></span>
  </button>`;
}

function renderTimeline() {
  const win = tlWindow();
  const level = tlLevel();
  const box = $('timeline');
  $('cal-label').textContent = `${shortDate(win.start)} 〜 ${shortDate(win.end)}`;
  $('tl-zoom').value = level;
  $('tl-zoom').setAttribute('aria-valuetext', `${win.days}日分`);
  $('tl-days').textContent = `${win.days}日分`;
  $('tl-out').disabled = level === 0;
  $('tl-in').disabled = level === TL_DAYS.length - 1;

  const items = tlItems(win);
  if (!items.length) {
    box.innerHTML = '<p class="empty">進行中の案件はありません。</p>';
    return;
  }
  box.innerHTML = `<div class="tl-head"><span class="tl-name">納期が近い順</span><span class="tl-track"></span><span class="tl-due">納期</span></div>
    <div class="tl-body"><div class="tl-grid"><span class="tl-track"></span></div>${items.map((p) => tlRow(p, win)).join('')}</div>`;
  // 日付の間引きは、並べた後の本当の幅で決める
  const track = box.querySelector('.tl-head .tl-track');
  const { grid, labels } = tlScale(win, track.clientWidth / win.days);
  track.innerHTML = labels;
  box.querySelector('.tl-grid .tl-track').innerHTML = grid;
}

function tlZoomTo(level) {
  prefSet('calDays', String(TL_DAYS[Math.min(TL_DAYS.length - 1, Math.max(0, level))]));
  renderTimeline();
}

// 前後へは、見えている日数の半分ずつ動かす
function tlMove(dir) {
  timeline.shift += dir * Math.round(TL_DAYS[tlLevel()] / 2);
  renderTimeline();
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
  $('timeline').addEventListener('wheel', (e) => {
    if (!e.ctrlKey) return;
    e.preventDefault(); // ページ全体の拡大にしない
    timeline.wheel += e.deltaY;
    if (Math.abs(timeline.wheel) < 60) return;
    const step = timeline.wheel < 0 ? 1 : -1;
    timeline.wheel = 0;
    tlZoomTo(tlLevel() + step);
  }, { passive: false });
  let timer = null;
  window.addEventListener('resize', () => {
    clearTimeout(timer);
    timer = setTimeout(() => { if (state.tab === 'calendar' && isTimeline()) renderTimeline(); }, 150);
  });
}
