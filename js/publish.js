// 公開の記録（0.40.0。0.41.0 で X も自動で見る）：納品した動画が、クライアントの YouTube・X に出たか
//   published    … 決まった物。{ by: 'auto'|'hand', youtube?: { id, url, title, at }, x?: { id, url, title, at }, none?: true（公開しない）, not?: [違うと言われた動画の id] }
//   publishCheck … PC の見張り（反応分析部の pub_watch.py）だけが書く。{ since: 最後の提出か完了の日, cands: [{ id, url, title, at, like?: [投稿の文で案件の内容と似ている言葉] }], noFile?: true（提出ファイルの記録が無く、動画の長さで確かめられない）, x?: X を 'ok' 見られている・'down' 確かめられていない（無ければ見ていない） }
//   settings.clientVideos … クライアント → 最近の動画の一覧 [{ id, url, title, at, sec?: 長さ, thumb?: X の表紙, tall?: X の縦動画なら true（0.45.0） }]（0.43.0）。見張りだけが書き、「動画から選ぶ」に出す
// 手で決めた物（by: 'hand'）は、見張りが上書きしない

const PUBLISH_SITE = { youtube: 'YouTube', x: 'X' };

// 貼られた URL → { site, id, url }。YouTube の動画と X の投稿だけ受け付ける
function parsePublishUrl(text) {
  let u;
  try { u = new URL(String(text ?? '').trim()); } catch { return null; }
  const host = u.hostname.replace(/^(www|m|mobile)\./, '');
  if (host === 'youtube.com' || host === 'youtu.be') {
    const m = host === 'youtu.be' ? /^\/([\w-]{11})(?:\/|$)/.exec(u.pathname) : /^\/(shorts|live)\/([\w-]{11})(?:\/|$)/.exec(u.pathname);
    const id = host === 'youtu.be' ? m?.[1] : m?.[2] ?? (u.pathname === '/watch' ? u.searchParams.get('v') : null);
    if (!/^[\w-]{11}$/.test(id ?? '')) return null;
    return { site: 'youtube', id, url: m?.[1] === 'shorts' ? `https://www.youtube.com/shorts/${id}` : `https://www.youtube.com/watch?v=${id}` };
  }
  if (host === 'x.com' || host === 'twitter.com') {
    const m = /^\/(\w+)\/status\/(\d+)/.exec(u.pathname);
    return m ? { site: 'x', id: m[2], url: `https://x.com/${m[1]}/status/${m[2]}` } : null;
  }
  return null;
}

const publishedSites = (p) => Object.keys(PUBLISH_SITE).filter((s) => parsePublishUrl(p.published?.[s]?.url));
const isPublishSettled = (p) => !!p.published?.none || publishedSites(p).length > 0;
// 候補は、まだ決まっていないサイトの物だけ（YouTube が決まっていても X の候補は出す）
const publishCands = (p) => (p.published?.none ? [] : (p.publishCheck?.cands ?? [])
  .filter((c) => parsePublishUrl(c.url) && !publishedSites(p).includes(parsePublishUrl(c.url).site) && !(p.published?.not ?? []).includes(c.id)));
// 完了したのに公開が見つかっていない物。見張っていない案件（publishCheck が無い）は、未公開かどうか分からないので数えない
const isUnpublished = (p) => p.status === 'done' && !!p.publishCheck && !isPublishSettled(p);

// まだ見つかっていない物の説明。X を確かめられていない時は「無い」と言わない
function publishMissing(p) {
  const x = p.publishCheck?.x;
  if (x === 'ok') return 'YouTube・X でまだ見つかっていません。';
  return `YouTube でまだ見つかっていません。${x === 'down' ? 'X は今、投稿を読めず、確かめられていません。' : ''}`;
}

// 片方だけ公開が見つかっている時の、もう片方の様子（案件の詳細に出す）
function publishOther(p) {
  const on = publishedSites(p);
  if (on.length !== 1 || !p.publishCheck || publishCands(p).length) return '';
  if (on[0] === 'x') return 'YouTube ではまだ見つかっていません。';
  return { ok: 'X ではまだ見つかっていません。', down: 'X は今、投稿を読めず、確かめられていません。' }[p.publishCheck.x] ?? '';
}

