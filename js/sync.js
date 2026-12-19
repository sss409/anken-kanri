// Google ドライブ（アプリ専用の見えない領域 appDataFolder）に 1 つの JSON を置いて、端末間で同期する
// 統合のルール：どの記録も項目ごとに、後から変えた方を残す（0.39.0。前は記録ごと）。削除は削除日時が更新より後なら勝つ

const SYNC_FILE = 'anken-kanri.json';
const DRIVE_SCOPE = 'https://www.googleapis.com/auth/drive.appdata';
const FILE_SCOPE = 'https://www.googleapis.com/auth/drive.file'; // Claude 連携だけで使う

// Claude 連携がオンか（オフの端末・claude-link.js を読めなかった時は、いままでどおりの同期だけ）
const linkOn = () => syncPref('claudeLink') === '1' && typeof claudeExchange === 'function';

// ---------- 統合 ----------

function newerWins(list, keyOf, stampOf) {
  const out = new Map();
  for (const r of list) {
    const cur = out.get(keyOf(r));
    if (!cur || (stampOf(r) ?? '') > (stampOf(cur) ?? '')) out.set(keyOf(r), r);
  }
  return out;
}

// いつも同じ側から取る組（半分ずつ混ざると食い違う項目）
const PROJECT_GROUPS = [['status', 'completedAt'], ['billingMonth', 'billingManual'], ['priceUnit', 'unitPrice'], ['editor', 'feeUnit']];
const WORKLOG_GROUPS = [['kind', 'isBreak']];

// 同じ記録を 2 つ受け取り、項目ごとに後から変えた方を残した物を返す（0.39.0）
// 項目の時刻（fieldAt）が新しい方。印が片方にしか無ければ印のある方、どちらにも無い・同じなら、記録全体の updatedAt が新しい方。
// a と b を入れ替えても同じ結果になる（端末どうしで書き合いが続かないように）
// fix(合わせた物, 新しい方, 古い方) は、合わせた後に食い違いを直す関数
function mergeRecord(a, b, { groups = [], split, fix } = {}) {
  const [ja, jb] = [stableJson(a), stableJson(b)];
  if (ja === jb) return a;
  const [ua, ub] = [a.updatedAt ?? '', b.updatedAt ?? ''];
  const [x, y] = ua > ub || (ua === ub && ja > jb) ? [a, b] : [b, a];
  let out = { ...x };
  for (const names of groupNames(fieldNames(x, y, split), groups)) {
    const stamp = (r) => names.reduce((t, n) => { const s = fieldStamp(r, n); return s > t ? s : t; }, '');
    if (stamp(y) > stamp(x)) for (const n of names) copyField(out, y, n);
  }
  const stamps = mergeStamps(stampsOf(x), stampsOf(y));
  // 印に足す物が無ければ元のまま（中身が同じなのに書き直さない）
  if (stableJson(stamps) !== stableJson(stampsOf(x))) out.fieldAt = stamps;
  if (fix) out = fix(out, x, y);
  if (stableJson(out) === stableJson(x)) return x;
  // 両方の変更が入った物は、どちらの元よりも新しい物として残す（項目の時刻を見ない古い版でも負けないように）
  const updatedAt = laterThan(x.updatedAt, x.updatedAt ?? '');
  return { ...out, updatedAt, ...(out.fieldAt && { fieldAt: { ...out.fieldAt, '#': updatedAt } }) };
}

function groupNames(names, groups) {
  const inGroup = new Set(groups.flat());
  return [...names.filter((n) => !inGroup.has(n)).map((n) => [n]), ...groups];
}

// from の項目を to に写す（from に無ければ to からも消す）
function copyField(to, from, name) {
  const [k, n] = splitName(name);
  if (n === undefined) { if (k in from) to[k] = from[k]; else delete to[k]; return; }
  to[k] = { ...(to[k] ?? {}) };
  if (n in (from[k] ?? {})) to[k][n] = from[k][n]; else delete to[k][n];
}

function mergeStamps(a, b) {
  const out = { ...a };
  for (const [k, t] of Object.entries(b)) if (!(out[k] >= t)) out[k] = t;
  for (const [k, t] of Object.entries(out)) if (k !== '*' && out['*'] >= t) delete out[k]; // 丸ごと入れ替えた後は、それより前の印は要らない
  return out;
}

