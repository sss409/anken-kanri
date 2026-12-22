// 配信の素材（「配信」タブ・0.46.0）
// 配信アーカイブから、範囲・クリップ・盛り上がりを探して PC に保存する。
// 動画を取る仕事は、この PC で動いている Archive Downloader のサーバー（Premiere のパネルと同じ物）がする。
// 計算だけの物は archive-core.js。https のページからでも http://localhost なら話せる
// （初めての時に、ブラウザが「このデバイス上のアプリ」への許可を聞く）。

const Archive = (() => {
  const C = ArchiveCore;
  const NEED_VERSION = '1.3.0';          // 名前検索（X も）とフォルダ選びの口がある版
  const DEFAULT_DIR = 'E:\\Video\\downloads';
  const LIST_STEP = 30;                  // 一度に並べる数（クリップは 1,000 件を超える事がある）
  const PAGE = 10;                       // 配信の一覧を一度に取る数
  const END_LEAD = 5;                    // 終了の確認で、何秒前から再生するか
  const CLIP_PAD = 10;                   // クリップから範囲を入れる時に前後へ足す秒
  const GRAPH_BARS = 120;
  const MAX_HEIGHT = 1080;
  const SAVED_MAX = 3000;                // 「ダウンロード済み」を覚えておくクリップの数
  const SORTS = { new: '新しい順', old: '古い順', views: '再生回数順', time: '配信の時間順' };
  const CHAPTER_COLORS = ['#3f6fa8', '#7a5aa6', '#3d8a6a', '#a8703f', '#a04a62', '#5f7f3a'];
  const NO_CLIP_WORDS = ['切り抜き禁止', '切り抜きng', '切り抜き不可', '切り抜きはご遠慮', '切り抜きをご遠慮',
    'クリップ禁止', 'クリップng', 'クリップ不可', '二次利用禁止', '二次利用不可', '転載禁止'];

  // unknown / asking / starting / ok / old / off / ask / denied
  const server = { state: 'unknown', version: '', error: '' };
  let channel = null;      // 開いているチャンネル
  let picker = null;       // チャンネルの候補
  let person = '';         // 選んでいる人（people() の name）
  let side = '';           // その人の、選んだプラットフォーム
  let searchNote = '';
  let searchNo = 0;
  let scene = null;        // 開いている動画
  let jobs = [];           // 保存の順番待ち
  let jobSeq = 0;
  let running = false;
  let hlTimer = null;
  let nowAt = null;        // 開いている配信のプレビューの、今の再生位置（秒）。届いていない間は null
  let autoClient = null;   // 開いたチャンネルから自動で選んだクライアント（手で選んだ物は prefs の archiveClient）

  const base = () => `http://localhost:${Number(prefGet('archivePort', '')) || 8098}`;
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const errText = (e) => (e instanceof TypeError || e.name === 'TimeoutError' ? 'PC の配信サーバーにつながりません' : e.message);

  async function call(path, body, timeout) {
    const res = await fetch(base() + path, {
      method: body ? 'POST' : 'GET',
      headers: body ? { 'Content-Type': 'application/json' } : undefined,
      body: body ? JSON.stringify(body) : undefined,
      signal: timeout ? AbortSignal.timeout(timeout) : undefined,
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw Object.assign(new Error(data.error || `サーバーのエラー（${res.status}）`), { status: res.status });
    return data;
  }

  // ---------- つなぐ ----------

  // ブラウザの許可の様子。聞けないブラウザと、手元で開いた時は ''（そのままつなぐ）
  async function permission() {
    if (/^(localhost|127\.0\.0\.1)$/.test(location.hostname)) return '';
    for (const name of ['loopback-network', 'local-network-access']) {
      try { return (await navigator.permissions.query({ name })).state; } catch { /* この名前を知らないブラウザ */ }
    }
    return '';
  }

  async function connect(ask = false) {
    if (server.state === 'asking' || server.state === 'starting') return;
    const perm = await permission();
    if (perm === 'denied') { setServer('denied'); return; }
    if (perm === 'prompt' && !ask) { setServer('ask'); return; }
    setServer('asking');
    try {
      // 許可を聞いている間は返事が来ないので、その時は待つ時間を切らない
      const st = await call('/status', null, perm === 'prompt' ? 0 : 5000);
      server.version = st.version || '';
      setServer(C.isOlderVersion(server.version, NEED_VERSION) ? 'old' : 'ok');
      if (server.state === 'ok') adoptRunning();
    } catch {
      setServer((await permission()) === 'denied' ? 'denied' : 'off');
    }
  }

  function setServer(s) {
    server.state = s;
    renderServer();
    ClientSetup.onServer();
  }

  // 受け口（tools/open-file）に頼んでサーバーを起こす。古い版なら、手が空いている時だけ入れ替わる
  async function startServer() {
    const was = server.state;
    server.error = '';
    setServer('starting');
    location.href = 'anken-open:archive-server';
    for (let i = 0; i < 25; i++) {
      await sleep(1000);
      try {
        const st = await call('/status', null, 2000);
        if (!C.isOlderVersion(st.version, NEED_VERSION)) {
          server.version = st.version;
          setServer('ok');
          adoptRunning();
          return;
        }
      } catch { /* まだ起きていない */ }
    }
    server.error = was === 'old'
      ? '新しくできませんでした。Premiere のパネルでダウンロードしている間は入れ替わりません。終わってからもう一度押してください。'
      : '起動できませんでした。ブラウザで「anken-open を開く」を許可していないか、この PC に受け口が入っていません。';
    setServer(was);
  }

  // 様子ごとの [見出し, 説明, ボタンの動き, ボタンの名前]
  const SETUP = {
    asking: ['PC の配信サーバーにつないでいます…', '「このデバイス上のアプリ」への許可を聞かれたら、許可してください。'],
    starting: ['配信サーバーを起動しています…', '「anken-open を開きますか？」と出たら、「常に許可」にチェックして開いてください。'],
    ask: ['PC の配信サーバーにつなぎます', 'ボタンを押すと、ブラウザが「このデバイス上のアプリ」への許可を聞きます。許可すると、次からは聞かれません。', 'connect', 'つなぐ'],
    denied: ['ブラウザが、この PC のアプリへのアクセスを止めています', 'アドレス欄の左のアイコンを押し、「このデバイス上のアプリ」（ローカル ネットワーク）を許可に変えてから、もう一度つないでください。', 'connect', 'もう一度つなぐ'],
    off: ['配信サーバーが動いていません', '動画を取る仕事は、この PC で動く Archive Downloader のサーバーがします。', 'start', '起動する'],
    old: ['配信サーバーが古い版のままです', '名前検索とフォルダ選びを使うには、新しい版に入れ替えます。', 'start', '新しくする'],
  };

  function renderServer() {
    const s = server.state;
    if (s === 'ok') server.error = '';
    $('ar-server').textContent = s === 'ok' ? `PC とつながっています（v${server.version}）` : '';
    $('ar-setup').hidden = !SETUP[s];
    $('ar-main').hidden = s !== 'ok';
    $('ar-setup').innerHTML = setupHtml();
  }

  // つながっていない時の案内（クライアントの設定でも使う）。つながっていれば空
  function setupHtml() {
    const setup = SETUP[server.state];
    if (!setup) return '';
    const [title, text, act, label] = setup;
    return `<h3>${title}</h3><p class="muted">${text}</p>
      ${server.error ? `<p class="ar-warn">${esc(server.error)}</p>` : ''}
      ${act ? `<div class="ar-btns"><button type="button" class="primary" data-ar="${act}">${label}</button>
        ${act === 'start' ? '<button type="button" data-ar="connect">つなぎ直す</button>' : ''}</div>` : ''}`;
  }

  const isReady = () => server.state === 'ok';

  // アカウント本人のアイコンの URL。分からなければ ''（app.js の fetchIcon から）
  async function avatarOf(type, id) {
    if (!isReady() || type === 'x' || /^UC[\w-]{22}$/.test(id)) return '';
    try {
      const { channels = [] } = await call('/channels', { keyword: id, platform: type }, 20000);
      const key = id.replace(/^@/, '').toLowerCase();
      return channels.find((c) => (c.handle || '').replace(/^@/, '').toLowerCase() === key)?.avatar || '';
    } catch { return ''; }
  }

  // エクスプローラーのフォルダ選びを出し、選んだパスを返す。選ばなければ ''
  async function pickFolder(start, title) {
    showToast('フォルダを選ぶ画面を開いています…', null);
    try {
      const { id } = await call('/pick-folder', { start, title }, 10000);
      for (;;) {
        await sleep(500);
        const st = await call(`/pick-folder?id=${id}`, null, 10000);
        if (st.status === 'open') continue;
        if (st.status === 'error') throw new Error(st.error);
        return st.status === 'done' ? st.path : '';
      }
    } catch (e) {
      showToast(`フォルダを選べませんでした：${errText(e)}`, null);
      return '';
    }
  }

  // ---------- 探す ----------

  const sameChannel = (a, b) => a.platform === b.platform && a.handle.toLowerCase() === b.handle.toLowerCase();

  function recents() {
    try { return JSON.parse(prefGet('archiveRecents', '[]')) || []; } catch { return []; }
  }

  function remember(c) {
    const old = recents().find((r) => sameChannel(r, c));
    const item = { platform: c.platform, handle: c.handle, name: c.name, who: c.who, avatar: c.avatar || old?.avatar || '' };
    prefSet('archiveRecents', JSON.stringify([item, ...recents().filter((r) => !sameChannel(r, c))].slice(0, 8)));
  }

  const PLATFORMS = { youtube: 'YouTube', twitch: 'Twitch' };
  const lower = (t) => (t ?? '').trim().toLowerCase();

  // クライアントのリンクから、一覧を開けるチャンネルの ID。YouTube は @ID でないと一覧を取れない
  function linkedHandle(name, platform) {
    const handle = parseSocial(platform, clientLinks(name)[platform]) ?? '';
    return platform === 'twitch' || handle.startsWith('@') ? handle : '';
  }

  // 最初に選ぶ人：クライアントと、前に見たチャンネル（同じ人の YouTube と Twitch は 1 つにまとめる）
  function people() {
    const links = Object.keys(state.settings?.clientLinks ?? {}).filter((n) => Object.keys(PLATFORMS).some((p) => linkedHandle(n, p)));
    const list = [...new Set([...priceClientNames(), ...links])].map((name) => ({
      name, avatar: '', youtube: linkedHandle(name, 'youtube'), twitch: linkedHandle(name, 'twitch'),
    }));
    const others = [];
    for (const r of recents()) {
      const who = r.who || r.name || r.handle;
      const has = (p) => lower(p[r.platform]) === lower(r.handle) || lower(p.name) === lower(who);
      let p = list.find(has) ?? others.find(has);
      if (!p) others.push(p = { name: who, avatar: '', youtube: '', twitch: '' });
      p[r.platform] ||= r.handle;
      p.avatar ||= r.avatar || '';
    }
    return [...list, ...others.sort((a, b) => a.name.localeCompare(b.name, 'ja'))];
  }

  const personIcon = (p) => clientIconHtml(p.name, 'ar-face') || (/^https:\/\//.test(p.avatar)
    ? `<img class="client-icon ar-face" src="${esc(p.avatar)}" alt="" loading="lazy" referrerpolicy="no-referrer">`
    : `<span class="client-icon ar-face noimg">${esc([...p.name][0] ?? '')}</span>`);

  // 中身が同じなら作り直さない（アイコンのちらつきと、キーボードの位置が外れるのを防ぐ）
  function setHtml(el, html) {
    if (el.shownHtml === html) return;
    el.innerHTML = html;
    el.shownHtml = html;
  }

  function markOn(el, isOn) {
    for (const b of el.querySelectorAll('button')) {
      b.classList.toggle('active', isOn(b.dataset));
      b.setAttribute('aria-pressed', isOn(b.dataset));
    }
  }

  // 1. 人を選ぶ → 2. その人のプラットフォームを選ぶ
  function renderPeople() {
    const list = people();
    const now = list.find((p) => p.name === person);
    $('ar-people').hidden = !list.length;
    setHtml($('ar-people'), list.map((p) => `<button type="button" class="ar-person" data-ar="person" data-who="${esc(p.name)}">
      ${personIcon(p)}<span class="ar-name">${esc(p.name)}</span></button>`).join(''));
    markOn($('ar-people'), (d) => d.who === person);
    $('ar-sides').hidden = !list.length;
    setHtml($('ar-sides'), now
      ? `${personIcon(now)}<span class="ar-name">${esc(now.name)}</span>${Object.entries(PLATFORMS).map(([key, label]) => `<button type="button" class="ar-side-btn" data-ar="side" data-side="${key}">${label}${now[key] ? '' : '<small>名前で探す</small>'}</button>`).join('')}`
      : '<span class="muted">左から選ぶと、ここで YouTube か Twitch を選べます</span>');
    markOn($('ar-sides'), (d) => d.side === side);
  }

  function pickPerson(name) {
    if (name !== person) side = channel?.who === name ? channel.platform : '';
    person = name;
    $('ar-q').value = '';
    renderPeople();
    $('ar-sides').scrollIntoView({ block: 'nearest' }); // 下まで送っていても、次に押すボタンを見せる
  }

  // 選んだ人のチャンネルを開く。ID が分かればそのまま、無ければ名前で探す
  function pickSide(platform) {
    const p = people().find((x) => x.name === person);
    if (!p) return;
    side = platform;
    $('ar-q').value = '';
    renderPeople();
    const who = { who: p.name, client: priceClientNames().includes(p.name) ? p.name : '' };
    if (p[platform]) openChannel({ platform, handle: p[platform], name: p.name, ...who });
    else findByName(p.name, platform, ++searchNo, who);
  }

  async function search(raw) {
    const text = raw.trim();
    if (!text) return;
    const my = ++searchNo;
    const hit = C.parseUrl(text);
    if (hit?.kind === 'video') { openScene(hit); return; }
    if (hit?.kind === 'clip') { addJob({ clip: hit.id, url: hit.url, title: `クリップ ${hit.id}`, detail: '', folder: folderFor('', pickedClient()) }); return; }
    if (hit) { openChannel({ platform: hit.platform, handle: hit.id }); return; }
    if (/^https?:/i.test(text)) { showToast('YouTube か Twitch の URL を入れてください', null); return; }
    const platform = $('ar-platform').value;
    if (text.startsWith('@')) { openChannel({ platform, handle: platform === 'twitch' ? text.slice(1) : text }); return; }
    findByName(text, platform, my);
  }

  // from: 人を選んで探した時の { who, client }（見つけたチャンネルの名前が違っても、その人の物として扱う）
  async function findByName(text, platform, my, from = {}) {
    picker = null;
    channel = null;
    closeScene();
    note(`「${text}」を探しています…`);
    try {
      const { channels = [] } = await call('/channels', { keyword: text, platform });
      if (searchNo !== my) return; // 待つ間に別の物を探した
      const key = text.toLowerCase();
      const sure = channels.length === 1 ? channels[0] : channels.find((c) => (c.handle || '').replace(/^@/, '').toLowerCase() === key);
      if (sure) { openChannel({ ...sure, platform, ...from }); return; }
      picker = channels.map((c) => ({ ...c, platform, ...from }));
      note(channels.length ? 'チャンネルを選んでください' : `「${text}」のチャンネルは見つかりませんでした`);
    } catch (e) {
      if (searchNo === my) note(`探せませんでした：${errText(e)}`);
    }
  }

  function note(text) {
    searchNote = text;
    renderList();
  }

  function openChannel(c) {
    searchNo++;
    picker = null;
    searchNote = '';
    closeScene();
    channel = {
      platform: c.platform, handle: c.handle, name: c.name || c.handle, client: c.client || '', avatar: c.avatar || '',
      videos: [], end: false, loading: false, error: '', tab: 'videos', clips: null, period: '168', from: '', to: '',
    };
    $('ar-platform').value = c.platform;
    channel.who = c.who || people().find((p) => lower(p[c.platform]) === lower(c.handle))?.name || channel.name;
    remember(channel);
    person = people().find((p) => lower(p[c.platform]) === lower(c.handle) || lower(p.name) === lower(channel.who))?.name ?? '';
    channel.who = person;
    side = c.platform;
    renderPeople();
    setAutoClient(channel);
    loadVideos();
  }

  async function loadVideos() {
    const c = channel;
    if (c.loading) return;
    c.loading = true;
    c.error = '';
    renderList();
    try {
      const type = c.platform === 'youtube' ? 'streams' : 'archives';
      const { videos = [] } = await call('/search', { platform: c.platform, channel: c.handle, type, limit: PAGE, start: c.videos.length + 1 });
      c.videos.push(...videos.map((v) => ({ ...v, id: plainId(v.id) })));
      c.end = videos.length < PAGE;
      const ids = videos.filter((v) => v.id && !v.date).map((v) => v.id);
      if (ids.length) loadDates(c, ids);
    } catch (e) {
      c.error = errText(e);
    }
    c.loading = false;
    if (c === channel) renderList();
  }

  // Twitch の ID は頭に v が付いて返る事がある
  const plainId = (id) => String(id ?? '').replace(/^v(?=\d+$)/, '');

  async function loadDates(c, ids) {
    try {
      const { dates = {} } = await call('/dates', { ids, platform: c.platform });
      const byId = new Map(Object.entries(dates).map(([id, d]) => [plainId(id), d]));
      for (const v of c.videos) v.date = v.date || byId.get(v.id) || '';
      if (c === channel && c.tab === 'videos') renderList();
    } catch { /* 日付が無くても選べる */ }
  }

  async function loadChannelClips() {
    const c = channel;
    const range = C.periodRange(c.period, c.from, c.to, Date.now());
    const clips = { list: [], shown: LIST_STEP, note: range.error || 'クリップを取っています…' };
    c.clips = clips;
    renderList();
    if (range.error) return;
    try {
      const data = await call('/clips', { channel: c.handle.replace(/^@/, ''), from: range.from, to: range.to });
      clips.list = data.clips || [];
      clips.note = `${clips.list.length.toLocaleString()} 件${data.truncated ? '・多すぎるため、再生回数の多い方から一部だけです。期間を短くすると全部出ます' : ''}`;
    } catch (e) {
      clips.note = `クリップを取れませんでした：${errText(e)}`;
    }
    if (c === channel && c.clips === clips) renderList();
  }

  // ---------- 左：一覧 ----------

  // Twitch の配信のサムネイルは小さい物が返るので、大きく見せてもぼけない大きさの方を使う
  const sharp = (src) => src.replace(/(\/\/static-cdn\.jtvnw\.net\/cf_vods\/.*)-320x180\./, '$1-640x360.');
  const img = (src, cls) => (/^https:\/\//.test(src || '')
    ? `<img class="${cls}" src="${esc(sharp(src))}" alt="" loading="lazy" referrerpolicy="no-referrer">` : `<span class="${cls}"></span>`);
  const moreButton = (total, shown, act) => (total > shown
    ? `<button type="button" class="ar-more" data-ar="${act}">さらに表示（残り ${(total - shown).toLocaleString()} 件）</button>` : '');
  const dots = (...list) => list.filter(Boolean).map(esc).join('・');
  const videoUrl = (c, v) => (c.platform === 'twitch' ? `https://www.twitch.tv/videos/${v.id}` : `https://www.youtube.com/watch?v=${v.id}`);

  function renderList() {
    const box = $('ar-list');
    const c = channel;
    if (!c) {
      box.innerHTML = (searchNote ? `<p class="muted ar-note">${esc(searchNote)}</p>` : '')
        + (picker ?? []).map((p, i) => `<button type="button" class="ar-row" data-ar="pick" data-i="${i}">${img(p.avatar, 'ar-avatar')}
          <span class="ar-row-text ar-name"><b>${esc(p.name)}</b><span class="muted">${esc(p.handle)}</span></span></button>`).join('');
      box.hidden = !searchNote;
      return;
    }
    box.hidden = false;
    const tab = (key, label) => `<button type="button" class="filter-chip ${c.tab === key ? 'active' : ''}" data-ar="tab" data-tab="${key}">${label}</button>`;
    box.innerHTML = `<div class="ar-list-head"><h3 class="ar-name">${esc(c.name)}</h3>
      ${c.platform === 'twitch' ? `<div class="ar-tabs">${tab('videos', '配信')}${tab('clips', 'クリップ')}</div>` : ''}</div>
      ${c.tab === 'clips' ? channelClipsHtml(c) : videosHtml(c)}`;
  }

  function videosHtml(c) {
    const more = (label) => `<button type="button" class="ar-more" data-ar="more-videos">${label}</button>`;
    const rows = c.videos.map((v, i) => `<button type="button" class="ar-row ${scene?.url === videoUrl(c, v) ? 'active' : ''}" data-ar="video" data-i="${i}">
      ${img(v.thumbnail, 'ar-thumb')}<span class="ar-row-text"><b class="ar-name">${esc(v.title)}</b>
      <span class="muted">${dots(C.formatDay(v.date), v.duration ? C.formatTime(v.duration) : '')}</span></span></button>`).join('');
    const cards = `<div class="ar-rows ar-videos">${rows}</div>`;
    if (c.loading) return `${cards}<p class="muted ar-note">配信を取っています…</p>`;
    if (c.error) return `${cards}<p class="ar-warn ar-note">配信を取れませんでした：${esc(c.error)}</p>${more('もう一度')}`;
    if (!c.videos.length) return '<p class="muted ar-note">配信のアーカイブはありません</p>';
    return `${cards}${c.end ? '' : more('さらに表示')}`;
  }

  function channelClipsHtml(c) {
    const opt = (v, t) => `<option value="${v}" ${c.period === v ? 'selected' : ''}>${t}</option>`;
    const custom = c.period === 'custom' ? `<input type="date" id="ar-from" value="${esc(c.from)}" aria-label="始まりの日"><span>〜</span>
      <input type="date" id="ar-to" value="${esc(c.to)}" aria-label="終わりの日">` : '';
    const list = C.sortClips(c.clips.list, channelSort());
    return `<div class="ar-period"><select id="ar-period" aria-label="クリップが作られた時期">
      ${opt('24', '24 時間以内')}${opt('168', '7 日以内')}${opt('720', '30 日以内')}${opt('custom', '日付を指定')}</select>${custom}</div>
      ${sortHtml(['new', 'old', 'views'], channelSort())}
      <p class="muted ar-note">${esc(c.clips.note)}</p>
      <div class="ar-rows ar-clips">${list.slice(0, c.clips.shown).map((k) => clipRow(k, true)).join('')}</div>${moreButton(c.clips.list.length, c.clips.shown, 'more-clips')}`;
  }

  // 並び順は、チャンネルのクリップと配信の中のクリップで別々に覚える
  const channelSort = () => prefGet('archiveSort', 'views');
  const sceneSort = () => prefGet('archiveSceneSort', 'views');
  const sortHtml = (keys, now) => `<div class="ar-sort"><span class="muted">並び</span>${keys.map((k) => `<button type="button"
    class="filter-chip ${k === now ? 'active' : ''}" data-ar="sort" data-sort="${k}">${SORTS[k]}</button>`).join('')}</div>`;

  // アプリから保存したクリップ { slug: 保存した日 }
  function savedClips() {
    try { return JSON.parse(prefGet('archiveSavedClips', '{}')) || {}; } catch { return {}; }
  }

  function markSaved(slug) {
    const { [slug]: _, ...rest } = savedClips();
    prefSet('archiveSavedClips', JSON.stringify(Object.fromEntries([...Object.entries(rest), [slug, todayStr()]].slice(-SAVED_MAX))));
    // 打っている日付の欄を消さないよう、その行だけ直す
    for (const row of $('view-archive').querySelectorAll('[data-slug]')) {
      if (row.dataset.slug !== slug) continue;
      row.classList.add('saved');
      row.querySelector('[data-ar="clip-save"]').textContent = SAVE_AGAIN;
    }
  }
  const SAVE_AGAIN = 'もう一度保存';

  // ofChannel: チャンネルのクリップ（左）か、開いている配信のクリップ（右）か
  function clipRow(k, ofChannel) {
    const at = k.offset !== null && (!ofChannel || k.videoId);
    const meta = ofChannel
      ? dots(C.formatDay(Math.floor(Date.parse(k.createdAt) / 1000)), `${Math.round(k.duration)} 秒`, `${k.views.toLocaleString()} 回`, k.game)
      : dots(at ? C.formatTime(k.offset) : '', `${Math.round(k.duration)} 秒`, `${k.views.toLocaleString()} 回`);
    const go = ofChannel ? ['clip-open', '配信で開く'] : ['clip-range', '範囲に入れる'];
    const saved = !!savedClips()[k.slug];
    return `<div class="ar-row ${saved ? 'saved' : ''}" data-slug="${esc(k.slug)}"><button type="button" class="ar-play" data-ar="clip-play" aria-label="再生">${img(k.thumbnail, 'ar-thumb')}</button><span class="ar-row-text">
      <a class="ar-name" href="https://clips.twitch.tv/${encodeURIComponent(k.slug)}" target="_blank" rel="noopener" title="Twitch で見る"><b>${esc(k.title)}</b></a>
      <span class="muted">${meta}</span><span class="ar-saved">ダウンロード済み</span><span class="ar-btns">${at ? `<button type="button" class="small" data-ar="${go[0]}">${go[1]}</button>` : ''}
      <button type="button" class="small" data-ar="clip-save">${saved ? SAVE_AGAIN : 'クリップを保存'}</button></span></span></div>`;
  }

  // ---------- 右：動画の中 ----------

  // 別のチャンネルを探したら、前の配信の中身とプレビューは片付ける
  function closeScene() {
    stopHighlights();
    scene = null;
    stopPreview();
    for (const id of ['ar-detail', 'ar-head', 'ar-cut']) { $(id).hidden = true; $(id).innerHTML = ''; }
  }

  let listY = 0; // 配信を開く前に、一覧のどこを見ていたか

  function openScene(v, range) {
    if (!scene) listY = scrollY;
    stopHighlights();
    const twitch = v.platform === 'twitch';
    const s = {
      platform: v.platform, id: v.id, url: v.url, title: v.title || '', duration: v.duration || 0, date: v.date || '',
      thumbnail: v.thumbnail || '', channel: v.channel || '', description: '', infoError: '',
      chapters: [], clips: null, note: '', highlights: null, hlError: '',
      tab: twitch ? 'clips' : 'peaks', shown: LIST_STEP, start: null, end: null,
    };
    scene = s;
    for (const id of ['ar-detail', 'ar-head', 'ar-cut']) $(id).hidden = false;
    // 打っている欄が消えないよう、骨組みは開いた時だけ作り、あとは部分ごとに描き直す
    $('ar-detail').innerHTML = `<div class="ar-tabs" id="ar-scene-tabs"></div>
      <div id="ar-scene-list"></div>`;
    $('ar-cut').innerHTML = cutHtml(twitch);
    stopPreview();
    renderHead();
    renderLine();
    renderSceneList();
    if (range) setPick(range);
    if (channel?.tab === 'videos') renderList();
    showActive();
    setAutoClient({ platform: s.platform, handle: v.handle, name: s.channel });
    document.querySelector('.ar-stage').scrollIntoView({ block: 'nearest', behavior: 'smooth' });
    loadInfo(s);
    if (twitch) loadSceneClips(s);
  }

  // 時間を決める欄（プレビューの真下）。線・開始と終了・保存
  function cutHtml(twitch) {
    const step = (side, n) => `<button type="button" data-ar="nudge" data-side="${side}" data-step="${n}" aria-label="${n < 0 ? `${-n} 秒戻す` : `${n} 秒進める`}">${n < 0 ? '−' : '＋'}${Math.abs(n)}</button>`;
    const box = (side, label, play) => `<div class="ar-time">
      <label for="ar-${side}">${label}</label>
      <input id="ar-${side}" placeholder="0:00:00" autocomplete="off" title="12345 と打つと 1:23:45 になります。↑↓ で 1 秒、Shift＋↑↓ で 10 秒動きます">
      <button type="button" class="ar-now" data-ar="now" data-side="${side}" disabled title="プレビューを再生すると押せます">今の位置</button>
      <div class="ar-steps">${[-10, -1, 1, 10].map((n) => step(side, n)).join('')}<button type="button" data-ar="play-from" data-side="${side}">▶ ${play}</button></div></div>`;
    return `<div id="ar-line-area" hidden>
        <div class="ar-line" id="ar-line" title="押した所が開始、もう一度押した所が終了になります">
          <div id="ar-line-graph"></div><div id="ar-line-clips"></div><div id="ar-line-chapters"></div><div id="ar-line-range" hidden></div></div>
        <div class="ar-line-labels muted"><span>0:00</span><span id="ar-line-mid"></span><span id="ar-line-end"></span></div>
        <div class="ar-chapters" id="ar-chapters"></div>
      </div>
      <div class="ar-times">${box('start', '開始', 'ここから')}${box('end', '終了', `${END_LEAD} 秒前から`)}</div>
      <div class="ar-range"><b id="ar-length"></b>
        <button type="button" data-ar="widen">前後を ${CLIP_PAD} 秒ひろげる</button>
        <button type="button" class="primary" data-ar="save-range">この範囲を保存</button></div>
      <p class="ar-warn" id="ar-range-error" hidden></p>
      ${twitch ? '<p class="muted ar-note">保存した動画には、前後に 10 秒ほど余裕が付きます（画質を落とさず、Twitch の部品の境目で切るため）</p>' : ''}`;
  }

  // 細くなった一覧の中で、開いた配信が見える所まで送る
  function showActive() {
    const box = $('ar-list');
    const row = box.querySelector('.ar-row.active');
    if (!row) return;
    const r = row.getBoundingClientRect();
    const b = box.getBoundingClientRect();
    if (r.top < b.top || r.bottom > b.bottom) box.scrollTop += r.top - b.top - 12;
  }

  async function loadInfo(s) {
    const known = !!s.channel; // チャンネルの一覧から開いた物は、もうクライアントが決まっている
    try {
      const info = await call('/info', { url: s.url });
      Object.assign(s, {
        title: info.title || s.title, duration: info.duration || s.duration, date: s.date || info.uploadDate || '',
        thumbnail: s.thumbnail || info.thumbnail || '', channel: s.channel || info.channel || '',
        chapters: info.chapters || [], description: info.description || '',
      });
    } catch (e) {
      s.infoError = `動画の情報を取れませんでした：${errText(e)}`;
    }
    if (s !== scene) return;
    if (!known) setAutoClient({ platform: s.platform, name: s.channel });
    if (!$('ar-player').querySelector('iframe')) stopPreview(); // 後から届いたサムネイルを出す
    renderHead();
    renderLine();
  }

  async function loadSceneClips(s) {
    s.note = 'クリップを取っています…';
    renderSceneList();
    try {
      const data = await call('/clips', { videoId: s.id });
      s.clips = data.clips || [];
      s.note = data.truncated ? 'クリップが多すぎるため、一部だけ出しています' : s.clips.length ? '' : 'この配信のクリップはありません';
    } catch (e) {
      s.note = `クリップを取れませんでした：${errText(e)}`;
    }
    if (s !== scene) return;
    renderLine();
    renderSceneList();
  }

  function renderHead() {
    const s = scene;
    const text = s.description.toLowerCase();
    $('ar-head').innerHTML = `<div class="ar-top-row">${channel ? '<button type="button" class="ar-back" data-ar="back">← 一覧に戻る</button>' : ''}
        <span class="muted">${dots(C.formatDay(s.date), s.duration ? C.formatTime(s.duration) : '')}</span>
        <span class="ar-btns"><button type="button" data-ar="save-all">全部を保存</button>
        <a href="${esc(s.url)}" target="_blank" rel="noopener">${s.platform === 'twitch' ? 'Twitch' : 'YouTube'} で見る</a></span></div>
      <h3 class="ar-name">${esc(s.title || (s.infoError ? s.url : '読み込んでいます…'))}</h3>
      ${NO_CLIP_WORDS.some((w) => text.includes(w)) ? '<p class="ar-warn">概要欄に、切り抜き・転載を断る文があります</p>' : ''}
      ${s.infoError ? `<p class="ar-warn">${esc(s.infoError)}</p>` : ''}
      ${s.description ? `<details class="ar-desc"><summary>概要欄</summary><pre class="ar-name">${esc(s.description)}</pre></details>` : ''}`;
  }

  function setPick({ start, end }) {
    scene.start = start;
    scene.end = end;
    $('ar-start').value = start === null ? '' : C.formatTime(start);
    $('ar-end').value = end === null ? '' : C.formatTime(end);
    renderPick();
  }

  // 開始・終了を少し動かす。まだ空なら、今の再生位置（終了は開始の所）から数える
  function nudge(side, step) {
    const from = scene[side] ?? (side === 'end' ? scene.start : null) ?? nowAt ?? 0;
    const max = scene.duration > 0 ? scene.duration : Infinity;
    setPick({ start: scene.start, end: scene.end, [side]: Math.max(0, Math.min(max, Math.floor(from) + step)) });
  }

  function renderPick() {
    const { start, end, duration: d } = scene;
    const both = start !== null && end !== null && end > start;
    const left = d > 0 && start !== null ? Math.min(100, start / d * 100) : null;
    const bar = $('ar-line-range');
    bar.hidden = left === null;
    bar.style.left = `${left ?? 0}%`;
    bar.style.width = both && d > 0 ? `${Math.min(100 - left, (end - start) / d * 100)}%` : '0';
    const wrong = start !== null && end !== null && end <= start;
    $('ar-length').textContent = both ? `長さ ${C.formatTime(end - start)}` : wrong ? '終了が開始より前です' : '';
    $('ar-length').classList.toggle('ar-warn', wrong);
    $('ar-range-error').hidden = true;
  }

  function renderLine() {
    const s = scene, d = s.duration;
    $('ar-line-area').hidden = !(d > 0);
    if (!(d > 0)) return;
    const colors = new Map();
    const color = (t) => {
      if (!colors.has(t)) colors.set(t, CHAPTER_COLORS[colors.size % CHAPTER_COLORS.length]);
      return colors.get(t);
    };
    const chapters = s.chapters.map((c) => ({ title: c.title, ...chapterRange(c) }));
    $('ar-line-chapters').innerHTML = chapters.map((c) => `<i style="left:${c.start / d * 100}%;width:${Math.max(0, c.end - c.start) / d * 100}%;background:${color(c.title)}"></i>`).join('');
    $('ar-chapters').innerHTML = chapters.map((c, i) => `<button type="button" class="small" data-ar="chapter" data-i="${i}" title="押すと範囲に入ります">
      <i style="background:${color(c.title)}"></i><span>${esc(c.title)}</span><span class="muted">${C.formatTime(c.start)}〜${C.formatTime(c.end)}</span></button>`).join('');
    const bars = C.downsample(s.highlights?.graph, GRAPH_BARS);
    $('ar-line-graph').innerHTML = bars.map((v, i) => `<i style="left:${i / bars.length * 100}%;width:${100 / bars.length}%;height:${Math.max(2, v)}%"></i>`).join('');
    $('ar-line-clips').innerHTML = (s.clips ?? []).filter((c) => c.offset !== null).map((c) => `<i style="left:${c.offset / d * 100}%"></i>`).join('');
    $('ar-line-mid').textContent = C.formatTime(d / 2);
    $('ar-line-end').textContent = C.formatTime(d);
    renderPick();
  }

  const chapterRange = (c) => ({ start: c.start || 0, end: Math.min(scene.duration, c.end || scene.duration) });

  function renderSceneList() {
    const s = scene;
    const tab = (key, label) => `<button type="button" class="filter-chip ${s.tab === key ? 'active' : ''}" data-ar="scene-tab" data-tab="${key}">${label}</button>`;
    $('ar-scene-tabs').innerHTML = `${s.platform === 'twitch' ? tab('clips', 'クリップ') : ''}${tab('peaks', '盛り上がり')}`;
    $('ar-scene-list').innerHTML = s.tab === 'peaks' ? peaksHtml(s) : sceneClipsHtml(s);
  }

  function sceneClipsHtml(s) {
    const list = C.sortClips(s.clips, sceneSort());
    return `${list.length ? sortHtml(['new', 'old', 'views', 'time'], sceneSort()) : ''}${s.note ? `<p class="muted ar-note">${esc(s.note)}</p>` : ''}
      ${list.slice(0, s.shown).map((c) => clipRow(c, false)).join('')}${moreButton(list.length, s.shown, 'more-scene')}`;
  }

  function peaksHtml(s) {
    if (!s.highlights) {
      return `<p class="muted ar-note">コメントが増えた所を探します。長い配信は数分かかります。</p>
        ${hlTimer ? '<div class="ar-bar"><i id="ar-hl-fill"></i></div><p class="muted ar-note" id="ar-hl-text">始めています…</p>' : '<button type="button" data-ar="highlights">盛り上がりを探す</button>'}
        ${s.hlError ? `<p class="ar-warn ar-note">${esc(s.hlError)}</p>` : ''}`;
    }
    return s.highlights.peaks.map((p, i) => `<div class="ar-row"><span class="ar-row-text"><b>${C.formatTime(p.start)}〜${C.formatTime(p.end)}</b>
      <span class="muted">コメント 約 ${p.comments.toLocaleString()} 件${p.reactions ? `・笑い・驚き ${p.reactions.toLocaleString()} 件` : ''}</span></span>
      <button type="button" class="small" data-ar="peak-play" data-i="${i}">再生</button>
      <button type="button" class="small" data-ar="peak" data-i="${i}">範囲に入れる</button></div>`).join('') || '<p class="muted ar-note">盛り上がりは見つかりませんでした</p>';
  }

  // ---------- 盛り上がり ----------

  async function startHighlights() {
    const s = scene;
    if (hlTimer) return;
    s.hlError = '';
    if (!(s.duration > 0)) { s.hlError = '動画の長さを調べています。少し待ってから押してください'; renderSceneList(); return; }
    try {
      const { job } = await call('/highlights', { url: s.url, platform: s.platform, duration: s.duration });
      if (s !== scene || hlTimer) return;
      hlTimer = setInterval(() => pollHighlights(s, job), 1500);
    } catch (e) {
      s.hlError = `盛り上がりを探せませんでした：${errText(e)}`;
    }
    if (s === scene) renderSceneList();
  }

  async function pollHighlights(s, job) {
    let st;
    try { st = await call('/highlights', null, 5000); } catch { return; }
    if (s !== scene || !hlTimer) return;
    if (st.job === job && st.status !== 'completed' && st.status !== 'error') {
      if ($('ar-hl-fill')) {
        $('ar-hl-fill').style.width = `${st.percent || 0}%`;
        $('ar-hl-text').textContent = `${Math.round(st.percent || 0)}%　${st.message || ''}`;
      }
      return;
    }
    stopHighlights();
    if (st.job !== job) s.hlError = '別の動画の盛り上がり探しが始まったため、止まりました';
    else if (st.status === 'error') s.hlError = `盛り上がりを探せませんでした：${st.message}`;
    else { s.highlights = st.result; renderLine(); }
    renderSceneList();
  }

  function stopHighlights() {
    clearInterval(hlTimer);
    hlTimer = null;
  }

  // ---------- プレビュー ----------

  // v: { platform, kind, id, url, title }、at: 始める秒。YouTube・Twitch の再生画面をそのまま出す
  function preview(v, at = 0) {
    const box = $('ar-player');
    const own = !!scene && v.kind === 'video'; // 開いている配信そのものか（クリップは時刻の基準が違う）
    setNow(null);
    box.innerHTML = `<div class="ar-player-head"><b class="ar-name">${own ? 'プレビュー' : `クリップ：${esc(v.title)}`}</b>
      ${own ? '<span class="ar-clock" id="ar-clock"></span>' : `<a href="${esc(v.url)}" target="_blank" rel="noopener">Twitch で見る</a>`}
      <button type="button" class="btn-close" data-ar="stop" aria-label="プレビューを閉じる">✕ 閉じる</button></div>
      <iframe class="ar-screen" src="${esc(C.embedUrl(v, at, location.hostname))}" title="プレビュー" referrerpolicy="strict-origin-when-cross-origin"
        allow="autoplay; fullscreen; encrypted-media; picture-in-picture" allowfullscreen></iframe>`;
    box.hidden = false;
    const frame = box.querySelector('iframe');
    frame.dataset.own = own ? '1' : '';
    // YouTube は「聞いている」と伝えると、今の再生位置を送ってくる（Twitch は何もしなくても送ってくる）
    if (own && v.platform === 'youtube') {
      frame.addEventListener('load', () => frame.contentWindow.postMessage(JSON.stringify({ event: 'listening', id: 'ar', channel: 'widget' }), new URL(frame.src).origin));
    }
    box.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
  }

  // 再生画面からの知らせ。今出している再生画面の物だけを見る
  function onPlayer(e) {
    const frame = $('ar-player').querySelector('iframe');
    if (!frame?.dataset.own || e.source !== frame.contentWindow || e.origin !== new URL(frame.src).origin) return;
    const t = C.playerTime(e.data);
    if (t !== null) setNow(t);
  }

  function setNow(t) {
    nowAt = t;
    if ($('ar-clock')) $('ar-clock').textContent = t === null ? '' : C.formatTime(Math.floor(t));
    for (const b of $('ar-cut').querySelectorAll('.ar-now')) b.disabled = t === null;
  }

  // 隠すだけでは音が鳴り続けるので、再生画面ごと消す。配信を開いている間は、同じ場所にサムネイルを置く
  function stopPreview() {
    const box = $('ar-player');
    setNow(null);
    box.hidden = !scene;
    box.innerHTML = scene ? `<div class="ar-player-head"><b>プレビュー</b></div>
      <button type="button" class="ar-play ar-screen" data-ar="play-scene" aria-label="プレビューを再生">${img(scene.thumbnail, 'ar-thumb')}</button>` : '';
  }

  const previewScene = (at) => preview({ platform: scene.platform, kind: 'video', id: scene.id, url: scene.url, title: scene.title || scene.url }, at);

  // ---------- 保存 ----------

  const splitOn = () => prefGet('archiveSplit', '1') === '1';
  const saveDir = () => prefGet('archiveDir', '') || DEFAULT_DIR;
  const saveKind = () => (prefGet('archiveKind', 'short') === 'long' ? 'long' : 'short');
  const pickedClient = () => { const n = prefGet('archiveClient', ''); return priceClientNames().includes(n) ? n : ''; };
  const saveClient = () => autoClient ?? pickedClient();
  // 保存先：クライアントと動画の種類で決めたフォルダ。無ければ、いつもの保存先（チャンネルごとに分ける）
  const folderFor = (name, client = saveClient()) => (client && ClientSetup.folderOf(client, saveKind()))
    || C.saveFolder(saveDir(), splitOn() ? name : '');

  // 開いたチャンネルが、クライアントのリンクか名前と合えばそのクライアントにする。合わなければ手で選んだ物に戻す
  function setAutoClient({ platform, handle, name }) {
    const plain = (t) => (t ?? '').replace(/^@/, '').trim().toLowerCase();
    const isIt = (client) => (handle && plain(parseSocial(platform, clientLinks(client)[platform])) === plain(handle))
      || (name && plain(client) === plain(name));
    const chosen = channel?.client && handle && plain(channel.handle) === plain(handle) ? channel.client : null;
    autoClient = chosen ?? priceClientNames().find(isIt) ?? null;
    renderSaveDir();
  }

  async function pickDir() {
    const client = saveClient();
    if (client) { await ClientSetup.pickFolder(client, saveKind()); renderSaveDir(); return; }
    const path = await pickFolder(saveDir(), '配信の素材の保存先');
    if (!path) return;
    prefSet('archiveDir', C.saveFolder(path, ''));
    renderSaveDir();
  }

  const parentOf = (path) => path.replace(/[\\/][^\\/]*$/, '');

  // 保存先の候補：いつもの場所と、進行中の案件の .prproj があるフォルダ
  function renderSaveDir() {
    const dirs = new Map([[DEFAULT_DIR, 'いつもの場所']]);
    for (const p of state.projects) {
      const dir = p.status === 'active' ? parentOf(projectFileOf(p).replace(/^"(.*)"$/, '$1')) : '';
      if (C.isFolderPath(dir) && !dirs.has(dir)) dirs.set(dir, p.title || p.client || '');
    }
    $('ar-dirs').innerHTML = [...dirs].map(([d, t]) => `<option value="${esc(d)}">${esc(t)}</option>`).join('');
    if (document.activeElement !== $('ar-dir')) $('ar-dir').value = saveDir();
    $('ar-split').checked = splitOn();
    const client = saveClient();
    const kind = saveKind();
    const folder = client && ClientSetup.folderOf(client, kind);
    $('ar-client').innerHTML = `<option value="">決めない</option>${priceClientNames().map((n) => `<option ${n === client ? 'selected' : ''}>${esc(n)}</option>`).join('')}`;
    $('ar-kind').hidden = !client;
    $('ar-kind').querySelectorAll('button').forEach((b) => b.classList.toggle('active', b.dataset.kind === kind));
    $('ar-for-note').hidden = !client || !!folder;
    $('ar-for-note').textContent = `${ClientSetup.KINDS[kind]}の保存先はまだ決めていません。今は下の保存先に入ります。`;
    $('ar-folder').hidden = !folder;
    $('ar-folder').textContent = folder;
    $('ar-dir-field').hidden = $('ar-split-row').hidden = !!folder;
    $('ar-pick-dir').textContent = folder ? '変える' : 'フォルダを選ぶ';
  }

  function addJob(job) {
    const same = jobs.some((j) => (j.state === 'wait' || j.state === 'run') && j.url === job.url
      && j.range?.start === job.range?.start && j.range?.end === job.range?.end);
    if (same) { showToast('同じ物を保存している所です', null); return; }
    jobs.push({ key: String(++jobSeq), state: 'wait', percent: 0, text: '', ...job });
    renderJobs();
    showToast(`保存に入れました：${job.title}`, null);
    runJobs();
  }

  // サーバーは一度に 1 本なので、順番に送る
  async function runJobs() {
    if (running) return;
    running = true;
    for (let job; (job = jobs.find((j) => j.state === 'wait'));) {
      try { await runJob(job); } catch (e) { finish(job, 'error', errText(e)); }
    }
    running = false;
  }

  function finish(job, st, text) {
    Object.assign(job, { state: st, text });
    renderJobs();
  }

  async function runJob(job) {
    while (!job.adopted) {
      try {
        await call('/download', { url: job.url, height: MAX_HEIGHT, outputDir: job.folder, start: job.range?.start, end: job.range?.end });
        break;
      } catch (e) {
        // Premiere のパネルなど、ほかで保存している間は空くまで待つ
        if (e.status !== 409) throw e;
        job.text = 'ほかのダウンロードが終わるのを待っています';
        renderJobs();
        await sleep(3000);
        if (job.state !== 'wait') return;
      }
    }
    job.state = 'run';
    job.text = '';
    renderJobs();
    for (let lost = 0; ;) {
      await sleep(1000);
      let p;
      try { p = await call('/progress', null, 8000); lost = 0; } catch (e) { if (++lost < 10) continue; throw e; }
      if (p.status === 'downloading') {
        job.percent = p.percent || 0;
        job.text = [p.phase, `${Math.round(job.percent)}%`, p.speed, p.eta && p.eta !== 'Unknown' ? `残り ${p.eta}` : ''].filter(Boolean).join('　');
        showProgress(job);
        continue;
      }
      if (p.status === 'cancelled') { finish(job, 'cancel', ''); return; }
      if (p.status !== 'completed') { finish(job, 'error', p.error || '保存できませんでした'); return; }
      job.file = p.filename || '';
      finish(job, 'done', '');
      if (job.clip) markSaved(job.clip);
      // 履歴に残すのは全部を保存した時だけ（パネルと同じ。範囲とクリップは、頭が配信の 0 秒ではないので時刻がずれる）
      if (job.whole) {
        call('/register', { id: job.id, platform: job.platform, url: job.url, title: job.title, filePath: job.file }).catch(() => {});
      }
      return;
    }
  }

  // 開いた時に、もう動いている保存（パネルで始めた物・読み込み直す前の物）を出す
  async function adoptRunning() {
    if (running) return;
    try {
      const p = await call('/progress', null, 5000);
      if (p.status !== 'downloading' || running) return;
      jobs.push({ key: String(++jobSeq), state: 'wait', percent: 0, text: '', title: '先に始まっていた保存', detail: '', adopted: true });
      runJobs();
    } catch { /* 次の保存の時に分かる */ }
  }

  const JOB_LABEL = { wait: '順番待ち', run: '保存中', done: '保存しました', error: '失敗', cancel: 'やめました' };
  const jobLine = (j) => [j.detail, JOB_LABEL[j.state], j.text].filter(Boolean).join('　');

  // 進み具合だけ直す（毎秒作り直すと「やめる」が押せない事がある）
  function showProgress(job) {
    const el = $('ar-jobs').querySelector(`[data-job="${job.key}"]`);
    if (!el) return;
    el.querySelector('.ar-job-text').textContent = jobLine(job);
    el.querySelector('.ar-bar i').style.width = `${job.percent}%`;
  }

  function renderJobs() {
    const btn = (act, label) => `<button type="button" class="small" data-ar="${act}">${label}</button>`;
    $('ar-jobs').innerHTML = [...jobs].reverse().map((j) => `<div class="ar-job ${j.state}" data-job="${j.key}">
      <div class="ar-job-main"><b class="ar-name">${esc(j.title)}</b><span class="muted ar-job-text">${esc(jobLine(j))}</span>
      ${j.state === 'run' ? `<div class="ar-bar"><i style="width:${j.percent}%"></i></div>` : ''}</div>
      <span class="ar-btns">${j.state === 'done' && j.file ? btn('job-open', '再生') + btn('job-folder', 'フォルダ') + btn('job-copy', 'パス') : ''}
      ${j.state === 'wait' || j.state === 'run' ? btn('job-cancel', 'やめる') : ''}
      ${j.state === 'error' && j.url ? btn('job-retry', 'もう一度') : ''}</span></div>`).join('');
  }

  async function cancelJob(job) {
    if (job.state === 'wait') { finish(job, 'cancel', ''); return; }
    try { await call('/cancel', {}); } catch (e) { showToast(`やめられませんでした：${errText(e)}`, null); }
  }

  // 範囲の欄を確かめる。だめなら理由を出して null
  function readRange() {
    const r = C.checkRange($('ar-start').value, $('ar-end').value, scene.duration);
    $('ar-range-error').textContent = r.error || '';
    $('ar-range-error').hidden = !r.error;
    return r.error ? null : r;
  }

  function saveRange() {
    const r = readRange();
    if (!r) return;
    addJob({
      url: scene.url, title: scene.title || scene.url, range: r, folder: folderFor(scene.channel),
      detail: `${C.formatTime(r.start)}〜${C.formatTime(r.end)}（長さ ${C.formatTime(r.end - r.start)}）`,
    });
  }

  // ---------- 押した時 ----------

  const around = (k, d) => C.widen(k.offset, k.offset + k.duration, CLIP_PAD, d);

  // i: 並びの番号、clip: その行のクリップ、job: その行の保存、b: 押したボタン
  const ACTS = {
    connect: () => connect(true),
    start: startServer,
    kind: ({ b }) => { prefSet('archiveKind', b.dataset.kind); renderSaveDir(); },
    'pick-dir': pickDir,
    person: ({ b }) => pickPerson(b.dataset.who),
    side: ({ b }) => pickSide(b.dataset.side),
    pick: ({ i }) => openChannel(picker[i]),
    tab: ({ b }) => {
      channel.tab = b.dataset.tab;
      if (channel.tab === 'clips' && !channel.clips) loadChannelClips(); else renderList();
    },
    video: ({ i }) => openScene({ ...channel.videos[i], platform: channel.platform, url: videoUrl(channel, channel.videos[i]), channel: channel.name, handle: channel.handle }),
    'more-videos': loadVideos,
    'more-clips': () => { channel.clips.shown += LIST_STEP; renderList(); },
    'more-scene': () => { scene.shown += LIST_STEP; renderSceneList(); },
    'clip-open': ({ clip }) => openScene({
      platform: 'twitch', id: plainId(clip.videoId), url: `https://www.twitch.tv/videos/${plainId(clip.videoId)}`, title: clip.videoTitle, channel: channel.name, handle: channel.handle,
    }, around(clip, 0)),
    'clip-range': ({ clip }) => setPick(around(clip, scene.duration)),
    'clip-play': ({ clip }) => preview({ platform: 'twitch', kind: 'clip', id: clip.slug, url: `https://clips.twitch.tv/${clip.slug}`, title: clip.title }),
    'play-scene': () => previewScene(0),
    'play-from': ({ b }) => {
      const at = scene[b.dataset.side];
      if (at === null) { showToast('先に時間を入れてください', null); return; }
      previewScene(b.dataset.side === 'end' ? Math.max(0, at - END_LEAD) : at);
    },
    now: ({ b }) => { if (nowAt !== null) setPick({ start: scene.start, end: scene.end, [b.dataset.side]: Math.floor(nowAt) }); },
    nudge: ({ b }) => nudge(b.dataset.side, Number(b.dataset.step)),
    'peak-play': ({ i }) => previewScene(scene.highlights.peaks[i].start),
    stop: stopPreview,
    back: () => { closeScene(); renderList(); scrollTo(0, listY); },
    sort: ({ b }) => {
      if (b.closest('#ar-detail')) { prefSet('archiveSceneSort', b.dataset.sort); scene.shown = LIST_STEP; renderSceneList(); return; }
      prefSet('archiveSort', b.dataset.sort);
      channel.clips.shown = LIST_STEP;
      renderList();
    },
    'clip-save': ({ clip, b }) => addJob({
      clip: clip.slug, url: `https://clips.twitch.tv/${clip.slug}`, title: clip.title, detail: `クリップ ${Math.round(clip.duration)} 秒`,
      folder: folderFor(b.closest('#ar-detail') ? scene.channel : channel.name),
    }),
    'scene-tab': ({ b }) => { scene.tab = b.dataset.tab; scene.shown = LIST_STEP; renderSceneList(); },
    chapter: ({ i }) => setPick(chapterRange(scene.chapters[i])),
    peak: ({ i }) => setPick(scene.highlights.peaks[i]),
    highlights: startHighlights,
    widen: () => { const r = readRange(); if (r) setPick(C.widen(r.start, r.end, CLIP_PAD, scene.duration)); },
    'save-range': saveRange,
    'save-all': () => addJob({
      url: scene.url, title: scene.title || scene.url, detail: '全部', whole: true, id: scene.id, platform: scene.platform, folder: folderFor(scene.channel),
    }),
    'job-open': ({ job }) => openLocalFile(job.file),
    'job-folder': ({ job }) => openLocalFile(parentOf(job.file)),
    'job-copy': ({ job }) => copyPath(job.file),
    'job-cancel': ({ job }) => cancelJob(job),
    'job-retry': ({ job }) => {
      jobs = jobs.filter((j) => j !== job);
      const { key, state: st, percent, text, ...rest } = job;
      addJob(rest);
    },
  };

  function onClick(e) {
    const b = e.target.closest('[data-ar]');
    if (b) {
      const slug = b.closest('[data-slug]')?.dataset.slug;
      const key = b.closest('[data-job]')?.dataset.job;
      const clips = b.closest('#ar-detail') ? scene?.clips : channel?.clips?.list;
      ACTS[b.dataset.ar]({ b, i: Number(b.dataset.i), clip: slug && clips.find((k) => k.slug === slug), job: key && jobs.find((j) => j.key === key) });
      return;
    }
    const line = e.target.closest('#ar-line');
    if (!line) return;
    const rect = line.getBoundingClientRect();
    const rate = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
    setPick(C.pickOnLine(scene, Math.round(rate * scene.duration)));
  }

  function onChange({ target: t }) {
    if (t.id === 'ar-start' || t.id === 'ar-end') tidyTimes();
    else if (t.id === 'ar-dir') {
      if (t.value.trim() && !C.isFolderPath(t.value)) showToast('保存先は E:\\Video のように、ドライブから入れてください', null);
      else prefSet('archiveDir', C.saveFolder(t.value, ''));
      t.value = saveDir();
    } else if (t.id === 'ar-client') {
      autoClient = null;
      prefSet('archiveClient', t.value);
      renderSaveDir();
    } else if (t.id === 'ar-split') {
      prefSet('archiveSplit', t.checked ? '1' : '0');
    } else if (t.id === 'ar-platform') {
      prefSet('archivePlatform', t.value);
    } else if (t.id === 'ar-period') {
      channel.period = t.value;
      if (t.value === 'custom' && !channel.from) { channel.from = addDays(todayStr(), -7); channel.to = todayStr(); }
      loadChannelClips();
    } else if (t.id === 'ar-from' || t.id === 'ar-to') {
      channel[t.id === 'ar-from' ? 'from' : 'to'] = t.value;
      loadChannelClips();
    }
  }

  // 手で打っている間は欄を書き換えず、線と長さだけ直す
  function onInput({ target: t }) {
    if (t.id === 'ar-q' && person) { person = side = ''; renderPeople(); } // 文字で探す時は、人の選択を外す
    if (t.id !== 'ar-start' && t.id !== 'ar-end') return;
    scene.start = C.parseClock($('ar-start').value);
    scene.end = C.parseClock($('ar-end').value);
    renderPick();
  }

  // 打ち終わったら 1:23:45 の形に直す。読めない文字は消さずに残す
  function tidyTimes() {
    for (const side of ['start', 'end']) if (scene?.[side] != null) $(`ar-${side}`).value = C.formatTime(scene[side]);
  }

  // 時間の欄のキー：↑↓ は 1 秒（Shift で 10 秒）、Enter は開始 → 終了へ進む
  function onKey(e) {
    const field = { 'ar-start': 'start', 'ar-end': 'end' }[e.target.id];
    if (!field || e.isComposing) return;
    if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
      e.preventDefault();
      nudge(field, (e.key === 'ArrowUp' ? 1 : -1) * (e.shiftKey ? 10 : 1));
    } else if (e.key === 'Enter') {
      e.preventDefault();
      tidyTimes();
      if (field === 'start') $('ar-end').select(); else e.target.blur();
    }
  }

  function init() {
    // 動画を取るのは PC の仕事なので、ほかの端末ではタブを出さない
    $('tabs').querySelector('[data-tab="archive"]').hidden = !canOpenLocal();
    $('yt-section').hidden = !canOpenLocal();
    $('ar-platform').value = prefGet('archivePlatform', 'twitch');
    const view = $('view-archive');
    view.addEventListener('click', onClick);
    view.addEventListener('change', onChange);
    view.addEventListener('input', onInput);
    view.addEventListener('keydown', onKey);
    window.addEventListener('message', onPlayer);
    $('ar-search').addEventListener('submit', (e) => { e.preventDefault(); search($('ar-q').value); });
  }

  // タブを開いた時と、データが変わった時に呼ばれる（打っている欄は作り直さない）
  function render() {
    renderPeople();
    renderSaveDir();
    ready();
  }

  const ready = () => { if (server.state === 'unknown') connect(); };

  return { init, render, stopPreview, ready, isReady, setupHtml, act: (key) => ACTS[key]({}), request: call, errText, avatarOf, pickFolder };
})();
