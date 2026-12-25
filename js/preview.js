// 案件の詳細の動画のプレビュー（0.68.0）
//   PC … 提出した動画を、この PC の中だけで動くサーバー（tools/open-file/preview_server.pyw）から受け取って再生する。
//        サーバーは「プレビューを出す」で受け口（anken-open:）が裏に起こす。動いていれば、詳細を開いた時にそのまま出す
//   スマホ … PC の動画は見られないので、公開した YouTube があればそれを出す
// 枠の形は、読み込む前は案件の種類（ショートは縦・ロングは横）、読み込んだ後は動画の本当の縦横に合わせる
const Preview = (() => {
  const SERVER = 'http://127.0.0.1:8097';
  const PLAYABLE = /\.(mp4|m4v|mov|webm)$/i;
  const START_TRIES = 20; // 起こしてから待つ回数（1 秒ごと）
  const pick = { id: null, at: 0 };  // 見ている案件と、選んだ動画の番目
  let token = '';
  let turn = 0; // 待っている間に別の動画・案件へ移ったら、古い返事を捨てる

  const box = () => document.querySelector('#project-detail-body .pv-box');
  const isTall = (p) => p.kind === 'short';

  // 見られる動画（新しい提出が先、最後に公開した YouTube）
  function sources(p) {
    const files = canOpenLocal() ? [...deliveriesOf(p)].reverse().filter((d) => PLAYABLE.test(d.path)) : [];
    const yt = parsePublishUrl(p.published?.youtube?.url);
    return [
      ...files.map((d) => ({ type: 'file', path: d.path, label: d.label || '提出', note: deliveryDate(d) })),
      ...(yt ? [{ type: 'youtube', videoId: yt.id, label: '公開した YouTube', note: p.published.youtube.at ? shortDate(p.published.youtube.at) : '' }] : []),
    ];
  }

  const current = (p) => sources(p)[pick.at] ?? sources(p)[0];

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
    if (pick.id !== p.id) Object.assign(pick, { id: p.id, at: 0 });
    const list = sources(p);
    const buttons = openButtons(p, current(p));
    if (!list.length && !buttons) return '';
    const key = JSON.stringify([p.id, p.kind, isPrivate(), buttons, list]);
    return `<section class="pd-sec pv-box" data-key="${esc(key)}"><h3>動画</h3>
      <div class="pv-layout${isTall(p) ? ' tall' : ''}">
        ${list.length ? '<div class="pv-stage"></div>' : ''}
        <div class="pv-side"></div>
      </div></section>`;
  }

  function sideHtml(p) {
    const list = sources(p);
    const src = current(p);
    const picks = list.map((s, i) => `<button type="button" class="small ${s === list[pick.at] ? 'active' : 'ghost'}" data-pv="pick" data-at="${i}" aria-pressed="${i === pick.at}">${esc(s.label)}${s.note ? ` <span class="pv-note">${s.note}</span>` : ''}</button>`);
    const none = canOpenLocal() && !deliveriesOf(p).length ? '<p class="muted pv-text">提出した動画は、まだ見つかっていません。</p>' : '';
    return `${picks.length > 1 ? `<div class="pv-picks" role="group" aria-label="見る動画">${picks.join('')}</div>` : ''}
      ${src?.type === 'file' ? `<div class="delivery-name">${esc(fileNameOf(src.path))}</div>` : none}
      <div class="pv-btns">${openButtons(p, src)}</div>`;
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
    show(p);
  }

  function show(p) {
    turn += 1;
    const el = box();
    el.querySelector('.pv-side').innerHTML = sideHtml(p);
    const stage = el.querySelector('.pv-stage');
    if (!stage) return;
    release(stage);
    setShape(stage, ...(isTall(p) ? [9, 16] : [16, 9]));
    const src = current(p);
    if (isPrivate()) message('プライベート表示の間は出しません');
    else if (src.type === 'youtube') playYoutube(stage, src);
    else connect(src);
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

  // 動いていればそのまま出す。動いていなければ、押した時（ask）だけ起こす
  async function connect(src, ask = false) {
    const mine = turn;
    const perm = await permission();
    if (mine !== turn) return;
    if (perm === 'denied') { message(DENIED, 'もう一度'); return; }
    if (perm === 'prompt' && !ask) { message('この PC の動画を、ここで再生します', START); return; }
    if (ask) message(perm === 'prompt' ? 'ブラウザが聞いてきたら、許可してください…' : '準備しています…');
    const ok = await reach(ask, perm === 'prompt' ? 0 : 3000, mine);
    if (mine !== turn) return;
    if (ok) playFile(src, ask);
    else if (!ask) message('この PC の動画を、ここで再生します', START);
    else if (await permission() === 'denied') message(DENIED, 'もう一度');
    else message('プレビューの準備ができませんでした。ブラウザに「anken-open を開きますか？」と出たら、開いてください。', 'もう一度');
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
    if (b.dataset.pv === 'pick') { pick.at = Number(b.dataset.at); show(p); return; }
    turn += 1;
    connect(current(p), true);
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
