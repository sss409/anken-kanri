// 実績公開タブと X への共有（0.62.0）：納品した動画が公開されたら知らせ、そこから X の投稿画面を文入りで開く
//   shared … 案件に残す共有の記録。{ at: 押した時刻, site?: 共有した動画のサイト }。無ければまだ共有していない
//   settings.shareText … 投稿の文のひな形。無ければ SHARE_TEXT
// 投稿はしない（X の画面を開くだけ。押すのはオーナー）。公開の記録そのものは publish.js

const SHARE_TEXT = 'こちら編集させていただきました！\n\n{題}';
const SHARE_RECENT = 14;  // 知らせとタブの数に入れる、公開からの日数（古い物をまとめて知らせない）
const SHARE_LIMIT = 280;  // X の 1 投稿の長さ（全角は 2、URL は 23 と数える）
const SHARE_URL_LEN = 24; // URL と、その前の空白
const SHARE_VIA_LEN = 13; // YouTube の時に X が最後に足す「 @YouTubeより」

// month＝見ている月（null＝動画のある一番新しい月、'all'＝全期間）
const shareView = { filter: 'todo', month: null, focus: null, news: [], pending: null }; // news＝上の帯で知らせている案件、pending＝通知から開いたが、まだ同期で届いていない案件

const shareItems = () => state.projects.filter((p) => !p.published?.none && publishedSites(p).length > 0);
// 公開日（両方のサイトにある時は、先に出た方）。無ければ完了日
const shareDay = (p) => publishedSites(p).map((s) => p.published[s].at).filter(Boolean).sort()[0] ?? p.completedAt ?? '';
const shareMonthOf = (p) => { const d = shareDay(p); return d ? monthOf(d) : ''; };
const isShareRecent = (p) => { const d = shareDay(p); return !d || diffDays(d.slice(0, 10), todayStr()) <= SHARE_RECENT; };

// ---------- 投稿の文 ----------