function mergeList(a = [], b = [], keyOf, opt) {
  const out = new Map();
  for (const r of [...a, ...b]) {
    const cur = out.get(keyOf(r));
    out.set(keyOf(r), cur ? mergeRecord(cur, r, opt) : r);
  }
  return out;
}

// 請求書：発行・入金が付いていれば中身（入れた動画）を必ず残し、付いていなければ中身を外す
function fixInvoice(out, x, y) {
  if (!isActiveInvoice(out)) return out.projectIds ? { ...out, projectIds: null } : out;
  if (Array.isArray(out.projectIds)) return out;
  const ids = [x.projectIds, y.projectIds].find(Array.isArray);
  return ids ? { ...out, projectIds: ids } : out;
}

function mergeData(a, b) {
  const deleted = newerWins([...a.deleted, ...b.deleted], (d) => d.id, (d) => d.deletedAt);
  // 設定（自分の名前・振込先・クライアントごとの単価など）。項目・クライアントごとに合わせる
  const settings = a.settings && b.settings ? mergeRecord(a.settings, b.settings, { split: SETTINGS_SPLIT }) : (a.settings ?? b.settings ?? null);
  // 納期などと請求月が別々の端末で変わった時は、合わせた後の日付で請求月を決め直す（請求書に入れた物は動かさない）
  const billed = new Set([a, b].flatMap((d) => [...billedProjectIds(d.projects, d.invoices)]));
  const projects = mergeList(a.projects, b.projects, (p) => p.id, {
    groups: PROJECT_GROUPS, fix: (out, newer) => withAutoBilling(out, newer, settings, billed),
  });
  for (const [id, d] of deleted) {
    const p = projects.get(id);
    if (p && (p.updatedAt ?? '') <= d.deletedAt) projects.delete(id);
  }
  const invoices = mergeList(a.invoices, b.invoices, (r) => r.key, { fix: fixInvoice });
  // 作業枠の記録（0.21.0）・見積書（0.29.0）。古い版が書いたファイルには無いので空として扱う
  const worklogs = mergeList(a.worklogs, b.worklogs, (r) => r.id, { groups: WORKLOG_GROUPS });
  const quotes = mergeList(a.quotes, b.quotes, (r) => r.id);
  return { projects: [...projects.values()], invoices: freezeInvoices([...projects.values()], [...invoices.values()]), deleted: [...deleted.values()], worklogs: [...worklogs.values()], quotes: [...quotes.values()], settings };
}

// 中身が同じか（記録・項目の並び順は問わない）
function sameData(a, b) {
  const norm = (d) => JSON.stringify(['projects', 'invoices', 'deleted', 'worklogs', 'quotes'].map((k) =>
    [...(d[k] ?? [])].map(stableJson).sort()).concat(stableJson(d.settings ?? null)));
  return norm(a) === norm(b);
}

// ---------- Google ログイン ----------

const Sync = {
  available: false,   // クライアント ID があり、https か localhost で開いている
  status: 'off',      // off | needs-tap | needs-login | syncing | ok | error
  lastSyncAt: null,
  hooks: null,        // { getLocal, applyMerged, onStatus }
  tokenClient: null,
  fileId: null,
  running: false,
  again: false,
  timer: null,
  seen: {},           // 最後に同期した時の、ドライブのファイルの更新時刻 { data, inbox }（変わった時だけ同期するため）
  watching: false,
  refreshing: null,   // 更新用の鍵で合鍵を取り直している途中の Promise
};

function syncPref(key, value) {
  try {
    if (value === undefined) return localStorage.getItem(key);
    if (value === null) localStorage.removeItem(key); else localStorage.setItem(key, value);
  } catch { /* 保存できない環境でも動作は続ける */ }
  return null;
}

function savedTokenRecord() {
  try {
    const t = JSON.parse(syncPref('syncToken') || 'null');
    return t && t.expiresAt > Date.now() + 60_000 ? t : null;
  } catch { return null; }
}
const savedToken = () => savedTokenRecord()?.accessToken ?? null;

