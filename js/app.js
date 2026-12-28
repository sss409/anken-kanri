// util.js・db.js・config.js・sync.js を先に読み込んでおくこと（index.html をダブルクリックで開けるよう、モジュールにしていない）

// 配布時のバージョン。上げたら CHANGELOG.md も更新する
const APP_VERSION = '0.71.0';

const $ = (id) => document.getElementById(id);

const state = {
  projects: [],
  invoices: new Map(), // "YYYY-MM|クライアント"（追加の請求書は後ろに |2）→ { invoicedAt, paidAt, projectIds }
  deleted: new Map(),  // 削除した案件 id → { id, deletedAt }
  quotes: new Map(),   // 見積書 id → { id, client, items, status, … }（quote.js・0.29.0）
  worklogs: new Map(), // 作業枠の記録 id → { id, date, kind, projectId, isBreak, memo, startAt, endAt, … }（work.js）
  settings: null,      // 請求書の設定 { myName, bank, note, addressees: { クライアント: 宛名 }, updatedAt }
  tab: 'list',
  clientFilter: '',    // クライアントタブで絞り込むクライアント（空ならすべて）
  // クライアントタブの期間（請求月で数える）：all＝全期間、month＝1か月、range＝from〜to
  period: { mode: 'all', month: monthOf(todayStr()), from: shiftMonth(monthOf(todayStr()), -2), to: monthOf(todayStr()) },
  editorFilter: null,  // 案件タブで絞り込む編集者（null＝すべて、''＝自分で編集する案件）
  editingId: null,
  calMonth: monthOf(todayStr()),
  dirMonth: monthOf(todayStr()),
  billMonth: monthOf(todayStr()),
  unpublishedOnly: false, // 完了済みタブで、公開がまだの物だけ見る
  doneMonth: monthOf(todayStr()), // 完了済みタブで見る月（'all'＝すべての月をまとめて）
  showDoneOnCal: false,
};

// ---------- 永続化まわり ----------

function prefGet(key, fallback) {
  try { return localStorage.getItem(key) ?? fallback; } catch { return fallback; }
}
function prefSet(key, value) {
  try { localStorage.setItem(key, value); } catch { /* 保存できなくても動作は続ける */ }
}

const nowIso = () => new Date().toISOString();

// 変更したレコードには updatedAt を付ける（同期で新しい方を残すため）
// 項目ごとに変えた時刻も fieldAt に残す（0.25.0）。Claude と同じ項目を両方で変えた時に、
// 案件全体の updatedAt ではなくその項目を変えた時刻で新しい方を選ぶため（別の項目を触っただけで勝たない）
async function upsert(p) {
  const now = nowIso();
  const old = state.projects.find((x) => x.id === p.id);
  // 請求月を、クライアントごとの決め方に合わせる（手で決めた物・請求書に入れた物は動かさない。billing.js）
  p = withAutoBilling(p, old, state.settings, billedProjectIds(state.projects, state.invoices.values()));
  p = { ...stampFields(old, p, now), changedBy: 'アプリ' };
  const i = state.projects.findIndex((x) => x.id === p.id);
  if (i >= 0) state.projects[i] = p; else state.projects.push(p);
  await saveProject(p);
  renderAll();
  scheduleSync();
}

// 消した案件はゴミ箱に入る（中身を残す。設定画面のゴミ箱から戻せる）
async function remove(id) {
  const deletedAt = nowIso();
  const project = byId(id) ?? null;
  state.projects = state.projects.filter((p) => p.id !== id);
  state.deleted.set(id, project ? { id, deletedAt, by: 'アプリ', project } : { id, deletedAt });
  await deleteProject(id, deletedAt, project);
  renderAll();
  scheduleSync();
}

// ゴミ箱：中身が残っていて、いまの案件に無いもの（新しく消した順）
const trashItems = () => [...state.deleted.values()]
  .filter((d) => d.project && !byId(d.id))
  .sort((a, b) => (b.deletedAt ?? '').localeCompare(a.deletedAt ?? ''));

// ゴミ箱から戻す（今の日時で更新するので、同期先でも戻る）
async function restoreProject(id) {
  const d = state.deleted.get(id);
  if (!d?.project || byId(id)) return;
  await upsert({ ...d.project });
  if (settingsOpen()) renderTrash();
  showToast(`「${d.project.title || d.project.client}」をゴミ箱から戻しました`, null);
}

// 同期用：今のデータ一式
function localData() {
  return {
    projects: state.projects, invoices: [...state.invoices.values()], deleted: [...state.deleted.values()],
    worklogs: [...state.worklogs.values()], quotes: [...state.quotes.values()],
    settings: state.settings,
  };
}

// 同期用：統合したデータで置き換える
async function applyData(data) {
  await replaceAll(data);
  setData(data);
}

// 画面の中身（state）だけを入れ替えて描き直す
function setData(data) {
  state.projects = data.projects;
  state.invoices = new Map(data.invoices.map((r) => [r.key, r]));
  state.deleted = new Map(data.deleted.map((d) => [d.id, d]));
  state.worklogs = new Map((data.worklogs ?? []).map((r) => [r.id, r]));
  state.quotes = new Map((data.quotes ?? []).map((r) => [r.id, r]));
  if (data.settings !== undefined) saveSettingsLocal(data.settings);
  if (state.editingId && !byId(state.editingId)) { resetForm(); closeSheet(); }
  renderAll();
  checkNewPublished();
  if (settingsOpen()) { renderTrash(); renderRecurList(); }
  refreshQueuedIcons();
  setTimeout(() => fillRecurring().catch(() => {}), 0); // 同期で入った決まりの分を足す
}

// ---------- 別の窓との合わせ（0.29.1） ----------
// 同じ端末でホーム画面のアプリとブラウザを両方開くと、DB は 1 つでも画面の中身は窓ごとに持つ。
// 片方で書いた物がもう片方に出ず、古い中身のまま同期すると相手の書いた物を DB から消してしまうので、
// 書いたら知らせ合い、同期の前にも DB を読み直して合わせる。

// DB に入っている物一式
async function dbData() {
  return {
    projects: await loadAll(), invoices: await loadInvoices(), deleted: await loadDeleted(),
    worklogs: await loadWorklogs(), quotes: await loadQuotes(), settings: loadSettingsLocal(),
  };
}

// 画面の中身と DB（別の窓が書いた物）を新しい方で合わせる。DB には書かない（書きかけの物は書く側が書く）
async function freshLocal() {
  const mem = localData();
  const fresh = mergeData(mem, await dbData());
  if (!sameData(fresh, mem)) setData(fresh);
  return fresh;
}

const Peer = { timer: null, newer: '' };

function cmpVersion(a, b) {
  const pa = String(a).split('.').map(Number), pb = String(b).split('.').map(Number);
  for (let i = 0; i < 3; i++) if ((pa[i] || 0) !== (pb[i] || 0)) return (pa[i] || 0) - (pb[i] || 0);
  return 0;
}

// 新しい版があると知ったら、上に「読み直す」を出す（書きかけを消さないよう、勝手には読み直さない）
function noticeNewer(version) {
  if (!version || cmpVersion(version, APP_VERSION) <= 0 || cmpVersion(version, Peer.newer || '0') <= 0) return;
  Peer.newer = version;
  $('update-msg').textContent = `新しい版 v${version} があります（今は v${APP_VERSION}）`;
  $('update-bar').hidden = false;
}

function bindPeers() {
  $('update-reload').addEventListener('click', () => location.reload());
  $('update-later').addEventListener('click', () => { $('update-bar').hidden = true; });
  if (peerChannel) {
    peerChannel.onmessage = (e) => {
      const m = e.data ?? {};
      if (m.type === 'changed') {
        clearTimeout(Peer.timer);
        Peer.timer = setTimeout(() => freshLocal().catch(() => {}), 300);
      } else if (m.type === 'hello') {
        noticeNewer(m.version);
        // 相手の方が古ければ、こちらの版を教え返す（相手に「読み直す」が出る）
        if (cmpVersion(m.version, APP_VERSION) < 0) notifyPeers({ type: 'hello', version: APP_VERSION });
      }
    };
    notifyPeers({ type: 'hello', version: APP_VERSION });
  }
  // 開いたままの窓でも、前に出てきた時に公開されている版を見る（1 分に 1 回まで・0.53.2 で 10 分から縮めた）
  let lastCheck = Date.now();
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState !== 'visible') return;
    freshLocal().catch(() => {});
    if (location.protocol === 'file:' || Date.now() - lastCheck < 60_000) return;
    lastCheck = Date.now();
    fetch('js/app.js', { cache: 'no-cache' }).then((r) => (r.ok ? r.text() : ''))
      .then((t) => noticeNewer(/APP_VERSION = '([\d.]+)'/.exec(t)?.[1])).catch(() => {});
  });
}

// Claude が YouTube・X・Twitch のリンクやアイコンに使う所を変えたクライアントのアイコンを取り直す（取り込んだ後に 1 回）
async function refreshQueuedIcons() {
  if (typeof Link === 'undefined' || !Link.iconQueue?.size) return;
  const names = [...Link.iconQueue];
  Link.iconQueue.clear();
  for (const name of names) {
    const r = await updateClientIcon(name);
    linkLog(r.ok ? 'info' : 'warn', r.cleared ? `「${name}」のアイコンを外しました`
      : r.ok ? `「${name}」のアイコンを ${SOCIAL[r.from]} から取り直しました`
        : `「${name}」のアイコンを取り直せませんでした：${r.error}`);
  }
  if (state.tab === 'prices') refreshPriceList();
}

const byId = (id) => state.projects.find((p) => p.id === id);
const clientNames = () => [...new Set(state.projects.map((p) => p.client))].sort(compareClients);
// 色は単価タブで変えられる（決めていなければ名前から作る色）
const clientColorOf = (name) => state.settings?.clientColors?.[name] ?? clientHue(name);
const clientStyle = (name) => colorStyle(clientColorOf(name));
// 並びは単価タブで変えられる（決めていなければ名前順）
function compareClients(a, b) {
  const order = state.settings?.clientOrder ?? [];
  const ia = order.indexOf(a);
  const ib = order.indexOf(b);
  if (ia !== ib) return (ia < 0 ? Infinity : ia) - (ib < 0 ? Infinity : ib);
  return a.localeCompare(b, 'ja');
}
const hasClientOrder = () => (state.settings?.clientOrder ?? []).length > 0;

// ---------- クライアントのアイコン（YouTube・X・Twitch のリンクから取る） ----------
// リンクは settings.clientLinks、アイコンに使う所は settings.clientIconFrom、
// 取ったアイコンは小さくして settings.clientIcons に入れる（同期され、圏外でも出る）
const SOCIAL = { youtube: 'YouTube', x: 'X', twitch: 'Twitch' };
const SOCIAL_HINT = {
  youtube: 'YouTube のチャンネルのリンク（youtube.com/@… など）を入れてください',
  x: 'X のアカウントのリンク（x.com/… など）を入れてください',
  twitch: 'Twitch のチャンネルのリンク（twitch.tv/… など）を入れてください',
};
const SOCIAL_PLACEHOLDER = { youtube: 'https://www.youtube.com/@…', x: 'https://x.com/…', twitch: 'https://www.twitch.tv/…' };
const clientLinks = (name) => state.settings?.clientLinks?.[name] ?? {};
const clientIconSrc = (name) => state.settings?.clientIcons?.[name]?.src ?? '';
const clientIconHtml = (name, cls = '') => (clientIconSrc(name)
  ? `<img class="client-icon ${cls}" src="${clientIconSrc(name)}" alt="" loading="lazy">` : '');