// 題のタグの直し：オーバーウォッチは #ow でなく #ow2 が正しい（YouTube の題が #ow の動画がある）
const shareTags = (t) => t.replace(/[#＃]ow(?![\p{L}\p{N}_])/giu, '$&2');

const shareLength = (s) => [...s].reduce((n, c) => n + (c.codePointAt(0) <= 0x10ff ? 1 : 2), 0);

// 長さに収まるまで、題の後ろを削る
function shareText(p, site) {
  const base = (state.settings?.shareText || SHARE_TEXT).trim();
  // X の投稿は、文がそのまま題になっている（引用で見える）ので入れない
  let title = site === 'x' ? '' : shareTags(p.published[site].title ?? '').trim();
  const fill = (t) => base.replaceAll('{クライアント}', p.client).replaceAll('{題}', t).replace(/\n{3,}/g, '\n\n').trim();
  const max = SHARE_LIMIT - SHARE_URL_LEN - (site === 'youtube' ? SHARE_VIA_LEN : 0);
  let text = fill(title);
  while (title && shareLength(text) > max) {
    title = [...title].slice(0, -2).join('').replace(/…$/, '');
    text = fill(title ? `${title}…` : '');
  }
  return text;
}

function shareUrl(p, site) {
  const url = parsePublishUrl(p.published[site].url).url.replace('//www.', '//');
  const q = `url=${encodeURIComponent(url)}&text=${encodeURIComponent(shareText(p, site))}`;
  // YouTube の共有ボタンと同じ形にする（最後に「@YouTubeより」が付く）
  const via = site === 'youtube' ? `&via=YouTube&related=${encodeURIComponent('YouTube,YouTubeTrends,YTCreators')}` : '';
  return `https://x.com/intent/post?${q}${via}`;
}

// X に上がった動画は、元の投稿の引用にする（文の最後が投稿の URL なら、X が引用として出す。後ろに何も足さない）
const shareLabel = (site) => (site === 'x' ? 'X で引用' : 'X で共有');

function shareButton(p, site, label, cls) {
  return `<a class="${cls}" href="${esc(shareUrl(p, site))}" target="_blank" rel="noopener noreferrer" data-share="open" data-id="${p.id}" data-site="${site}">${label}</a>`;
}

// ---------- タブ ----------

function shareCard(p) {
  const sites = publishedSites(p);
  const main = sites[0];
  const v = p.published[main];
  const act = (name, label) => `<button type="button" class="ghost" data-share="${name}" data-id="${p.id}">${label}</button>`;
  const done = p.shared?.at;
  const more = sites.slice(1).map((s) => shareButton(p, s, (s === 'x' ? 'X の投稿を引用' : `${PUBLISH_SITE[s]} の方を共有`), 'btn-link')).join('');
  return `<li class="share-card${shareView.focus === p.id ? ' focus' : ''}" data-share-card="${p.id}">
      ${videoThumb({ ...(findClientVideo(p.client, v.id) ?? {}), ...v }, main, true)}
      <div class="share-main">
        <button type="button" class="share-title" data-open-detail="${p.id}">${esc(p.title || v.title || '（題なし）')}</button>
        <div class="muted share-client">${clientIconHtml(p.client, 'row')}<span>${esc(p.client)}</span></div>
        <div class="share-tags">${v.at ? '' : '<span class="muted">公開日は未確認</span>'}${sites.map((s) => publishLink(p.published[s], s, 'publish-tag on')).join('')}</div>
        <div class="share-btns">
          ${shareButton(p, main, `${done ? 'もう一度 ' : ''}${shareLabel(main)}`, `btn-link share-go${done ? ' again' : ''}`)}${more}
          ${done ? `<span class="muted">${shortDate(localDay(done))} 共有済み</span>${act('undo', '未共有に戻す')}` : act('mark', '共有済みにする')}
        </div>
      </div></li>`;
}

// 共有の時刻（UTC）→ この端末での日付
function localDay(iso) {
  const d = new Date(iso);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

// 大きい表紙が無い動画は、小さい表紙に替える（YouTube は、無い時に幅 120 の灰色の絵を返す）
function fixThumb(e) {
  const img = e.target;
  if (!img.dataset?.small || (e.type === 'load' && img.naturalWidth > 120)) return;
  img.src = img.dataset.small;
  delete img.dataset.small;
}

const shareMonth = (items) => shareView.month ?? ((items[0] && shareMonthOf(items[0])) || monthOf(todayStr()));

// 月ごとの一覧。全期間の時だけ、月の見出しを付ける
function shareListHtml(rows, month) {
  if (month !== 'all') return `<ul class="share-list">${rows.map(shareCard).join('')}</ul>`;
  const months = new Map();
  for (const p of rows) months.set(shareMonthOf(p), [...(months.get(shareMonthOf(p)) ?? []), p]);
  return [...months].map(([m, list]) => `<section class="share-month"><h3>${m ? monthLabel(m) : '公開日が未確認'} <span class="muted">${list.length}本</span></h3>
    <ul class="share-list">${list.map(shareCard).join('')}</ul></section>`).join('');
}

function shareEmpty(total, count, month) {
  if (!total) return '公開が見つかった動画はまだありません。納品した動画がクライアントの YouTube・X に出ると、ここに入ります。';
  const when = month === 'all' ? '' : `${monthLabel(month)}に`;
  return count ? `${when}まだ共有していない動画はありません。` : `${when}公開された動画はありません。`;
}

function renderShare() {
  const items = shareItems().sort((a, b) => shareDay(b).localeCompare(shareDay(a)));
  const month = shareMonth(items);
  const all = month === 'all' ? items : items.filter((p) => shareMonthOf(p) === month);
  const todo = all.filter((p) => !p.shared?.at);
  $('share-label').textContent = month === 'all' ? '全期間' : monthLabel(month);
  $('share-all').classList.toggle('active', month === 'all');
  // 月で分けると、ほかの月の共有し忘れに気づけないので、本数を出す
  const others = items.filter((p) => !p.shared?.at).length - todo.length;
  $('share-others').hidden = !others;
  $('share-others').textContent = `ほかの月に未共有 ${others} 本`;
  const rows = shareView.filter === 'todo' ? todo : all;
  const count = { todo: todo.length, all: all.length };
  for (const b of $('share-filter').querySelectorAll('button')) {
    const on = b.dataset.shareFilter === shareView.filter;
    b.classList.toggle('active', on);
    b.setAttribute('aria-pressed', on);
    b.textContent = `${b.dataset.shareFilter === 'todo' ? '未共有' : 'すべて'} ${count[b.dataset.shareFilter]}`;
  }
  const cands = state.projects.filter((p) => publishCands(p).length);
  $('share-cands').hidden = !cands.length;
  $('share-cands').innerHTML = cands.length ? `<p class="muted">この案件の動画かもしれない公開があります。押して選ぶと、下の一覧に入ります。</p>
    ${cands.map((p) => `<button type="button" class="ghost small" data-open-detail="${p.id}">${esc(p.title || p.client)}（候補 ${publishCands(p).length} 本）</button>`).join('')}` : '';
  $('share-list').innerHTML = rows.length ? shareListHtml(rows, month) : `<p class="empty">${shareEmpty(items.length, all.length, month)}</p>`;
  const box = $('share-text');
  if (document.activeElement !== box && !box.dataset.dirty) box.value = state.settings?.shareText || SHARE_TEXT;
}

// タブの数（最近公開されて、まだ共有していない物）と、上の帯。どのタブにいても出す
function renderShareNews() {
  const n = shareItems().filter((p) => !p.shared?.at && isShareRecent(p)).length;
  const tab = $('tabs').querySelector('[data-tab="share"]');
  if (n) tab.dataset.count = n > 99 ? '99+' : n; else delete tab.dataset.count;
  tab.setAttribute('aria-label', `${tabName(tab)}${n ? `（未共有 ${n} 本）` : ''}`);
  shareView.news = shareView.news.filter((id) => { const p = byId(id); return p && publishedSites(p).length && !p.shared?.at; });
  const news = shareView.news.map(byId);
  $('share-bar').hidden = !news.length;
  if (!news.length) return;
  const one = news.length === 1 ? news[0] : null;
  $('share-bar-msg').textContent = one ? `${one.client}「${one.title || '（題なし）'}」が公開されました` : `${news.length} 本の動画が公開されました`;
  $('share-bar-go').innerHTML = one ? shareButton(one, publishedSites(one)[0], shareLabel(publishedSites(one)[0]), 'share-bar-link') : '';
}

function openShareTab(id = null) {
  shareView.focus = id;
  if (id && byId(id)?.shared?.at) shareView.filter = 'all';
  // 知らせた動画の月を開く。何本もある時（id なし）は、月をまたいでも全部見えるようにする
  shareView.month = (id && byId(id) && shareMonthOf(byId(id))) || 'all';
  // 設定で隠していても、知らせから来た時は開く
  setTab('share');
  if (id) document.querySelector(`[data-share-card="${CSS.escape(id)}"]`)?.scrollIntoView({ block: 'center' });
}

// ---------- 新しい公開の知らせ ----------

// 前に見た時から増えた公開を探す。初めての端末では、今ある物を覚えるだけで知らせない
function checkNewPublished() {
  if (!state.projects.length) return;
  const items = shareItems();
  let seen = null;
  try { seen = JSON.parse(prefGet('shareSeen', 'null')); } catch { /* 壊れていたら覚え直す */ }
  const known = new Set(Array.isArray(seen) ? seen : items.map((p) => p.id));
  // 手で入れた物は、入れた本人が知っているので知らせない
  const fresh = items.filter((p) => !known.has(p.id) && p.published.by !== 'hand' && !p.shared?.at && isShareRecent(p));
  const ids = JSON.stringify(items.map((p) => p.id));
  if (ids !== JSON.stringify(seen)) prefSet('shareSeen', ids);
  if (fresh.length) {
    shareView.news = [...new Set([...shareView.news, ...fresh.map((p) => p.id)])];
    notifyPublished(fresh).catch(() => {}); // 端末の通知が出せなくても、帯とタブの数は出る
  }
  openPendingShare();
  renderShareNews();
}

const shareNotifyOn = () => prefGet('shareNotify', '0') === '1' && 'Notification' in window && Notification.permission === 'granted';

// 端末の通知（アプリの画面が裏にある時）。プライベート表示の間は名前を出さない
async function notifyPublished(list) {
  if (!shareNotifyOn() || document.visibilityState === 'visible' || !('serviceWorker' in navigator)) return;
  const reg = await navigator.serviceWorker.ready;
  const one = list.length === 1 ? list[0] : null;
  const secret = isPrivate();
  const body = one ? (secret ? '押すと実績公開タブを開きます' : `${one.client}「${one.title || '（題なし）'}」`) : '押すと実績公開タブを開きます';
  await reg.showNotification(one ? '動画が公開されました' : `${list.length} 本の動画が公開されました`, {
    body, icon: 'icons/icon-192.png', tag: `share-${one ? one.id : 'many'}`,
    data: { id: one?.id ?? null, site: one ? publishedSites(one)[0] : null, url: one ? shareUrl(one, publishedSites(one)[0]) : null },
    actions: one && !secret ? [{ action: 'share', title: shareLabel(publishedSites(one)[0]) }] : [],
  });
}

function renderShareNotify() {
  const can = 'Notification' in window && 'serviceWorker' in navigator;
  const denied = can && Notification.permission === 'denied';
  for (const b of $('share-notify-seg').querySelectorAll('button')) {
    b.classList.toggle('active', (b.dataset.shareNotify === 'on') === shareNotifyOn());
    b.disabled = !can;
  }
  $('share-notify-state').textContent = !can ? 'このブラウザーは通知を出せません。' : denied ? 'ブラウザーの設定で、このアプリの通知が止められています。ブラウザー側で許可すると使えます。' : '';
}

async function setShareNotify(on) {
  // 許可の問いは、オンを押した時だけ出す
  if (on && Notification.permission === 'default') await Notification.requestPermission();
  prefSet('shareNotify', on && Notification.permission === 'granted' ? '1' : '0');
  renderShareNotify();
}

// PC の知らせ（見張り）から #share=案件の id で開いた時。まだ同期で届いていなければ、届くまで待つ
function takeShareHash() {
  const m = /^#share(?:=([\w-]+))?$/.exec(location.hash);
  if (!m) return;
  history.replaceState(null, '', location.pathname + location.search);
  if (!m[1]) { openShareTab(); return; }
  shareView.pending = m[1];
  setTab('share');
  openPendingShare();
}

function openPendingShare() {
  const p = shareView.pending && byId(shareView.pending);
  if (!p || !publishedSites(p).length) return;
  shareView.pending = null;
  openShareTab(p.id);
}

// ---------- 操作 ----------

async function setShared(id, shared, message) {
  const p = byId(id);
  if (!p) return;
  const before = p.shared ?? null;
  await upsert({ ...p, shared });
  showToast(message, () => upsert({ ...byId(id), shared: before }));
}

function handleShare(t) {
  const { share: act, id, site } = t.dataset;
  // リンクはそのまま X を開く。投稿したかはアプリから分からないので、開いた時に共有済みにして、戻せるようにする
  if (act === 'open') return setShared(id, { at: nowIso(), site }, 'X の投稿画面を開き、共有済みにしました');
  if (act === 'mark') return setShared(id, { at: nowIso() }, '共有済みにしました');
  if (act === 'undo') return setShared(id, null, '未共有に戻しました');
  if (act === 'show') { const [first, ...rest] = shareView.news; shareView.news = []; openShareTab(rest.length ? null : first); }
  if (act === 'close') { shareView.news = []; renderShareNews(); }
  if (act === 'save-text' || act === 'reset-text') {
    const box = $('share-text');
    if (act === 'reset-text') box.value = SHARE_TEXT;
    delete box.dataset.dirty;
    const text = box.value.trim();
    updateSettings({ shareText: text && text !== SHARE_TEXT ? text : null });
    renderShare();
    showToast(act === 'reset-text' ? '初めの文に戻しました' : '投稿の文を保存しました', null);
  }
  return null;
}

function setShareMonth(month) {
  shareView.month = month;
  shareView.focus = null;
  renderShare();
}

function bindShareMonth() {
  for (const b of document.querySelectorAll('[data-share-shift]')) {
    b.addEventListener('click', () => {
      const now = shareMonth(shareItems().sort((x, y) => shareDay(y).localeCompare(shareDay(x))));
      setShareMonth(shiftMonth(now === 'all' ? monthOf(todayStr()) : now, Number(b.dataset.shareShift)));
    });
  }
  $('share-today').addEventListener('click', () => setShareMonth(monthOf(todayStr())));
  $('share-all').addEventListener('click', () => setShareMonth('all'));
  $('share-others').addEventListener('click', () => { shareView.filter = 'todo'; setShareMonth('all'); });
  // 画像の合図は親へ伝わらないので、降りる途中で受ける
  for (const type of ['load', 'error']) $('share-list').addEventListener(type, fixThumb, true);
}

function bindShare() {
  bindShareMonth();
  $('share-filter').addEventListener('click', (e) => {
    const b = e.target.closest('[data-share-filter]');
    if (b) { shareView.filter = b.dataset.shareFilter; shareView.focus = null; renderShare(); }
  });
  $('share-text').addEventListener('input', (e) => { e.target.dataset.dirty = '1'; });
  $('share-notify-seg').addEventListener('click', (e) => {
    const b = e.target.closest('[data-share-notify]');
    if (b) setShareNotify(b.dataset.shareNotify === 'on');
  });
  window.addEventListener('hashchange', takeShareHash);
  // 端末の通知を押した時（sw.js から届く）
  navigator.serviceWorker?.addEventListener('message', (e) => {
    if (e.data?.type === 'share-open') openShareTab(e.data.id);
    if (e.data?.type === 'share-done') setShared(e.data.id, { at: nowIso(), site: e.data.site }, 'X の投稿画面を開き、共有済みにしました');
  });
}
