// 案件の詳細の動画のプレビュー（0.68.0）
//   PC … いちばん新しい動画（自動編集の版・提出・書き出し。0.69.0）を、この PC の中だけで動くサーバー（tools/open-file/preview_server.pyw）から受け取って再生する。
//        サーバーは「プレビューを出す」で受け口（anken-open:）が裏に起こす。動いていれば、詳細を開いた時にそのまま出す
//   スマホ … PC の動画は見られないので、公開した YouTube があればそれを出す
// 枠の形は、読み込む前は案件の種類（ショートは縦・ロングは横）、読み込んだ後は動画の本当の縦横に合わせる
const Preview = (() => {
  const SERVER = 'http://127.0.0.1:8097';
  const PLAYABLE = /\.(mp4|m4v|mov|webm)$/i;
  const START_TRIES = 20; // 起こしてから待つ回数（1 秒ごと）
  const pick = { id: null, key: '' };  // 見ている案件と、選んだ動画（空ならいちばん新しい物）
  const found = { id: null, list: null }; // サーバーが探した、いまこの PC にある動画（新しい順）。まだなら null
  let token = '';
  let turn = 0; // 待っている間に別の動画・案件へ移ったら、古い返事を捨てる

  const box = () => document.querySelector('#project-detail-body .pv-box');
  const isTall = (p) => p.kind === 'short';

  // 同期で届いている提出の動画だけの一覧（サーバーに聞く前・聞けない時に使う）
  const syncedFiles = (p) => [...deliveriesOf(p)].reverse();

  // 見られる動画（この PC の動画を新しい順に、最後に公開した YouTube）
  function sources(p, files = found.id === p.id && found.list ? found.list : syncedFiles(p)) {
    const yt = parsePublishUrl(p.published?.youtube?.url);
    return [
      ...(canOpenLocal() ? files : []).filter((d) => PLAYABLE.test(d.path)).map((d) => ({ type: 'file', key: d.path, path: d.path, label: d.label || '提出', note: deliveryDate(d) })),
      ...(yt ? [{ type: 'youtube', key: yt.id, videoId: yt.id, label: '公開した YouTube', note: p.published.youtube.at ? shortDate(p.published.youtube.at) : '' }] : []),
    ];
  }

  function current(p) {
    const list = sources(p);
    return list.find((s) => s.key === pick.key) ?? list[0];
  }

  // フォルダ・動画を開くボタン（スマホでは開けないので出さない。パスのコピーは「提出した動画」の節にある）
  function openButtons(p, src) {
    if (!canOpenLocal()) return '';
    const btn = (path, label, cls) => `<button type="button" class="small ${cls}" data-open-file="${esc(path)}">${label}</button>`;
    if (src?.type === 'file') return btn(folderOf(src.path), 'フォルダを開く', 'pv-main') + btn(src.path, '動画をプレーヤーで開く', 'ghost');
    const last = deliveriesOf(p).at(-1);
    if (last) return btn(folderOf(last.path), 'フォルダを開く', 'pv-main');
    const project = projectFileOf(p);
    return project ? btn(folderOf(project), 'プロジェクトのフォルダを開く', 'ghost') : '';
  }

  // 中の作りだけを返す。動画の要素は mount が入れる。key が同じ間は、詳細を描き直しても枠ごと残す（fillDetail）
  function section(p) {
    if (pick.id !== p.id) Object.assign(pick, { id: p.id, key: '' });
    const list = sources(p, syncedFiles(p));
    if (!list.length && !canOpenLocal()) return '';
    const key = JSON.stringify([p.id, p.kind, isPrivate(), p.projectFile ?? '', list]);
    return `<section class="pd-sec pv-box" data-key="${esc(key)}"><h3>動画</h3>
      <div class="pv-layout${isTall(p) ? ' tall' : ''}">
        <div class="pv-stage"></div>
        <div class="pv-side"></div>
      </div></section>`;
  }

  function sideHtml(p) {
    const list = sources(p);
    const src = current(p);
    const looked = found.id === p.id && found.list;
    const picks = list.map((s, i) => `<button type="button" class="small ${s.key === src.key ? 'active' : 'ghost'}" data-pv="pick" data-key="${esc(s.key)}" aria-pressed="${s.key === src.key}">${esc(s.label)}${s.note ? ` <span class="pv-note">${s.note}</span>` : ''}${looked && i === 0 && s.type === 'file' ? ' <span class="pv-new">最新</span>' : ''}</button>`);
    const none = looked && !looked.length ? '<p class="muted pv-text">この案件の動画は、まだありません。自動編集・書き出し・提出のどれかができると、ここに出ます。</p>' : '';
    return `${picks.length ? `<div class="pv-picks" role="group" aria-label="見る動画">${picks.join('')}</div>` : ''}
      ${src?.type === 'file' ? `<div class="delivery-name">${esc(fileNameOf(src.path))}</div>` : none}
      <div class="pv-btns">${openButtons(p, src)}${looked ? '<button type="button" class="small ghost" data-pv="look">最新を探し直す</button>' : ''}</div>`;
  }

  function setShape(stage, w, h) {
    stage.style.setProperty('--pv-w', w);
    stage.style.setProperty('--pv-h', h);
    stage.closest('.pv-layout').classList.toggle('tall', h > w);
  }

  function message(text, button = '') {
    const stage = box()?.querySelector('.pv-stage');
    if (stage) stage.innerHTML = `<div class="pv-message">${button ? `<button type="button" class="pv-start" data-pv="start">${button}</button>` : ''}<p>${text}</p></div>`;
  }

  // 新しく置いた枠に中身を入れる
  function mount(p) {
    const el = box();
    if (!el || el.dataset.ready) return;
    el.dataset.ready = '1';
    run(p, { look: true });
  }

  // 横のボタンと、枠の形を今の動画に合わせる。見る物が無いと分かった時は枠ごと隠す
  function draw(p) {
    const el = box();
    el.querySelector('.pv-side').innerHTML = sideHtml(p);
    const stage = el.querySelector('.pv-stage');
    release(stage);
    setShape(stage, ...(isTall(p) ? [9, 16] : [16, 9]));
    stage.hidden = !current(p) && found.id === p.id && !!found.list;
    return stage;
  }

  // 出す。ask … ボタンを押した時（サーバーを起こしてよい）、look … いちばん新しい動画を探し直す
  async function run(p, { ask = false, look = false } = {}) {
    turn += 1;
    const mine = turn;
    let stage = draw(p);
    if (isPrivate()) { message('プライベート表示の間は出しません'); return; }
    if (!canOpenLocal()) { playYoutube(stage, current(p)); return; }
    if (!look && current(p)?.type === 'youtube') { playYoutube(stage, current(p)); return; }
    stage.hidden = false;
    const trouble = await connect(ask);
    if (mine !== turn) return;
    if (!trouble && look) {
      const list = await askVideos(p);
      if (mine !== turn) return;
      if (list) Object.assign(found, { id: p.id, list });
      stage = draw(p);
    }
    const src = current(p);
    if (src?.type === 'youtube' && !(trouble && ask)) playYoutube(stage, src);
    else if (trouble) message(...trouble);
    else if (src) playFile(src, ask);
    else message('動画を探せませんでした', 'もう一度');
  }

  // 読み込みを止めてから外す（外しただけでは、裏で読み続けることがある）
  function release(stage) {
    const v = stage.querySelector('video');
    if (v) { v.pause(); v.removeAttribute('src'); v.load(); }
    stage.replaceChildren();
  }

  function playYoutube(stage, src) {
    stage.innerHTML = `<iframe src="https://www.youtube.com/embed/${encodeURIComponent(src.videoId)}?playsinline=1" title="公開した動画" loading="lazy"
      referrerpolicy="strict-origin-when-cross-origin" allow="fullscreen; encrypted-media; picture-in-picture" allowfullscreen></iframe>`;
  }

  // ブラウザに、この PC のサーバーとの通信を許しているか（聞かない所では空）
  async function permission() {
    if (/^(localhost|127\.0\.0\.1)$/.test(location.hostname)) return '';
    for (const name of ['loopback-network', 'local-network-access']) {
      try { return (await navigator.permissions.query({ name })).state; } catch { /* この名前を知らないブラウザ */ }
    }
    return '';
  }

  // 合言葉をもらう。wait が 0 なら、ブラウザが許可を聞いている間も待つ
  async function askToken(wait) {
    const res = await fetch(`${SERVER}/status`, { cache: 'no-store', signal: wait ? AbortSignal.timeout(wait) : undefined });
    if (!res.ok) throw new Error(`status ${res.status}`);
    token = (await res.json()).token;
  }

  const START = '▶ プレビューを出す';
  const DENIED = 'ブラウザが、この PC の中との通信を止めています。アドレス欄の左の印から「ローカル ネットワーク」を許可してください。';

  // 動いていればそのままつなぐ。動いていなければ、押した時（ask）だけ起こす。だめなら、枠に出す言葉を返す
  async function connect(ask) {
    const mine = turn;
    const wait = ['この PC にある、いちばん新しい動画をここで再生します', START];
    const perm = await permission();
    if (mine !== turn) return wait;
    if (perm === 'denied') return [DENIED, 'もう一度'];
    if (perm === 'prompt' && !ask) return wait;
    message(perm === 'prompt' ? 'ブラウザが聞いてきたら、許可してください…' : '準備しています…');
    if (await reach(ask, perm === 'prompt' ? 0 : 3000, mine)) return null;
    if (!ask) return wait;
    if (await permission() === 'denied') return [DENIED, 'もう一度'];
    return ['プレビューの準備ができませんでした。ブラウザに「anken-open を開きますか？」と出たら、開いてください。', 'もう一度'];
  }

  // いまこの PC にある動画を探してもらう。探せなければ null（同期で届いている提出の動画だけで続ける）
  async function askVideos(p) {
    try {
      const res = await fetch(`${SERVER}/videos?${new URLSearchParams({ t: token, id: p.id })}`, { cache: 'no-store', signal: AbortSignal.timeout(20000) });
      return res.ok ? (await res.json()).videos : null;
    } catch { return null; }
  }

  async function reach(ask, wait, mine) {
    try { await askToken(wait); return true; } catch { if (!ask) return false; }
    if (await permission() === 'denied' || mine !== turn) return false;
    location.href = 'anken-open:preview-server';
    for (let i = 0; i < START_TRIES && mine === turn; i++) {
      await new Promise((r) => setTimeout(r, 1000));
      try { await askToken(2000); return true; } catch { /* まだ起きていない */ }
    }
    return false;
  }

  function playFile(src, autoplay) {
    const mine = turn;
    const stage = box()?.querySelector('.pv-stage');
    if (!stage) return;
    const v = document.createElement('video');
    Object.assign(v, { controls: true, playsInline: true, preload: 'metadata' });
    v.addEventListener('loadedmetadata', () => { if (v.videoWidth) setShape(stage, v.videoWidth, v.videoHeight); });
    v.addEventListener('error', () => { if (mine === turn) failed(src); }, { once: true });
    v.src = `${SERVER}/video?${new URLSearchParams({ t: token, path: src.path })}`;
    release(stage);
    stage.append(v);
    if (autoplay) v.play().catch(() => { /* 自動の再生が止められたら、押して再生する */ });
  }

  // 出せなかった訳を分けて知らせる：サーバーが終わっていた・ファイルが無い・ブラウザで再生できない形式
  async function failed(src) {
    const mine = turn;
    let text = 'この動画はブラウザで再生できない形式です。「動画をプレーヤーで開く」で見てください。';
    let button = '';
    try {
      await askToken(3000);
      const res = await fetch(`${SERVER}/video?${new URLSearchParams({ t: token, path: src.path })}`, { headers: { Range: 'bytes=0-0' } });
      if (res.status === 404) text = '動画が見つかりません。名前や場所が変わったか、消えています。';
    } catch {
      text = 'プレビューが止まりました';
      button = START;
    }
    if (mine === turn) message(text, button);
  }

  // 詳細の中のボタン。当てはまる物を押した時だけ動く
  function onClick(e) {
    const b = e.target.closest('[data-pv]');
    const p = b && byId(state.detailId);
    if (!p) return;
    const pickOne = b.dataset.pv === 'pick';
    if (pickOne) pick.key = b.dataset.key;
    if (b.dataset.pv === 'look') pick.key = '';
    run(p, { ask: true, look: !pickOne });
  }

  // 詳細を閉じた時・別の中身に替える時：再生と読み込みを止める
  function stop() {
    turn += 1;
    const el = box();
    const stage = el?.querySelector('.pv-stage');
    if (stage) release(stage);
    el?.remove();
  }

  return { section, mount, onClick, stop };
})();

// 詳細の中身を差し替える。プレビューの枠が前と同じなら、枠は画面に置いたまま周りだけ替える（外すと再生が止まるため）
function fillDetail(body, html) {
  const next = document.createElement('template');
  next.innerHTML = html;
  const now = body.querySelector('.pv-box');
  const same = next.content.querySelector('.pv-box');
  if (!now || now.dataset.key !== same?.dataset.key) { Preview.stop(); body.replaceChildren(next.content); return; }
  while (body.firstChild !== now) body.firstChild.remove();
  while (now.nextSibling) now.nextSibling.remove();
  while (next.content.firstChild !== same) now.before(next.content.firstChild);
  same.remove();
  body.append(next.content);
}