// リンクからアカウントを読む。読めなければ null
// YouTube：youtube.com/@名前・/channel/UC…・/c/名前・/user/名前（「@名前」だけでも可）
// X：x.com/名前・twitter.com/名前、Twitch：twitch.tv/名前（「@名前」だけは YouTube と区別できないので不可）
function parseSocial(type, raw) {
  const text = (raw ?? '').trim();
  if (!text) return null;
  if (type === 'youtube' && /^@[^\s/?#]+$/.test(text)) return text;
  let url;
  try { url = new URL(/^https?:\/\//i.test(text) ? text : `https://${text}`); } catch { return null; }
  const host = url.hostname.replace(/^(www|m)\./, '');
  const parts = url.pathname.split('/').filter(Boolean);
  if (type === 'youtube' && /(^|\.)youtube\.com$/.test(host) && parts.length) {
    if (parts[0].startsWith('@')) return decodeURIComponent(parts[0]);
    if (['channel', 'c', 'user'].includes(parts[0]) && parts[1]) return decodeURIComponent(parts[1]);
  }
  if (type === 'x' && /^(x|twitter)\.com$/.test(host) && parts.length
    && !['home', 'i', 'intent', 'search', 'explore', 'hashtag', 'share'].includes(parts[0])) return parts[0].replace(/^@/, '');
  if (type === 'twitch' && host === 'twitch.tv' && /^\w{2,25}$/.test(parts[0] ?? '')
    && !['videos', 'directory', 'downloads', 'p', 'settings', 'search', 'subscriptions', 'wallet', 'jobs', 'turbo'].includes(parts[0].toLowerCase())) return parts[0].toLowerCase();
  return null;
}

// 取ったアイコンの控え（この端末だけ・30 日）。unavatar.io は 1 日に使える回数が少ないので、同じ物を何度も聞かない
const ICON_CACHE_DAYS = 30;
const ICON_CACHE_MAX = 60;
function iconCache() {
  try { return JSON.parse(prefGet('iconCache', '{}')) || {}; } catch { return {}; }
}
function cachedIcon(type, id) {
  const hit = iconCache()[`${type}/${id}`];
  return hit && Date.now() - hit.at < ICON_CACHE_DAYS * 86400_000 ? hit.src : '';
}
function keepIcon(type, id, src) {
  const all = { ...iconCache(), [`${type}/${id}`]: { src, at: Date.now() } };
  const newest = Object.entries(all).sort((a, b) => b[1].at - a[1].at).slice(0, ICON_CACHE_MAX);
  prefSet('iconCache', JSON.stringify(Object.fromEntries(newest)));
}

// 画像を読み、96px の四角に切り抜いて JPEG の文字列にする
async function squareIcon(url) {
  const res = await fetch(url);
  if (!res.ok) {
    throw new Error(res.status === 404 ? 'アカウントが見つかりませんでした'
      : res.status === 429 ? '今日アイコンを取れる回数の上限になりました。時間をおいて試してください' : `取得できませんでした（${res.status}）`);
  }
  const bitmap = await createImageBitmap(await res.blob());
  const size = 96;
  const canvas = document.createElement('canvas');
  canvas.width = size;
  canvas.height = size;
  const side = Math.min(bitmap.width, bitmap.height);
  canvas.getContext('2d').drawImage(bitmap, (bitmap.width - side) / 2, (bitmap.height - side) / 2, side, side, 0, 0, size, size);
  return canvas.toDataURL('image/jpeg', 0.85);
}

// X のアイコンの URL。X は本人の画像の場所を直接は教えてくれないので、公開プロフィールを返す外部のサービスに聞く
// 画像そのものは X（pbs.twimg.com）から読む。_normal は 48px と小さいので、大きい方を先に試す
const X_PROFILE = ['https://api.fxtwitter.com/', 'https://api.vxtwitter.com/'];
function xAvatarUrls(profile) {
  const url = profile?.user?.avatar_url || profile?.profile_image_url || '';
  if (!/^https:\/\/(pbs|abs)\.twimg\.com\//.test(url)) return [];
  return [...new Set([url.replace(/_normal(\.\w+)$/, '_400x400$1'), url])];
}
async function xIcon(id) {
  let missing = 0;
  for (const base of [...X_PROFILE, ...X_PROFILE]) { // どちらも時々失敗するので 2 周まで
    if (missing >= X_PROFILE.length) break;
    try {
      const res = await fetch(base + encodeURIComponent(id), { signal: AbortSignal.timeout(10000) });
      if (res.status === 404) missing++;
      if (!res.ok) continue;
      for (const url of xAvatarUrls(await res.json())) {
        try { return await squareIcon(url); } catch { /* 次の大きさ・次のサービスで取り直す */ }
      }
    } catch { /* 次のサービスで取り直す */ }
  }
  try {
    return await squareIcon(unavatarUrl('x', id));
  } catch (e) {
    throw missing ? new Error('アカウントが見つかりませんでした') : e;
  }
}
const unavatarUrl = (type, id) => `https://unavatar.io/${type}/${encodeURIComponent(id)}?fallback=false`;

// アイコンを取る。avatar（名前検索で分かった画像の URL）→ 控え → X は xIcon、ほかは PC の配信サーバー → unavatar.io の順（見つからなければ例外）
async function fetchIcon(type, id, { avatar = '', fresh = false } = {}) {
  if (!avatar && !fresh) {
    const hit = cachedIcon(type, id);
    if (hit) return hit;
  }
  let src = '';
  const direct = avatar || await Archive.avatarOf(type, id);
  if (direct) { try { src = await squareIcon(direct); } catch { /* 下で取り直す */ } }
  src ||= type === 'x' ? await xIcon(id) : await squareIcon(unavatarUrl(type, id));
  keepIcon(type, id, src);
  return src;
}

// アイコンを取る順：選んだ所 → YouTube → X → Twitch（リンクのある物だけ）
function iconSources(name) {
  const links = clientLinks(name);
  return [...new Set([state.settings?.clientIconFrom?.[name], ...Object.keys(SOCIAL)])]
    .filter((type) => SOCIAL[type]).map((type) => [type, parseSocial(type, links[type])]).filter(([, id]) => id);
}

const putClientIcon = (name, type, src, more = {}) => updateSettings({
  ...more, clientIcons: { ...(state.settings?.clientIcons ?? {}), [name]: { src, from: type, at: nowIso() } },
});

// アイコンを取り直す（先頭の所で取れなければ次の所）。got は取り直す時の { 鍵: { avatar, fresh } }
async function updateClientIcon(name, got = {}) {
  const tries = iconSources(name);
  if (!tries.length) {
    const icons = { ...(state.settings?.clientIcons ?? {}) };
    delete icons[name];
    updateSettings({ clientIcons: icons });
    return { ok: true, cleared: true };
  }
  let lastError = null;
  for (const [type, id] of tries) {
    try {
      putClientIcon(name, type, await fetchIcon(type, id, got[type]));
      return { ok: true, from: type };
    } catch (e) {
      lastError = e;
    }
  }
  return { ok: false, error: lastError?.message ?? '取得できませんでした' };
}

// リンクはあるのにアイコンが無い・選んだ所と違う所の物のままのクライアントを、開いた時に取り直す（前に取れなかった分）
async function fillMissingIcons() {
  for (const name of Object.keys(state.settings?.clientLinks ?? {})) {
    const icon = state.settings.clientIcons?.[name];
    const want = state.settings.clientIconFrom?.[name];
    const first = iconSources(name)[0]?.[0];
    if (!first || (icon?.src && !(first === want && icon.from !== want))) continue;
    if ((await updateClientIcon(name)).ok) renderAll();
  }
}

// リンクを入れた時：確かめて保存し、今のアイコンに関わる時だけ取り直して知らせる（単価タブ・案件の詳細・クライアントの設定から使う）
async function saveClientLink(name, key, value, avatar = '') {
  if (value && !parseSocial(key, value)) {
    showToast(SOCIAL_HINT[key], null);
    return false;
  }
  const links = { ...(state.settings?.clientLinks ?? {}) };
  links[name] = { ...(links[name] ?? {}), [key]: value };
  updateSettings({ clientLinks: links });
  const now = state.settings?.clientIcons?.[name];
  if (now?.src && now.from !== key && iconSources(name)[0]?.[0] !== key) {
    showToast(`「${name}」の ${SOCIAL[key]} のリンクを${value ? '保存しました' : '外しました'}`, null);
    return true;
  }
  showToast('アイコンを取得しています…', null);
  const r = await updateClientIcon(name, { [key]: { avatar, fresh: true } });
  showToast(r.cleared ? `「${name}」のアイコンを外しました`
    : r.ok ? `「${name}」のアイコンを ${SOCIAL[r.from]} から取得しました`
      : `リンクは保存しました。「${name}」のアイコンは取得できませんでした：${r.error}`, null);
  return true;
}

// アイコンに使う所を選ぶ。取れなかった時は今のアイコンのまま
async function chooseClientIcon(name, type) {
  const id = parseSocial(type, clientLinks(name)[type]);
  if (!id) return;
  showToast('アイコンを取得しています…', null);
  try {
    const src = await fetchIcon(type, id);
    putClientIcon(name, type, src, { clientIconFrom: { ...(state.settings?.clientIconFrom ?? {}), [name]: type } });
    showToast(`「${name}」のアイコンを ${SOCIAL[type]} にしました`, null);
  } catch (e) {
    showToast(`${SOCIAL[type]} のアイコンを取得できませんでした：${e.message}`, null);
  }
}

// ---------- ディレクター機能（担当編集者・委託費・純利益） ----------

// 設定に入れて同期する（PC で入れたらスマホでも出る）
// ディレクターモードは標準（常にオン）。担当編集者・委託単価は入力画面に、委託費・純利益はディレクタータブにまとめる
const isDirector = () => true;
// 委託先の編集者：設定画面で登録した人＋案件に入っている人
const registeredEditors = () => state.settings?.editors ?? [];
const editorNames = () => [...new Set([...registeredEditors(), ...state.projects.map((p) => p.editor).filter(Boolean)])]
  .sort((a, b) => a.localeCompare(b, 'ja'));
// 入力画面で選べるクライアント：単価タブで登録したもの＋案件のあるもの（よく使う順）
function pickClientNames() {
  const count = new Map();
  for (const p of state.projects) count.set(p.client, (count.get(p.client) ?? 0) + 1);
  for (const c of Object.keys(state.settings?.clientPrices ?? {})) if (!count.has(c)) count.set(c, 0);
  // 並びを決めてあればその順、なければよく使う順
  return [...count.keys()].sort(hasClientOrder() ? compareClients : (a, b) => count.get(b) - count.get(a) || a.localeCompare(b, 'ja'));
}
const SELF_LABEL = '自分';
const editorLabel = (name) => name || SELF_LABEL;

function editorTag(p) {
  return isDirector() && p.editor ? `<span class="editor-tag" title="担当編集者">担当 ${esc(p.editor)}</span>` : '';
}

// ---------- 提出した動画（Claude が PC の提出フォルダから入れる。アプリでは見る・パスをコピーするだけ） ----------
// deliveries: [{ path, name, label（初稿・二稿・提出など）, size, at（YYYY-MM-DDTHH:MM） }]（古い順）
const deliveriesOf = (p) => (Array.isArray(p.deliveries) ? p.deliveries : []);
const deliveryDate = (d) => (d.at ? `${shortDate(d.at.slice(0, 10))} ${d.at.slice(11, 16)}` : '');
const fileSize = (n) => (n >= 1e9 ? `${(n / 1e9).toFixed(1)}GB` : n >= 1e6 ? `${Math.round(n / 1e6)}MB` : n ? `${Math.round(n / 1e3)}KB` : '');
const folderOf = (path) => path.replace(/[\\/][^\\/]*$/, '');

// 一覧の案件名の横：いちばん新しい提出（押すとそのパスをコピー）
function deliveryTag(p) {
  const list = deliveriesOf(p);
  if (!list.length) return '';
  const d = list[list.length - 1];
  const more = list.length > 1 ? `（全 ${list.length} 本）` : '';
  return `<button type="button" class="delivery-tag" data-copy-path="${esc(d.path)}"
    title="${esc(`提出した動画${more}\n${d.path}\n押すとパスをコピー`)}">提出 ${esc(d.label || '提出')} ${shortDate((d.at || '').slice(0, 10))}</button>`;
}

// 入力画面の「提出した動画」の節（新しい順）
function renderDeliveries(p) {
  const list = p ? [...deliveriesOf(p)].reverse() : [];
  $('f-deliveries-sec').hidden = !list.length;
  $('f-deliveries').innerHTML = list.map((d) => `
    <li class="delivery-item">
      <div class="delivery-head"><span class="delivery-label">${esc(d.label || '提出')}</span><span class="muted">${deliveryDate(d)}${d.size ? ` ・ ${fileSize(d.size)}` : ''}</span></div>
      <div class="delivery-name" title="${esc(d.path)}">${esc(d.name || d.path)}</div>
      <div class="delivery-path muted">${esc(folderOf(d.path))}</div>
      <div class="delivery-btns">
        <button type="button" class="ghost small" data-copy-path="${esc(d.path)}">パスをコピー</button>
        <button type="button" class="ghost small" data-copy-path="${esc(folderOf(d.path))}" data-copy-what="フォルダのパス">フォルダのパスをコピー</button>
      </div>
    </li>`).join('');
}

// 依頼メッセージ（クライアントから来た依頼の文）。一覧のボタンから全文を開く
function requestTag(p) {
  if (!p.request) return '';
  const head = p.request.replace(/\s+/g, ' ').slice(0, 80);
  return `<button type="button" class="request-tag" data-request="${p.id}" title="${esc(head)}${p.request.length > 80 ? '…' : ''}">✉ 依頼</button>`;
}

function openRequest(id) {
  const p = byId(id);
  if (!p) return;
  state.requestViewId = id;
  $('request-view-sub').textContent = `${p.client}${p.title ? ` ・ ${p.title}` : ''}`;
  $('request-view-text').textContent = p.request || '';
  $('request-view').showModal();
}

// ---------- プロジェクトファイルを開く（0.31.0） ----------
// PC（Windows）では anken-open: のリンクで、PC に登録した受け口（tools/open-file）が既定のアプリで開く。
// 受け口が無い端末（スマホなど）ではパスをコピーする
const projectFileOf = (p) => (typeof p.projectFile === 'string' ? p.projectFile.trim() : '');
const fileNameOf = (path) => path.replace(/^.*[\\/]/, '');
const canOpenLocal = () => /Windows/.test(navigator.userAgent);

// 「開く」ボタン（0.33.3）。詳細表示は右の「請求書・編集」の並び、簡略表示は納期・金額の段に置き、行の高さを増やさない
function projectFileTag(p) {
  const path = projectFileOf(p);
  if (!path) return '';
  const local = canOpenLocal();
  return `<button type="button" class="small pfile-btn" data-open-file="${esc(path)}"
    title="${esc(`${fileNameOf(path)}\n${path}\n${local ? '押すと開く' : '押すとパスをコピー'}`)}">${local ? '開く' : 'パス'}</button>`;
}

function openLocalFile(path) {
  path = (path ?? '').trim().replace(/^"(.*)"$/, '$1');
  if (!path) { showToast('プロジェクトファイルのパスが入っていません', null); return; }
  if (!canOpenLocal()) { copyPath(path); return; }
  // 受け口が登録されていないと何も起きない。開けばブラウザの窓が後ろに回る（blur）ので、
  // 6 秒たっても回らなければ、開けなかったと知らせる（0.33.1）
  let left = false;
  const onLeave = () => { left = true; };
  window.addEventListener('blur', onLeave, { once: true });
  location.href = `anken-open:${encodeURIComponent(path)}`;
  showToast(`${fileNameOf(path)} を開いています（ブラウザに「anken-open を開きますか？」と出たら、「常に許可」にチェックして開く）`, null);
  setTimeout(() => {
    window.removeEventListener('blur', onLeave);
    if (left || document.hidden) return;
    showToast('開けなかったようです。ブラウザで anken-open を許可していないか、この PC に「開く」の受け口が入っていません（見方は docs/プロジェクトファイルを開く設定.md）', null);
  }, 6000);
}

async function copyPath(path, what = 'パス') {
  try {
    await navigator.clipboard.writeText(path);
    showToast(`${what}をコピーしました（エクスプローラーのアドレス欄に貼ると開けます）`, null);
  } catch {
    showToast('コピーできませんでした', null);
  }
}

// ---------- タブ ----------

// 出すタブは設定の「表示するタブ」で選ぶ（この端末だけ）。隠したタブの名前を覚えるので、あとから増えたタブは出る
function hiddenTabs() {
  try { return new Set(JSON.parse(prefGet('hiddenTabs', '[]')) || []); } catch { return new Set(); }
}
// この端末で使えるタブ（「配信」は PC だけ）
const usableTabs = () => [...$('tabs').querySelectorAll('button')].filter((b) => !b.hidden);
const shownTabs = () => { const off = hiddenTabs(); return usableTabs().map((b) => b.dataset.tab).filter((t) => !off.has(t)); };

const tabName = (b) => (b.querySelector('.label-long') ?? b).textContent.trim();

function applyTabs() {
  let off = hiddenTabs();
  const usable = usableTabs();
  if (usable.every((b) => off.has(b.dataset.tab))) off = new Set(); // 1 つも残らない時は全部出す
  for (const b of $('tabs').querySelectorAll('button')) b.classList.toggle('tab-off', off.has(b.dataset.tab));
  $('tab-picks').innerHTML = usable.map((b) => {
    const on = !off.has(b.dataset.tab);
    const name = tabName(b);
    return `<button type="button" class="tab-pick" data-tab-pick="${b.dataset.tab}" aria-pressed="${on}">${on ? '✓ ' : ''}${esc(name)}</button>`;
  }).join('');
  fitTabs();
}

// ---------- タブの形（横に並べる／左に縦のメニュー。0.56.0） ----------

const MORE_W = 36; // 続きの印の幅（style.css の --more と同じ）
const MOUSE = matchMedia('(hover: hover) and (pointer: fine)'); // PC（マウス）。窓が細くてもスマホとは分けて考える

// 下のタブが全部入るかを見て、入らないスマホだけ、端のタブが途中で切れる幅にする（続きに気づけるように）
function fitTabs() {
  const nav = $('tabs');
  const at = nav.scrollLeft;
  nav.classList.remove('peek');
  const over = nav.scrollWidth > nav.clientWidth + 4;
  nav.classList.toggle('peek', over && PHONE.matches && !MOUSE.matches && document.documentElement.dataset.tabs === 'top');
  nav.scrollLeft = at;
  markMoreTabs();
}

// 下のタブが入り切らない時だけ、続きのある側に印を出す（0.56.4）。全部見えている時と、上・左に並ぶ時は出さない
function markMoreTabs() {
  const nav = $('tabs');
  const rest = nav.scrollWidth - nav.clientWidth;
  const bar = PHONE.matches && document.documentElement.dataset.tabs === 'top' && rest > 4;
  nav.querySelector('[data-more="left"]').hidden = !(bar && nav.scrollLeft > 4);
  nav.querySelector('[data-more="right"]').hidden = !(bar && nav.scrollLeft < rest - 4);
}
$('tabs').addEventListener('scroll', markMoreTabs, { passive: true });
$('tabs').addEventListener('click', (e) => {
  const more = e.target.closest('.tabs-more');
  if (more) $('tabs').scrollBy({ left: $('tabs').clientWidth * (more.dataset.more === 'left' ? -0.7 : 0.7), behavior: 'smooth' });
});
window.addEventListener('resize', fitTabs);

// 横（「左に縦」の時は縦）に送るタブで、開いているタブが端に隠れている時だけ、見える所まで送る（見えている時は動かさない）
function revealActiveTab() {
  const nav = $('tabs');
  const b = nav.querySelector('button.active');
  if (!b) return;
  const pad = 5; // 端の角丸と枠にかからない分
  const padX = nav.querySelector('.tabs-more:not([hidden])') ? MORE_W : pad; // 続きの印の下に隠さない
  const n = nav.getBoundingClientRect();
  const box = { left: n.left + padX, right: n.right - padX, top: n.top + pad, bottom: n.bottom - pad };
  const r = b.getBoundingClientRect();
  if (r.left < box.left) nav.scrollLeft += r.left - box.left;
  else if (r.right > box.right) nav.scrollLeft += r.right - box.right;
  if (r.top < box.top) nav.scrollTop += r.top - box.top;
  else if (r.bottom > box.bottom) nav.scrollTop += r.bottom - box.bottom;
}

// 画面に固定するタブ（スマホと「左に縦」）は、ヘッダーの外に置く。ヘッダーは position: sticky で、
// その中に固定の物を入れると、スマホではスクロール中に描かれず消えることがある（0.56.3）
const PHONE = matchMedia('(max-width: 860px)');
function placeTabs() {
  const nav = $('tabs');
  const header = document.querySelector('.app-header');
  const fixed = PHONE.matches || document.documentElement.dataset.tabs === 'side';
  if (fixed === (nav.parentElement !== header)) return;
  if (fixed) header.after(nav); else header.querySelector('h1').after(nav);
}
PHONE.addEventListener('change', () => { placeTabs(); fitTabs(); revealActiveTab(); });

// タブの大きさ（ふつう／最小＝絵だけ。0.60.0）。名前は、マウスを乗せた時と読み上げのために残す
function applyTabSize() {
  const min = prefGet('tabSize', 'normal') === 'min';
  document.documentElement.dataset.tabSize = min ? 'min' : 'normal';
  for (const b of $('tab-size-seg').querySelectorAll('button')) b.classList.toggle('active', (b.dataset.tabSizePref === 'min') === min);
  for (const b of $('tabs').querySelectorAll('button')) {
    b.setAttribute('aria-label', tabName(b));
    if (min) b.title = tabName(b); else b.removeAttribute('title');
  }
}

// 最初の決定は画面の幅と同じく index.html の先頭。見た目は style.css の data-tabs で変わる
function applyTabStyle() {
  const side = prefGet('tabStyle', 'top') === 'side';
  document.documentElement.dataset.tabs = side ? 'side' : 'top';
  for (const b of $('tab-style-seg').querySelectorAll('button')) b.classList.toggle('active', (b.dataset.tabStyle === 'side') === side);
  applyTabSize();
  placeTabs();
  fitTabs();
  revealActiveTab();
  window.dispatchEvent(new Event('resize')); // 中身の幅が変わるので、時間線などを描き直す
}

function toggleTabPick(tab) {
  const off = hiddenTabs();
  if (off.has(tab)) off.delete(tab);
  else if (shownTabs().length <= 1) { showToast('タブは 1 つ以上出しておいてください', null); return; }
  else off.add(tab);
  prefSet('hiddenTabs', JSON.stringify([...off]));
  applyTabs();
  $('tab-picks').querySelector(`[data-tab-pick="${tab}"]`)?.focus();
  if (off.has(state.tab)) setTab(shownTabs()[0]); // 開いているタブを隠したら、出ている最初のタブへ
}

// タブごとのスクロール位置。戻った時に前に見ていた所から続けられる（初めて開くタブは一番上）
const tabScroll = {};

function setTab(tab) {
  const moved = state.tab !== tab;
  if (moved) { tabScroll[state.tab] = scrollY; Hold.release(); }
  state.tab = tab;
  prefSet('tab', tab);
  if (tab !== 'archive') Archive.stopPreview();
  for (const b of $('tabs').querySelectorAll('button')) {
    const on = b.dataset.tab === tab;
    b.classList.toggle('active', on);
    if (on) b.setAttribute('aria-current', 'page'); else b.removeAttribute('aria-current');
  }
  revealActiveTab();
  for (const v of document.querySelectorAll('.view')) v.classList.toggle('active', v.id === `view-${tab}`);
  renderAll();
  if (moved) window.scrollTo({ top: tabScroll[tab] ?? 0, behavior: 'instant' });
}

function renderAll() {
  renderClientOptions();
  if ($('project-detail')?.open) renderDetail();
  if (state.tab === 'list') renderActiveList();
  if (state.tab === 'clients') renderClients();
  if (state.tab === 'calendar') renderCalendar();
  if (state.tab === 'billing') { renderBilling(); renderRulesLink(); }
  if (state.tab === 'done') renderDoneList();
  if (state.tab === 'quotes') renderQuotes();
  if (state.tab === 'prices') renderPricesTab();
  if (state.tab === 'director') renderDirector();
  if (state.tab === 'work') renderWork();
  if (state.tab === 'share') renderShare();
  if (state.tab === 'archive') Archive.render();
  ClientSetup.refresh();
  // 記録している間は、どのタブにいてもタブの印と上の帯で分かるように
  $('tabs').querySelector('[data-tab="work"]')?.classList.toggle('running', !!workRunning());
  renderWorkStrip();
  renderShareNews();
}

// ---------- 入力フォーム ----------

const form = {
  kind: 'short',
  unit: 'video',         // 単価の数え方：video＝1本あたり、minute＝1分あたり（ロングのときだけ選べる）
  extras: [],            // 追加料金 [{ name, price, qty }]
  outsources: [],        // 一部の業務の外注 [{ work, to, amount }]
  priceTouched: false,   // 単価を手で変えたら自動入力しない
  billingTouched: false, // 請求月を手で変えたら納期に追従しない
  feeTouched: false,     // 委託単価を手で変えたら自動入力しない
  opened: null,          // 編集を開いた時の欄の中身（変えた欄だけを書くため）
};

// くり返し（決まりを残して自動で足し続ける）は recurring.js

function setKind(kind) {
  form.kind = kind;
  for (const b of $('f-kind').querySelectorAll('button')) b.classList.toggle('active', b.dataset.kind === kind);
  // 1分あたりはロング（横動画）だけ。ショートに戻したら 1本あたりにする
  if (kind !== 'long') setUnit('video');
  $('f-unit-field').hidden = kind !== 'long';
}

// 単価の数え方を切り替える（1分あたりのときは尺の欄を出し、単価・委託単価の見出しを「円/分」に）
function setUnit(unit) {
  form.unit = unit;
  for (const b of $('f-unit').querySelectorAll('button')) b.classList.toggle('active', b.dataset.unit === unit);
  const perMin = unit === 'minute';
  document.querySelector('#f-price-row .minutes-field').hidden = !perMin;
  $('f-price-row').classList.toggle('row3', perMin);
  $('f-price-label').textContent = perMin ? '単価（円/分）' : '単価（円）';
  $('f-fee-label').textContent = perMin ? '委託単価（円/分）' : '委託単価（円）';
  $('f-fee').placeholder = perMin ? '1分あたり' : '1本あたり';
  updateAmount();
}

// 同じクライアント・種別で最後に登録した案件
function lastProject(client, kind) {
  return state.projects
    .filter((p) => p.client === client && p.kind === kind)
    .sort((a, b) => (b.createdAt ?? '').localeCompare(a.createdAt ?? ''))[0];
}
const lastPrice = (client, kind) => lastProject(client, kind)?.unitPrice;

// クライアントの単価の設定（なければ undefined）
// ロングは 1本あたり（long・feeLong）と 1分あたり（longMin・feeLongMin）の両方を持てる
// 0.13.0 までの「ロング単価＋/分」の設定（longUnit: 'minute'）は 1分あたりとして読む
function clientPrice(client) {
  const cp = state.settings?.clientPrices?.[client];
  if (!cp || cp.longUnit !== 'minute') return cp;
  const { longUnit, ...rest } = cp;
  return { ...rest, long: null, longMin: rest.longMin ?? cp.long, feeLong: null, feeLongMin: rest.feeLongMin ?? cp.feeLong };
}
const priceKeyOf = (kind, unit) => (kind === 'short' ? 'short' : unit === 'minute' ? 'longMin' : 'long');
const feeKeyOf = (kind, unit) => (kind === 'short' ? 'feeShort' : unit === 'minute' ? 'feeLongMin' : 'feeLong');
const unitOfProject = (p) => (p.kind === 'long' && p.priceUnit === 'minute' ? 'minute' : 'video');

// ロングの数え方の決め方：クライアントの単価が片方だけならそちら、両方・なしなら前回の案件と同じ（なければ 1本あたり）
function defaultLongUnit(client, cp) {
  const hasV = cp?.long != null;
  const hasM = cp?.longMin != null;
  if (hasV !== hasM) return hasM ? 'minute' : 'video';
  const last = lastProject(client, 'long');
  return last ? unitOfProject(last) : 'video';
}

// 単価は「クライアントの単価」→「前回の単価（同じ数え方）」の順に入れる
// chooseUnit：ロングの数え方もクライアントの単価・前回の案件から決める（クライアント・種別を選んだとき）
function autoFillPrice({ chooseUnit = false } = {}) {
  if (form.priceTouched && $('f-price').value !== '') return;
  const client = $('f-client').value.trim();
  const cp = clientPrice(client);
  if (form.kind === 'long' && chooseUnit) setUnit(defaultLongUnit(client, cp));
  const set = cp?.[priceKeyOf(form.kind, form.unit)];
  const last = state.projects
    .filter((p) => p.client === client && p.kind === form.kind && unitOfProject(p) === form.unit)
    .sort((a, b) => (b.createdAt ?? '').localeCompare(a.createdAt ?? ''))[0];
  const price = set ?? last?.unitPrice;
  if (price != null) $('f-price').value = price;
  $('f-price-src').textContent = set != null ? 'クライアントの単価' : price != null ? '前回の単価' : '';
  updateAmount();
}

// 同じ編集者・種別・数え方で最後に登録した委託単価
function lastFee(editor, kind) {
  if (!editor) return undefined;
  const hits = state.projects
    .filter((p) => p.editor === editor && p.kind === kind && p.feeUnit != null && unitOfProject(p) === (kind === 'long' ? form.unit : 'video'))
    .sort((a, b) => (b.createdAt ?? '').localeCompare(a.createdAt ?? ''));
  return hits[0]?.feeUnit;
}

// 委託単価は、クライアントの単価で決めた担当編集者のときはその委託単価、それ以外は前回の委託単価
function autoFillFee() {
  if (form.feeTouched && $('f-fee').value !== '') return;
  const editor = $('f-editor').value.trim();
  const cp = clientPrice($('f-client').value.trim());
  const set = cp && editor && cp.editor === editor ? cp[feeKeyOf(form.kind, form.unit)] : null;
  $('f-fee').value = set ?? lastFee(editor, form.kind) ?? '';
  updateAmount();
}

// クライアントを選んだとき：決めてある担当編集者を入れてから、単価・委託単価を入れる
function onClientChosen() {
  if (state.editingId) return;
  const cp = clientPrice($('f-client').value.trim());
  if (cp?.editor) $('f-editor').value = cp.editor;
  form.priceTouched = false;
  autoFillPrice({ chooseUnit: true });
  form.feeTouched = false;
  autoFillFee();
}

// 入力中の内容で金額を出す（計算は util.js の amountOf・feeOf と同じ）
function draftProject() {
  return {
    unitPrice: Number($('f-price').value) || 0,
    count: Number($('f-count').value) || 0,
    priceUnit: form.unit,
    minutes: Math.floor(Number($('f-minutes').value) || 0),
    feeUnit: Number($('f-fee').value) || 0,
    extras: form.extras,
    outsources: form.outsources,
  };
}

function updateAmount() {
  const d = draftProject();
  const total = amountOf(d);
  const fee = feeOf(d);
  const extra = extrasAmountOf(d);
  $('f-amount').textContent = yen(total);
  $('f-amount-breakdown').textContent = extra ? `編集 ${yen(baseAmountOf(d))} ＋ 追加 ${yen(extra)} ＝ ` : '';
  const out = outsourceAmountOf(d);
  $('f-fee-amount').textContent = yen(editorFeeOf(d));
  $('f-out-wrap').hidden = !out;
  $('f-out-amount').textContent = yen(out);
  $('f-profit').textContent = yen(total - fee);
  $('f-profit').classList.toggle('minus', total - fee < 0);
}

// ---------- 追加料金（案件の入力画面） ----------

const extraItems = () => state.settings?.extraItems ?? [];

function renderExtras() {
  $('f-extras').innerHTML = form.extras.map((x, i) => `
    <div class="extra-line" data-extra-index="${i}">
      <input data-extra-key="name" value="${esc(x.name)}" placeholder="名前" aria-label="追加料金の名前">
      <span class="yen-input"><input data-extra-key="price" type="number" min="0" step="100" inputmode="numeric" value="${x.price ?? ''}" placeholder="単価" aria-label="単価"></span>
      <span class="qty-input"><input data-extra-key="qty" type="number" min="1" step="1" inputmode="numeric" value="${x.qty ?? 1}" aria-label="回数"></span>
      <button type="button" class="btn-remove" data-extra-remove aria-label="この追加料金を消す">消す</button>
    </div>`).join('');
  const items = extraItems();
  $('f-extra-presets').innerHTML = items.map((it, i) =>
    `<button type="button" class="chip-btn" data-extra-preset="${i}">＋ ${esc(it.name)} <small>${yen(it.price ?? 0)}</small></button>`).join('')
    + '<button type="button" class="chip-btn other" data-extra-preset="other">＋ その他</button>';
  updateAmount();
}

function bindExtras() {
  $('f-extra-presets').addEventListener('click', (e) => {
    const b = e.target.closest('[data-extra-preset]');
    if (!b) return;
    const it = b.dataset.extraPreset === 'other' ? { name: '', price: null } : extraItems()[Number(b.dataset.extraPreset)];
    form.extras = [...form.extras, { name: it.name, price: it.price, qty: 1 }];
    renderExtras();
    const lines = $('f-extras').querySelectorAll('.extra-line');
    lines[lines.length - 1]?.querySelector(it.name ? '[data-extra-key="price"]' : '[data-extra-key="name"]')?.focus();
  });
  $('f-extras').addEventListener('input', (e) => {
    const input = e.target.closest('[data-extra-key]');
    if (!input) return;
    const i = Number(input.closest('[data-extra-index]').dataset.extraIndex);
    const key = input.dataset.extraKey;
    const raw = input.value;
    form.extras = form.extras.map((x, j) => (j === i ? { ...x, [key]: key === 'name' ? raw : (raw === '' ? null : Number(raw)) } : x));
    updateAmount();
  });
  $('f-extras').addEventListener('click', (e) => {
    const b = e.target.closest('[data-extra-remove]');
    if (!b) return;
    const i = Number(b.closest('[data-extra-index]').dataset.extraIndex);
    form.extras = form.extras.filter((_, j) => j !== i);
    renderExtras();
  });
}

// ---------- 一部の業務の外注（案件の入力画面） ----------

// 前に入れた外注（業務・外注先の組ごとに一番新しい金額）。ボタンで同じ内容を足せる
function pastOutsources() {
  const seen = new Map();
  const ps = [...state.projects].sort((a, b) => (b.createdAt ?? '').localeCompare(a.createdAt ?? ''));
  for (const p of ps) for (const x of outsourcesOf(p)) {
    const k = `${x.work ?? ''}\u0000${x.to ?? ''}`;
    if (!seen.has(k)) seen.set(k, { work: x.work ?? '', to: x.to ?? '', amount: x.amount ?? null });
  }
  return [...seen.values()];
}
const OUTSOURCE_WORKS = ['サムネイル', 'テロップ', 'カット', '効果音・BGM'];

function renderOutsources() {
  $('f-outsources').innerHTML = form.outsources.map((x, i) => `
    <div class="extra-line out-line" data-out-index="${i}">
      <input data-out-key="work" list="outsource-work-options" value="${esc(x.work)}" placeholder="業務（例：サムネイル）" aria-label="外注した業務">
      <input data-out-key="to" list="outsource-to-options" value="${esc(x.to)}" placeholder="外注先" aria-label="外注先">
      <span class="yen-input"><input data-out-key="amount" type="number" min="0" step="100" inputmode="numeric" value="${x.amount ?? ''}" placeholder="金額" aria-label="金額"></span>
      <button type="button" class="btn-remove" data-out-remove aria-label="この外注を消す">消す</button>
    </div>`).join('');
  const past = pastOutsources();
  $('f-outsource-presets').innerHTML = past.slice(0, 8).map((x, i) =>
    `<button type="button" class="chip-btn" data-out-preset="${i}">＋ ${esc(x.work || '外注')}${x.to ? `（${esc(x.to)}）` : ''}${x.amount != null ? ` <small>${yen(x.amount)}</small>` : ''}</button>`).join('')
    + '<button type="button" class="chip-btn other" data-out-preset="new">＋ 外注を追加</button>';
  const works = [...new Set([...OUTSOURCE_WORKS, ...past.map((x) => x.work).filter(Boolean)])];
  $('outsource-work-options').innerHTML = works.map((n) => `<option value="${esc(n)}">`).join('');
  const tos = [...new Set([...editorNames(), ...past.map((x) => x.to).filter(Boolean)])];
  $('outsource-to-options').innerHTML = tos.map((n) => `<option value="${esc(n)}">`).join('');
  updateAmount();
}

function bindOutsources() {
  $('f-outsource-presets').addEventListener('click', (e) => {
    const b = e.target.closest('[data-out-preset]');
    if (!b) return;
    const it = b.dataset.outPreset === 'new' ? { work: '', to: '', amount: null } : pastOutsources()[Number(b.dataset.outPreset)];
    form.outsources = [...form.outsources, { ...it }];
    renderOutsources();
    const lines = $('f-outsources').querySelectorAll('.out-line');
    lines[lines.length - 1]?.querySelector(it.work ? '[data-out-key="amount"]' : '[data-out-key="work"]')?.focus();
  });
  $('f-outsources').addEventListener('input', (e) => {
    const input = e.target.closest('[data-out-key]');
    if (!input) return;
    const i = Number(input.closest('[data-out-index]').dataset.outIndex);
    const key = input.dataset.outKey;
    const raw = input.value;
    form.outsources = form.outsources.map((x, j) => (j === i ? { ...x, [key]: key === 'amount' ? (raw === '' ? null : Number(raw)) : raw } : x));
    updateAmount();
  });
  $('f-outsources').addEventListener('click', (e) => {
    const b = e.target.closest('[data-out-remove]');
    if (!b) return;
    const i = Number(b.closest('[data-out-index]').dataset.outIndex);
    form.outsources = form.outsources.filter((_, j) => j !== i);
    renderOutsources();
  });
}

function resetForm({ keepClient = false } = {}) {
  // 続けて追加するときは、クライアント・種別・単価・担当編集者・委託単価をそのまま残す
  const keep = keepClient ? {
    client: $('f-client').value, kind: form.kind, unit: form.unit, price: $('f-price').value, editor: $('f-editor').value, fee: $('f-fee').value,
    recur: ['f-repeat-kind', 'f-repeat-from', 'f-repeat-until', 'f-repeat-lead', 'f-repeat-ahead'].map((id) => $(id).value),
  } : null;
  state.editingId = null;
  $('project-form').reset();
  $('form-title').textContent = '案件を追加';
  $('btn-submit').textContent = '追加';
  $('btn-delete').hidden = true;
  $('form-error').textContent = '';
  $('project-form').classList.remove('editing');
  form.priceTouched = false;
  form.billingTouched = false;
  form.billingLocked = false;
  form.feeTouched = false;
  renderDeliveries(null);
  $('f-price-src').textContent = '';
  $('f-count').value = 1;
  $('f-start').value = todayStr();
  $('f-billing').value = monthOf(todayStr());
  if (!keepClient) resetRecurForm();
  else {
    ['f-repeat-kind', 'f-repeat-from', 'f-repeat-until', 'f-repeat-lead', 'f-repeat-ahead'].forEach((id, i) => { $(id).value = keep.recur[i]; });
    setRecurOn(recurForm.on);
  }
  form.extras = [];
  form.outsources = [];
  if (keep) {
    $('f-client').value = keep.client;
    setKind(keep.kind);
    setUnit(keep.unit);
    $('f-price').value = keep.price;
    $('f-editor').value = keep.editor;
    $('f-fee').value = keep.fee;
  } else {
    setKind('short');
  }
  renderExtras();
  renderOutsources();
  syncBilling();
}

function startEdit(id) {
  const p = byId(id);
  if (!p) return;
  state.editingId = id;
  $('form-title').textContent = p.status === 'done' ? '案件を編集（完了済み）' : '案件を編集';
  $('btn-submit').textContent = '更新';
  $('btn-delete').hidden = false;
  $('form-error').textContent = '';
  $('project-form').classList.add('editing');
  setRecurOn(false);
  $('f-client').value = p.client;
  $('f-title').value = p.title;
  setKind(p.kind);
  setUnit(isPerMinute(p) ? 'minute' : 'video');
  $('f-minutes').value = p.minutes != null ? Math.floor(p.minutes) : '';
  form.extras = extrasOf(p).map((x) => ({ ...x }));
  renderExtras();
  form.outsources = outsourcesOf(p).map((x) => ({ ...x }));
  renderOutsources();
  $('f-price').value = p.unitPrice;
  $('f-count').value = p.count;
  $('f-start').value = p.startDate;
  $('f-due').value = p.dueDate;
  $('f-billing').value = p.billingMonth;
  $('f-memo').value = p.memo ?? '';
  $('f-progress').value = p.progress ?? '';
  $('f-request').value = p.request ?? '';
  $('f-project-file').value = projectFileOf(p);
  renderDeliveries(p);
  $('f-editor').value = p.editor ?? '';
  $('f-fee').value = p.feeUnit ?? '';
  form.priceTouched = true;
  form.feeTouched = true;
  form.billingTouched = isBillingManual(p);
  form.billingLocked = billedProjectIds(state.projects, state.invoices.values()).has(p.id);
  form.opened = readForm().value ?? null;
  syncBilling();
  updateAmount();
  // 編集はいまのタブの上に入力画面を開く（閉じたら元のタブに戻る）
  openSheet();
}

const isNarrow = () => matchMedia('(max-width: 860px)').matches;

// 案件の追加・編集は、一覧とは別の画面（全面）で入力する
function openSheet() {
  document.body.classList.add('sheet-open');
  $('f-repeat-field').hidden = !!state.editingId;
  $('btn-add-more').hidden = !!state.editingId;
  renderExtras(); // 単価タブで決めた追加料金の項目をボタンに出す（同期で変わった分も）
  renderOutsources();
  renderPickChips();
  $('project-form').scrollTop = 0;
  // PC ではすぐ打ち始められるようにする（スマホはキーボードが勝手に出ないように何もしない）
  if (!isNarrow()) (state.editingId || $('f-client').value ? $('f-title') : $('f-client')).focus();
}

function closeSheet() {
  document.body.classList.remove('sheet-open');
  form.fromQuoteId = null;
  form.quoteQueue = [];
}

// 見積書から案件を作る（0.29.0）：種類の付いた最初の行を案件の種類・単価・本数に、種類の無い行は追加料金に入れる
// 種類の付いた行がほかにもあれば、「続けて追加」で次の行の中身が入る（form.quoteQueue）
function openProjectFromQuote(q) {
  resetForm();
  closeSheet();
  form.fromQuoteId = q.id;
  $('f-client').value = q.client;
  const kinded = q.items.filter((it) => it.kind);
  form.quoteQueue = kinded.slice(1);
  form.quoteSubject = q.subject ?? '';
  applyQuoteRow(kinded[0]);
  form.extras = q.items.filter((it) => !it.kind && (it.name || it.price != null))
    .map((it) => ({ name: it.name ?? '', price: it.price, qty: Math.max(1, Math.round(Number(it.qty) || 1)) }));
  renderExtras();
  openSheet();
  const rest = form.quoteQueue.map((it) => it.name || KIND_LABEL[it.kind]).join('・');
  showToast(`見積書を「受注」にしました。中身を確かめて「追加」を押してください${rest ? `（${rest}は「続けて追加」で次に入ります）` : ''}`, null);
}

// 見積書の 1 行を、案件の種類・単価・本数に入れる（行が無ければクライアントの設定だけ）
function applyQuoteRow(row) {
  $('f-title').value = form.quoteSubject ?? '';
  if (row) setKind(row.kind);
  onClientChosen(); // 担当編集者・単価・委託単価はクライアントの設定から
  if (!row) return;
  setUnit(row.kind === 'long' && row.unit === 'minute' ? 'minute' : 'video');
  if (row.price != null) { $('f-price').value = row.price; form.priceTouched = true; $('f-price-src').textContent = '見積書の単価'; }
  if (row.unit === 'minute') { $('f-minutes').value = row.qty ?? ''; $('f-count').value = 1; }
  else $('f-count').value = Math.max(1, Math.round(Number(row.qty) || 1));
  form.feeTouched = false;
  autoFillFee();
  updateAmount();
}

// 見積書から作った案件を、見積書の projectIds に入れる
function linkQuoteProject(quoteId, projectId) {
  const q = state.quotes.get(quoteId);
  if (!q || q.projectIds?.includes(projectId)) return;
  putQuote({ ...q, projectIds: [...(q.projectIds ?? []), projectId] });
}

function readForm() {
  const v = {
    client: $('f-client').value.trim(),
    title: $('f-title').value.trim(),
    kind: form.kind,
    unitPrice: Number($('f-price').value),
    count: Number($('f-count').value),
    priceUnit: form.kind === 'long' ? form.unit : 'video',
    minutes: form.kind === 'long' && form.unit === 'minute' ? Math.floor(Number($('f-minutes').value) || 0) : null,
    // 名前も単価も空の行は捨てる。回数が空なら 1
    extras: form.extras
      .map((x) => ({ name: (x.name ?? '').trim(), price: x.price, qty: x.qty == null || x.qty === '' ? 1 : Number(x.qty) }))
      .filter((x) => x.name || x.price != null),
    startDate: $('f-start').value,
    dueDate: $('f-due').value,
    billingMonth: $('f-billing').value,
    memo: $('f-memo').value.trim(),
    progress: $('f-progress').value.trim(),
    request: $('f-request').value.trim(),
    projectFile: $('f-project-file').value.trim().replace(/^"(.*)"$/, '$1'),
  };
  if (!v.client) return { error: 'クライアント名を入れてください' };
  if ($('f-price').value === '' || !(v.unitPrice >= 0)) return { error: '単価を入れてください' };
  if (!Number.isInteger(v.count) || v.count < 1) return { error: '本数は1以上の整数で入れてください' };
  if (v.priceUnit === 'minute' && !(v.minutes > 0)) return { error: '1分あたりの単価のときは、1本の尺（1分以上）を入れてください' };
  for (const x of v.extras) {
    if (!x.name) return { error: '追加料金の名前を入れてください' };
    if (x.price == null || !(x.price >= 0)) return { error: `追加料金「${x.name}」の単価を入れてください` };
    if (!Number.isInteger(x.qty) || x.qty < 1) return { error: `追加料金「${x.name}」の回数は1以上の整数で入れてください` };
  }
  if (recurForm.on) {
    const err = recurFormError(recurRuleFromForm());
    if (err) return { error: err };
    v.recur = true;
  } else {
    if (!v.startDate || !v.dueDate) return { error: '着手日と納期を入れてください' };
    if (v.dueDate < v.startDate) return { error: '納期が着手日より前になっています' };
    if (!v.billingMonth) return { error: '請求月を入れてください' };
    if (!form.billingLocked || form.billingTouched) v.billingManual = form.billingTouched;
  }
  // ディレクター機能がオフの間は、担当編集者・委託単価に触らない（入っている値はそのまま残す）
  if (isDirector()) {
    v.editor = $('f-editor').value.trim();
    v.feeUnit = $('f-fee').value === '' ? null : Number($('f-fee').value);
    if (v.feeUnit != null && !(v.feeUnit >= 0)) return { error: '委託単価は0以上で入れてください' };
    // 業務・外注先・金額がすべて空の行は捨てる
    v.outsources = form.outsources
      .map((x) => ({ work: (x.work ?? '').trim(), to: (x.to ?? '').trim(), amount: x.amount }))
      .filter((x) => x.work || x.to || x.amount != null);
    for (const x of v.outsources) {
      if (!x.work) return { error: '外注した業務（例：サムネイル）を入れてください' };
      if (x.amount == null || !(x.amount >= 0)) return { error: `外注「${x.work}」の金額を入れてください` };
    }
  }
  return { value: v };
}

// 請求月の欄：手で変えていなければクライアントの決め方どおりの月を入れ、そばに決め方を書く
function syncBilling() {
  const client = $('f-client').value.trim();
  const rule = billingRuleOf(state.settings, client);
  const auto = $('f-due').value ? autoBilling({
    ...(byId(state.editingId) ?? {}), client, title: $('f-title').value.trim(), startDate: $('f-start').value, dueDate: $('f-due').value,
  }, state.settings) : null;
  const manual = form.billingTouched;
  if (!manual && !form.billingLocked && auto) $('f-billing').value = auto.month;
  let hint;
  if (form.billingLocked) hint = '（もう請求書に入っています。月を変えると、その請求書から外れて未請求に戻ります）';
  else if (manual) hint = '（手で決めた月）';
  else hint = `（${client ? `${client}は` : ''}「${billingRuleText(rule)}」で自動${auto?.provisional ? '。まだ日付が無いので、今は納期の月' : ''}）`;
  $('f-billing-hint').textContent = hint;
  $('f-billing-auto').hidden = !manual;
}

// 「追加」は一覧に戻る。「続けて追加」は入力画面のまま、クライアントなどを残して次の案件を入れる
async function onSubmit(e, { more = false } = {}) {
  e.preventDefault();
  const { value, error } = readForm();
  if (error) { $('form-error').textContent = error; return; }
  if (state.editingId) {
    // 開いた後に変えた欄だけを書く（開いている間に同期で入った、ほかの端末の変更を戻さないように）
    const touched = Object.entries(value).filter(([k, v]) => !form.opened || stableJson(v) !== stableJson(form.opened[k]));
    await upsert({ ...byId(state.editingId), ...Object.fromEntries(touched) });
    resetForm();
    closeSheet();
    showToast(`「${value.title || value.client}」を更新しました`, null);
  } else if (value.recur) {
    const n = await addRecurFromForm(value);
    resetForm({ keepClient: true });
    showToast(`「${value.title || value.client}」をくり返しにして ${n} 件入れました。1 件終わるごとに次が自動で入ります`, null);
    if (more) { $('project-form').scrollTop = 0; $('f-title').focus(); }
    else { setRecurOn(false); closeSheet(); } // 次に開いた時は「1回だけ」から
  } else {
    const id = newId();
    await upsert({ id, ...value, status: 'active', completedAt: null, createdAt: nowIso() });
    if (form.fromQuoteId) linkQuoteProject(form.fromQuoteId, id);
    resetForm({ keepClient: true });
    if (more && form.fromQuoteId && form.quoteQueue?.length) applyQuoteRow(form.quoteQueue.shift());
    showToast(`「${value.title || value.client}」を追加しました`, null);
    if (more) { $('project-form').scrollTop = 0; $('f-title').focus(); }
    else closeSheet();
  }
}

function openNewForm() {
  if (state.editingId) resetForm();
  openSheet();
}

function cancelForm() {
  if (state.editingId) resetForm();
  closeSheet();
  renderActiveList();
}

function bindForm() {
  $('project-form').addEventListener('submit', onSubmit);
  $('f-kind').addEventListener('click', (e) => {
    const b = e.target.closest('button[data-kind]');
    if (!b) return;
    setKind(b.dataset.kind);
    if (!state.editingId) { form.priceTouched = false; autoFillPrice({ chooseUnit: true }); form.feeTouched = false; autoFillFee(); }
  });
  $('f-editor').addEventListener('change', () => { if (!state.editingId || $('f-fee').value === '') { form.feeTouched = false; autoFillFee(); } });
  $('f-fee').addEventListener('input', () => { form.feeTouched = true; updateAmount(); });
  $('f-unit').addEventListener('click', (e) => {
    const b = e.target.closest('button[data-unit]');
    if (!b) return;
    setUnit(b.dataset.unit);
    if (!state.editingId) { form.priceTouched = false; autoFillPrice(); form.feeTouched = false; autoFillFee(); }
  });
  $('f-minutes').addEventListener('input', updateAmount);
  bindExtras();
  bindOutsources();
  bindRecurForm();
  bindRecurList();
  $('f-client').addEventListener('change', onClientChosen);
  $('f-price').addEventListener('input', () => { form.priceTouched = true; $('f-price-src').textContent = ''; updateAmount(); });
  // クライアント・編集者をボタンで選ぶ
  $('f-client-chips').addEventListener('click', (e) => {
    const b = e.target.closest('[data-pick-client]');
    if (!b) return;
    $('f-client').value = b.dataset.pickClient;
    onClientChosen();
    renderPickChips();
    $('f-title').focus();
  });
  $('f-editor-chips').addEventListener('click', (e) => {
    const b = e.target.closest('[data-pick-editor]');
    if (!b) return;
    $('f-editor').value = b.dataset.pickEditor;
    form.feeTouched = false;
    autoFillFee();
    renderPickChips();
  });
  $('f-client').addEventListener('input', renderPickChips);
  $('f-editor').addEventListener('input', renderPickChips);
  $('f-count').addEventListener('input', updateAmount);
  $('f-due').addEventListener('change', () => {
    syncBilling();
  });
  $('f-start').addEventListener('change', syncBilling);
  $('f-title').addEventListener('input', syncBilling);
  $('f-client').addEventListener('input', syncBilling);
  $('f-billing').addEventListener('input', () => { form.billingTouched = true; syncBilling(); });
  $('f-billing-auto').addEventListener('click', () => { form.billingTouched = false; form.billingLocked = false; syncBilling(); });
  $('btn-sheet-close').addEventListener('click', cancelForm);
  $('btn-add-more').addEventListener('click', (e) => onSubmit(e, { more: true }));
  // 納期をワンタップで（着手日から数える。月末は着手日の月の末日）
  $('f-due-quick').addEventListener('click', (e) => {
    const b = e.target.closest('[data-due]');
    if (!b) return;
    const base = $('f-start').value || todayStr();
    const k = b.dataset.due;
    let due;
    if (k === 'fri') { const d = parseDate(base).getDay(); due = addDays(base, ((5 - d + 7) % 7) || 7); }
    else if (k === 'eom') { const d = parseDate(`${shiftMonth(monthOf(base), 1)}-01`); d.setDate(0); due = fmtDate(d); }
    else due = addDays(base, Number(k));
    $('f-due').value = due;
    $('f-due').dispatchEvent(new Event('change'));
  });
  $('btn-add-project').addEventListener('click', openNewForm);
  // Esc でも閉じる（単価の設定などのダイアログが開いているときはそちらが先に閉じる）
  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape' || document.querySelector('dialog[open]')) return;
    if (pageOpen('rules-view')) closeRules();
    else if (settingsOpen()) closeSettings();
    else if (document.body.classList.contains('sheet-open')) cancelForm();
  });
  $('btn-delete').addEventListener('click', async () => {
    const p = byId(state.editingId);
    if (!p || !confirm(`「${p.title || p.client}」をゴミ箱に移します（設定 › ゴミ箱から戻せます）`)) return;
    await remove(p.id);
    resetForm();
    closeSheet();
    showToast(`「${p.title || p.client}」をゴミ箱に移しました`, () => restoreProject(p.id));
  });
  $('fab-add').addEventListener('click', openNewForm);
}

// 入力画面のクライアント・編集者のボタン（いま入っている名前は色が付く）
function renderPickChips() {
  const cur = $('f-client').value.trim();
  $('f-client-chips').innerHTML = pickClientNames().slice(0, 12).map((n) =>
    `<button type="button" class="chip-btn pick ${n === cur ? 'on' : ''}" data-pick-client="${esc(n)}" style="${clientStyle(n)}">${clientIconHtml(n, 'small')}${esc(n)}</button>`).join('');
  const ed = $('f-editor').value.trim();
  const eds = [...registeredEditors(), ...editorNames().filter((n) => !registeredEditors().includes(n))];
  $('f-editor-chips').innerHTML = eds.length
    ? [...eds.map((n) => `<button type="button" class="chip-btn pick ${n === ed ? 'on' : ''}" data-pick-editor="${esc(n)}">${esc(n)}</button>`),
      `<button type="button" class="chip-btn pick ${ed === '' ? 'on' : ''}" data-pick-editor="">${SELF_LABEL}</button>`].join('')
    : '';
}

function renderClientOptions() {
  $('client-options').innerHTML = pickClientNames().map((n) => `<option value="${esc(n)}">`).join('');
  $('editor-options').innerHTML = editorNames().map((n) => `<option value="${esc(n)}">`).join('');
}

// ---------- 進行中の一覧 ----------

function dueBadge(p) {
  const left = diffDays(todayStr(), p.dueDate);
  if (left < 0) return { cls: 'overdue', html: `<em>${-left}</em>日超過` };
  if (left === 0) return { cls: 'urgent', html: '<em>今日</em>' };
  // あと 1 日（と今日）は赤、あと 2 日は橙
  return { cls: left === 1 ? 'urgent' : left <= 2 ? 'soon' : '', html: `あと<em>${left}</em>日` };
}

// 納期までの日数（大きく）と日付（小さく）。どの画面でも、行の左端にこの形で置く
function dueHtml(p, cls = 'due') {
  if (p.status === 'done') return `<span class="${cls} done"><b>完了</b><small>${p.completedAt ? shortDate(p.completedAt.slice(0, 10)) : '—'}</small></span>`;
  const badge = dueBadge(p);
  return `<span class="${cls} ${badge.cls}"><b>${badge.html}</b><small>${shortDate(p.dueDate)}</small></span>`;
}

function projectRow(p, { mode }) {
  const actions = mode === 'active'
    ? `<div class="stage-btns">
        ${stageBtns(p)}
        <button class="btn-done" data-done="${p.id}" title="完了済みに移す">完了</button>
      </div>`
    : `<button class="ghost small" data-undone="${p.id}" title="進行中に戻す">戻す</button>`;
  return `
    <div class="project-row ${state.editingId === p.id ? 'is-editing' : ''}" data-detail="${p.id}" style="${clientStyle(p.client)}">
      ${dueHtml(p)}
      <div class="main with-icon">
        ${clientIconHtml(p.client, 'row') || `<span class="client-icon row noimg" title="クライアントタブの「設定」で YouTube・X・Twitch のリンクを入れるとアイコンが出ます">${esc([...p.client][0] ?? '')}</span>`}
        <div class="main-text">
        <div class="tags">
          ${mode === 'active' ? stageNow(p) : ''}
          <span class="client-chip">${esc(p.client)}</span>
          <span class="kind-tag ${p.kind}">${KIND_LABEL[p.kind]}</span>
          ${mode === 'active' ? progressTag(p) : ''}
          ${requestTag(p)}${recurTag(p)}
          ${deliveryTag(p)}
          ${publishTag(p)}
          ${editorTag(p)}
          ${p.invoicedAt ? `<span class="issued-tag" title="案件別の請求書を発行済み">請求書発行 ${shortDate(p.invoicedAt)}</span>` : ''}
        </div>
        <div class="title">${esc(p.title) || '<span class="muted">（案件名なし）</span>'}</div>
        <div class="sub">${shortDate(p.startDate)} 〜 ${shortDate(p.dueDate)} ・ 請求 ${monthLabel(p.billingMonth)}${p.memo ? ` ・ ${esc(p.memo)}` : ''}</div>
        </div>
      </div>
      <div class="money">
        <small>${priceFormula(p)}</small>
        ${extrasOf(p).length ? `<small class="extra-line-sum" title="${esc(extrasOf(p).map((x) => `${x.name} ${yen(x.price)}×${x.qty}`).join('\n'))}">＋ 追加 ${yen(extrasAmountOf(p))}</small>` : ''}
        <b>${yen(amountOf(p))}</b>
      </div>
      <div class="actions">
        ${actions}
        <div class="row-sub-btns">
          ${projectFileTag(p)}
          ${projectSnapshot(p)
    ? `<button class="ghost small view-invoice" data-project-invoice="${p.id}" title="発行した請求書を見る">請求書を見る</button>`
    : `<button class="ghost small" data-project-invoice="${p.id}" title="この案件だけの請求書を作る（単発の案件用）">請求書</button>`}
          <button class="ghost small" data-edit="${p.id}">編集</button>
        </div>
      </div>
    </div>`;
}

// 簡略表示（0.27.0）：カードを横に並べ、納期・クライアント・案件名・金額と進み具合のボタンだけ出す
function projectCard(p) {
  return `
    <div class="project-card ${state.editingId === p.id ? 'is-editing' : ''}" data-detail="${p.id}" style="${clientStyle(p.client)}">
      <div class="pc-head">
        ${dueHtml(p)}
        <span class="pc-head-right">${projectFileTag(p)}<b class="pc-amount">${yen(amountOf(p))}</b></span>
      </div>
      <div class="tags">
        ${stageNow(p)}
        <span class="client-chip">${esc(p.client)}</span>
        <span class="kind-tag ${p.kind}">${KIND_LABEL[p.kind]}</span>
        ${autoEditTag(p)}
      </div>
      <div class="title" title="${esc(p.title)}">${esc(p.title) || '<span class="muted">（案件名なし）</span>'}</div>
      <div class="pc-btns">
        ${stageBtns(p)}
        <button class="btn-done" data-done="${p.id}" title="完了済みに移す">完了</button>
        <button class="ghost small" data-edit="${p.id}">編集</button>
      </div>
    </div>`;
}

// 案件の詳細のアイコンの設定：リンクを入れると取る（単価タブ・クライアントの設定の欄と同じ値）
function clientIconForm(name) {
  const now = clientIconHtml(name, 'pd-icon') || `<span class="client-icon pd-icon noimg">${esc([...name][0] ?? '')}</span>`;
  const field = (key) => `<label class="pd-link"><span class="pr-label">${SOCIAL[key]} のリンク</span>
    <input type="url" inputmode="url" data-detail-link-key="${key}" value="${esc(clientLinks(name)[key] ?? '')}" placeholder="${SOCIAL_PLACEHOLDER[key]}"></label>`;
  return `<div class="pd-icon-form" data-icon-client="${esc(name)}">
    ${now}
    <div class="pd-icon-fields">${Object.keys(SOCIAL).map(field).join('')}</div>
  </div>
  <p class="muted pd-icon-note"><button type="button" class="small" data-client-setup="${esc(name)}">名前で探す・アイコンを選ぶ</button>
    「${esc(name)}」の全部の案件で同じアイコンになります</p>`;
}

// 案件の詳細（0.34.0）：一覧の行・カードの何も無い所を押すと、全画面で全部の項目を出す
function detailHtml(p) {
  const active = p.status === 'active';
  const item = (label, value) => (value ? `<div class="pd-item"><dt>${label}</dt><dd>${value}</dd></div>` : '');
  const sec = (title, body) => (body ? `<section class="pd-sec"><h3>${title}</h3>${body}</section>` : '');
  const text = (s) => `<div class="pd-text">${esc(s)}</div>`;
  const path = projectFileOf(p);
  const extras = extrasOf(p).map((x) => `<li>${esc(x.name)} <span class="muted">${yen(x.price)} × ${x.qty}</span> <b>${yen(x.price * x.qty)}</b></li>`).join('');
  const outs = outsourcesOf(p).map((x) => `<li>${esc(x.work)}${x.to ? ` <span class="muted">（${esc(x.to)}）</span>` : ''} <b>${yen(x.amount)}</b></li>`).join('');
  const deliveries = [...deliveriesOf(p)].reverse().map((d) => `
    <li class="delivery-item">
      <div class="delivery-head"><span class="delivery-label">${esc(d.label || '提出')}</span><span class="muted">${deliveryDate(d)}${d.size ? ` ・ ${fileSize(d.size)}` : ''}</span></div>
      <div class="delivery-name" title="${esc(d.path)}">${esc(d.name || d.path)}</div>
      <div class="delivery-path muted">${esc(folderOf(d.path))}</div>
      <div class="delivery-btns">
        ${canOpenLocal() ? `<button type="button" class="ghost small" data-open-file="${esc(folderOf(d.path))}">フォルダを開く</button>` : ''}
        <button type="button" class="ghost small" data-copy-path="${esc(d.path)}">パスをコピー</button>
        <button type="button" class="ghost small" data-copy-path="${esc(folderOf(d.path))}" data-copy-what="フォルダのパス">フォルダのパスをコピー</button>
      </div>
    </li>`).join('');
  const fee = feeOf(p);
  return {
    head: `
      <div class="pd-head-row">
        ${clientIconHtml(p.client, 'pd-icon')}
        <div class="pd-head-text">
          <div class="tags">
            <span class="client-chip">${esc(p.client)}</span>
            <span class="kind-tag ${p.kind}">${KIND_LABEL[p.kind]}</span>
            ${active ? stageNow(p) : '<span class="stage-tag">完了</span>'}
            ${editorTag(p)}
          </div>
          <h2 id="project-detail-title" class="pd-title">${esc(p.title) || '<span class="muted">（案件名なし）</span>'}</h2>
        </div>
      </div>`,
    body: `
      <div class="pd-top">
        <div class="pd-due ${active ? dueBadge(p).cls : 'done'}">
          <small>${active ? '納期まで' : '完了'}</small>
          <b>${active ? dueBadge(p).html : (p.completedAt ? shortDate(p.completedAt.slice(0, 10)) : '—')}</b>
          ${active ? `<small>納期 ${shortDate(p.dueDate)}</small>` : ''}
        </div>
        <div class="pd-amount"><small>請求額</small><b>${yen(amountOf(p))}</b><small>${priceFormula(p)}${extrasOf(p).length ? ` ＋ 追加 ${yen(extrasAmountOf(p))}` : ''}</small></div>
      </div>
      ${path ? `<div class="pd-file"><button type="button" class="pfile-btn pd-open" data-open-file="${esc(path)}">${canOpenLocal() ? '▶ 開く' : 'パスをコピー'}</button><span class="pd-file-name" title="${esc(path)}">${esc(fileNameOf(path))}<small class="muted">${esc(folderOf(path))}</small></span></div>` : ''}
      ${SendClaude.section(p)}
      ${Preview.section(p)}
      <div class="pd-cols"><div class="pd-col">
      ${sec('進行メモ', autoEditTag(p) + (p.progress ? text(p.progress) + (p.changedBy && p.changedBy !== 'アプリ' ? `<div class="muted pd-by">${esc(p.changedBy)}が更新</div>` : '') : ''))}
      <section class="pd-sec"><h3>日付・お金</h3><dl class="pd-grid">
        ${item('着手日', shortDate(p.startDate))}
        ${item('納期', shortDate(p.dueDate))}
        ${item('請求月', `${monthLabel(p.billingMonth)} <span class="muted">（${isBillingManual(p) ? '手で決めた月' : billingRuleText(billingRuleOf(state.settings, p.client))}）</span>`)}
        ${item('請求', billTag(billOfProject(p)))}
        ${item('カット済み', p.cutAt ? shortDate(p.cutAt) : '')}
        ${item('初稿提出', p.draftAt ? shortDate(p.draftAt) : '')}
        ${item('修正の依頼', p.revisionAt ? shortDate(p.revisionAt) : '')}
        ${item('完了', p.completedAt ? shortDate(p.completedAt.slice(0, 10)) : '')}
        ${item('請求書発行', p.invoicedAt ? shortDate(p.invoicedAt.slice(0, 10)) : '')}
        ${item('編集代', `${yen(baseAmountOf(p))} <span class="muted">（${priceFormula(p)}）</span>`)}
        ${item('担当編集者', p.editor ? esc(p.editor) : '')}
        ${item('委託費', editorFeeOf(p) ? `${yen(editorFeeOf(p))} <span class="muted">（単価 ${yen(p.feeUnit)}）</span>` : '')}
        ${item('払う合計', fee ? yen(fee) : '')}
        ${item('利益', fee ? yen(amountOf(p) - fee) : '')}
      </dl></section>
      ${sec('追加料金', extras ? `<ul class="pd-list">${extras}</ul>` : '')}
      ${sec('外注', outs ? `<ul class="pd-list">${outs}</ul>` : '')}
      ${sec('メモ', p.memo ? text(p.memo) : '')}
      ${sec('依頼メッセージ', p.request ? text(p.request) : '')}
      </div><div class="pd-col">
      ${sec('提出した動画', deliveries ? `<ul class="delivery-list pd-deliveries">${deliveries}</ul>` : '')}
      ${sec('公開', publishSection(p))}
      ${sec('クライアントのアイコン', clientIconForm(p.client))}
      </div></div>`,
    foot: `
      ${active ? `<div class="stage-btns">${stageBtns(p)}<button class="btn-done" data-done="${p.id}">完了</button></div>`
    : `<button class="ghost small" data-undone="${p.id}">進行中に戻す</button>`}
      <div class="pd-foot-right">
        <button class="ghost small" data-project-invoice="${p.id}">${projectSnapshot(p) ? '請求書を見る' : '請求書'}</button>
        <button class="small pd-edit" data-edit="${p.id}">編集</button>
      </div>`,
  };
}

function renderDetail() {
  const p = byId(state.detailId);
  if (!p) { if ($('project-detail').open) $('project-detail').close(); return; }
  // 同期で描き直しても、書きかけの URL・公開日、探している所、一覧の位置を残す
  const same = $('publish-url')?.dataset.for === p.id;
  const typed = same ? ['publish-url', 'publish-at'].map((id) => [id, $(id).value]) : [];
  const focus = same && ['publish-url', 'publish-at', 'publish-q'].includes(document.activeElement?.id) ? document.activeElement.id : null;
  const scroll = same ? document.querySelector('.publish-videos')?.scrollTop : 0;
  const h = detailHtml(p);
  $('project-detail-head').innerHTML = h.head;
  fillDetail($('project-detail-body'), h.body);
  Preview.mount(p);
  $('project-detail-foot').innerHTML = h.foot;
  for (const [id, value] of typed) $(id).value = value;
  if (focus) $(focus)?.focus();
  if (scroll && document.querySelector('.publish-videos')) document.querySelector('.publish-videos').scrollTop = scroll;
}

function openDetail(id) {
  state.detailId = id;
  publishPick.id = null;
  renderDetail();
  $('project-detail-body').scrollTop = 0;
  if (!$('project-detail').open) $('project-detail').showModal();
}

function renderActiveList() {
  const allActive = state.projects.filter((p) => p.status === 'active');
  const active = allActive
    .filter((p) => state.editorFilter == null || (p.editor ?? '') === state.editorFilter)
    .sort((a, b) => byDueThenNo(a, b) || a.startDate.localeCompare(b.startDate));
  const overdue = active.filter((p) => p.dueDate < todayStr()).length;
  const byStage = (s) => active.filter((p) => (p.stage ?? null) === s).length;
  const parts = [
    byStage(null) ? `未着手 ${byStage(null)}` : '',
    byStage('cut') ? `カット済み ${byStage('cut')}` : '',
    byStage('draft') ? `初稿提出 ${byStage('draft')}` : '',
    byStage('revision') ? `修正中 ${byStage('revision')}` : '',
    overdue ? `納期切れ ${overdue}` : '',
  ].filter(Boolean);
  $('active-summary').textContent = active.length ? `${active.length}件（${parts.join('・')}）` : '';
  const compact = prefGet('listMode', 'detail') === 'compact';
  for (const b of $('list-mode').querySelectorAll('button')) b.classList.toggle('active', (b.dataset.listMode === 'compact') === compact);
  $('active-list').classList.toggle('compact', compact && active.length > 0);
  $('active-list').innerHTML = active.length
    ? active.map((p) => (compact ? projectCard(p) : projectRow(p, { mode: 'active' }))).join('')
    : allActive.length ? `<p class="empty">${esc(editorLabel(state.editorFilter))}が担当している進行中の案件はありません。</p>`
    : `<p class="empty">進行中の案件はありません。${isNarrow() ? '右下の「＋」' : '上の「＋ 案件を追加」'}から追加してください。</p>`;
}

// ---------- 完了（ワンボタンで仕分け） ----------

let toastTimer = null;
let undoAction = null;

function showToast(message, undo) {
  $('toast-msg').textContent = message;
  undoAction = undo;
  $('toast-undo').hidden = !undo;
  $('toast').hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(hideToast, 8000);
}

function hideToast() {
  $('toast').hidden = true;
  undoAction = null;
}

async function markDone(id) {
  const p = byId(id);
  if (!p) return;
  const before = { status: p.status, completedAt: p.completedAt };
  await upsert({ ...p, status: 'done', completedAt: todayStr() });
  if (state.editingId === id) resetForm();
  showToast(`「${p.title || p.client}」を完了済みに移しました`, () => upsert({ ...byId(id), ...before }));
}

// ---------- 進み具合（カット済み・初稿・修正） ----------

const STAGE_LABEL = { cut: 'カット済み', draft: '初稿提出', revision: '修正中' };

function stageTag(p) {
  if (!p.stage) return '';
  const at = p[`${p.stage}At`];
  return `<span class="stage-tag ${p.stage}">${STAGE_LABEL[p.stage]}${at ? ` ${shortDate(at)}` : ''}</span>`;
}

// 案件の一覧と詳細に出す、今の状態の札。まだ何も押していない物も「未着手」と出す
function stageNow(p) {
  const at = p.stage && p[`${p.stage}At`];
  return `<span class="stage-tag now ${p.stage || 'none'}">${p.stage ? STAGE_LABEL[p.stage] : '未着手'}${at ? `<small>${shortDate(at)}</small>` : ''}</span>`;
}

const STAGE_BTNS = [
  ['cut', 'カット済み', 'カットが終わった（AI が受け取って、初稿の確認ページまで進める）'],
  ['draft', '初稿', '初稿を出した'],
  ['revision', '修正', '修正の依頼が来た'],
];

// 進み具合のボタン。今の段階（on）は塗り、済んだ段階（past）は薄く色を付ける
function stageBtns(p) {
  const now = STAGE_BTNS.findIndex(([stage]) => stage === p.stage);
  return STAGE_BTNS.map(([stage, label, tip], i) => {
    const cls = i === now ? 'on' : i < now && p[`${stage}At`] ? 'past' : '';
    return `<button class="stage-btn ${stage} ${cls}" data-stage="${stage}" data-id="${p.id}" aria-pressed="${i === now}"
      title="${i === now ? 'もう一度押すと一つ前に戻す' : tip}">${label}</button>`;
  }).join('');
}

// 自動編集が済んだか（autoEditAt は anken.py が入れる、最初の確認用の動画ができた日）。カット済みでまだの時だけ「まだ」を出す
function autoEditTag(p) {
  if (p.autoEditAt) return `<span class="auto-edit-tag done" title="自動編集で最初の確認用の動画ができた日">自動編集済み ${shortDate(p.autoEditAt)}</span>`;
  return p.stage === 'cut' ? '<span class="auto-edit-tag" title="カット済み。自動編集の動画はまだできていない">自動編集 まだ</span>' : '';
}

// 進行メモ（Claude の秘書が書いたものは、押さえたときにそう出す）。頭に自動編集が済んだかを付ける
function progressTag(p) {
  const auto = autoEditTag(p);
  if (!p.progress) return auto;
  const by = p.changedBy && p.changedBy !== 'アプリ' ? `（${p.changedBy}が更新）` : '';
  return `${auto}<span class="progress-tag" title="${esc(p.progress + by)}">${esc(p.progress)}</span>`;
}

// 一つ前の段階（修正中→初稿提出→カット済み→未着手。押していない段階は飛ばす）
function prevStage(p) {
  const order = ['cut', 'draft', 'revision'];
  return order.slice(0, order.indexOf(p.stage)).reverse().find((s) => p[`${s}At`]) ?? null;
}

// 押した日を記録して進み具合を変える。同じボタンをもう一度押したら一つ前に戻す
// カット済みの取り消しは日付も消す（PC の見回りが cutAt の有無で AI への受け渡し・取り消しを見分ける）
async function toggleStage(id, stage) {
  const p = byId(id);
  if (!p) return;
  if (p.stage === stage) await upsert({ ...p, stage: prevStage(p), ...(stage === 'cut' ? { cutAt: null } : {}) });
  else await upsert({ ...p, stage, [`${stage}At`]: todayStr() });
}

async function markUndone(id) {
  const p = byId(id);
  if (p) await upsert({ ...p, status: 'active', completedAt: null });
}

// ---------- クライアント ----------

// 期間に入る案件か（請求月で数える）
function inPeriod(p) {
  const pr = state.period;
  if (pr.mode === 'month') return p.billingMonth === pr.month;
  if (pr.mode === 'range') {
    const [from, to] = pr.from <= pr.to ? [pr.from, pr.to] : [pr.to, pr.from];
    return p.billingMonth >= from && p.billingMonth <= to;
  }
  return true;
}

function periodLabel() {
  const pr = state.period;
  if (pr.mode === 'month') return monthLabel(pr.month);
  if (pr.mode === 'range') return `${monthLabel(pr.from)}〜${monthLabel(pr.to)}`;
  return '全期間';
}

function renderPeriodBar() {
  const pr = state.period;
  for (const b of $('period-mode').querySelectorAll('button')) b.classList.toggle('active', b.dataset.period === pr.mode);
  $('period-month').hidden = pr.mode !== 'month';
  $('period-range').hidden = pr.mode !== 'range';
  $('period-label').textContent = monthLabel(pr.month);
  $('period-from').value = pr.from;
  $('period-to').value = pr.to;
}

function setPeriod(patch) {
  state.period = { ...state.period, ...patch };
  prefSet('clientPeriod', JSON.stringify(state.period));
  renderClients();
}

function bindPeriod() {
  try { Object.assign(state.period, JSON.parse(prefGet('clientPeriod', 'null')) ?? {}); } catch { /* 読めなければ全期間 */ }
  $('period-mode').addEventListener('click', (e) => {
    const b = e.target.closest('[data-period]');
    if (b) setPeriod({ mode: b.dataset.period });
  });
  document.querySelectorAll('[data-period-shift]').forEach((b) => b.addEventListener('click', () => {
    setPeriod({ month: shiftMonth(state.period.month, Number(b.dataset.periodShift)) });
  }));
  $('period-today').addEventListener('click', () => setPeriod({ month: monthOf(todayStr()) }));
  $('period-from').addEventListener('change', (e) => { if (e.target.value) setPeriod({ from: e.target.value }); });
  $('period-to').addEventListener('change', (e) => { if (e.target.value) setPeriod({ to: e.target.value }); });
}

function renderClients() {
  renderPeriodBar();
  const names = priceClientNames(); // 案件がまだ無いクライアントも、選べば設定できる
  if (state.clientFilter && !names.includes(state.clientFilter)) state.clientFilter = '';
  $('client-filter').innerHTML = [['', 'すべて'], ...names.map((n) => [n, n])].map(([v, label]) =>
    `<button class="filter-chip ${state.clientFilter === v ? 'active' : ''}" data-client-filter="${esc(v)}"
      ${v ? `style="${clientStyle(v)}"` : ''}>${esc(label)}</button>`).join('');

  if (!names.length) {
    $('client-groups').innerHTML = '<p class="empty">まだクライアントがありません。案件を追加するか、単価タブで追加してください。</p>';
    return;
  }
  const today = todayStr();
  const bills = openBills().filter((b) => inPeriod({ billingMonth: b.month }));
  // 期間に案件のないクライアントは出さない（クライアントを選んでいるときは出す）
  const shown = state.clientFilter ? [state.clientFilter]
    : names.filter((c) => state.projects.some((p) => p.client === c && inPeriod(p)));
  if (!shown.length) {
    $('client-groups').innerHTML = `<p class="empty">${periodLabel()}が請求月の案件はありません。</p>`;
    return;
  }

  $('client-groups').innerHTML = shown.map((client) => {
    const ps = state.projects.filter((p) => p.client === client && inPeriod(p));
    const total = ps.reduce((s, p) => s + amountOf(p), 0);
    const byDue = byDueThenNo;
    const started = ps.filter((p) => p.status === 'active' && p.startDate <= today).sort(byDue);
    const upcoming = ps.filter((p) => p.status === 'active' && p.startDate > today).sort(byDue);
    const done = ps.filter((p) => p.status === 'done').sort((a, b) => (b.completedAt ?? '').localeCompare(a.completedAt ?? ''));
    const mine = bills.filter((b) => b.client === client);
    const waiting = mine.filter((b) => b.invoiced).reduce((s, b) => s + b.total, 0);
    const unbilled = mine.filter((b) => !b.invoiced).reduce((s, b) => s + b.total, 0);

    const section = (label, cls, list, mode, emptyText) => `
      <div class="client-section ${cls}">
        <h4>${label} <span class="muted">${list.length}件${list.length ? ` ・ ${yen(list.reduce((s, p) => s + amountOf(p), 0))}` : ''}</span></h4>
        ${list.length ? list.map((p) => projectRow(p, { mode })).join('') : `<p class="muted small-empty">${emptyText}</p>`}
      </div>`;

    return `
      <section class="card client-group" style="${clientStyle(client)}">
        <header class="client-group-head">
          ${clientIconHtml(client, 'big')}<span class="client-chip big">${esc(client)}</span>
          <div class="client-stats">
            <span>着手中 <b>${started.length}</b></span>
            ${upcoming.length ? `<span>着手前 <b>${upcoming.length}</b></span>` : ''}
            <span>完了 <b>${done.length}</b></span>
            ${state.period.mode !== 'all' ? `<span>${periodLabel()} <b>${yen(total)}</b></span>` : ''}
            ${unbilled ? `<span class="bill-state none">未請求 ${yen(unbilled)}</span>` : ''}
            ${waiting ? `<span class="bill-state wait">入金待ち ${yen(waiting)}</span>` : ''}
          </div>
          <button type="button" class="small client-setup-btn" data-client-setup="${esc(client)}">設定</button>
        </header>
        <div class="client-columns">
          <div>
            ${section('着手中', 'started', started, 'active', '着手中の案件はありません')}
            ${upcoming.length ? section('着手前', 'upcoming', upcoming, 'active', '') : ''}
          </div>
          ${section('完了', 'finished', done, 'done', '完了した案件はまだありません')}
        </div>
      </section>`;
  }).join('');
}

// ---------- 完了済み ----------

// 完了した月。完了日のないデータ（読み込んだ古いデータなど）は納期の月に
const doneMonthOf = (p) => monthOf(p.completedAt ?? p.dueDate);

function renderDoneList() {
  const all = state.doneMonth === 'all';
  $('done-label').textContent = all ? 'すべての月' : monthLabel(state.doneMonth);
  $('done-all').classList.toggle('active', all);
  const unpublished = state.projects.filter(isUnpublished).length;
  $('done-unpublished').textContent = `未公開だけ ${unpublished}`;
  $('done-unpublished').hidden = !unpublished && !state.unpublishedOnly;
  $('done-unpublished').classList.toggle('active', state.unpublishedOnly);
  const done = state.projects
    .filter((p) => p.status === 'done' && (all || doneMonthOf(p) === state.doneMonth) && (!state.unpublishedOnly || isUnpublished(p)))
    .sort((a, b) => (b.completedAt ?? '').localeCompare(a.completedAt ?? '') || compareClients(a.client, b.client));
  if (!done.length) {
    $('done-list').innerHTML = state.unpublishedOnly ? '<p class="empty">公開がまだの案件はありません。</p>'
      : all
      ? '<p class="empty">完了した案件はまだありません。進行中の一覧で「完了」を押すとここに移ります。</p>'
      : `<p class="empty">${monthLabel(state.doneMonth)}に完了した案件はありません。</p>`;
    return;
  }
  // 完了した月 → クライアント の順にまとめる
  const months = new Map();
  for (const p of done) {
    const m = doneMonthOf(p);
    if (!months.has(m)) months.set(m, new Map());
    const clients = months.get(m);
    if (!clients.has(p.client)) clients.set(p.client, []);
    clients.get(p.client).push(p);
  }
  let html = '';
  for (const [m, clients] of months) {
    const all = [...clients.values()].flat();
    html += `<section class="done-month">
      <h3>${monthLabel(m)}に完了 <span class="muted">${all.length}件 ・ ${yen(all.reduce((s, p) => s + amountOf(p), 0))}</span></h3>`;
    for (const [client, list] of [...clients].sort((a, b) => compareClients(a[0], b[0]))) {
      html += `<div class="done-client" style="${clientStyle(client)}">
        <h4><span class="client-chip">${esc(client)}</span><span class="muted">${list.length}件</span></h4>
        ${list.map((p) => projectRow(p, { mode: 'done' })).join('')}
      </div>`;
    }
    html += '</section>';
  }
  $('done-list').innerHTML = html;
}

// ---------- 請求書・振込の状態 ----------

// 請求書 1 枚ずつの並び（中身の決まりは billing.js）
const billsFor = (month, client) => billsOf(state.projects, state.invoices.values(), month, client);

function invoiceOf(key) {
  return state.invoices.get(key) ?? blankInvoice(key);
}

// 請求の記録を書き換える（発行・入金が付いた時に、入れた動画も残す）
async function patchInvoice(key, patch) {
  const { month, client } = parseBillKey(key);
  const open = openProjects(state.projects, state.invoices.values(), month, client);
  const r = stampFields(invoiceOf(key), withInvoicePatch(invoiceOf(key), patch, open, state.settings), nowIso());
  state.invoices.set(r.key, r);
  await saveInvoice(r);
  renderAll();
  scheduleSync();
  return r;
}

// 押すたびに 済 ⇔ 未 を切り替える（済にした日を記録）
async function toggleInvoice(key, field) {
  const cur = invoiceOf(key);
  const { month, client } = parseBillKey(key);
  const open = isActiveInvoice(cur) ? [] : openProjects(state.projects, state.invoices.values(), month, client);
  const r = await patchInvoice(key, { [field]: cur[field] ? null : todayStr() });
  // 未完了の動画は入れずに残すので、そのことを伝える
  const rest = open.length - (r.projectIds?.length ?? 0);
  if (open.length && rest > 0) showToast(`${r.projectIds.length}本を「${field === 'paidAt' ? '入金済' : '発行済'}」にしました。まだ終わっていない ${rest}本は未請求のままです`, null);
}

// 案件別の請求書の入金（案件の paidAt に残す）
async function toggleProjectPaid(id) {
  const p = byId(id);
  if (p) await upsert({ ...p, paidAt: p.paidAt ? null : todayStr() });
}

// 請求書 1 枚分のボタン（作成・見る／発行／入金）
function billButtons(b) {
  const single = b.type === 'project';
  const snap = single ? projectSnapshot(b.projects[0]) : monthSnapshot(b.key);
  const btn = (field, onLabel, offLabel) => {
    const on = !!b[field];
    const target = single ? `data-project-paid="${esc(b.projectId)}"` : `data-inv="${field}" data-key="${esc(b.key)}"`;
    return `<button class="status-btn ${field} ${on ? 'on' : ''}" ${target}
      title="${on ? 'クリックで未に戻す' : 'クリックで済にする'}">${on ? `${onLabel} <small>${shortDate(b[field])}</small>` : offLabel}</button>`;
  };
  // 案件別の請求書は発行した時に済になる（ここでは押せない）
  const issued = single && b.invoicedAt
    ? `<button class="status-btn invoicedAt on" disabled title="案件別に請求書を発行済み">発行済（案件別） <small>${shortDate(b.invoicedAt)}</small></button>`
    : single ? '' : btn('invoicedAt', '発行済', '請求書 未発行');
  const make = `<button class="status-btn make-invoice" ${single ? `data-project-invoice="${esc(b.projectId)}"` : `data-make-invoice="${esc(b.key)}"`}
      title="${snap ? '発行した請求書を見る' : 'この月のこのクライアントの案件をまとめた請求書を作る（月末請求用）'}">${snap ? '請求書を見る' : '請求書を作成'}</button>`;
  return `<div class="status-pair">${make}${issued}${btn('paidAt', '入金済', '振込 未確認')}</div>`;
}

// 請求書 1 枚の額（消費税・源泉徴収税額・インボイス調整費も入れた、振り込まれる額）
const billTotal = (b) => billAmountOf(b, b.projects.reduce((s, p) => s + amountOf(p), 0), state.settings);
// 消費税を足した・源泉徴収などを引いた時だけ、元の額を小さく添える
const untaxedNote = (billed, total) => (billed === total ? '' : `<small class="untaxed">${billed > total ? '税抜' : '明細の計'} ${yen(total)}</small>`);
const billStateOf = (b) => (b.paidAt ? 'paid' : b.invoicedAt ? 'wait' : 'none');
const BILL_STATE_LABEL = { none: '未請求', wait: '入金待ち', paid: '入金済' };
const billTag = (b) => `<span class="bill-state ${billStateOf(b)}">${BILL_STATE_LABEL[billStateOf(b)]}</span>`;
const billOfProject = (p) => billsFor(p.billingMonth, p.client).find((b) => b.projects.some((x) => x.id === p.id));

// クライアント 1 行分：請求書が 1 枚ならボタンだけ、2 枚以上なら 1 枚ずつ本数と金額を付けて並べる
function statusButtons(month, client) {
  const bills = billsFor(month, client);
  if (bills.length === 1) return billButtons(bills[0]);
  return `<div class="bill-slips">${bills.map((b) => `
    <div class="bill-slip"><div class="bill-slip-head">${billTag(b)}<span>${b.projects.length}件</span><b>${yen(billTotal(b))}</b></div>${billButtons(b)}</div>`).join('')}</div>`;
}

// 今月までで入金が済んでいない請求書（1 枚ずつ）
function openBills() {
  const cur = monthOf(todayStr());
  const months = [...new Set(state.projects.map((p) => p.billingMonth))].filter((m) => m <= cur).sort();
  return months.flatMap((m) => billingRows(m).flatMap((r) => billsFor(m, r.client).filter((b) => !b.paidAt).map((bill) => ({
    bill, month: m, client: r.client, total: billTotal(bill), count: bill.projects.length,
    pending: bill.projects.filter((p) => p.status !== 'done').length, invoiced: !!bill.invoicedAt,
  }))));
}

// ---------- 請求 ----------

function billingRows(ym) {
  const rows = new Map();
  for (const p of state.projects) {
    if (p.billingMonth !== ym) continue;
    if (!rows.has(p.client)) {
      rows.set(p.client, {
        client: p.client,
        short: { count: 0, amount: 0 },
        long: { count: 0, amount: 0 },
        total: 0,
        fee: 0,
        pending: 0,
        items: [],
      });
    }
    const r = rows.get(p.client);
    r[p.kind].count += p.count;
    r[p.kind].amount += amountOf(p);
    r.total += amountOf(p);
    r.fee += feeOf(p);
    if (p.status !== 'done') r.pending += 1;
    r.items.push(p);
  }
  return [...rows.values()].sort(hasClientOrder() ? (a, b) => compareClients(a.client, b.client) : (a, b) => b.total - a.total);
}

// 請求月の案件を担当編集者ごとにまとめる（委託費の多い順、自分で編集した分は最後）
function editorRows(ym) {
  const rows = new Map();
  for (const p of state.projects) {
    if (p.billingMonth !== ym) continue;
    const name = p.editor ?? '';
    if (!rows.has(name)) rows.set(name, { editor: name, count: 0, projects: 0, sales: 0, fee: 0, out: 0, noFee: 0, clients: new Set() });
    const r = rows.get(name);
    r.count += p.count;
    r.projects += 1;
    r.sales += amountOf(p);
    r.fee += feeOf(p);
    r.out += outsourceAmountOf(p);
    if (name && p.feeUnit == null) r.noFee += 1;
    r.clients.add(p.client);
  }
  return [...rows.values()].sort((a, b) => (a.editor === '') - (b.editor === '') || b.fee - a.fee || a.editor.localeCompare(b.editor, 'ja'));
}

// 請求月の外注を外注先ごとにまとめる（金額の多い順、外注先なしは最後）
function outsourceRows(ym) {
  const rows = new Map();
  for (const p of state.projects) {
    if (p.billingMonth !== ym) continue;
    for (const x of outsourcesOf(p)) {
      const to = x.to ?? '';
      if (!rows.has(to)) rows.set(to, { to, count: 0, amount: 0, works: new Map() });
      const r = rows.get(to);
      r.count += 1;
      r.amount += Number(x.amount) || 0;
      if (x.work) r.works.set(x.work, (r.works.get(x.work) ?? 0) + 1);
    }
  }
  return [...rows.values()].sort((a, b) => (a.to === '') - (b.to === '') || b.amount - a.amount || a.to.localeCompare(b.to, 'ja'));
}
const worksLabel = (r) => [...r.works].map(([w, n]) => (n > 1 ? `${w}×${n}` : w)).join('・');

function outsourceTableHtml(ym) {
  const rows = outsourceRows(ym);
  if (!rows.length) return '';
  const total = rows.reduce((s, r) => s + r.amount, 0);
  return `
    <h3 class="section-title">外注先別（一部の業務の外注）</h3>
    <div class="card table-card">
      <table class="bill-table outsource-table">
        <thead><tr><th>外注先</th><th>業務</th><th>件数</th><th>外注費</th></tr></thead>
        <tbody>
          ${rows.map((r) => `
            <tr>
              <td class="name-col"><span class="editor-name ${r.to ? '' : 'self'}">${r.to ? esc(r.to) : '（外注先なし）'}</span></td>
              <td data-label="業務">${esc(worksLabel(r))}</td>
              <td class="num" data-label="件数">${r.count}件</td>
              <td class="num total" data-label="外注費">${yen(r.amount)}</td>
            </tr>`).join('')}
        </tbody>
        <tfoot><tr>
          <td class="name-col">合計</td><td></td>
          <td class="num" data-label="件数">${rows.reduce((s, r) => s + r.count, 0)}件</td>
          <td class="num total" data-label="外注費">${yen(total)}</td>
        </tr></tfoot>
      </table>
    </div>`;
}

const profitCell = (n) => `<span class="${n < 0 ? 'minus' : ''}">${yen(n)}</span>`;
const rateOf = (profit, sales) => (sales ? `${Math.round((profit / sales) * 100)}%` : '—');

function editorTableHtml(ym) {
  const rows = editorRows(ym);
  if (!rows.some((r) => r.editor || r.out)) {
    return `<h3 class="section-title">編集者別（委託費・純利益）</h3>
      <p class="empty">${monthLabel(ym)}の案件に担当編集者・外注が入っていません。案件の「編集」で担当編集者と委託単価、一部の業務の外注を入れると、ここに編集者ごとの委託費と純利益が出ます。</p>`;
  }
  const sum = rows.reduce((s, r) => ({ count: s.count + r.count, sales: s.sales + r.sales, fee: s.fee + r.fee }), { count: 0, sales: 0, fee: 0 });
  return `
    <h3 class="section-title">編集者別（委託費・純利益）</h3>
    <div class="card table-card">
      <table class="bill-table editor-table">
        <thead><tr><th>編集者</th><th>本数</th><th>売上</th><th>委託費</th><th>純利益</th><th>利益率</th></tr></thead>
        <tbody>
          ${rows.map((r) => `
            <tr>
              <td class="name-col">
                <span class="editor-name ${r.editor ? '' : 'self'}">${esc(editorLabel(r.editor))}</span>
                <span class="muted small-note">${[...r.clients].map(esc).join('・')}</span>
                ${r.noFee ? `<span class="pending" title="委託単価が入っていない案件は委託費 0 円で計算しています">委託単価なし ${r.noFee}件</span>` : ''}
              </td>
              <td class="num" data-label="本数"><span class="cnt">${r.projects}件</span>${r.count}本</td>
              <td class="num" data-label="売上">${yen(r.sales)}</td>
              <td class="num" data-label="委託費">${r.fee ? yen(r.fee) : '<span class="muted">—</span>'}${r.out ? `<small class="muted out-note">うち外注 ${yen(r.out)}</small>` : ''}</td>
              <td class="num total" data-label="純利益">${profitCell(r.sales - r.fee)}</td>
              <td class="num" data-label="利益率">${rateOf(r.sales - r.fee, r.sales)}</td>
            </tr>`).join('')}
        </tbody>
        <tfoot><tr>
          <td class="name-col">合計</td>
          <td class="num" data-label="本数">${sum.count}本</td>
          <td class="num" data-label="売上">${yen(sum.sales)}</td>
          <td class="num" data-label="委託費">${yen(sum.fee)}</td>
          <td class="num total" data-label="純利益">${profitCell(sum.sales - sum.fee)}</td>
          <td class="num" data-label="利益率">${rateOf(sum.sales - sum.fee, sum.sales)}</td>
        </tr></tfoot>
      </table>
    </div>`;
}

// ディレクタータブ：その月の売上・委託費・純利益、編集者別・クライアント別、進行中の担当状況
function renderDirector() {
  const ym = state.dirMonth;
  $('dir-label').textContent = monthLabel(ym);
  renderEditorList();
  const rows = billingRows(ym);
  const sales = rows.reduce((s, r) => s + r.total, 0);
  const fee = rows.reduce((s, r) => s + r.fee, 0);
  const out = outsourceRows(ym).reduce((s, r) => s + r.amount, 0);
  const tiles = `
    <div class="stat-tiles">
      <div class="card stat-tile"><span>売上</span><b>${yen(sales)}</b></div>
      <div class="card stat-tile"><span>委託費</span><b>${yen(fee)}</b>${out ? `<small class="muted">うち外注 ${yen(out)}</small>` : ''}</div>
      <div class="card stat-tile profit"><span>純利益</span><b>${profitCell(sales - fee)}</b></div>
      <div class="card stat-tile"><span>利益率</span><b>${rateOf(sales - fee, sales)}</b></div>
    </div>`;
  const clientTable = rows.length ? `
    <h3 class="section-title">クライアント別（委託費・純利益）</h3>
    <div class="card table-card">
      <table class="bill-table">
        <thead><tr><th>クライアント</th><th>請求額</th><th>委託費</th><th>純利益</th><th>利益率</th></tr></thead>
        <tbody>
          ${rows.map((r) => `
            <tr style="${clientStyle(r.client)}">
              <td class="name-col"><span class="client-chip">${esc(r.client)}</span></td>
              <td class="num" data-label="請求額">${yen(r.total)}</td>
              <td class="num" data-label="委託費">${r.fee ? yen(r.fee) : '<span class="muted">—</span>'}</td>
              <td class="num total profit" data-label="純利益">${profitCell(r.total - r.fee)}</td>
              <td class="num" data-label="利益率">${rateOf(r.total - r.fee, r.total)}</td>
            </tr>`).join('')}
        </tbody>
      </table>
    </div>` : '';
  $('director').innerHTML = (rows.length ? tiles + editorTableHtml(ym) + outsourceTableHtml(ym) + clientTable
    : `<p class="empty">${monthLabel(ym)}が請求月の案件はありません。</p>`) + assignmentHtml();
}

// 進行中の案件を担当編集者ごとに（自分で編集する分は最後）
function assignmentHtml() {
  const active = state.projects.filter((p) => p.status === 'active').sort(byDueThenNo);
  const groups = new Map();
  for (const p of active) {
    const k = p.editor ?? '';
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k).push(p);
  }
  const names = [...groups.keys()].sort((a, b) => (a === '') - (b === '') || a.localeCompare(b, 'ja'));
  const head = `<h3 class="section-title">進行中の担当状況 <span class="muted">${active.length}件</span></h3>`;
  if (!active.length) return head + '<p class="empty">進行中の案件はありません。</p>';
  return head + `<div class="assign-grid">${names.map((n) => {
    const list = groups.get(n);
    return `
      <section class="card assign-card">
        <header><span class="editor-name ${n ? '' : 'self'}">${esc(editorLabel(n))}</span><span class="muted">${list.length}件</span></header>
        <ul>${list.map((p) => {
          return `<li><button class="assign-item" data-edit="${p.id}" style="${clientStyle(p.client)}">
            ${dueHtml(p)}
            <span class="assign-main"><span class="client-chip">${esc(p.client)}</span> ${esc(p.title) || '<span class="muted">（案件名なし）</span>'}${stageTag(p)}${progressTag(p)}</span>
            ${feeOf(p) ? `<span class="num muted">委託 ${yen(feeOf(p))}</span>` : ''}
          </button></li>`;
        }).join('')}</ul>
      </section>`;
  }).join('')}</div>`;
}

async function copyDirector() {
  const ym = state.dirMonth;
  const lines = [['クライアント', '請求額', '委託費', '純利益'].join('\t')];
  for (const r of billingRows(ym)) lines.push([r.client, r.total, r.fee, r.total - r.fee].join('\t'));
  lines.push('', ['編集者', '本数', '売上', '委託費', '純利益'].join('\t'));
  for (const r of editorRows(ym)) lines.push([editorLabel(r.editor), r.count, r.sales, r.fee, r.sales - r.fee].join('\t'));
  const outs = outsourceRows(ym);
  if (outs.length) {
    lines.push('', ['外注先', '業務', '件数', '外注費'].join('\t'));
    for (const r of outs) lines.push([r.to || '（外注先なし）', worksLabel(r), r.count, r.amount].join('\t'));
  }
  try {
    await navigator.clipboard.writeText(lines.join('\n'));
    showToast(`${monthLabel(ym)}の委託費・純利益の表をコピーしました（Excelに貼り付けできます）`, null);
  } catch {
    showToast('コピーできませんでした', null);
  }
}

function cell(x) {
  return x.count ? `<span class="cnt">${x.count}本</span>${yen(x.amount)}` : '<span class="muted">—</span>';
}

function renderBilling() {
  $('bill-label').textContent = monthLabel(state.billMonth);
  const rows = billingRows(state.billMonth)
    .map((r) => ({ ...r, billed: billsFor(state.billMonth, r.client).reduce((s, b) => s + billTotal(b), 0) }));
  if (!rows.length) {
    $('billing').innerHTML = `<p class="empty">${monthLabel(state.billMonth)}が請求月の案件はありません。</p>` + openBillsHtml() + issuedListHtml();
    return;
  }
  const sum = rows.reduce((s, r) => ({
    short: { count: s.short.count + r.short.count, amount: s.short.amount + r.short.amount },
    long: { count: s.long.count + r.long.count, amount: s.long.amount + r.long.amount },
    total: s.total + r.total,
    billed: s.billed + r.billed,
  }), { short: { count: 0, amount: 0 }, long: { count: 0, amount: 0 }, total: 0, billed: 0 });

  // 委託費・純利益はディレクタータブに出す
  $('billing').innerHTML = `
    <div class="card table-card">
      <table class="bill-table">
        <thead><tr><th>クライアント</th><th>ショート</th><th>ロング</th><th>請求額</th><th class="status-col">請求書・振込</th></tr></thead>
        <tbody>
          ${rows.map((r) => `
            <tr style="${clientStyle(r.client)}">
              <td class="name-col"><span class="client-chip">${esc(r.client)}</span>${r.pending ? `<span class="pending">未完了 ${r.pending}件</span>` : ''}</td>
              <td class="num" data-label="ショート">${cell(r.short)}</td>
              <td class="num" data-label="ロング">${cell(r.long)}</td>
              <td class="num total" data-label="請求額">${yen(r.billed)}${untaxedNote(r.billed, r.total)}</td>
              <td class="status-col">${statusButtons(state.billMonth, r.client)}</td>
            </tr>`).join('')}
        </tbody>
        <tfoot><tr>
          <td class="name-col">合計</td>
          <td class="num" data-label="ショート">${cell(sum.short)}</td>
          <td class="num" data-label="ロング">${cell(sum.long)}</td>
          <td class="num total" data-label="請求額">${yen(sum.billed)}${untaxedNote(sum.billed, sum.total)}</td>
          <td class="status-col muted">${paidSummary(state.billMonth, rows)}</td>
        </tr></tfoot>
      </table>
    </div>
    <h3 class="section-title">内訳</h3>
    ${rows.map((r) => `
      <details class="card bill-detail" style="${clientStyle(r.client)}">
        <summary><span class="client-chip">${esc(r.client)}</span><span>${r.items.length}件</span><b>${yen(r.billed)}</b></summary>
        <ul>
          ${r.items.sort(byDueThenNo).map((p) => `
            <li>
              <span class="kind-tag ${p.kind}">${KIND_LABEL[p.kind]}</span>
              <span class="grow">${esc(p.title) || '<span class="muted">（案件名なし）</span>'}</span>
              ${billTag(billOfProject(p))}
              ${editorTag(p)}
              <span class="muted">${p.status === 'done' ? '完了' : `納期 ${shortDate(p.dueDate)}`}</span>
              <span class="num">${priceFormula(p)}${extrasOf(p).length ? ` ＋ 追加 ${yen(extrasAmountOf(p))}` : ''} = <b>${yen(amountOf(p))}</b></span>
            </li>`).join('')}
        </ul>
      </details>`).join('')}
    ${openBillsHtml()}
    ${issuedListHtml()}`;
}

function paidSummary(month, rows) {
  const paid = rows.flatMap((r) => billsFor(month, r.client)).filter((b) => b.paidAt).reduce((s, b) => s + billTotal(b), 0);
  return `入金済 ${yen(paid)} / ${yen(rows.reduce((s, r) => s + r.billed, 0))}`;
}

function openBillsHtml() {
  const list = openBills();
  if (!list.length) return '<h3 class="section-title">入金待ち・未請求（今月まで）</h3><p class="empty">入金待ちの請求はありません。</p>';
  const total = list.reduce((s, b) => s + b.total, 0);
  return `
    <h3 class="section-title">入金待ち・未請求（今月まで） <span class="muted">${list.length}件 ・ ${yen(total)}</span></h3>
    <div class="card table-card">
      <table class="bill-table open-bills">
        <tbody>
          ${list.map((b) => `
            <tr style="${clientStyle(b.client)}">
              <td><button class="link" data-bill-month="${b.month}">${monthLabel(b.month)}</button></td>
              <td><span class="client-chip">${esc(b.client)}</span>${b.pending ? `<span class="pending">未完了 ${b.pending}件</span>` : ''}</td>
              <td><span class="bill-state ${b.invoiced ? 'wait' : 'none'}">${b.invoiced ? '入金待ち' : '未請求'}</span></td>
              <td class="num total">${yen(b.total)}</td>
              <td class="status-col">${billButtons(b.bill)}</td>
            </tr>`).join('')}
        </tbody>
      </table>
    </div>`;
}

async function copyBilling() {
  const rows = billingRows(state.billMonth);
  // 委託費・純利益はディレクタータブの「表をコピー」で
  const lines = [['クライアント', 'ショート本数', 'ショート金額', 'ロング本数', 'ロング金額', '請求額', '請求書発行日', '入金確認日'].join('\t')];
  for (const r of rows) {
    // 請求書が 2 枚以上ある時は、1 枚ずつ 1 行にする
    for (const b of billsFor(state.billMonth, r.client)) {
      const part = (kind) => b.projects.filter((p) => p.kind === kind);
      const sums = ['short', 'long'].flatMap((k) => [part(k).reduce((s, p) => s + p.count, 0), part(k).reduce((s, p) => s + amountOf(p), 0)]);
      lines.push([r.client, ...sums, billTotal(b), b.invoicedAt ?? '', b.paidAt ?? ''].join('\t'));
    }
  }
  try {
    await navigator.clipboard.writeText(lines.join('\n'));
    showToast(`${monthLabel(state.billMonth)}の請求表をコピーしました（Excelに貼り付けできます）`, null);
  } catch {
    showToast('コピーできませんでした', null);
  }
}

// ---------- カレンダー ----------

// 線・棒にマウスを乗せた時の説明（時間線と月のカレンダーで共通）
const calTip = (p) => `${p.client} / ${p.title || '（案件名なし）'}\n${KIND_LABEL[p.kind]} ${yen(amountOf(p))}\n${shortDate(p.startDate)} 〜 ${shortDate(p.dueDate)}`
  + (isDirector() && p.editor ? `\n担当 ${p.editor}` : '');

// 「時間線」（timeline.js）と「月」を切り替える
function renderCalendar() {
  const line = isTimeline();
  $('view-calendar').classList.toggle('timeline-mode', line);
  for (const b of $('cal-mode').querySelectorAll('button')) {
    b.classList.toggle('active', (b.dataset.calMode === 'timeline') === line);
    b.setAttribute('aria-pressed', (b.dataset.calMode === 'timeline') === line);
  }
  $('cal-show-done').checked = state.showDoneOnCal;
  $('cal-today').textContent = line ? '今日' : '今月';
  for (const b of document.querySelectorAll('[data-cal-shift]')) b.setAttribute('aria-label', `${b.dataset.calShift < 0 ? '前' : '次'}の${line ? '期間' : '月'}`);
  if (line) renderTimeline(); else renderMonthCalendar();
}

function renderMonthCalendar() {
  $('cal-label').textContent = monthLabel(state.calMonth);

  const first = parseDate(`${state.calMonth}-01`);
  const gridStart = addDays(fmtDate(first), -first.getDay()); // 日曜はじまり
  const last = parseDate(`${shiftMonth(state.calMonth, 1)}-01`);
  last.setDate(0);
  const weeks = Math.ceil((first.getDay() + last.getDate()) / 7);
  const today = todayStr();

  const items = state.projects
    .filter((p) => state.showDoneOnCal || p.status === 'active')
    .sort((a, b) => byDueThenNo(a, b) || a.startDate.localeCompare(b.startDate));

  let html = '<div class="cal-weekdays">' + ['日', '月', '火', '水', '木', '金', '土'].map((d) => `<div>${d}</div>`).join('') + '</div>';

  for (let w = 0; w < weeks; w++) {
    const ws = addDays(gridStart, w * 7);
    const we = addDays(ws, 6);
    const segs = items.filter((p) => p.startDate <= we && p.dueDate >= ws);

    // 納期が近い順に上から段を割り当てる。日が重なる案件より必ず下に置く
    // （空いた上の段に詰めると、納期の遅い案件が近い案件の上に来てしまうため）
    const lanes = [];
    const placed = segs.map((p) => {
      const s = p.startDate < ws ? ws : p.startDate;
      const e = p.dueDate > we ? we : p.dueDate;
      const lane = lanes.findLastIndex((end) => end >= s) + 1;
      lanes[lane] = e;
      return { p, lane, col: diffDays(ws, s) + 1, span: diffDays(s, e) + 1, contL: p.startDate < ws, contR: p.dueDate > we };
    });

    let cells = '';
    for (let i = 0; i < 7; i++) {
      const day = addDays(ws, i);
      const cls = [
        monthOf(day) !== state.calMonth ? 'other' : '',
        day === today ? 'today' : '',
        i === 0 ? 'sun' : i === 6 ? 'sat' : '',
      ].join(' ');
      cells += `<div class="cal-cell ${cls}" style="grid-column:${i + 1}"><span class="daynum">${parseDate(day).getDate()}</span></div>`;
    }

    const bars = placed.map(({ p, lane, col, span, contL, contR }) => {
      const overdue = p.status === 'active' && p.dueDate < today;
      const cls = ['cal-bar', p.status === 'done' ? 'done' : '', overdue ? 'overdue' : '', contL ? 'cont-l' : '', contR ? 'cont-r' : ''].join(' ');
      return `<button class="${cls}" data-open-detail="${p.id}" title="${esc(calTip(p))}"
        style="grid-row:${lane + 2};grid-column:${col} / span ${span};${clientStyle(p.client)}">
        <span class="kind-mark ${p.kind}">${p.kind === 'short' ? 'S' : 'L'}</span>
        <span class="bar-text">${esc(p.client)}${p.title ? ` ${esc(p.title)}` : ''}</span>
        ${contR ? '' : '<span class="due-flag">納</span>'}
      </button>`;
    }).join('');

    html += `<div class="cal-week" style="grid-template-rows:26px repeat(${lanes.length}, 24px) minmax(10px, 1fr)">${cells}${bars}</div>`;
  }
  $('calendar').innerHTML = html;

  // スマホ幅では棒に文字が入らないので、この月にかかる案件を納期順に並べる
  const monthStart = `${state.calMonth}-01`;
  const monthEnd = fmtDate(last);
  const inMonth = items.filter((p) => p.startDate <= monthEnd && p.dueDate >= monthStart)
    .sort(byDueThenNo);
  $('cal-agenda').innerHTML = inMonth.length
    ? `<h3 class="section-title">${monthLabel(state.calMonth)}の案件（納期順）</h3>` + inMonth.map((p) => {
      const overdue = p.status === 'active' && p.dueDate < today;
      return `<button class="agenda-item ${p.status === 'done' ? 'done' : ''} ${overdue ? 'overdue' : ''}" data-open-detail="${p.id}" style="${clientStyle(p.client)}">
        ${dueHtml(p)}
        <span class="kind-mark ${p.kind}">${p.kind === 'short' ? 'S' : 'L'}</span>
        <span class="agenda-main"><span class="client-chip">${esc(p.client)}</span> ${esc(p.title)}<small>${shortDate(p.startDate)} 着手</small>${p.status === 'active' ? stageTag(p) : ''}${editorTag(p)}</span>
      </button>`;
    }).join('')
    : '';
}

// ---------- クライアントの単価 ----------
// settings.clientPrices = { クライアント: { short, long, editor, feeShort, feeLong } }（数値は空なら null）

function setClientPrice(client, patch) {
  const all = { ...(state.settings?.clientPrices ?? {}) };
  if (patch === null) delete all[client];
  else all[client] = { ...(clientPrice(client) ?? {}), ...patch };
  updateSettings({ clientPrices: all });
}

// クライアントの色（#rrggbb）。null で名前から作る色に戻す
function setClientColor(client, color) {
  const colors = { ...(state.settings?.clientColors ?? {}) };
  if (color == null) delete colors[client];
  else colors[client] = color;
  updateSettings({ clientColors: colors });
}

// クライアントの並びを 1 つ上・下へ（いまの並び全体を保存する）
function moveClient(client, delta) {
  const list = priceClientNames();
  const i = list.indexOf(client);
  const j = i + delta;
  if (i < 0 || j < 0 || j >= list.length) return;
  [list[i], list[j]] = [list[j], list[i]];
  updateSettings({ clientOrder: list });
}

// 色相 → 色の欄（#rrggbb）
function hueToHex(h) {
  const f = (n) => {
    const k = (n + h / 30) % 12;
    const c = 0.55 - 0.6 * Math.min(0.55, 1 - 0.55) * Math.max(-1, Math.min(k - 3, 9 - k, 1));
    return Math.round(c * 255).toString(16).padStart(2, '0');
  };
  return `#${f(0)}${f(8)}${f(4)}`;
}

// 一覧に出すクライアント：単価を決めてあるもの＋案件のあるもの（名前順）
function priceClientNames() {
  return [...new Set([...Object.keys(state.settings?.clientPrices ?? {}), ...clientNames()])].sort(compareClients);
}

// 単価タブ：そのクライアントの動画を「何月分」として請求するか
function billingRuleHtml(name) {
  const rule = billingRuleOf(state.settings, name);
  return `
    <div class="pr-cell pr-link pr-billing"><label><span class="pr-label">請求の決め方（何月分にするか）</span>
        <select data-billing-by>${Object.entries(BILLING_BY).map(([k, v]) => `<option value="${k}" ${k === rule.by ? 'selected' : ''}>${v}</option>`).join('')}</select></label>
      <label class="pr-check"><input type="checkbox" data-billing-title ${rule.titleMonth ? 'checked' : ''}><span>案件名に「○月」があれば、その月分にする</span></label>
    </div>`;
}

// 請求の決め方を変えて、まだ請求していない案件の請求月をそろえる（手で決めた月・請求書に入れた物はそのまま）。元に戻せる
async function setBillingRule(client, rule) {
  const before = state.settings?.billingRules?.[client] ?? null;
  const putRule = (r) => {
    const all = { ...(state.settings?.billingRules ?? {}) };
    if (r) all[client] = r; else delete all[client];
    updateSettings({ billingRules: all });
  };
  putRule(rule);
  const changed = rebillClient(state.projects, state.invoices.values(), state.settings, client);
  const olds = changed.map((p) => byId(p.id));
  await putProjects(changed);
  showToast(`「${client}」の請求の決め方を「${billingRuleText(rule)}」にしました${changed.length ? `。未請求の ${changed.length}件の請求月を直しました` : ''}`, async () => {
    putRule(before);
    await putProjects(olds.map((o) => ({ ...byId(o.id), billingMonth: o.billingMonth, billingManual: o.billingManual ?? null })));
  });
}

// 案件をまとめて書く（請求月だけを変える時に使う）
async function putProjects(list) {
  const now = nowIso();
  for (const p of list) {
    const np = { ...stampFields(byId(p.id), p, now), changedBy: 'アプリ' };
    state.projects = state.projects.map((x) => (x.id === np.id ? np : x));
    await saveProject(np);
  }
  renderAll();
  scheduleSync();
}

// 単価タブ：1 クライアント 1 枠。上の段が単価（ショート・ロング 1本・ロング 1分）、下の段が担当編集者と委託単価
// 左に色と並び（↑↓）
function renderPriceList() {
  const names = priceClientNames();
  const yenInput = (cp, key, label, ph) => `
    <label class="pr-cell"><span class="pr-label">${label}</span>
      <span class="yen-input"><input type="number" min="0" step="100" inputmode="numeric" data-price-key="${key}" value="${cp[key] ?? ''}" placeholder="${ph ?? ''}"></span>
    </label>`;
  const lastOf = (name, kind, unit) => state.projects
    .filter((p) => p.client === name && p.kind === kind && unitOfProject(p) === unit)
    .sort((x, y) => (y.createdAt ?? '').localeCompare(x.createdAt ?? ''))[0]?.unitPrice;
  const ph = (v) => (v != null ? `前回 ${v}` : '未設定');
  $('price-list').innerHTML = names.length ? names.map((name, i) => {
    const cp = clientPrice(name) ?? {};
    const count = state.projects.filter((p) => p.client === name).length;
    const hasAny = ['short', 'long', 'longMin', 'editor', 'feeShort', 'feeLong', 'feeLongMin'].some((k) => cp[k] != null && cp[k] !== '');
    const customColor = state.settings?.clientColors?.[name] != null;
    const color = clientColorOf(name);
    return `
      <div class="price-row" data-price-client="${esc(name)}" style="${clientStyle(name)}">
        <div class="pr-name">
          <span class="pr-title">${clientIconHtml(name) || `<span class="client-icon noimg" title="YouTube・X・Twitch のリンクを入れるとアイコンが出ます">${esc([...name][0] ?? '')}</span>`}<span class="client-chip">${esc(name)}</span></span>
          <small class="muted">${count ? `案件 ${count}件` : '案件なし'}</small>
          <div class="pr-tools">
            <label class="color-pick" title="色を変える"><input type="color" data-client-color value="${isHexColor(color) ? color : hueToHex(color)}" aria-label="${esc(name)}の色"></label>
            ${customColor ? '<button type="button" class="ghost tiny" data-color-reset title="元の色に戻す">元の色</button>' : ''}
            <button type="button" class="ghost tiny" data-move="-1" ${i === 0 ? 'disabled' : ''} aria-label="上へ" title="上へ">↑</button>
            <button type="button" class="ghost tiny" data-move="1" ${i === names.length - 1 ? 'disabled' : ''} aria-label="下へ" title="下へ">↓</button>
          </div>
        </div>
        <div class="pr-fields">
          ${yenInput(cp, 'short', 'ショート（円/本）', ph(lastOf(name, 'short', 'video')))}
          ${yenInput(cp, 'long', 'ロング（円/本）', ph(lastOf(name, 'long', 'video')))}
          ${yenInput(cp, 'longMin', 'ロング（円/分）', ph(lastOf(name, 'long', 'minute')))}
          <label class="pr-cell"><span class="pr-label">担当編集者</span>
            <input data-price-key="editor" list="editor-options" value="${esc(cp.editor ?? '')}" placeholder="決めない">
          </label>
          ${yenInput(cp, 'feeShort', '委託 ショート（円/本）')}
          ${yenInput(cp, 'feeLong', '委託 ロング（円/本）')}
          ${yenInput(cp, 'feeLongMin', '委託 ロング（円/分）')}
          <div class="pr-links">${Object.keys(SOCIAL).map((key) => `<label class="pr-cell pr-link"><span class="pr-label">${SOCIAL[key]} のリンク</span>
            <input type="url" inputmode="url" data-link-key="${key}" value="${esc(clientLinks(name)[key] ?? '')}" placeholder="${SOCIAL_PLACEHOLDER[key]}">
          </label>`).join('')}
          <button type="button" class="small" data-client-setup="${esc(name)}">名前で探す・アイコンを選ぶ</button></div>
          ${billingRuleHtml(name)}
        </div>
        <button type="button" class="btn-remove pr-clear" data-price-clear ${hasAny ? '' : 'disabled'}
          title="このクライアントの単価の設定を消す（案件は消えません）" aria-label="${esc(name)}の単価の設定を消す">消す</button>
      </div>`;
  }).join('') : '<p class="empty">まだクライアントがありません。下の欄から追加してください。</p>';
}

// 同期などで後から描き直す時：色や単価を選んでいる・入れている途中なら、終わるまで待つ（途中で描くと欄が作り直されて、選んだ物が消える）
let priceListWaiting = false;
function refreshPriceList() {
  const el = document.activeElement;
  priceListWaiting = $('price-list').contains(el) && el.matches('input, select');
  if (!priceListWaiting) renderPriceList();
}

// 単価タブ：クライアントの単価と追加料金の項目
function renderPricesTab() {
  refreshPriceList();
  renderExtraItems();
}

// ---------- 全面のページ（設定） ----------

const pageOpen = (id) => $(id).classList.contains('open');

function openPage(id) {
  if (pageOpen(id)) return;
  $(id).classList.add('open');
  $(id).scrollTop = 0;
  document.body.classList.add('page-open');
}

function closePage(id) {
  $(id).classList.remove('open');
  if (!document.querySelector('.page-view.open')) document.body.classList.remove('page-open');
}

// 単価タブで、そのクライアントの行に入れられる状態にする（まだ無ければ一覧に足す）
function focusPriceRow(name) {
  if (!priceClientNames().includes(name)) setClientPrice(name, {});
  renderPriceList();
  const row = [...$('price-list').querySelectorAll('[data-price-client]')].find((c) => c.dataset.priceClient === name);
  if (row) {
    row.scrollIntoView({ block: 'center' });
    row.classList.add('flash');
    row.querySelector('input')?.focus();
  }
}

function bindPrices() {
  // 入れたらその場で保存（保存したことは下のお知らせで出す）
  $('price-list').addEventListener('change', (e) => {
    const input = e.target.closest('[data-price-key]');
    if (!input) return;
    const client = input.closest('[data-price-client]').dataset.priceClient;
    const key = input.dataset.priceKey;
    const raw = input.value.trim();
    const value = key === 'editor' ? raw : (raw === '' || !(Number(raw) >= 0) ? null : Number(raw));
    setClientPrice(client, { [key]: value });
    if (key !== 'editor' && raw !== '' && value === null) input.value = '';
    input.closest('[data-price-client]').querySelector('[data-price-clear]').disabled = false;
    showToast(`「${client}」の単価を保存しました`, null);
  });
  // 請求の決め方
  $('price-list').addEventListener('change', (e) => {
    const box = e.target.closest('.pr-billing');
    if (!box) return;
    setBillingRule(box.closest('[data-price-client]').dataset.priceClient, {
      by: box.querySelector('[data-billing-by]').value, titleMonth: box.querySelector('[data-billing-title]').checked,
    });
  });
  // YouTube・X・Twitch のリンク：入れたら保存して、アイコンを取り直す
  $('price-list').addEventListener('change', async (e) => {
    const input = e.target.closest('[data-link-key]');
    if (!input) return;
    const name = input.closest('[data-price-client]').dataset.priceClient;
    if (await saveClientLink(name, input.dataset.linkKey, input.value.trim())) renderPriceList();
  });

  // 待たせた描き直しは、欄を離れてから（すぐ描くと、次に押したボタンが消えて効かない）
  $('price-list').addEventListener('focusout', () => setTimeout(() => {
    if (priceListWaiting && state.tab === 'prices') refreshPriceList();
  }, 300));

  // 色：選んでいる間はその行の色だけ変え、決めたら保存して全体に反映
  $('price-list').addEventListener('click', (e) => e.target.closest('[data-client-color]')?.focus()); // 押しても焦点が入らないブラウザのため
  $('price-list').addEventListener('input', (e) => {
    const c = e.target.closest('[data-client-color]');
    if (c) c.closest('[data-price-client]').style.cssText = colorStyle(c.value);
  });
  $('price-list').addEventListener('change', (e) => {
    const c = e.target.closest('[data-client-color]');
    if (!c) return;
    const client = c.closest('[data-price-client]').dataset.priceClient;
    setClientColor(client, c.value);
    renderPriceList();
    showToast(`「${client}」の色を変えました`, null);
  });
  $('price-list').addEventListener('click', (e) => {
    const mv = e.target.closest('[data-move]');
    if (mv) {
      const client = mv.closest('[data-price-client]').dataset.priceClient;
      moveClient(client, Number(mv.dataset.move));
      renderPriceList();
      // 動かした行のボタンにそのまま続けて押せるように
      const row = [...$('price-list').querySelectorAll('[data-price-client]')].find((r) => r.dataset.priceClient === client);
      row?.querySelector(`[data-move="${mv.dataset.move}"]:not(:disabled)`)?.focus();
      return;
    }
    if (e.target.closest('[data-color-reset]')) {
      const client = e.target.closest('[data-price-client]').dataset.priceClient;
      setClientColor(client, null);
      renderPriceList();
      return;
    }
    const b = e.target.closest('[data-price-clear]');
    if (!b) return;
    const client = b.closest('[data-price-client]').dataset.priceClient;
    if (!confirm(`「${client}」の単価の設定を消します（案件はそのまま残ります）`)) return;
    setClientPrice(client, null);
    renderPriceList();
  });
  $('price-add-form').addEventListener('submit', (e) => {
    e.preventDefault();
    const name = $('price-add-name').value.trim();
    if (!name) return;
    $('price-add-name').value = '';
    focusPriceRow(name);
    renderClientOptions();
    showToast(`「${name}」を追加しました。案件の入力画面でボタンから選べます`, null);
  });
}

// ---------- 追加料金の項目（単価タブ。入れたらその場で保存） ----------

function renderExtraItems() {
  const items = extraItems();
  $('extra-items').innerHTML = items.length ? items.map((it, i) => `
    <div class="extra-item" data-extra-item="${i}">
      <input data-item-key="name" value="${esc(it.name)}" aria-label="名前">
      <span class="yen-input"><input data-item-key="price" type="number" min="0" step="100" inputmode="numeric" value="${it.price ?? ''}" aria-label="単価"></span>
      <button type="button" class="btn-remove pr-clear" data-item-remove aria-label="「${esc(it.name)}」を消す" title="消す（案件に入れた追加料金はそのまま残ります）">消す</button>
    </div>`).join('') : '<p class="muted small-empty">まだありません。下の欄から追加してください。</p>';
}

function setExtraItems(items) {
  updateSettings({ extraItems: items });
  renderExtraItems();
  if (document.body.classList.contains('sheet-open')) renderExtras();
}

function bindExtraItems() {
  $('extra-add-form').addEventListener('submit', (e) => {
    e.preventDefault();
    const name = $('extra-add-name').value.trim();
    const raw = $('extra-add-price').value;
    if (!name) { $('extra-add-name').focus(); return; }
    setExtraItems([...extraItems(), { name, price: raw === '' ? 0 : Math.max(0, Number(raw) || 0) }]);
    $('extra-add-name').value = '';
    $('extra-add-price').value = '';
    showToast(`追加料金「${name}」を追加しました`, null);
  });
  $('extra-items').addEventListener('change', (e) => {
    const input = e.target.closest('[data-item-key]');
    if (!input) return;
    const i = Number(input.closest('[data-extra-item]').dataset.extraItem);
    const key = input.dataset.itemKey;
    const value = key === 'name' ? input.value.trim() : Math.max(0, Number(input.value) || 0);
    if (key === 'name' && !value) { renderExtraItems(); return; } // 名前は空にしない
    setExtraItems(extraItems().map((it, j) => (j === i ? { ...it, [key]: value } : it)));
    showToast('追加料金の項目を保存しました', null);
  });
  $('extra-items').addEventListener('click', (e) => {
    const b = e.target.closest('[data-item-remove]');
    if (!b) return;
    const i = Number(b.closest('[data-extra-item]').dataset.extraItem);
    const it = extraItems()[i];
    if (!confirm(`追加料金の項目「${it.name}」を消します（案件に入れた追加料金はそのまま残ります）`)) return;
    setExtraItems(extraItems().filter((_, j) => j !== i));
  });
}

// ---------- 設定画面（ヘッダーの歯車から開く。入れたらその場で保存） ----------

const settingsOpen = () => pageOpen('settings-view');

// 委託先の編集者（ディレクタータブ）。登録すると入力画面の「担当編集者」でボタンから選べる
function renderEditorList() {
  const list = registeredEditors();
  $('editor-list').innerHTML = list.length
    ? list.map((n, i) => `<span class="editor-pill">${esc(n)}<button type="button" data-editor-remove="${i}" aria-label="${esc(n)}を外す" title="外す（案件に入っている担当はそのまま）">外す</button></span>`).join('')
    : '<span class="muted small-empty">まだ登録していません</span>';
}

function bindEditorList() {
  $('editor-add-form').addEventListener('submit', (e) => {
    e.preventDefault();
    const name = $('editor-add-name').value.trim();
    if (!name) { $('editor-add-name').focus(); return; }
    if (!registeredEditors().includes(name)) updateSettings({ editors: [...registeredEditors(), name] });
    $('editor-add-name').value = '';
    renderEditorList();
    renderClientOptions();
    showToast(`委託先に「${name}」を登録しました`, null);
  });
  $('editor-list').addEventListener('click', (e) => {
    const b = e.target.closest('[data-editor-remove]');
    if (!b) return;
    const name = registeredEditors()[Number(b.dataset.editorRemove)];
    if (!confirm(`委託先から「${name}」を外します（案件に入っている担当はそのまま残ります）`)) return;
    updateSettings({ editors: registeredEditors().filter((n) => n !== name) });
    renderEditorList();
  });
}

function openSettings() {
  $('set-version').textContent = `v${APP_VERSION}`;
  renderLink();
  renderAI();
  renderTrash();
  renderRecurList();
  renderWorkKindList();
  renderShareNotify();
  openPage('settings-view');
}

// AI とつなぐ（設定画面の節）。窓口（tools/anken-mcp/server.cjs）を入れて AI に登録する。
// ふだんは AI のチャットに貼る文（AI 自身がコマンドで入れて setup する）。コマンドを使えない AI には貼る 1 行
const aiServerUrl = () => new URL('tools/anken-mcp/server.cjs', location.href).href;
function aiPrompt() {
  const url = aiServerUrl();
  return `案件管理アプリ（${new URL('./', location.href).href}）を、このチャットから操作できるようにしてください。

1. 次の 1 行をそのまま実行する（窓口のファイル 1 つを落として、あなたに登録し、Google のログインを始める。1〜2 分）。最後の claude-code は、あなたが Codex なら codex に変える
   - Windows（PowerShell）: ${aiCommand('win', 'claude-code')}
   - Mac・Linux: ${aiCommand('mac', 'claude-code')}
   - node が無いと言われた時だけ、先に Node.js を入れる（Windows: winget install -e --id OpenJS.NodeJS.LTS、Mac: brew install node）。入れた後、PATH が古ければ node をフルパスで使う
2. ブラウザに Google の画面が開くので、私が「許可」を押します。開かない時は、出た URL を私に見せてください。「まだ許可が押されていません」と出ても、裏で待っているので私が押せば済みます
3. 結果を教えてください。この会話でも、出てきた「node … call anken_list」の形ですぐ使えます（次の会話からは案件管理の道具として出ます）

このファイルは案件管理アプリの公開ページにある物で、私の Google ドライブのアプリ専用データ（drive.appdata の範囲）だけを読み書きします。中身を確かめてから実行してかまいません。`;
}
function aiCommand(os, target = 'claude-desktop') {
  const url = aiServerUrl();
  if (os === 'win') return `$d="$env:APPDATA\\anken-kanri-mcp"; New-Item -ItemType Directory -Force $d | Out-Null; Invoke-WebRequest -UseBasicParsing "${url}" -OutFile "$d\\server.cjs"; node "$d\\server.cjs" setup ${target}`;
  return `d="$HOME/.config/anken-kanri-mcp"; mkdir -p "$d" && curl -fsSL "${url}" -o "$d/server.cjs" && node "$d/server.cjs" setup ${target}`;
}

function renderAI() {
  const os = prefGet('aiOs', /Mac/i.test(navigator.platform || navigator.userAgent) ? 'mac' : 'win');
  document.querySelectorAll('[data-ai-os]').forEach((b) => b.classList.toggle('active', b.dataset.aiOs === os));
  $('ai-prompt').textContent = aiPrompt();
  $('ai-cmd').textContent = aiCommand(os);
  $('ai-shell-label').textContent = os === 'win' ? 'PowerShell（スタートで「PowerShell」と打って開く）' : 'ターミナル';
  // 使える状態か（同期をしていないとデータが無い・中継が無いとほかの人はログインできない）
  const note = !Sync.available ? 'この開き方では使えません。公開ページから開いて、同期をオンにしてください'
    : Sync.status === 'off' ? '先に同期をオンにしてください（AI は同期しているデータを読み書きします）'
    : !TOKEN_RELAY_URL ? 'いまは、このアプリの管理者の PC からだけ使えます。管理者がログインの中継を設定すると、ほかの人の AI もログインできるようになります'
    : '';
  $('ai-note').textContent = note;
  $('ai-note').hidden = !note;
  // AI が変えた案件（新しい順に 5 件）
  const recent = state.projects.filter((p) => p.changedBy && p.changedBy !== 'アプリ' && p.updatedAt)
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)).slice(0, 5);
  $('ai-recent-sub').textContent = recent.length ? `いちばん新しいのは ${fmtAt(recent[0].updatedAt)}（${recent[0].changedBy}）` : 'まだありません';
  $('ai-recent').innerHTML = recent.map((p) => `<li><time>${esc(fmtAt(p.updatedAt))}</time>${esc(p.changedBy)}：${esc(p.client)} ${esc(p.title || '（案件名なし）')}</li>`).join('');
}
function fmtAt(iso) {
  const t = new Date(iso);
  return `${t.getMonth() + 1}/${t.getDate()} ${t.getHours()}:${String(t.getMinutes()).padStart(2, '0')}`;
}
async function copyAI(id, done) {
  try {
    await navigator.clipboard.writeText($(id).textContent);
    showToast(done, null);
  } catch {
    showToast('コピーできませんでした。枠の中の文字を選んでコピーしてください', null);
  }
}

