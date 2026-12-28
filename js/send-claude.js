// 案件の詳細の「Claudeに送る」：押すと、クラウドの Claude がその案件の作業をすぐ始める（PC の電源が切れていてもよい）
//   アプリ ──(自分の Google の合鍵・案件の番号だけ)──▶ ネットの窓口 ──▶ Claude のクラウドの会話
// 窓口の住所は設定（settings.cloudGateway）に入っている時だけ使う。入っていない間は、ボタンを出さない
// 二重に始めないための控えは窓口が持つ。案件の cloudRun は、見せるための写し
const SendClaude = (() => {
  const GATEWAY = /^https:\/\/[a-z0-9-]+\.[a-z0-9-]+\.workers\.dev$/;
  const RUN_URL = /^https:\/\/claude\.ai\/code\/[\w-]+$/;
  const busy = new Set();
  const gateway = () => { const u = state.settings?.cloudGateway; return typeof u === 'string' && GATEWAY.test(u) ? u : ''; };
  const wait = (ms) => new Promise((r) => { setTimeout(r, ms); });
  const when = (at) => new Date(at).toLocaleString('ja-JP', { month: 'numeric', day: 'numeric', hour: 'numeric', minute: '2-digit' });

  function section(p) {
    const run = p.cloudRun;
    if (!gateway() || (p.status !== 'active' && !run)) return '';
    const on = busy.has(p.id);
    const what = p.stage === 'cut' ? 'カット済みなので、自動編集を始めます' : 'カット前なので、下ごしらえ（依頼の整理と足りない物の確認）を始めます';
    const told = run ? `${when(run.at)} に送りました${run.state === 'started' ? '' : '（始まったかは確かめられていません）'}` : what;
    const open = run?.url && RUN_URL.test(run.url) ? `<a class="ghost-link send-claude-open" href="${esc(run.url)}" target="_blank" rel="noopener">進み具合を見る</a>` : '';
    const btn = p.status === 'active' ? `<button type="button" class="${run ? 'ghost ' : ''}small send-claude-btn" data-send-claude="${p.id}" ${on ? 'disabled' : ''}>${on ? '送っています…' : run ? 'もう一度送る' : 'Claudeに送る'}</button>` : '';
    return `<div class="pd-file send-claude">${btn}<span class="pd-file-name">${esc(told)}${open}</span></div>`;
  }

  // クラウドの Claude はドライブのデータを読むので、いまの中身を送り終えてから始める
  async function synced() {
    for (let i = 0; i < 3; i++) {
      for (let n = 0; Sync.running && n < 100; n++) await wait(200);
      await syncNow();
      if (!Sync.running && !Sync.again && ['ok', 'needs-login'].includes(Sync.status)) return true;
    }
    return false;
  }

  async function send(id) {
    const p = byId(id);
    if (!p || busy.has(id) || !gateway()) return;
    const last = p.cloudRun ?? null;
    if (last && !confirm(`この案件は ${when(last.at)} に送ってあります。もう一度始めますか？`)) return;
    busy.add(id); renderAll();
    try {
      if (!await synced()) { showToast('同期できなかったので、送っていません。同期のボタンを見てください', null); return; }
      const res = await fetch(`${gateway()}/cloud/start`, {
        method: 'POST', headers: { Authorization: `Bearer ${await ensureToken()}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ caseId: id, ...(last && { again: true, seen: last.at }) }),
      });
      const r = await res.json();
      const now = byId(id);
      if (r.run && now && r.run.at !== now.cloudRun?.at) await upsert({ ...now, cloudRun: { at: r.run.at, state: r.run.state, url: r.run.url ?? null } });
      showToast(r.ok ? 'Claudeに送りました。PCを切っても進みます' : r.message || '送れませんでした', null);
    } catch {
      showToast('送れたかを確かめられませんでした。もう一度押すと、もう始まっているかが分かります', null); // 窓口が二重を止める
    } finally {
      busy.delete(id); renderAll();
    }
  }

  document.addEventListener('click', (e) => { const b = e.target.closest('[data-send-claude]'); if (b) send(b.dataset.sendClaude); });
  return { section, send };
})();
