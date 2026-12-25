// プライベート表示（0.27.0）
// 画面共有の時に、クライアントの名前・案件名（0.53.1）・編集者と外注先の名前（0.65.0）・金額・自分の名前や住所などの入力欄・動画のサムネイル（0.64.0）を見せない。データは変えず、画面の文字だけを伏せる。
// オフに戻すと、伏せた文字は元に戻る（伏せた後にアプリが書き換えた所は、アプリの新しい文字のまま）。
// 入力欄とサムネイルは style.css で隠す。欄を足したら、隠すか、tools/private_check.js の「隠さなくてよい欄」に入れる。
// 請求書の用紙（#invoice-paper）は文字を変えずにぼかすだけ（PDF は用紙の写しから作るため）。

const PRIVATE_MASK_NAME = '●●●';
const PRIVATE_MASK_MONEY = '¥•••';
const PRIVATE_MASK_TITLE = '••••••';
const PRIVATE_MONEY_RE = /¥-?[\d,]+/g;

const privateState = {
  on: false,
  observer: null,
  masked: [],    // [{ node, attr, original, shown }]（attr が null なら文字のノード）
  names: [],     // 伏せるクライアント名（長い順）
  titles: [],    // 伏せる案件名（長い順・0.53.1）
  shortRe: null, // 2 文字までの編集者・外注先の名前（前後に区切りがある所だけ伏せる・0.65.0）
};

const isPrivate = () => privateState.on;

// 伏せるクライアント名：案件・宛名・単価にある名前をすべて。自分の名前・活動名も同じ扱い（ファイル名などに出る・0.64.0）
function privateClientNames() {
  const set = new Set(state.projects.map((p) => p.client));
  for (const k of Object.keys(state.settings?.addressees ?? {})) set.add(k);
  for (const k of Object.keys(state.settings?.clientPrices ?? {})) set.add(k);
  for (const q of state.quotes?.values() ?? []) { set.add(q.client); set.add(q.to); }
  set.add(state.settings?.myName);
  set.add(state.settings?.activityName);
  return [...set].filter((n) => n && n.trim()).sort((a, b) => b.length - a.length);
}

// 伏せる案件名（0.53.1）。短い名前（3 文字まで）は、画面の言葉（「ショート」など）まで伏せないよう、文字がその名前だけの所で伏せる
function privateTitles() {
  const set = new Set();
  for (const p of state.projects) {
    // 公開された動画の題も、案件が分かるので伏せる（0.64.0）
    for (const v of [p, p.published?.youtube, p.published?.x, ...(p.publishCheck?.cands ?? [])]) set.add((v?.title ?? '').trim());
  }
  return [...set].filter((t) => t).sort((a, b) => b.length - a.length);
}

// 伏せる編集者・外注先の名前（0.65.0）
function privateWorkerNames() {
  const set = new Set(editorNames());
  for (const c of Object.values(state.settings?.clientPrices ?? {})) set.add(c?.editor);
  for (const p of state.projects) for (const x of outsourcesOf(p)) set.add(x.to);
  return [...set].map((n) => (n ?? '').trim()).filter((n) => n).sort((a, b) => b.length - a.length);
}