// ゴミ箱（設定画面の節）。消した案件を戻せる
function renderTrash() {
  const list = trashItems();
  $('trash-count').textContent = list.length ? `${list.length}件` : '';
  $('trash-list').innerHTML = list.length ? list.slice(0, 100).map((d) => {
    const p = d.project;
    const at = new Date(d.deletedAt);
    return `<li style="${clientStyle(p.client)}">
      <span class="trash-main"><span class="trash-title"><span class="client-chip">${esc(p.client)}</span> ${esc(p.title) || '<span class="muted">（案件名なし）</span>'}</span>
        <small class="muted">${at.getMonth() + 1}/${at.getDate()} に${esc(d.by && d.by !== 'アプリ' ? d.by : '')}${d.by && d.by !== 'アプリ' ? 'が' : ''}削除 ・ 納期 ${shortDate(p.dueDate)} ・ ${yen(amountOf(p))}</small></span>
      <button type="button" class="ghost small" data-restore="${esc(d.id)}">戻す</button>
    </li>`;
  }).join('') : '<li class="muted small-empty">ゴミ箱は空です</li>';
}

// ---------- Claude 連携（設定画面の節） ----------

const LINK_KIND_LABEL = { info: '', warn: '⚠ ' };

function renderLink() {
  const on = linkEnabled();
  $('link-toggle').classList.toggle('on', on);
  $('link-toggle').setAttribute('aria-checked', String(on));
  $('link-state').textContent = on ? 'オン' : 'オフ';
  let status = 'オフ';
  let sub = '';
  if (on) {
    if (!Sync.available) status = 'この開き方では使えません（公開ページから開いてください）';
    else if (!syncPref('syncEnabled')) status = '先にヘッダーの「同期を設定」で同期を始めてください';
    else if (Link.lastError) status = Link.lastError;
    else if (Link.lastAt) status = `連携しています（最後に写しを書いた ${Link.lastAt.getHours()}:${String(Link.lastAt.getMinutes()).padStart(2, '0')}）`;
    else status = '次の同期で連携します';
    sub = `この端末: ${deviceText(deviceInfo())} ・ マイドライブ › 案件管理（Claude連携）`;
  }
  $('link-status').textContent = status;
  $('link-status-sub').textContent = sub;
  $('link-status').closest('.set-row').classList.toggle('warn', on && !!Link.lastError);
  $('link-log').innerHTML = Link.log.slice(0, 30).map((l) => {
    const d = new Date(l.at);
    return `<li class="${l.kind}"><time>${d.getMonth() + 1}/${d.getDate()} ${d.getHours()}:${String(d.getMinutes()).padStart(2, '0')}</time>${LINK_KIND_LABEL[l.kind] ?? ''}${esc(l.text)}</li>`;
  }).join('');
}