function publishLink(v, site, cls) {
  const day = v.at ? ` ${shortDate(v.at)}` : '';
  return `<a class="${cls}" href="${esc(parsePublishUrl(v.url).url)}" target="_blank" rel="noopener noreferrer" title="${esc(`${v.title || ''}\n押すと動画を開く`.trim())}">▶ ${PUBLISH_SITE[site]} 公開${day}</a>`;
}

// 一覧の案件名の横
function publishTag(p) {
  if (p.published?.none) return '';
  const sites = publishedSites(p);
  const on = sites.map((s) => publishLink(p.published[s], s, 'publish-tag on')).join('');
  const cands = publishCands(p);
  if (cands.length) return `${on}<button type="button" class="publish-tag cand" data-open-detail="${p.id}" title="この案件の動画かもしれない公開が見つかった。押すと選べる">公開の候補 ${cands.length} 本</button>`;
  if (on) return on;
  if (!isUnpublished(p)) return '';
  const open = (title, label) => `<button type="button" class="publish-tag off" data-open-detail="${p.id}" title="${title}押すと、動画を選ぶか URL を入れられる">${label}</button>`;
  if (p.publishCheck.noFile) return open('提出した動画の記録が無く、長さで確かめられない。', '公開 未確認');
  const days = p.publishCheck.since ? diffDays(p.publishCheck.since, todayStr()) : 0;
  return open(`提出（完了）から数えた日数。${publishMissing(p)}`, `未公開${days > 0 ? ` ${days}日` : ''}`);
}

// ---------- 動画から選ぶ（0.43.0） ----------

const PUBLISH_SHAPE = { long: '横動画', short: 'ショート' };
const publishPick = { id: null, site: 'youtube', shape: 'long', q: '' }; // 一覧を開いている案件と、見ているサイト・横かショートか・探す言葉

// 横動画かショートか。YouTube は URL、X は縦動画の印（tall）で分ける
const videoShape = (v) => (v.tall || parsePublishUrl(v.url)?.url.includes('/shorts/') ? 'short' : 'long');
const clientVideos = (name, site, shape) => (state.settings?.clientVideos?.[name] ?? [])
  .filter((v) => parsePublishUrl(v.url)?.site === site && (!shape || videoShape(v) === shape));
const findClientVideo = (name, id) => (state.settings?.clientVideos?.[name] ?? []).find((v) => v.id === id) ?? null;
const videoLength = (sec) => (sec > 0 ? `${Math.floor(Math.round(sec) / 60)}:${String(Math.round(sec) % 60).padStart(2, '0')}` : '');

// 表紙。YouTube は動画の id から分かる。X は見張りが控えた物（X の画像の置き場だけ）
// big は実績公開タブの大きい表示。無い動画もあるので、読めなければ data-small に替える（js/share.js の fixThumb）
function videoThumb(v, site, big = false) {
  const src = site === 'youtube' ? `https://i.ytimg.com/vi/${v.id}/mqdefault.jpg` : /^https:\/\/pbs\.twimg\.com\//.test(v.thumb ?? '') ? v.thumb : '';
  const tall = videoShape(v) === 'short';
  const large = big && site === 'youtube' ? `https://i.ytimg.com/vi/${v.id}/${tall ? 'oardefault' : 'maxresdefault'}.jpg` : '';
  return `<span class="publish-thumb${tall ? ' tall' : ''}">${src ? `<img src="${esc(large || src)}"${large ? ` data-small="${esc(src)}"` : ''} alt="" loading="lazy" referrerpolicy="no-referrer">` : ''}</span>`;
}

// 題の検索。全角・半角と大文字・小文字を区別せず、空白で区切った言葉を全部含む物
function videoMatches(v, q) {
  const flat = (s) => String(s ?? '').normalize('NFKC').toLowerCase();
  return flat(q).split(/\s+/).every((w) => flat(v.title).includes(w));
}