// ---------- ログインを 1 回で済ませる（中継あり・0.31.0） ----------
// 最初の 1 回だけ Google のログイン画面へ移り、「更新用の鍵」をもらってこの端末に残す。
// 合鍵（1 時間）が切れたら、中継（Apps Script。クライアントの秘密はそこだけにある）に更新用の鍵を渡して、裏で新しい合鍵をもらう。
const relayOn = () => typeof TOKEN_RELAY_URL === 'string' && !!TOKEN_RELAY_URL;
const savedRefresh = () => (relayOn() ? syncPref('syncRefresh') : null);
// 同期できるログインが残っているか（合鍵が生きている・または更新用の鍵がある）
const hasLogin = () => !!(savedToken() || savedRefresh());
// 中継があるのに更新用の鍵がまだ無い（いままでのログインのまま）
const needsRelayLogin = () => relayOn() && !savedRefresh();
// ログインし直しが要る時の状態（中継ありは「ログインし直す」、なしは「タップして同期」）
const reloginStatus = () => (relayOn() ? 'needs-login' : 'needs-tap');
// ログインの戻り先（index.html の有無を問わず同じにする。Google Cloud の「承認済みのリダイレクト URI」にこれを入れる）
const relayRedirect = () => location.origin + location.pathname.replace(/index\.html$/, '');

function saveAccessToken(t) {
  syncPref('syncToken', JSON.stringify({ accessToken: t.access_token, expiresAt: Date.now() + t.expires_in * 1000, scope: t.scope ?? '' }));
}

async function relayCall(body) {
  // 文字列の本文（text/plain）で送ると、前もっての確認（preflight）なしで Apps Script に届く
  const res = await fetch(TOKEN_RELAY_URL, { method: 'POST', body: JSON.stringify({ ...body, client_id: GOOGLE_CLIENT_ID }) });
  if (!res.ok) throw new Error(`ログインの中継 ${res.status}`);
  return res.json();
}

function startRelayLogin() {
  const state = Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) => b.toString(16).padStart(2, '0')).join('');
  syncPref('loginState', state);
  location.assign(`https://accounts.google.com/o/oauth2/v2/auth?${new URLSearchParams({
    client_id: GOOGLE_CLIENT_ID, redirect_uri: relayRedirect(), response_type: 'code', scope: wantedScopes(),
    access_type: 'offline', prompt: 'consent', include_granted_scopes: 'true', state,
  })}`);
}

// Google のログイン画面から戻ってきた時（URL に ?code= がある）
async function finishRelayLogin() {
  const q = new URLSearchParams(location.search);
  const code = q.get('code');
  if (!code && !q.get('error')) return;
  history.replaceState(null, '', relayRedirect() + location.hash);
  const expect = syncPref('loginState');
  syncPref('loginState', null);
  if (!relayOn()) return;
  if (!code || !expect || q.get('state') !== expect) {
    setStatus(reloginStatus(), q.get('error') === 'access_denied' ? '' : 'ログインできませんでした');
    return;
  }
  try {
    const t = await relayCall({ action: 'exchange', code, redirect_uri: relayRedirect() });
    if (t.error || !t.access_token) throw new Error(t.error_description || t.error || '合鍵が返りませんでした');
    saveAccessToken(t);
    if (t.refresh_token) {
      syncPref('syncRefresh', t.refresh_token);
      syncPref('syncRefreshScope', t.scope ?? '');
    }
    syncPref('syncEnabled', '1');
  } catch (e) {
    setStatus('error', `ログインできませんでした（${e.message}）`);
  }
}

// 使える合鍵を返す（切れていれば、更新用の鍵で裏で取り直す。同時に何度呼ばれても取り直しは 1 回）
async function ensureToken() {
  const token = savedToken();
  if (token) return token;
  if (!savedRefresh()) throw new AuthError();
  Sync.refreshing ??= (async () => {
    try {
      const t = await relayCall({ action: 'refresh', refresh_token: savedRefresh() });
      if (t.error === 'invalid_grant') { syncPref('syncRefresh', null); throw new AuthError(); } // 取り消された・6 か月使わなかった
      if (t.error || !t.access_token) throw new Error(t.error_description || t.error || '合鍵が返りませんでした');
      saveAccessToken({ ...t, scope: t.scope ?? syncPref('syncRefreshScope') });
      return t.access_token;
    } finally {
      Sync.refreshing = null;
    }
  })();
  return Sync.refreshing;
}

