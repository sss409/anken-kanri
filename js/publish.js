// 公開の記録（0.40.0。0.41.0 で X も自動で見る）：納品した動画が、クライアントの YouTube・X に出たか
//   published    … 決まった物。{ by: 'auto'|'hand', youtube?: { id, url, title, at }, x?: { id, url, title, at }, none?: true（公開しない）, not?: [違うと言われた動画の id] }
//   publishCheck … PC の見張り（反応分析部の pub_watch.py）だけが書く。{ since: 最後の提出か完了の日, cands: [{ id, url, title, at, like?: [投稿の文で案件の内容と似ている言葉] }], noFile?: true（提出ファイルの記録が無く、動画の長さで確かめられない）, x?: X を 'ok' 見られている・'down' 確かめられていない（無ければ見ていない） }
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
  if (p.publishCheck.noFile) return '<span class="publish-tag off" title="提出した動画の記録が無く、長さで確かめられない。案件の詳細で URL を貼れる">公開 未確認</span>';
  const days = p.publishCheck.since ? diffDays(p.publishCheck.since, todayStr()) : 0;
  return `<span class="publish-tag off" title="提出（完了）から数えた日数。${publishMissing(p)}">未公開${days > 0 ? ` ${days}日` : ''}</span>`;
}

// 案件の詳細の「公開」の節
function publishSection(p) {
  const btn = (act, label, id = '') => `<button type="button" class="ghost small" data-publish="${act}" data-id="${p.id}" data-video="${esc(id)}">${label}</button>`;
  const item = (v, head, btns) => `<li class="delivery-item">
      <div class="delivery-head">${head}<span class="muted">${v.at ? shortDate(v.at) : '公開日は見張りが後で入れる'}</span></div>
      ${v.title ? `<div class="delivery-name">${esc(v.title)}</div>` : ''}
      ${v.like?.length ? `<div class="muted">似ている所: ${v.like.map((w) => `「${esc(w)}」`).join('')}</div>` : ''}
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
      <input type="url" inputmode="url" id="publish-url" data-for="${p.id}" placeholder="YouTube か X の動画の URL を貼る" aria-label="公開した動画の URL">
      ${btn('add', '入れる')}
      ${none ? btn('watch', '公開を待つに戻す') : on.length ? '' : btn('none', '公開しない')}
    </div>`;
}

// 押した操作 → 新しい published（変えられない時は null）
function nextPublished(p, act, videoId, url) {
  const cur = { ...(p.published ?? {}), by: 'hand' };
  const refuse = (id) => [...new Set([...(cur.not ?? []), id])];
  if (act === 'none') return { by: 'hand', none: true, ...(cur.not ? { not: cur.not } : {}) };
  if (act === 'not') return { ...cur, not: refuse(videoId) };
  if (act === 'watch') { delete cur.none; return cur; }
  if (act === 'clear-youtube' || act === 'clear-x') { delete cur[act.slice(6)]; return { ...cur, not: refuse(videoId) }; }
  const cand = act === 'pick' ? (p.publishCheck?.cands ?? []).find((c) => c.id === videoId) : null;
  const v = parsePublishUrl(act === 'pick' ? cand?.url : url);
  if (!v) return null;
  delete cur.none;
  const not = (cur.not ?? []).filter((id) => id !== v.id);
  if (not.length) cur.not = not; else delete cur.not;
  return { ...cur, [v.site]: { id: v.id, url: v.url, title: cand?.title ?? '', at: cand?.at ?? null } };
}

async function handlePublish(t) {
  const p = byId(t.dataset.id);
  if (!p) return;
  const before = p.published ?? null;
  const next = nextPublished(p, t.dataset.publish, t.dataset.video, $('publish-url')?.value);
  if (!next) { showToast('YouTube の動画か X の投稿の URL を貼ってください', null); return; }
  if ($('publish-url')) $('publish-url').value = '';
  await upsert({ ...p, published: next });
  showToast('公開の記録を変えました', () => upsert({ ...byId(p.id), published: before }));
}
