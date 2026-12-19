// クライアントの設定（0.47.0）：YouTube・X・Twitch のリンク、アイコンに使う所、配信の素材の保存先
// 名前で探すのとフォルダを選ぶのは、この PC の配信サーバー（archive.js と同じ物）がする。リンクは手でも入れられる

const ClientSetup = (() => {
  const ORDER = ['youtube', 'twitch', 'x'];     // X は YouTube・Twitch で見つけた人の紹介欄からも探すので最後
  const KINDS = { short: 'ショート', long: 'ロング' };
  const X_ICONS = 2;                            // X の候補でアイコンを取りに行く数（取れる回数に 1 日の上限がある）

  let name = '';            // 開いているクライアント
  let found = {};           // { youtube: { list, note }, … } 名前検索の結果
  let searchNo = 0;         // 古い検索の返事を捨てるための番号

  const idOf = (type) => parseSocial(type, clientLinks(name)[type]);
  const sameId = (a, b) => (a ?? '').replace(/^@/, '').toLowerCase() === (b ?? '').replace(/^@/, '').toLowerCase();

  // 検索で見つけたチャンネル → 保存するリンク
  function linkOf(type, handle) {
    const id = handle.replace(/^@/, '');
    if (type === 'x') return `https://x.com/${id}`;
    if (type === 'twitch') return `https://www.twitch.tv/${id}`;
    return /^UC[\w-]{22}$/.test(handle) ? `https://www.youtube.com/channel/${handle}` : `https://www.youtube.com/@${id}`;
  }

  // ---------- 開く・描く ----------

  function open(client) {
    name = client;
    found = {};
    searchNo++;
    $('cs-title').textContent = name;
    const pc = canOpenLocal();
    // 打っている欄が消えないよう、骨組みは開いた時だけ作り、あとは部分ごとに描き直す
    $('cs-body').innerHTML = `
      ${pc ? `<div class="cs-server" id="cs-server" hidden></div>
        <form class="cs-search" id="cs-search" autocomplete="off">
          <input id="cs-q" value="${esc(name)}" aria-label="探す名前">
          <button type="submit" class="primary">名前で探す</button></form>` : ''}
      ${ORDER.map((type) => `<div class="cs-social">
        <label for="cs-link-${type}">${SOCIAL[type]}</label>
        <div class="cs-link"><input type="url" inputmode="url" id="cs-link-${type}" data-cs-link="${type}" placeholder="${SOCIAL_PLACEHOLDER[type]}">
          <button type="button" class="small cs-use" data-cs="use" data-type="${type}"></button></div>
        <div id="cs-found-${type}"></div></div>`).join('')}
      <div class="cs-social"><h3>配信の素材の保存先</h3>
        ${pc ? '<p class="muted">「配信」タブでこのクライアントを選ぶと、ここに保存します。</p><div id="cs-folders"></div>'
    : '<p class="muted">名前で探すのと保存先は、PC で開いた時に使えます。</p>'}</div>`;
    refresh();
    $('client-setup').showModal();
    if (pc) Archive.ready();
    autoSearch();
  }

  // データが変わった時にも呼ばれる
  function refresh() {
    if (!name) return;
    $('cs-icon').innerHTML = clientIconHtml(name, 'big');
    const now = clientIconSrc(name) ? state.settings.clientIcons[name].from : '';
    for (const type of ORDER) {
      const input = $(`cs-link-${type}`);
      if (document.activeElement !== input) input.value = clientLinks(name)[type] ?? '';
      const id = idOf(type);
      const use = $('cs-body').querySelector(`.cs-use[data-type="${type}"]`);
      const src = now === type ? clientIconSrc(name) : id ? cachedIcon(type, id) : '';
      use.innerHTML = `${src ? `<img class="client-icon" src="${src}" alt="">` : ''}${now === type ? 'アイコンに使用中' : 'アイコンに使う'}`;
      use.classList.toggle('on', now === type);
      use.disabled = !id;
      use.title = id ? '' : `${SOCIAL[type]} のリンクを入れると選べます`;
      renderFound(type);
    }
    renderServer();
    renderFolders();
  }

  function renderFound(type) {
    const f = found[type];
    const picked = idOf(type);
    $(`cs-found-${type}`).innerHTML = !f ? '' : f.list.map((c, i) => {
      const src = /^(https:\/\/|data:image\/)/.test(c.avatar || '') ? c.avatar : '';
      const on = picked && sameId(picked, c.handle);
      return `<button type="button" class="cs-cand ${on ? 'on' : ''}" data-cs="pick" data-type="${type}" data-i="${i}">
        ${src ? `<img class="client-icon" src="${esc(src)}" alt="" referrerpolicy="no-referrer">` : '<span class="noimg"></span>'}
        <span><b>${esc(c.name || c.handle)}</b><small>${esc(c.handle)}${c.from ? `・${esc(c.from)}` : ''}</small></span>
        <span class="muted">${on ? '選択中' : '選ぶ'}</span></button>`;
    }).join('') + (f.note ? `<p class="muted">${esc(f.note)}</p>` : '');
  }

  function renderServer() {
    const box = $('cs-server');
    if (!box) return;
    const html = Archive.setupHtml();
    box.hidden = !html;
    box.innerHTML = html;
    $('cs-search').hidden = !!html;
  }

  function renderFolders() {
    const box = $('cs-folders');
    if (!box) return;
    const ok = Archive.isReady();
    box.innerHTML = Object.entries(KINDS).map(([kind, label]) => {
      const path = folderOf(name, kind);
      return `<div class="cs-folder"><b>${label}</b><span class="${path ? '' : 'muted'}">${path ? esc(path) : 'まだ決めていません'}</span>
        ${path ? `<button type="button" class="small" data-cs="clear-folder" data-kind="${kind}">外す</button>` : ''}
        <button type="button" class="small" data-cs="pick-folder" data-kind="${kind}" ${ok ? '' : 'disabled title="配信サーバーにつなぐと選べます"'}>${path ? '変える' : 'フォルダを選ぶ'}</button></div>`;
    }).join('');
  }

  // 配信サーバーの様子が変わった時（archive.js から）
  function onServer() {
    if (!name) return;
    renderServer();
    renderFolders();
    autoSearch();
  }

  // ---------- 名前で探す ----------

  // リンクがまだ 1 つも無いクライアントは、開いた時に自動で探す
  function autoSearch() {
    if (name && Archive.isReady() && !Object.keys(found).length && !ORDER.some(idOf)) search();
  }

  async function search() {
    const word = $('cs-q').value.trim();
    if (!word) return;
    const my = ++searchNo;
    for (const type of ORDER) { found[type] = { list: [], note: '探しています…' }; renderFound(type); }
    await Promise.all(['youtube', 'twitch'].map((type) => find(type, word, my)));
    if (my === searchNo) await findX(word, my);
  }

  async function find(type, word, my, known) {
    let next;
    try {
      const { channels = [] } = await Archive.request('/channels', { keyword: word, platform: type, known });
      // 名前か ID がぴったり同じ人を先に（並べ替えは同じ順位なら元の順のまま）
      const exact = (c) => (sameId(c.handle, word) || (c.name ?? '').trim().toLowerCase() === word.toLowerCase() ? 0 : 1);
      channels.sort((a, b) => exact(a) - exact(b));
      next = { list: channels.slice(0, 5), note: channels.length ? '' : `「${word}」は見つかりませんでした。リンクは手でも入れられます` };
    } catch (e) {
      next = { list: [], note: `探せませんでした：${Archive.errText(e)}` };
    }
    if (my !== searchNo) return; // 待つ間に別の人を開いた・探し直した
    found[type] = next;
    renderFound(type);
  }

  // X は検索だけでは見つけにくいので、YouTube・Twitch の紹介欄（選んだ物、無ければ先頭の候補）も見る
  async function findX(word, my) {
    const guess = (type) => idOf(type) ?? found[type]?.list[0]?.handle;
    found.x = { list: [], note: '探しています…' };
    renderFound('x');
    await find('x', word, my, { youtube: guess('youtube'), twitch: guess('twitch') });
    if (my !== searchNo) return;
    for (const c of found.x.list.slice(0, X_ICONS)) {
      try { c.avatar = await fetchIcon('x', c.handle.replace(/^@/, '')); } catch { continue; }
      if (my !== searchNo) return;
      renderFound('x');
    }
  }

  // ---------- 変える ----------

  async function setLink(type, value, avatar) {
    const ok = await saveClientLink(name, type, value, avatar);
    renderAll();
    return ok;
  }

  async function pick(type, i) {
    const c = found[type].list[i];
    const my = searchNo;
    await setLink(type, linkOf(type, c.handle), type === 'x' ? '' : c.avatar);
    // 本人のチャンネルが決まったので、X の候補をその紹介欄から探し直す
    if (type !== 'x' && my === searchNo && !idOf('x')) findX($('cs-q').value.trim() || name, ++searchNo);
  }

  const folderOf = (client, kind) => state.settings?.clientFolders?.[client]?.[kind] ?? '';

  function setFolder(client, kind, path) {
    const all = state.settings?.clientFolders ?? {};
    updateSettings({ clientFolders: { ...all, [client]: { ...(all[client] ?? {}), [kind]: path } } });
    renderAll();
  }

  // エクスプローラーで選んで決める。選ばずに閉じたら変えない（配信タブからも使う）
  async function pickFolder(client, kind) {
    const other = kind === 'short' ? 'long' : 'short';
    const path = await Archive.pickFolder(folderOf(client, kind) || folderOf(client, other), `${client}の${KINDS[kind]}の保存先`);
    if (!path) return;
    setFolder(client, kind, path);
    showToast(`「${client}」の${KINDS[kind]}の保存先を決めました`, null);
  }

  // ---------- 押した時 ----------

  function onClick(e) {
    if (e.target === $('client-setup')) { $('client-setup').close(); return; }
    const server = e.target.closest('[data-ar]');
    if (server) { Archive.act(server.dataset.ar); return; }
    const b = e.target.closest('[data-cs]');
    if (!b) return;
    const { cs, type, kind, i } = b.dataset;
    if (cs === 'use') chooseClientIcon(name, type).then(renderAll);
    else if (cs === 'pick') pick(type, Number(i));
    else if (cs === 'pick-folder') pickFolder(name, kind);
    else if (cs === 'clear-folder') setFolder(name, kind, '');
  }

  async function onChange({ target: t }) {
    const type = t.dataset.csLink;
    if (!type) return;
    const client = name;
    if (!await setLink(type, t.value.trim()) && client === name) t.value = clientLinks(name)[type] ?? '';
  }

  function init() {
    const d = $('client-setup');
    d.addEventListener('click', onClick);
    d.addEventListener('change', onChange);
    d.addEventListener('submit', (e) => { e.preventDefault(); search(); });
    d.addEventListener('close', () => { name = ''; searchNo++; });
    $('client-setup-close').addEventListener('click', () => d.close());
  }

  return { init, open, refresh, onServer, folderOf, pickFolder, KINDS };
})();