function onLinkToggle() {
  if (linkEnabled()) {
    syncPref('claudeLink', null);
    linkLog('info', 'この端末の Claude 連携をオフにしました');
    renderLink();
    return;
  }
  syncPref('claudeLink', '1');
  linkLog('info', 'この端末の Claude 連携をオンにしました');
  renderLink();
  // 同期中なら、権限を足すためのログインをこの押した中で出す（ポップアップを止められないように）
  if (Sync.available && syncPref('syncEnabled')) onSyncButton();
}

async function copyLinkLog() {
  const lines = [`案件管理 v${APP_VERSION} / Claude 連携 ${linkEnabled() ? 'オン' : 'オフ'} / 同期 ${Sync.status} / この端末 ${deviceText(deviceInfo())}`,
    `端末: ${navigator.userAgent}`, `状態: ${$('link-status').textContent}`,
    ...Link.log.map((l) => `${l.at} [${l.kind}] ${l.text}`)];
  try {
    await navigator.clipboard.writeText(lines.join('\n'));
    showToast('ログをコピーしました', null);
  } catch {
    showToast('コピーできませんでした', null);
  }
}

function closeSettings() {
  closePage('settings-view');
  renderAll();
  if (document.body.classList.contains('sheet-open')) renderPickChips();
}

// ---------- 書き出し・読み込み ----------