// Claude 連携がオンなら、マイドライブのアプリが作ったファイルだけを扱う権限（drive.file）も求める
const wantedScopes = () => (linkOn() ? `${DRIVE_SCOPE} ${FILE_SCOPE}` : DRIVE_SCOPE);
// いまの合鍵で Claude 連携ができるか（古い合鍵には範囲の記録がないので、できない扱い）
// （合鍵が切れていても、更新用の鍵をもらった時の範囲で分かる）
const grantedScope = () => savedTokenRecord()?.scope ?? (savedRefresh() ? syncPref('syncRefreshScope') : '') ?? '';
const tokenHasFileScope = () => (grantedScope() ?? '').split(' ').includes(FILE_SCOPE);

function setStatus(status, detail = '') {
  Sync.status = status;
  Sync.hooks?.onStatus(status, detail);
}

function loadGis() {
  if (window.google?.accounts?.oauth2) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const s = document.createElement('script');
    s.src = 'https://accounts.google.com/gsi/client';
    s.async = true;
    s.onload = resolve;
    s.onerror = () => reject(new Error('Google のログイン部品を読み込めませんでした（オフライン？）'));
    document.head.appendChild(s);
  });
}

function initTokenClient() {
  if (Sync.tokenClient || !window.google?.accounts?.oauth2) return;
  Sync.tokenClient = google.accounts.oauth2.initTokenClient({
    client_id: GOOGLE_CLIENT_ID,
    scope: DRIVE_SCOPE,
    callback: (resp) => {
      if (resp.error) { setStatus('error', 'ログインできませんでした'); return; }
      saveAccessToken(resp);
      syncPref('syncEnabled', '1');
      syncNow();
    },
    error_callback: (err) => {
      setStatus(syncPref('syncEnabled') ? 'needs-tap' : 'off', err?.type === 'popup_closed' ? '' : 'ログイン画面を開けませんでした');
    },
  });
}

// 起動時に呼ぶ
async function initSync(hooks) {
  Sync.hooks = hooks;
  Sync.available = !!GOOGLE_CLIENT_ID && location.protocol !== 'file:';
  if (!Sync.available) { setStatus('off'); return; }
  await finishRelayLogin();
  setStatus(syncPref('syncEnabled') ? (hasLogin() ? 'ok' : reloginStatus()) : 'off');
  try {
    await loadGis();
    initTokenClient();
  } catch (e) {
    if (syncPref('syncEnabled')) setStatus('error', e.message);
  }
  if (syncPref('syncEnabled') && hasLogin()) syncNow();
  // Google の合鍵は 1 時間で切れる。切れた後、画面のどこかを最初に押した時にログインし直して同期する
  // （同期ボタンを探して押さなくてよいように。ポップアップは押した中でしか出せないので click で拾う）
  document.addEventListener('click', autoRelogin, true);
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState !== 'visible' || !syncPref('syncEnabled')) return;
    if (hasLogin()) syncNow(); else setStatus(reloginStatus());
  });
  // ドライブの更新時刻だけを見る軽い確認（0.38.0）。Claude やほかの端末の変更があった時だけ同期する
  setInterval(() => {
    if (document.visibilityState === 'visible' || Date.now() - (Sync.lastWatch ?? 0) >= WATCH_HIDDEN_MS) watchRemote();
  }, WATCH_MS);
  // Claude 連携がオンの間は、念のため開いている間 5 分ごとに同期もする（写しを新しくする）
  setInterval(() => {
    if (document.visibilityState === 'visible' && linkOn() && syncPref('syncEnabled') && hasLogin() && tokenHasFileScope()) syncNow();
  }, 5 * 60_000);
}

const WATCH_MS = 10_000;         // 画面に出ている間の確認の間隔
const WATCH_HIDDEN_MS = 60_000;  // 裏のタブの間の確認の間隔