function publishPickList(p) {
  const { site, shape, q } = publishPick;
  const all = clientVideos(p.client, site, shape);
  if (!all.length) return `<p class="muted publish-state">${esc(p.client)} の ${PUBLISH_SITE[site]} の${PUBLISH_SHAPE[shape]}は、まだ一覧にありません。下の欄に URL を貼って入れられます。</p>`;
  const used = new Map(state.projects.filter((x) => x.id !== p.id && x.published?.[site]).map((x) => [x.published[site].id, x.title]));
  const rows = all.filter((v) => videoMatches(v, q)).map((v) => {
    const mine = p.published?.[site]?.id === v.id;
    const mark = mine ? '<span class="publish-tag on">この案件</span>' : used.has(v.id) ? `<span class="publish-used">「${esc(used.get(v.id))}」に使用中</span>` : '';
    return `<li><button type="button" class="publish-video${mine ? ' mine' : ''}" data-publish="choose" data-id="${p.id}" data-video="${esc(v.id)}"${mine ? ' disabled' : ''}>
      ${videoThumb(v, site)}
      <span class="publish-video-text"><span class="publish-video-title">${esc(v.title || '（文なし）')}</span>
      <span class="muted">${[v.at ? shortDate(v.at) : '', videoLength(v.sec)].filter(Boolean).join('・')} ${mark}</span></span></button></li>`;
  });
  return rows.length ? `<ul class="publish-videos">${rows.join('')}</ul>` : '<p class="muted publish-state">題に合う動画はありません。</p>';
}

function publishPicker(p) {
  if (publishPick.id !== p.id) return '';
  const tab = (key, label, on, count) => `<button type="button" class="small ${on ? 'active' : 'ghost'}" data-publish="list-${key}" data-id="${p.id}" aria-pressed="${on}">${label} ${count}</button>`;
  const sites = Object.keys(PUBLISH_SITE).map((s) => tab(s, PUBLISH_SITE[s], publishPick.site === s, clientVideos(p.client, s).length));
  const shapes = Object.keys(PUBLISH_SHAPE).map((s) => tab(s, PUBLISH_SHAPE[s], publishPick.shape === s, clientVideos(p.client, publishPick.site, s).length));
  return `<div class="publish-picker">
      <div class="publish-form">${sites.join('')}</div>
      <div class="publish-form">${shapes.join('')}
        <input type="search" id="publish-q" value="${esc(publishPick.q)}" placeholder="題で探す" aria-label="動画の題で探す"></div>
      <div id="publish-pick-list">${publishPickList(p)}</div></div>`;
}

// 一覧の開け閉めと、サイト・横動画かショートかの切り替え（記録は変えない）。当てはまらない操作なら false
function switchPicker(p, act) {
  if (act === 'list') {
    const on = publishedSites(p);
    // 初めは案件の種類（横動画・ショート）に合わせる
    Object.assign(publishPick, { id: publishPick.id === p.id ? null : p.id, site: on.includes('youtube') && !on.includes('x') ? 'x' : 'youtube', shape: p.kind === 'short' ? 'short' : 'long', q: '' });
  } else if (PUBLISH_SITE[act.slice(5)]) publishPick.site = act.slice(5);
  else if (PUBLISH_SHAPE[act.slice(5)]) publishPick.shape = act.slice(5);
  else return false;
  const list = document.querySelector('.publish-videos');
  if (list) list.scrollTop = 0; // 切り替えた一覧は上から見せる
  renderDetail();
  return true;
}