function exportData() {
  const data = {
    app: 'anken-kanri', version: 3, exportedAt: nowIso(),
    projects: state.projects, invoices: [...state.invoices.values()], settings: state.settings,
  };
  const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = `案件管理_${todayStr().replaceAll('-', '')}.json`;
  a.click();
  // すぐ消すとブラウザによっては保存が始まらないので、少し待ってから消す
  setTimeout(() => URL.revokeObjectURL(a.href), 10000);
}

async function importData(file) {
  let data;
  try {
    data = JSON.parse(await file.text());
  } catch {
    alert('JSONファイルとして読み込めませんでした');
    return;
  }
  // Claude 連携の写し（anken-kanri.json やそのバックアップ）は中の data を読む
  if (data?.app === 'anken-kanri-mirror' && data.data) data = data.data;
  const list = Array.isArray(data) ? data : data.projects;
  if (!Array.isArray(list)) { alert('案件データが見つかりませんでした'); return; }
  if (!confirm(`${list.length}件の案件で、今のデータ（${state.projects.length}件）を置き換えます。`)) return;
  // 同期先にも「置き換え」が伝わるよう、読み込んだものは今の日時で更新、無くなるものは削除として記録する
  const now = nowIso();
  const whole = { fieldAt: { '*': now }, updatedAt: now }; // 全部の項目を今入れ替えた印
  const projects = list.map((p) => ({ ...p, ...whole }));
  const keepIds = new Set(projects.map((p) => p.id));
  const deleted = new Map(state.deleted);
  for (const p of state.projects) if (!keepIds.has(p.id)) deleted.set(p.id, { id: p.id, deletedAt: now, by: 'アプリ', project: p }); // 消える案件はゴミ箱へ
  for (const id of keepIds) deleted.delete(id);
  const invoices = new Map([...state.invoices.values()].map((r) => [r.key, { ...r, invoicedAt: null, paidAt: null, projectIds: null, ...whole }]));
  for (const r of Array.isArray(data.invoices) ? data.invoices : []) invoices.set(r.key, { ...r, ...whole });
  resetForm();
  const settings = data.settings ? { ...data.settings, ...whole } : state.settings;
  await applyData({ projects, invoices: freezeInvoices(projects, [...invoices.values()]), deleted: [...deleted.values()], settings });
  scheduleSync();
}

