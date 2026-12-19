// 同期のテスト（本物の Google ドライブにつながない）: node test_sync.cjs
// 見せかけのドライブ（メモリの中）に、アプリ（js/sync.js）と Claude 側（drive-sync.cjs）の両方をつなぎ、
// 「変わった時だけ同期する」「同時に書いても変更が消えない」を確かめる
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const vm = require('vm');

const ROOT = path.join(__dirname, '../..');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'anken-sync-日本語-'));
process.env.ANKEN_CLAUDE_CONF = path.join(tmp, 'conf');
process.env.ANKEN_LINK_DIR = path.join(tmp, 'link');
process.env.ANKEN_COMPANY = path.join(tmp, 'company');
for (const d of ['conf', 'link', 'company']) fs.mkdirSync(path.join(tmp, d));
fs.writeFileSync(path.join(tmp, 'conf/client.json'), JSON.stringify({ installed: { client_id: 'x', client_secret: 'x' } }));
fs.writeFileSync(path.join(tmp, 'conf/token.json'), JSON.stringify({ refresh_token: 'x' }));

let failed = 0;
const check = (name, ok, info = '') => { if (!ok) failed++; console.log(`${ok ? 'OK ' : 'NG '} ${name}${ok ? '' : `  ${JSON.stringify(info)}`}`); };

// ---------- 見せかけのドライブ ----------
const files = new Map(); // id → { text, at }
let clock = 0, calls = [], beforePatch = null;
const put = (id, obj) => files.set(id, { text: JSON.stringify(obj), at: `t${++clock}` });
const get = (id) => JSON.parse(files.get(id).text);
const reply = (obj, status = 200) => new Response(typeof obj === 'string' ? obj : JSON.stringify(obj), { status });

async function fakeFetch(url, opts = {}) {
  url = String(url);
  if (url.includes('oauth2')) return reply({ access_token: 'x' });
  const id = /files\/([^?]+)/.exec(url)?.[1];
  const method = opts.method ?? 'GET';
  calls.push(`${method} ${id ?? 'find'}${url.includes('alt=media') ? ' 中身' : ''}`);
  if (!id) {
    const q = decodeURIComponent(url);
    const hit = q.includes('appDataFolder') ? 'data' : q.includes("'application/vnd") && q.includes("mimeType='") ? 'folder' : q.includes('claude-inbox') ? 'inbox' : 'mirror';
    return reply({ files: [{ id: hit }] });
  }
  if (!files.has(id)) return reply({}, 404);
  if (method === 'PATCH') {
    files.set(id, { text: opts.body, at: `t${++clock}` });
    return reply({ modifiedTime: files.get(id).at });
  }
  const out = url.includes('alt=media') ? reply(files.get(id).text) : reply({ modifiedTime: files.get(id).at });
  // 中身を読んだ直後に、相手が書いたことにする
  if (url.includes('alt=media') && id === 'data' && beforePatch) { const f = beforePatch; beforePatch = null; f(); }
  return out;
}
global.fetch = fakeFetch;

// ---------- アプリ側（本物の js/sync.js・billing.js・claude-link.js） ----------
function makeApp(data) {
  const store = new Map([['syncEnabled', '1'], ['claudeLink', '1'], ['syncToken', JSON.stringify({ accessToken: 'x', expiresAt: Date.now() + 3.6e6, scope: 'https://www.googleapis.com/auth/drive.file' })]]);
  const box = { data };
  const ctx = {
    console, fetch: fakeFetch, URLSearchParams, setTimeout: () => 0, clearTimeout() {}, setInterval() {}, APP_VERSION: '9.9.9',
    localStorage: { getItem: (k) => store.get(k) ?? null, setItem: (k, v) => store.set(k, String(v)), removeItem: (k) => store.delete(k) },
    navigator: { userAgent: 'Windows', maxTouchPoints: 0, onLine: true }, document: { addEventListener() {}, visibilityState: 'visible' },
    window: {}, location: { protocol: 'https:' }, crypto: globalThis.crypto,
  };
  vm.createContext(ctx);
  for (const f of ['util.js', 'sync.js', 'billing.js', 'claude-link.js']) vm.runInContext(fs.readFileSync(path.join(ROOT, 'js', f), 'utf8'), ctx, { filename: f });
  const Sync = vm.runInContext('Sync', ctx);
  Sync.hooks = { getLocal: async () => box.data, applyMerged: async (d) => { box.data = d; }, onStatus: (s, d) => { if (s === 'error') console.log('  アプリのエラー:', d); } };
  return { box, Sync, sync: () => ctx.syncNow(), watch: () => ctx.watchRemote() };
}

// ---------- Claude 側（drive-sync.cjs をそのまま動かす） ----------
async function claudeSync() {
  const src = fs.readFileSync(path.join(__dirname, 'drive-sync.cjs'), 'utf8');
  let finish;
  const ended = new Promise((r) => { finish = r; });
  const out = [];
  const fakeProcess = { argv: ['node', 'drive-sync.cjs', 'sync'], env: process.env, pid: process.pid, kill: () => true, exit: (c) => finish(`終了 ${c}`) };
  const con = { log: (m) => { out.push(m); if (m.startsWith('✓')) setTimeout(() => finish('✓'), 20); }, error: (m) => out.push(m) };
  vm.runInThisContext(`(function (require, process, console, __dirname, fetch) {${src}\n})`)(require, fakeProcess, con, __dirname, fakeFetch);
  return { end: await ended, out };
}

