// 案件の詳細の動画の枠（0.68.0）が、画面に収まり、縦横が合い、プライベート表示で消えるかを見る。mobile_check.js と pc_check.js が読み込んで使う。
(() => {
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));

  async function checkOne(doc, id) {
    const win = doc.defaultView;
    const bad = [];
    win.openDetail(id);
    await wait(700);
    const body = doc.getElementById('project-detail-body');
    const stage = doc.querySelector('.pv-stage');
    const r = stage.getBoundingClientRect();
    const [w, h] = ['--pv-w', '--pv-h'].map((k) => Number(win.getComputedStyle(stage).getPropertyValue(k)));
    if (body.scrollWidth > body.clientWidth) bad.push(`詳細が横に ${body.scrollWidth - body.clientWidth}px はみ出す`);
    if (r.height > body.clientHeight) bad.push(`動画の枠（高さ ${Math.round(r.height)}px）が、見える所（${body.clientHeight}px）に収まらない`);
    if (Math.abs(r.width / r.height - w / h) > 0.02) bad.push('動画の枠の縦横が動画と合わない');
    win.applyPrivate(true);
    await wait(100);
    if (doc.querySelector('.pv-stage :is(video, iframe)')) bad.push('プライベート表示で動画が見える');
    win.applyPrivate(false);
    doc.getElementById('project-detail').close();
    for (let i = 0; i < 20 && doc.querySelector('.pv-box'); i++) await wait(100); // 閉じた合図は少し遅れて届く
    if (doc.querySelector('.pv-box')) bad.push('閉じた後も動画が残る');
    return bad;
  }

  // 最新の動画の一覧（0.69.0）。サーバーの返事を仮の物に替えて、並び・はみ出し・動画が無い時を見る（PC だけ）
  async function checkLatest(doc, id) {
    const win = doc.defaultView;
    const bad = [];
    const real = win.fetch;
    const versions = [5, 4, 3, 2, 1].map((n) => ({ path: `C:\\見本\\v00${n}\\確認.mp4`, name: '確認.mp4', label: `自動編集 v00${n}`, kind: 'work', size: n, at: `2026-01-0${n}T10:00` }));
    for (const videos of [versions, []]) {
      win.fetch = (url, opt) => {
        const path = String(url).startsWith('http://127.0.0.1:8097') ? new URL(url).pathname : '';
        if (!path) return real.call(win, url, opt);
        return Promise.resolve(new win.Response(JSON.stringify(path === '/videos' ? { videos } : { token: 'x' })));
      };
      win.openDetail(id);
      await wait(700);
      const body = doc.getElementById('project-detail-body');
      const picks = [...doc.querySelectorAll('.pv-picks button')].filter((b) => !b.textContent.includes('YouTube'));
      if (picks.length !== videos.length) bad.push(`動画が ${videos.length} 本なのに、選ぶボタンが ${picks.length} 個`);
      if (body.scrollWidth > body.clientWidth) bad.push('最新の動画の一覧が横にはみ出す');
      if (videos.length && !(picks[0]?.classList.contains('active') && picks[0].textContent.includes('最新'))) bad.push('いちばん新しい動画が選ばれていない');
      if (!videos.length && !doc.querySelector('.pv-picks') && !doc.querySelector('.pv-stage').hidden) bad.push('動画が無いのに、空の枠が残る');
      doc.getElementById('project-detail').close();
      for (let i = 0; i < 20 && doc.querySelector('.pv-box'); i++) await wait(100);
    }
    win.fetch = real;
    return bad;
  }

  window.previewCheck = async (doc = document) => {
    const win = doc.defaultView;
    const projects = win.eval('state.projects.map((p) => ({ id: p.id, kind: p.kind, n: Preview.section(p).includes("pv-stage") }))');
    const wasPrivate = doc.documentElement.classList.contains('private');
    const bad = [];
    for (const [kind, name] of [['short', 'ショート'], ['long', 'ロング']]) {
      const p = projects.find((x) => x.kind === kind && x.n);
      if (!p) bad.push(`詳細の動画：動画のある${name}の見本が無く、確かめられない`);
      else bad.push(...(await checkOne(doc, p.id)).map((text) => `詳細の動画（${name}・幅${win.innerWidth}）：${text}`));
    }
    const any = projects.find((x) => x.kind === 'short');
    if (any && win.eval('canOpenLocal()')) bad.push(...(await checkLatest(doc, any.id)).map((text) => `詳細の動画（最新の一覧・幅${win.innerWidth}）：${text}`));
    if (wasPrivate) win.applyPrivate(true);
    return bad;
  };
})();