async function modifiedTime(id) {
  if (!id) return null;
  return (await (await drive(`https://www.googleapis.com/drive/v3/files/${id}?fields=modifiedTime`)).json()).modifiedTime ?? null;
}

// データと受け箱の更新時刻（受け箱は Claude 連携がオンの時だけ）
async function remoteStamps() {
  const [data, inbox] = await Promise.all([
    modifiedTime(Sync.fileId),
    linkOn() && tokenHasFileScope() ? modifiedTime(Link.ids?.inbox) : null,
  ]);
  return { data, inbox };
}

async function watchRemote() {
  if (Sync.watching || Sync.running || !Sync.fileId || !syncPref('syncEnabled') || !hasLogin() || !navigator.onLine) return;
  Sync.watching = true;
  Sync.lastWatch = Date.now();
  try {
    const now = await remoteStamps();
    if (!Sync.running && (now.data !== Sync.seen.data || now.inbox !== Sync.seen.inbox)) await syncNow();
  } catch (e) {
    if (e instanceof AuthError) setStatus(reloginStatus());
    else if (/ 404/.test(e.message)) await syncNow(); // ファイルが作り直された。次の同期で探し直す
  } finally {
    Sync.watching = false;
  }
}

// 同期ボタン（クリックの中で呼ぶこと。ポップアップを出すため）
function onSyncButton() {
  if (relayOn()) {
    // 更新用の鍵があり権限も足りていれば同期だけ。無ければ 1 回だけ Google のログイン画面へ
    if (savedRefresh() && (!linkOn() || tokenHasFileScope())) syncNow(); else startRelayLogin();
    return;
  }
  if (savedToken() && (!linkOn() || tokenHasFileScope())) { syncNow(); return; }
  if (!Sync.tokenClient) {
    setStatus('error', 'Google のログイン部品がまだ読み込まれていません。少し待ってからもう一度押してください');
    loadGis().then(initTokenClient).catch(() => {});
    return;
  }
  // 権限を増やすときは同意の画面を出す
  if (!linkOn()) { Sync.tokenClient.requestAccessToken({ prompt: syncPref('syncEnabled') ? '' : 'consent' }); return; } // いままでどおり
  const more = savedToken() && !tokenHasFileScope();
  Sync.tokenClient.requestAccessToken({ scope: wantedScopes(), include_granted_scopes: true, prompt: syncPref('syncEnabled') && !more ? '' : 'consent' });
}

// 合鍵が切れていたら、押した中でログインし直す（同期ボタン自体は onSyncButton が受けるので除く。1 分に 1 回まで）
function autoRelogin(e) {
  // 中継ありは裏で取り直すので要らない（ログイン画面へ勝手に移らないように）
  if (relayOn() || !Sync.available || !Sync.tokenClient || !syncPref('syncEnabled') || savedToken()) return;
  if (e.target?.closest?.('#btn-sync')) return;
  if (Date.now() - (Sync.lastAutoLogin ?? 0) < 60_000) return;
  Sync.lastAutoLogin = Date.now();
  onSyncButton();
}

function stopSync() {
  const revoke = (t) => fetch(`https://oauth2.googleapis.com/revoke?token=${encodeURIComponent(t)}`, { method: 'POST', mode: 'no-cors' }).catch(() => {});
  const token = savedToken();
  if (token) revoke(token);
  if (savedRefresh()) revoke(savedRefresh());
  syncPref('syncRefresh', null);
  syncPref('syncRefreshScope', null);
  syncPref('syncToken', null);
  syncPref('syncEnabled', null);
  Sync.fileId = null;
  setStatus('off');
}

// データを変えたら呼ぶ（まとめて少し後に同期）
function scheduleSync() {
  if (!Sync.available || !syncPref('syncEnabled')) return;
  if (!hasLogin()) { setStatus(reloginStatus()); return; }
  clearTimeout(Sync.timer);
  Sync.timer = setTimeout(syncNow, 1500);
}

// ---------- ドライブとのやりとり ----------

class AuthError extends Error {}

