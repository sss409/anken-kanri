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
    if (wasPrivate) win.applyPrivate(true);
    return bad;
  };
})();