// 案件の詳細の「公開」の節
function publishSection(p) {
  const btn = (act, label, id = '') => `<button type="button" class="ghost small" data-publish="${act}" data-id="${p.id}" data-video="${esc(id)}">${label}</button>`;
  const item = (v, head, btns) => `<li class="delivery-item">
      <div class="delivery-head">${head}<span class="muted">${v.at ? shortDate(v.at) : '公開日は見張りが後で入れる'}</span></div>
      ${v.title ? `<div class="delivery-name">${esc(v.title)}</div>` : ''}
      ${v.like?.length ? `<div class="muted publish-like">似ている所: ${v.like.map((w) => `「${esc(w)}」`).join('')}</div>` : ''}
      <div class="delivery-btns">${btns}</div></li>`;
  const on = publishedSites(p).map((s) => item(p.published[s], publishLink({ ...p.published[s], at: '' }, s, 'publish-tag on'), btn(`clear-${s}`, 'この動画ではない', p.published[s].id)));
  const cands = publishCands(p).map((c) => item(c, `<a class="publish-tag cand" href="${esc(parsePublishUrl(c.url).url)}" target="_blank" rel="noopener noreferrer">▶ 候補を見る</a>`,
    btn('pick', 'この動画', c.id) + btn('not', '違う', c.id)));
  const none = p.published?.none;
  const state = none ? '公開しない案件にしてあります。' : isUnpublished(p) && !cands.length ? (p.publishCheck.noFile ? '提出した動画の記録が無いので、公開されたか確かめられていません。' : publishMissing(p)) : publishOther(p);
  return `
    ${state ? `<p class="muted publish-state">${state}</p>` : ''}
    ${on.length || cands.length ? `<ul class="delivery-list pd-deliveries">${on.join('')}${cands.join('')}</ul>` : ''}
    <div class="publish-form">
      <button type="button" class="small" data-publish="list" data-id="${p.id}" aria-expanded="${publishPick.id === p.id}">${publishPick.id === p.id ? '一覧を閉じる' : '動画から選ぶ'}</button>
      ${none ? btn('watch', '公開を待つに戻す') : on.length ? '' : btn('none', '公開しない')}
    </div>
    ${publishPicker(p)}
    <div class="publish-form">
      <input type="url" inputmode="url" id="publish-url" data-for="${p.id}" placeholder="YouTube か X の動画の URL を貼る" aria-label="公開した動画の URL">
      <input type="date" id="publish-at" aria-label="公開日（空なら自動で入る）" title="公開日。空なら後で自動で入る">
      ${btn('add', '手で入れる')}
    </div>`;
}

// 押した操作 → 新しい published（変えられない時は null）。typed は手で入れた { url, at }
function nextPublished(p, act, videoId, typed = {}) {
  const cur = { ...(p.published ?? {}), by: 'hand' };
  const refuse = (id) => [...new Set([...(cur.not ?? []), id])];
  if (act === 'none') return { by: 'hand', none: true, ...(cur.not ? { not: cur.not } : {}) };
  if (act === 'not') return { ...cur, not: refuse(videoId) };
  if (act === 'watch') { delete cur.none; return cur; }
  if (act === 'clear-youtube' || act === 'clear-x') { delete cur[act.slice(6)]; return { ...cur, not: refuse(videoId) }; }
  const cand = act === 'pick' ? (p.publishCheck?.cands ?? []).find((c) => c.id === videoId) : null;
  const chosen = act === 'pick' ? cand : act === 'choose' ? findClientVideo(p.client, videoId) : null;
  const v = parsePublishUrl(act === 'add' ? typed.url : chosen?.url);
  if (!v) return null;
  const known = chosen ?? findClientVideo(p.client, v.id); // 貼った URL が一覧にあれば、題と公開日もその場で入る
  delete cur.none;
  const not = (cur.not ?? []).filter((id) => id !== v.id);
  if (not.length) cur.not = not; else delete cur.not;
  return { ...cur, [v.site]: { id: v.id, url: v.url, title: known?.title ?? '', at: typed.at || known?.at || null } };
}

async function handlePublish(t) {
  const p = byId(t.dataset.id);
  if (!p || switchPicker(p, t.dataset.publish)) return;
  const act = t.dataset.publish;
  const before = p.published ?? null;
  const next = nextPublished(p, act, t.dataset.video, act === 'add' ? { url: $('publish-url')?.value, at: $('publish-at')?.value } : {});
  if (!next) { showToast('YouTube の動画か X の投稿の URL を貼ってください', null); return; }
  if (act === 'add') for (const id of ['publish-url', 'publish-at']) $(id).value = '';
  if (act === 'choose') publishPick.id = null;
  await upsert({ ...p, published: next });
  showToast('公開の記録を変えました', () => upsert({ ...byId(p.id), published: before }));
}