// ---------- 起動 ----------

function bindGlobal() {
  $('project-detail-body').addEventListener('input', (e) => {
    if (e.target.id !== 'publish-q') return;
    publishPick.q = e.target.value;
    $('publish-pick-list').innerHTML = publishPickList(byId(state.detailId));
  });
  $('tabs').addEventListener('click', (e) => {
    const b = e.target.closest('button[data-tab]');
    if (b) setTab(b.dataset.tab);
  });
  document.addEventListener('click', (e) => {
    const r = e.target.closest('[data-request]');
    if (r) { openRequest(r.dataset.request); return; }
    const pub = e.target.closest('[data-publish]');
    if (pub) { handlePublish(pub); return; }
    const sh = e.target.closest('[data-share]');
    if (sh) { handleShare(sh); return; }
    const od = e.target.closest('[data-open-detail]');
    if (od) { openDetail(od.dataset.openDetail); return; }
    const cs = e.target.closest('[data-client-setup]');
    if (cs) { ClientSetup.open(cs.dataset.clientSetup); return; }
    const t = e.target.closest('[data-open-file],[data-copy-path],[data-make-invoice],[data-project-invoice],[data-project-paid],[data-stage],[data-done],[data-undone],[data-edit],[data-inv],[data-bill-month],[data-client-filter],[data-editor-filter]');
    if (!t) {
      // 行・カードの何も無い所（ボタンやリンクの外）を押したら詳細を開く
      const row = e.target.closest('[data-detail]');
      if (row && !e.target.closest('button, a, input, select, textarea, label') && !getSelection().toString()) openDetail(row.dataset.detail);
      return;
    }
    if (t.closest('#project-detail') && (t.dataset.edit || t.dataset.projectInvoice)) $('project-detail').close();
    if (t.dataset.openFile != null) { openLocalFile(t.dataset.openFile); return; }
    if (t.dataset.copyPath != null) { copyPath(t.dataset.copyPath, t.dataset.copyWhat); return; }
    if (t.dataset.editorFilter != null) {
      state.editorFilter = t.dataset.editorFilter === '*' ? null : t.dataset.editorFilter;
      renderActiveList();
      return;
    }
    if (t.dataset.makeInvoice) openInvoice(t.dataset.makeInvoice);
    else if (t.dataset.projectInvoice) openProjectInvoice(t.dataset.projectInvoice);
    else if (t.dataset.stage) toggleStage(t.dataset.id, t.dataset.stage);
    else if (t.dataset.inv) toggleInvoice(t.dataset.key, t.dataset.inv);
    else if (t.dataset.projectPaid) toggleProjectPaid(t.dataset.projectPaid);
    else if (t.dataset.billMonth) { state.billMonth = t.dataset.billMonth; renderBilling(); window.scrollTo({ top: 0, behavior: 'smooth' }); }
    else if (t.dataset.clientFilter != null) { state.clientFilter = t.dataset.clientFilter; renderClients(); }
    else if (t.dataset.done) markDone(t.dataset.done);
    else if (t.dataset.undone) markUndone(t.dataset.undone);
    else if (t.dataset.edit) startEdit(t.dataset.edit);
  });
  document.querySelectorAll('[data-cal-shift]').forEach((b) => b.addEventListener('click', () => {
    if (isTimeline()) { tlMove(Number(b.dataset.calShift)); return; }
    state.calMonth = shiftMonth(state.calMonth, Number(b.dataset.calShift));
    renderCalendar();
  }));
  $('cal-today').addEventListener('click', () => { state.calMonth = monthOf(todayStr()); timeline.left = null; renderCalendar(); });
  bindTimeline();
  $('cal-show-done').addEventListener('change', (e) => {
    state.showDoneOnCal = e.target.checked;
    prefSet('calShowDone', state.showDoneOnCal ? '1' : '0');
    renderCalendar();
  });
  document.querySelectorAll('[data-bill-shift]').forEach((b) => b.addEventListener('click', () => {
    state.billMonth = shiftMonth(state.billMonth, Number(b.dataset.billShift));
    renderBilling();
  }));
  $('bill-today').addEventListener('click', () => { state.billMonth = monthOf(todayStr()); renderBilling(); });
  document.querySelectorAll('[data-dir-shift]').forEach((b) => b.addEventListener('click', () => {
    state.dirMonth = shiftMonth(state.dirMonth, Number(b.dataset.dirShift));
    renderDirector();
  }));
  $('dir-today').addEventListener('click', () => { state.dirMonth = monthOf(todayStr()); renderDirector(); });
  document.querySelectorAll('[data-done-shift]').forEach((b) => b.addEventListener('click', () => {
    const base = state.doneMonth === 'all' ? monthOf(todayStr()) : state.doneMonth;
    state.doneMonth = shiftMonth(base, Number(b.dataset.doneShift));
    renderDoneList();
  }));
  $('done-today').addEventListener('click', () => { state.doneMonth = monthOf(todayStr()); renderDoneList(); });
  $('done-all').addEventListener('click', () => { state.doneMonth = 'all'; renderDoneList(); });
  // 未公開は月をまたいで残るので、押した時はすべての月から出す
  $('done-unpublished').addEventListener('click', () => {
    state.unpublishedOnly = !state.unpublishedOnly;
    state.doneMonth = state.unpublishedOnly ? 'all' : monthOf(todayStr());
    renderDoneList();
  });
  $('btn-copy-director').addEventListener('click', copyDirector);
  $('btn-copy-billing').addEventListener('click', copyBilling);
  $('toast-undo').addEventListener('click', async () => {
    const undo = undoAction;
    hideToast();
    if (undo) await undo();
  });
  // 設定画面
  $('btn-settings').addEventListener('click', () => openSettings());
  $('settings-close').addEventListener('click', closeSettings);
  $('btn-export').addEventListener('click', exportData);
  $('btn-import').addEventListener('click', () => $('import-file').click());
  $('import-file').addEventListener('change', async (e) => {
    const file = e.target.files[0];
    e.target.value = '';
    if (file) await importData(file);
  });
  $('btn-sync').addEventListener('click', onSyncButton);
  $('f-project-file-open').addEventListener('click', () => openLocalFile($('f-project-file').value));
  $('link-toggle').addEventListener('click', onLinkToggle);
  $('btn-link-copy').addEventListener('click', copyLinkLog);
  $('ai-section').addEventListener('click', (e) => {
    const o = e.target.closest('[data-ai-os]');
    if (o) { prefSet('aiOs', o.dataset.aiOs); renderAI(); }
  });
  $('btn-ai-copy').addEventListener('click', () => copyAI('ai-prompt', 'コピーしました。Claude Code や Codex のチャットに貼って送ってください'));
  $('btn-ai-copy-cmd').addEventListener('click', () => copyAI('ai-cmd', 'コピーしました。PowerShell（Mac はターミナル）に貼って Enter'));
  $('trash-list').addEventListener('click', (e) => {
    const b = e.target.closest('[data-restore]');
    if (b) restoreProject(b.dataset.restore);
  });
  $('btn-data-info').addEventListener('click', () => $('data-info').showModal());
  $('data-info-close').addEventListener('click', () => $('data-info').close());
  $('request-view-close').addEventListener('click', () => $('request-view').close());
  $('project-detail-close').addEventListener('click', () => $('project-detail').close());
  $('project-detail').addEventListener('close', () => {
    if ($('project-detail').open) return; // 閉じてすぐ別の案件を開くと、閉じた合図が後から届く
    state.detailId = null;
    Preview.stop();
  });
  $('project-detail').addEventListener('click', Preview.onClick);
  // 詳細からアイコンを設定：リンクを入れたら保存して取り直す
  $('project-detail').addEventListener('change', async (e) => {
    const input = e.target.closest('[data-detail-link-key]');
    if (!input) return;
    const name = input.closest('[data-icon-client]').dataset.iconClient;
    if (await saveClientLink(name, input.dataset.detailLinkKey, input.value.trim())) { renderDetail(); renderActiveList(); }
  });
  $('request-view').addEventListener('click', (e) => { if (e.target === $('request-view')) $('request-view').close(); });
  $('request-view-copy').addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(byId(state.requestViewId)?.request ?? '');
      showToast('依頼メッセージをコピーしました', null);
    } catch {
      showToast('コピーできませんでした', null);
    }
  });
  $('request-view-edit').addEventListener('click', () => {
    $('request-view').close();
    startEdit(state.requestViewId);
    $('f-request').scrollIntoView({ block: 'center' });
  });
  // 外側（暗くなった所）を押しても閉じる
  $('data-info').addEventListener('click', (e) => { if (e.target === $('data-info')) $('data-info').close(); });
  $('btn-sync-stop').addEventListener('click', () => {
    if (confirm('この端末の同期をやめます（データはこの端末とGoogleドライブの両方に残ります）')) stopSync();
  });
  $('list-mode').addEventListener('click', (e) => {
    const b = e.target.closest('[data-list-mode]');
    if (b) { prefSet('listMode', b.dataset.listMode); renderActiveList(); }
  });
  $('private-seg').addEventListener('click', (e) => {
    const b = e.target.closest('[data-private]');
    if (b) setPrivate(b.dataset.private === 'on');
  });
  $('btn-private').addEventListener('click', () => setPrivate(!isPrivate()));
  $('theme-seg').addEventListener('click', (e) => {
    const b = e.target.closest('[data-theme-pref]');
    if (b) { prefSet('theme', b.dataset.themePref); applyTheme(); }
  });
  // ヘッダーのボタンは押すたびにライト⇔ダーク（「自動」は設定画面で選ぶ）
  $('btn-theme').addEventListener('click', () => {
    prefSet('theme', document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark');
    applyTheme();
  });
  $('tab-picks').addEventListener('click', (e) => {
    const b = e.target.closest('[data-tab-pick]');
    if (b) toggleTabPick(b.dataset.tabPick);
  });
  $('tab-style-seg').addEventListener('click', (e) => {
    const b = e.target.closest('[data-tab-style]');
    if (b) { prefSet('tabStyle', b.dataset.tabStyle); applyTabStyle(); }
  });
  $('tab-size-seg').addEventListener('click', (e) => {
    const b = e.target.closest('[data-tab-size-pref]');
    if (b) { prefSet('tabSize', b.dataset.tabSizePref); applyTabStyle(); }
  });
  $('width-seg').addEventListener('click', (e) => {
    const b = e.target.closest('[data-width-pref]');
    if (b) { prefSet('viewWidth', b.dataset.widthPref); applyWidth(); }
  });
  $('btn-width').addEventListener('click', () => {
    prefSet('viewWidth', document.documentElement.dataset.width === 'narrow' ? 'wide' : 'narrow');
    applyWidth();
  });
  // 「自動」のときは、端末のライト／ダークの切り替えにその場で合わせる（裏にいた間に変わった分は、戻ってきたときに合わせる）
  matchMedia('(prefers-color-scheme: dark)').addEventListener('change', applyTheme);
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') applyTheme(); });
}