async function drive(url, opts = {}, retried = false) {
  const token = await ensureToken();
  const res = await fetch(url, { ...opts, headers: { ...opts.headers, Authorization: `Bearer ${token}` } });
  if (res.status === 401) {
    syncPref('syncToken', null);
    if (!retried && savedRefresh()) return drive(url, opts, true); // 合鍵だけ切れていた時は取り直して 1 回だけやり直す
    throw new AuthError();
  }
  if (!res.ok) throw new Error(`Google ドライブ ${res.status}`);
  return res;
}

async function findFile() {
  const q = encodeURIComponent(`name='${SYNC_FILE}'`);
  const res = await drive(`https://www.googleapis.com/drive/v3/files?spaces=appDataFolder&q=${q}&fields=files(id)`);
  return (await res.json()).files?.[0]?.id ?? null;
}

async function createFile(data) {
  const b = `anken${Date.now()}`;
  const body = `--${b}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n`
    + JSON.stringify({ name: SYNC_FILE, parents: ['appDataFolder'] })
    + `\r\n--${b}\r\nContent-Type: application/json\r\n\r\n${JSON.stringify(data)}\r\n--${b}--`;
  const res = await drive('https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&fields=id', {
    method: 'POST', headers: { 'Content-Type': `multipart/related; boundary=${b}` }, body,
  });
  return (await res.json()).id;
}

const updateFile = (id, data) => drive(`https://www.googleapis.com/upload/drive/v3/files/${id}?uploadType=media&fields=modifiedTime`, {
  method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data),
});

const EMPTY = { projects: [], invoices: [], deleted: [], worklogs: [], quotes: [], settings: null };

async function syncNow() {
  if (Sync.running) { Sync.again = true; return; }
  Sync.running = true;
  setStatus('syncing');
  try {
    Sync.fileId ??= await findFile();
    const seen = await remoteStamps(); // 中身を読む前の時刻（読んだ後に変わった物を見落とさない）
    const remote = Sync.fileId
      ? { ...EMPTY, ...(await (await drive(`https://www.googleapis.com/drive/v3/files/${Sync.fileId}?alt=media`)).json()) }
      : EMPTY;
    const local = await Sync.hooks.getLocal(); // 別の窓が書いた物も DB から合わせてから（0.29.1）
    let merged = mergeData(local, remote);
    // Claude 連携：受け箱の変更を当て、写しを書く（失敗しても普段の同期は続ける）
    if (linkOn()) {
      if (!tokenHasFileScope()) {
        Link.lastError = 'Claude 連携の許可がまだありません。ヘッダーの同期ボタンを押して、Google のログインをもう一度してください';
        Link.onChange?.();
      } else {
        try {
          merged = (await claudeExchange(merged)).data;
        } catch (e) {
          if (e instanceof AuthError) throw e;
          Link.lastError = e.message;
          linkLog('warn', `連携できませんでした：${e.message}`);
        }
      }
    }
    if (!sameData(merged, local)) await Sync.hooks.applyMerged(merged);
    const payload = { app: 'anken-kanri', version: 3, savedAt: new Date().toISOString(), ...merged };
    if (!Sync.fileId) Sync.fileId = await createFile(payload);
    else if (!sameData(merged, remote)) {
      // 読んだ後に Claude やほかの端末が書いていたら、上書きせずに読み直す（この端末の分は手元に残っている）
      if (await modifiedTime(Sync.fileId) !== seen.data) Sync.again = true;
      else seen.data = (await (await updateFile(Sync.fileId, payload)).json()).modifiedTime ?? null;
    }
    Sync.seen = seen;
    Sync.lastSyncAt = new Date();
    // 中継を入れたのに、まだいままでのログインのまま → 1 回ログインし直してもらう（同期は今の合鍵で続く）
    if (needsRelayLogin()) setStatus('needs-login', '押して 1 回ログインし直すと、次からはログインが要らなくなります');
    else setStatus('ok');
  } catch (e) {
    if (/ 404/.test(e.message)) Sync.fileId = null; // 消えていたら次は探し直す
    if (e instanceof AuthError) setStatus(reloginStatus());
    else setStatus('error', navigator.onLine ? e.message : 'オフラインです');
  } finally {
    Sync.running = false;
    if (Sync.again) { Sync.again = false; scheduleSync(); }
  }
}
