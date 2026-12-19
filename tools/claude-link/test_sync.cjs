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
  return { ctx, box, Sync, sync: () => ctx.syncNow(), watch: () => ctx.watchRemote() };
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

  // ---------- 項目ごとの統合（0.39.0） ----------
  const A = makeApp(bundle([])).ctx;
  const [t1, t2, t3] = ['2026-12-01', '2026-12-02', '2026-12-03'].map((d) => `${d}T00:00:00.000Z`);
  const edit = (r, o, t, opt) => A.stampFields(r, { ...r, ...o }, t, opt);
  const J = A.stableJson;
  const one = (kind, r) => ({ ...bundle([]), [kind]: r });
  const both = (kind, x, y) => {
    const m = A.mergeData(one(kind, x), one(kind, y));
    const n = A.mergeData(one(kind, y), one(kind, x));
    const stable = A.sameData(m, n) && A.sameData(A.mergeData(m, one(kind, x)), m) && A.sameData(A.mergeData(one(kind, y), m), m);
    return { r: kind === 'settings' ? m.settings : m[kind][0], stable };
  };
  const p0 = proj('p1');
  let m = both('projects', [edit(p0, { memo: 'スマホ' }, t1)], [edit(p0, { progress: 'PC' }, t2)]);
  check('項目: 同じ案件の別の項目はどちらも残る', m.r.memo === 'スマホ' && m.r.progress === 'PC' && m.stable, m);
  check('項目: 両方入った物は元より新しい時刻になる', m.r.updatedAt > t2, m.r.updatedAt);
  m = both('projects', [edit(edit(p0, { memo: '後' }, t2), { title: 'x' }, t2)], [edit(edit(p0, { memo: '先' }, t1), { count: 3 }, t3)]);
  check('項目: 同じ項目は後から変えた方', m.r.memo === '後' && m.r.count === 3 && m.r.title === 'x' && m.stable, m);
  m = both('projects', [edit(p0, { status: 'done', completedAt: '2026-12-01' }, t1)], [edit(edit(p0, { status: 'done', completedAt: '2026-12-02' }, t1), { status: 'active', completedAt: null }, t2)]);
  check('項目: 完了と完了日は同じ側から取る', m.r.status === 'active' && m.r.completedAt === null && m.stable, m);
  m = both('projects', [{ ...p0, memo: '古い版', updatedAt: t1 }], [{ ...p0, memo: '新しい', updatedAt: t2 }]);
  check('項目: 印の無い記録は今までどおり新しい方', m.r.memo === '新しい' && m.r.updatedAt === t2 && m.stable, m);
  const marked = edit(p0, { memo: '先', title: '先の題' }, t1);
  m = both('projects', [edit(marked, { title: '間の題' }, t2)], [{ ...marked, memo: '古い版の変更', updatedAt: t3 }]);
  check('項目: 印を知らない古い版が後から変えた物は負けない', m.r.memo === '古い版の変更' && m.stable, m);
  m = both('projects', [edit({ ...marked, memo: '古い版の変更', updatedAt: t2 }, { title: '後の題' }, t3)], [{ ...marked, memo: '古い版の変更', updatedAt: t2 }]);
  check('項目: 古い版の変更の上に新しい版が重ねても両方残る', m.r.memo === '古い版の変更' && m.r.title === '後の題' && m.stable, m);
  const dueA = A.withAutoBilling({ ...p0, billingManual: false, dueDate: '2027-01-05' }, p0, null, new Set());
  m = both('projects', [A.stampFields({ ...p0, billingManual: false }, dueA, t1)], [edit({ ...p0, billingManual: false }, { memo: 'm' }, t2)]);
  check('項目: 納期と一緒に変わった請求月も残る', m.r.dueDate === '2027-01-05' && m.r.billingMonth === '2027-01' && m.r.memo === 'm' && m.stable, m);

  const i0 = vm.runInContext("blankInvoice('2026-12|A')", A);
  m = both('invoices', [edit(i0, { invoicedAt: '2026-12-01', projectIds: ['p1'] }, t1)], [edit(i0, { paidAt: '2026-12-02', projectIds: ['p1'] }, t2)]);
  check('請求書: 発行と入金を別の端末で付けても両方残る', m.r.invoicedAt === '2026-12-01' && m.r.paidAt === '2026-12-02' && m.r.projectIds[0] === 'p1' && m.stable, m);
  const i1 = edit(i0, { invoicedAt: '2026-12-01', projectIds: ['p1'] }, t1);
  m = both('invoices', [edit(i1, { invoicedAt: null, projectIds: null }, t3)], [edit(i1, { paidAt: '2026-12-02' }, t2)]);
  check('請求書: 発行の取り消しと入金が重なっても中身の動画が残る', m.r.invoicedAt === null && m.r.paidAt && m.r.projectIds?.[0] === 'p1' && m.stable, m);

  const split = { split: vm.runInContext('SETTINGS_SPLIT', A) };
  const s0 = { myName: 'a', bankInfo: { bank: 'x', no: '1' }, clientPrices: { A: { short: 1 }, B: { short: 1 } }, updatedAt: T0 };
  m = both('settings', edit(s0, { clientPrices: { ...s0.clientPrices, A: { short: 2 } } }, t1, split), edit(s0, { clientPrices: { B: { short: 3 }, A: { short: 1 } }, myName: 'b' }, t2, split));
  check('設定: 別のクライアントの単価はどちらも残る', m.r.clientPrices.A.short === 2 && m.r.clientPrices.B.short === 3 && m.r.myName === 'b' && m.stable, m);
  m = both('settings', edit(s0, { clientPrices: { B: { short: 1 } } }, t1, split), edit(s0, { myName: 'c' }, t2, split));
  check('設定: 消したクライアントは戻らない', !('A' in m.r.clientPrices) && m.r.myName === 'c' && m.stable, m);
  m = both('settings', edit(s0, { bankInfo: { bank: 'y', no: '1' } }, t1, split), edit(s0, { bankInfo: { bank: 'x', no: '2' } }, t2, split));
  check('設定: 振込先は半分ずつ混ざらない', J(m.r.bankInfo) === J({ bank: 'x', no: '2' }) && m.stable, m);

  const w0 = { id: 'w', date: '2026-12-01', kind: '編集', isBreak: false, memo: '', startAt: t1, endAt: null, updatedAt: T0 };
  m = both('worklogs', [edit(w0, { endAt: t2 }, t2)], [edit(w0, { memo: 'メモ' }, t3)]);
  check('作業枠: 終わりとメモがどちらも残る', m.r.endAt === t2 && m.r.memo === 'メモ' && m.stable, m);
  const q0 = { id: 'q', client: 'A', items: [], note: '', status: 'draft', updatedAt: T0 };
  m = both('quotes', [edit(q0, { status: 'sent' }, t1)], [edit(q0, { note: 'n' }, t2)]);
  check('見積書: 状態と備考がどちらも残る', m.r.status === 'sent' && m.r.note === 'n' && m.stable, m);

  // 読み込み（丸ごと入れ替え）は、それより前の項目の印に負けない
  const imported = A.applyClaudePatches(bundle([edit(p0, { memo: '前' }, t1)]), [{ id: 'im', at: t2, op: 'import', data: [{ ...p0, memo: '読み込み' }] }], new Set(), t2).data.projects[0];
  m = both('projects', [imported], [edit(edit(p0, { memo: '前' }, t1), { title: '前の題' }, t1)]);
  check('読み込み: 前の項目に負けない', m.r.memo === '読み込み' && m.r.title === 'p1' && m.stable, m);
  m = both('projects', [imported], [edit(p0, { title: '後の題' }, t3)]);
  check('読み込み: その後の変更は入る', m.r.memo === '読み込み' && m.r.title === '後の題' && m.stable, m);
  // Claude の変更：別の項目をアプリで後から触っていても当たり、同じ項目ならアプリの値が残る
  const ap = (cur, before) => A.applyClaudePatches(bundle([cur]), [{ id: 'u', at: t2, op: 'update', projectId: 'p1', before: { memo: before }, after: { memo: 'Claude' } }], new Set(), t3);
  check('Claude: 別の項目を後から変えていても当たる', ap(edit(edit(p0, { memo: '1' }, t1), { title: 'x' }, t3), '0').data.projects[0].memo === 'Claude');
  check('Claude: 同じ項目を後から変えていたらアプリの値', ap(edit(p0, { memo: '1' }, t3), '0').data.projects[0].memo === '1');
  // 時計の進んだ端末の印より必ず後になる
  const ahead = edit(p0, { memo: '1' }, t3);
  m = both('projects', [ahead], [edit(ahead, { memo: '2' }, t1)]);
  check('時計がずれていても、見てから変えた方が残る', m.r.memo === '2' && m.stable, m);

  // でたらめな順の変更でも、3 台がどの順に合わせても同じ所に落ち着く
  let seed = 7; const rnd = (n) => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed % n; };
  const F = ['memo', 'title', 'progress', 'count', 'dueDate', 'status', 'completedAt', 'unitPrice', 'priceUnit', 'billingMonth'];
  let bad = 0;
  for (let round = 0; round < 300; round++) {
    const dev = [0, 1, 2].map(() => bundle([p0]));
    for (let s = 0; s < 12; s++) {
      const d = rnd(3), f = F[rnd(F.length)], now = new Date(Date.parse(t1) + s * 1000 + rnd(3000)).toISOString();
      const v = { count: rnd(9), dueDate: `2026-1${rnd(3)}-1${rnd(9)}`, billingMonth: `2026-1${rnd(3)}`, unitPrice: rnd(9) }[f] ?? `v${rnd(99)}`;
      dev[d] = { ...dev[d], projects: [edit(dev[d].projects[0], { [f]: v }, now)] };
      if (rnd(4) === 0) { const e = (d + 1) % 3; dev[d] = dev[e] = A.mergeData(dev[d], dev[e]); }
    }
    let hub = bundle([]);
    for (let k = 0; k < 4; k++) for (const d of [0, 1, 2]) { hub = A.mergeData(dev[d], hub); dev[d] = hub; }
    const before = J(hub);
    for (const d of [2, 0, 1]) hub = A.mergeData(hub, dev[d]);
    if (!dev.every((d) => A.sameData(d, hub)) || J(hub) !== before) bad++;
  }
  check('3 台で 300 通り: 全部同じ中身に落ち着き、書き合いが続かない', bad === 0, bad);

  for (const f of fs.readdirSync(tmp, { recursive: true }).map((x) => path.join(tmp, x)).reverse()) fs.statSync(f).isDirectory() ? fs.rmdirSync(f) : fs.unlinkSync(f);
  fs.rmdirSync(tmp);
  console.log(failed ? `✗ ${failed} 件失敗` : '✓ 全部通りました');
  process.exit(failed ? 1 : 0);
})();
