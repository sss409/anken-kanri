// IndexedDB に保存する
// projects: 案件 1 件 1 レコード
// invoices: 請求月 × クライアント ごとの請求書発行・振込の状態
// worklogs: 作業枠の記録（始め・終わり。0.21.0）。消した物も deletedAt を付けて残す（同期先で生き返らないように）
// quotes  : 見積書（0.29.0）。消した物も deletedAt を付けて残す
// deleted : 削除した案件の id と日時（同期先で消し戻されないように残す）。0.18.0 から中身（project）も残してゴミ箱にする
const DB_NAME = 'anken-kanri';
const STORES = ['projects', 'invoices', 'deleted', 'worklogs', 'quotes'];

let dbPromise = null;

// 同じ端末で別の窓（ホーム画面のアプリとブラウザなど）でも開いている時に、書いたことと版を知らせ合う（0.29.1）
const peerChannel = 'BroadcastChannel' in self ? new BroadcastChannel('anken-kanri') : null;
function notifyPeers(msg = { type: 'changed' }) {
  try { peerChannel?.postMessage(msg); } catch { /* 知らせられなくても保存はできている */ }
}

function openDb() {
  if (!dbPromise) {
    dbPromise = new Promise((resolve, reject) => {
      const req = indexedDB.open(DB_NAME, 5);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains('projects')) db.createObjectStore('projects', { keyPath: 'id' });
        if (!db.objectStoreNames.contains('invoices')) db.createObjectStore('invoices', { keyPath: 'key' });
        if (!db.objectStoreNames.contains('deleted')) db.createObjectStore('deleted', { keyPath: 'id' });
        if (!db.objectStoreNames.contains('worklogs')) db.createObjectStore('worklogs', { keyPath: 'id' });
        if (!db.objectStoreNames.contains('quotes')) db.createObjectStore('quotes', { keyPath: 'id' });
      };
      req.onsuccess = () => {
        const db = req.result;
        sessionStorage.removeItem('dbVersionReload');
        // 別のタブで新しい版が開かれたら、更新を止めないようにこちらは閉じて読み直す
        db.onversionchange = () => { db.close(); location.reload(); };
        resolve(db);
      };
      req.onerror = () => {
        // 古い版の画面が、新しい版で作り直した DB を開こうとした時は、1 回だけ読み直して新しい版を取る
        if (req.error?.name === 'VersionError' && !sessionStorage.getItem('dbVersionReload')) {
          sessionStorage.setItem('dbVersionReload', '1');
          location.reload();
          return;
        }
        reject(req.error);
      };
      req.onblocked = () => alert('別のタブで「案件管理」が開いたままです。ほかのタブを閉じると続きが表示されます。');
    });
  }
  return dbPromise;
}

async function run(stores, mode, fn) {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(stores, mode);
    const result = fn(tx);
    tx.oncomplete = () => {
      if (mode === 'readwrite') notifyPeers();
      resolve(result && 'result' in result ? result.result : undefined);
    };
    tx.onerror = () => reject(tx.error);
  });
}

const loadAll = () => run('projects', 'readonly', (tx) => tx.objectStore('projects').getAll());
const saveProject = (p) => run('projects', 'readwrite', (tx) => tx.objectStore('projects').put(p));

const loadInvoices = () => run('invoices', 'readonly', (tx) => tx.objectStore('invoices').getAll());
const saveInvoice = (r) => run('invoices', 'readwrite', (tx) => tx.objectStore('invoices').put(r));

const loadWorklogs = () => run('worklogs', 'readonly', (tx) => tx.objectStore('worklogs').getAll());
const saveWorklog = (r) => run('worklogs', 'readwrite', (tx) => tx.objectStore('worklogs').put(r));

const loadQuotes = () => run('quotes', 'readonly', (tx) => tx.objectStore('quotes').getAll());
const saveQuote = (r) => run('quotes', 'readwrite', (tx) => tx.objectStore('quotes').put(r));

const loadDeleted = () => run('deleted', 'readonly', (tx) => tx.objectStore('deleted').getAll());

// 案件を消し、消したことを記録する（project を渡すと中身も残す＝ゴミ箱から戻せる）
function deleteProject(id, deletedAt, project = null) {
  return run(['projects', 'deleted'], 'readwrite', (tx) => {
    tx.objectStore('projects').delete(id);
    tx.objectStore('deleted').put(project ? { id, deletedAt, by: 'アプリ', project } : { id, deletedAt });
  });
}

function replaceAll({ projects, invoices, deleted, worklogs = [], quotes = [] }) {
  return run(STORES, 'readwrite', (tx) => {
    const put = (name, list) => {
      const s = tx.objectStore(name);
      s.clear();
      for (const r of list) s.put(r);
    };
    put('projects', projects);
    put('invoices', invoices);
    put('deleted', deleted);
    put('worklogs', worklogs);
    put('quotes', quotes);
  });
}