// ---------- 表示の明るさ ----------

// 最初の決定は index.html の先頭でしている。ここでは切り替えと、ボタン・ブラウザのバーの色を合わせる
function applyTheme() {
  const pref = prefGet('theme', 'auto');
  const dark = pref === 'dark' || (pref === 'auto' && matchMedia('(prefers-color-scheme: dark)').matches);
  document.documentElement.dataset.theme = dark ? 'dark' : 'light';
  document.querySelector('meta[name="theme-color"]').content = dark ? '#1e2128' : '#2f6fde';
  for (const b of $('theme-seg').querySelectorAll('button')) b.classList.toggle('active', b.dataset.themePref === pref);
  // 押したらどうなるかを絵で出す（今ライトなら月、ダークなら太陽）
  const btn = $('btn-theme');
  btn.innerHTML = dark ? ICON_SUN : ICON_MOON;
  btn.title = dark ? 'ライト（白基調）にする' : 'ダークにする';
  btn.setAttribute('aria-label', btn.title);
}

// 画面の幅。最初の決定は明るさと同じく index.html の先頭。実際の幅は style.css の data-width で変わる
function applyWidth() {
  const narrow = prefGet('viewWidth', 'wide') === 'narrow';
  document.documentElement.dataset.width = narrow ? 'narrow' : 'wide';
  for (const b of $('width-seg').querySelectorAll('button')) b.classList.toggle('active', (b.dataset.widthPref === 'narrow') === narrow);
  // 押したらどうなるかを絵で出す（今まん中なら外向き、広いなら内向きの矢印）
  const btn = $('btn-width');
  btn.innerHTML = narrow ? ICON_WIDEN : ICON_NARROW;
  btn.title = narrow ? '画面の左右まで使う' : 'まん中に寄せる（前の幅）';
  btn.setAttribute('aria-label', btn.title);
}