const T0 = '2026-01-01T00:00:00.000Z';
const proj = (id, o = {}) => ({ id, client: 'A', title: id, kind: 'short', unitPrice: 4000, count: 1, priceUnit: 'video', minutes: null, extras: [],
  startDate: '2026-12-01', dueDate: '2026-12-10', billingMonth: '2026-12', memo: '', status: 'active', completedAt: null, draftAt: null, stage: null, createdAt: T0, updatedAt: T0, ...o });
const bundle = (projects) => ({ projects, invoices: [], deleted: [], worklogs: [], quotes: [], settings: null });
const patch = (id, memo) => ({ id, at: new Date().toISOString(), by: '秘書', op: 'update', projectId: 'p1', before: { memo: '' }, after: { memo } });
const writeInbox = (patches, alsoDrive) => {
  const ib = { app: 'anken-kanri-inbox', version: 1, patches };
  fs.writeFileSync(path.join(tmp, 'link/claude-inbox.json'), JSON.stringify(ib));
  if (alsoDrive) put('inbox', ib);
};
const memo = (d, id = 'p1') => d.projects.find((p) => p.id === id)?.memo;
const reset = () => { put('data', bundle([proj('p1'), proj('p2')])); put('mirror', {}); writeInbox([], true); files.set('folder', { text: '', at: 't0' }); };

(async () => {
  // アプリ：変わった時だけ同期
  reset();
  const app = makeApp(bundle([]));
  await app.sync();
  check('アプリ: 最初の同期で入る', app.box.data.projects.length === 2, app.box.data);
  await app.watch(); // 受け箱の場所を初めて知った後の 1 回
  calls = [];
  await app.watch();
  check('アプリ: 変化が無い時は時刻を 2 つ見るだけ', calls.length === 2 && calls.every((c) => !c.includes('中身')), calls);
  writeInbox([patch('a1', '受け箱から')], true);
  await app.watch();
  check('アプリ: 受け箱が変わったらすぐ取り込む', memo(app.box.data) === '受け箱から' && memo(get('data')) === '受け箱から');
  calls = [];
  await app.watch();
  check('アプリ: 自分が書いた後に同期し直さない', calls.length === 2, calls);

  // Claude 側：その場で入り、アプリが気づく
  writeInbox([{ ...patch('a2', 'Claudeから'), before: { memo: '受け箱から' } }], false);
  let r = await claudeSync();
  check('Claude: 同期が通る（billing.js を読む）', r.end === '✓' && memo(get('data')) === 'Claudeから', r);
  check('Claude: 順番待ちの印・控えが残らない', !['drive-sync.lock', 'drive-unsent.json'].some((f) => fs.existsSync(path.join(tmp, 'company/.anken', f))));
  await app.watch();
  check('アプリ: Claude の書き込みに気づく', memo(app.box.data) === 'Claudeから');

  // 重なり：Claude が読んだ直後にアプリが書いた
  writeInbox([{ ...patch('a3', '重なり1'), before: { memo: 'Claudeから' } }], false);
  beforePatch = () => { const d = get('data'); d.projects[1] = { ...d.projects[1], memo: 'アプリの変更', updatedAt: '2026-06-01T00:00:00.000Z' }; put('data', d); };
  r = await claudeSync();
  check('重なり: Claude が書く前にアプリが書いても両方残る', r.end === '✓' && memo(get('data')) === '重なり1' && memo(get('data'), 'p2') === 'アプリの変更', [r, get('data').projects.map((p) => p.memo)]);
  await app.watch();

  // 重なり：アプリが読んだ直後に Claude が書いた
  app.box.data = { ...app.box.data, projects: app.box.data.projects.map((p) => (p.id === 'p2' ? { ...p, memo: 'アプリの変更2', updatedAt: '2026-07-01T00:00:00.000Z' } : p)) };
  beforePatch = () => { const d = get('data'); d.projects = d.projects.map((p) => (p.id === 'p1' ? { ...p, memo: '重なり2', updatedAt: '2099-01-01T00:00:00.000Z' } : p)); put('data', d); };
  await app.sync();
  check('重なり: アプリは上書きせずに読み直す', memo(get('data')) === '重なり2' && memo(get('data'), 'p2') === 'アプリの変更');
  await app.sync();
  check('重なり: 読み直した後は両方入る', memo(get('data')) === '重なり2' && memo(get('data'), 'p2') === 'アプリの変更2' && memo(app.box.data) === '重なり2');

  // 覚えていた id が無くなった時
  fs.writeFileSync(path.join(tmp, 'company/.anken/drive-ids.json'), JSON.stringify({ data: 'gone', link: null }));
  r = await claudeSync();
  check('Claude: ファイルが作り直されていても探し直す', r.end === '✓', r);

  for (const f of fs.readdirSync(tmp, { recursive: true }).map((x) => path.join(tmp, x)).reverse()) fs.statSync(f).isDirectory() ? fs.rmdirSync(f) : fs.unlinkSync(f);
  fs.rmdirSync(tmp);
  console.log(failed ? `✗ ${failed} 件失敗` : '✓ 全部通りました');
  process.exit(failed ? 1 : 0);
})();