// 短い名前は、画面の言葉の一部まで伏せないよう、前後が空白・かっこ・区切り・「を」・端の所だけ
function privateShortRe(names) {
  if (!names.length) return null;
  const alt = names.map((n) => n.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|');
  return new RegExp(`(^|[\\s（(「・：:、,/])(?:${alt})(?=$|[\\s）)」・：:、,/を])`, 'g');
}

function privateMaskText(s) {
  const whole = s.trim();
  if (whole && privateState.titles.includes(whole)) return s.replace(whole, PRIVATE_MASK_TITLE);
  let out = s.replace(PRIVATE_MONEY_RE, PRIVATE_MASK_MONEY);
  for (const t of privateState.titles) if (t.length >= 4 && out.includes(t)) out = out.split(t).join(PRIVATE_MASK_TITLE);
  for (const n of privateState.names) if (out.includes(n)) out = out.split(n).join(PRIVATE_MASK_NAME);
  if (privateState.shortRe) out = out.replace(privateState.shortRe, `$1${PRIVATE_MASK_NAME}`);
  return out;
}

// 伏せない所：入力欄・請求書の用紙（ぼかす）・PDF を描く裏の写し
function privateSkip(el) {
  return !el || el.closest('script,style,textarea,#invoice-paper,#invoice-pages,.pdf-holder') != null;
}

function privateMaskNode(node) {
  if (node.nodeType === Node.TEXT_NODE) {
    if (privateSkip(node.parentElement)) return;
    const s = node.nodeValue;
    const m = privateMaskText(s);
    if (m !== s) { privateState.masked.push({ node, attr: null, original: s, shown: m }); node.nodeValue = m; }
    return;
  }
  if (node.nodeType !== Node.ELEMENT_NODE || privateSkip(node)) return;
  for (const attr of ['title', 'aria-label', 'placeholder', 'label']) {
    const s = node.getAttribute(attr);
    if (!s) continue;
    const m = privateMaskText(s);
    if (m !== s) { privateState.masked.push({ node, attr, original: s, shown: m }); node.setAttribute(attr, m); }
  }
  for (const child of node.childNodes) privateMaskNode(child);
}

function privateScan(root) {
  privateState.observer?.disconnect();
  const workers = privateWorkerNames();
  privateState.names = [...new Set([...privateClientNames(), ...workers.filter((n) => n.length > 2)])].sort((a, b) => b.length - a.length);
  privateState.shortRe = privateShortRe(workers.filter((n) => n.length <= 2));
  privateState.titles = privateTitles();
  privateToggleSuggestions(true);   // オンの間に描き直された欄の候補も外す
  privateMaskNode(root);
  // 消えたノードの記録は捨てる
  privateState.masked = privateState.masked.filter((r) => r.node.isConnected);
  privateState.observer?.observe(document.body, { childList: true, subtree: true, characterData: true, attributes: true, attributeFilter: ['title', 'aria-label', 'placeholder', 'label'] });
}

function privateRestore() {
  for (const r of privateState.masked) {
    if (r.attr) { if (r.node.getAttribute(r.attr) === r.shown) r.node.setAttribute(r.attr, r.original); }
    else if (r.node.nodeValue === r.shown) r.node.nodeValue = r.original;
  }
  privateState.masked = [];
}

// クライアント・編集者・外注先の名前の候補（入力欄の下に出る一覧）は、オンの間は外す（0.27.1・0.65.0）
function privateToggleSuggestions(on) {
  const lists = ['client-options', 'editor-options', 'outsource-to-options'].map((id) => `input[list="${id}"]`).join(',');
  for (const input of document.querySelectorAll(`${lists}, input[data-private-list]`)) {
    if (on && input.getAttribute('list')) { input.dataset.privateList = input.getAttribute('list'); input.removeAttribute('list'); }
    else if (!on && input.dataset.privateList) { input.setAttribute('list', input.dataset.privateList); delete input.dataset.privateList; }
  }
}

function applyPrivate(on) {
  privateState.on = on;
  document.documentElement.classList.toggle('private', on);
  if (!on) privateToggleSuggestions(false);
  if (on) {
    if (!privateState.observer) {
      privateState.observer = new MutationObserver((list) => {
        if (!privateState.on) return;
        const roots = new Set();
        for (const m of list) roots.add(m.type === 'childList' ? m.target : m.target.nodeType === Node.TEXT_NODE ? m.target.parentNode : m.target);
        for (const r of roots) if (r) privateScan(r);
      });
    }
    privateScan(document.body);
  } else {
    privateState.observer?.disconnect();
    privateRestore();
  }
  if (state.detailId) renderDetail(); // 開いている詳細の動画を、消す・出す
  const btn = $('btn-private');
  if (btn) {
    btn.classList.toggle('on', on);
    btn.title = on ? 'プライベート表示をやめる（クライアント・編集者・外注先の名前、案件名、金額、サムネイルを出す）' : 'プライベート表示（画面共有の時にクライアント・編集者・外注先の名前、案件名、金額、サムネイルを隠す）';
    btn.setAttribute('aria-label', btn.title);
    btn.setAttribute('aria-pressed', on ? 'true' : 'false');
  }
  for (const b of document.querySelectorAll('#private-seg [data-private]')) b.classList.toggle('active', (b.dataset.private === 'on') === on);
}

// 端末ごとに覚える（同期しない。画面共有するのはその端末だけなので）
function setPrivate(on) {
  prefSet('private', on ? '1' : '0');
  applyPrivate(on);
  showToast(on ? 'プライベート表示：名前（編集者・外注先も）・案件名・金額・サムネイルを隠しました' : 'プライベート表示をやめました', null);
}