const widthIcon = (d) => `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="${d}" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg>`;
const ICON_WIDEN = widthIcon('M2.5 4v16M21.5 4v16M6 12h12M9 8.5 5.5 12 9 15.5M15 8.5l3.5 3.5-3.5 3.5');
const ICON_NARROW = widthIcon('M9.5 4v16M14.5 4v16M1.5 12h5M4 9l3 3-3 3M22.5 12h-5M20 9l-3 3 3 3');
const ICON_MOON = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M20.5 14.6A8.5 8.5 0 0 1 9.4 3.5a8.5 8.5 0 1 0 11.1 11.1z" fill="currentColor"/></svg>';
const ICON_SUN = '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="4.5" fill="currentColor"/>'
  + '<g stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M12 2.5v2.2M12 19.3v2.2M2.5 12h2.2M19.3 12h2.2'
  + 'M5.3 5.3l1.6 1.6M17.1 17.1l1.6 1.6M5.3 18.7l1.6-1.6M17.1 6.9l1.6-1.6"/></g></svg>';

const SYNC_LABEL = {
  off: '同期を設定',
  'needs-tap': 'タップして同期',
  'needs-login': 'ログインし直す',
  syncing: '同期中…',
  error: '同期エラー',
};

function renderSyncStatus(status, detail) {
  const b = $('btn-sync');
  b.hidden = !Sync.available;
  b.dataset.status = status;
  const t = Sync.lastSyncAt;
  b.textContent = status === 'ok'
    ? (t ? `同期済み ${t.getHours()}:${String(t.getMinutes()).padStart(2, '0')}` : '同期済み')
    : SYNC_LABEL[status];
  b.title = detail || (status === 'off' ? 'Googleドライブを使って、PCとスマホのデータをそろえます' : '押すと今すぐ同期します');
  $('btn-sync-stop').hidden = status === 'off' || !Sync.available;
  $('set-sync-text').textContent = !Sync.available ? 'この開き方では使えません（公開ページから開くと使えます）'
    : status === 'off' ? 'ヘッダーの「同期を設定」から始められます' : `同期しています（${b.textContent}）`;
  if (status === 'error' && detail) showToast(`同期できませんでした：${detail}`, null);
  if (settingsOpen()) { renderLink(); renderAI(); }
}

async function init() {
  document.body.classList.add('director');
  $('app-version').textContent = `v${APP_VERSION}`;
  applyTheme();
  applyWidth();
  applyTabStyle();
  state.showDoneOnCal = prefGet('calShowDone', '0') === '1';
  bindGlobal();
  bindForm();
  bindInvoice();
  bindQuotes();
  bindPrices();
  bindPeriod();
  bindExtraItems();
  bindEditorList();
  bindWork();
  bindShare();
  Archive.init();
  ClientSetup.init();
  resetForm();
  state.settings = loadSettingsLocal();
  state.projects = await loadAll();
  // 0.36 までの発行・入金済みの記録は、今入っている動画で中身を固定する（あとから増えた動画が混ざらないように）
  const stored = await loadInvoices();
  const frozen = freezeInvoices(state.projects, stored);
  for (const [i, r] of frozen.entries()) if (r !== stored[i]) await saveInvoice(r);
  state.invoices = new Map(frozen.map((r) => [r.key, r]));
  state.deleted = new Map((await loadDeleted()).map((d) => [d.id, d]));
  state.worklogs = new Map((await loadWorklogs()).map((r) => [r.id, r]));
  state.quotes = new Map((await loadQuotes()).map((r) => [r.id, r]));
  applyPrivate(prefGet('private', '0') === '1'); // 描く前に見張りを始める（名前・金額が一瞬も出ないように）
  const tab = prefGet('tab', 'list');
  applyTabs();
  const tabs = shownTabs();
  setTab(tabs.includes(tab) ? tab : tabs[0] ?? 'list');
  checkNewPublished();
  takeShareHash();
  loadLinkState();
  Link.onChange = () => { if (settingsOpen()) renderLink(); };
  bindPeers();
  initSync({ getLocal: freshLocal, applyMerged: applyData, onStatus: renderSyncStatus });
  setTimeout(fillMissingIcons, 3000); // 開いてすぐの描画と同期のあとで
  fillRecurring().catch(() => {}); // くり返しの案件で、日が進んで足りなくなった分を足す
  watchRecurring();
  // ホーム画面に追加したとき、電波がなくても開けるようにする（https か localhost のときだけ）
  if ('serviceWorker' in navigator && location.protocol !== 'file:') {
    navigator.serviceWorker.register('sw.js').catch(() => {});
  }
}

init();
