// 画面の検査に使う見本データを入れる。mobile_check.js・pc_check.js の前に、確認用の画面（ポート 8771）で次を実行する。
//   (0, eval)(await (await fetch('tools/sample_data.js', { cache: 'reload' })).text()); await sampleData()
// 何度実行しても同じ見本に戻る。名前・題・URL は全部仮の物（公開リポジトリなので、実際の案件を入れない）。
(() => {
  const TEST_PORT = '8771';
  const PREFIX = 'sample-';
  const day = (n) => { const d = new Date(); d.setDate(d.getDate() + n); return localDay(d.toISOString()); };

  function project(n, fields) {
    const p = {
      id: `${PREFIX}${n}`, client: 'サンプル客A', title: `見本の動画${n}`, kind: 'short', unitPrice: 5000, count: 1, priceUnit: 'video', minutes: null,
      extras: [], startDate: day(-5), dueDate: day(3), memo: '', progress: '', request: '', projectFile: '', status: 'active', completedAt: null,
      createdAt: nowIso(), updatedAt: nowIso(), ...fields,
    };
    return { ...p, billingMonth: monthOf(p.dueDate) };
  }

  function youtube(id, path) {
    return { by: 'hand', youtube: { id, url: `https://www.youtube.com/${path}${id}`, title: '見本の公開動画', at: day(-1) } };
  }

  function projects() {
    const done = { status: 'done', completedAt: day(-1), startDate: day(-10), dueDate: day(-1) };
    return [
      project(1, { memo: '見本のメモ', progress: '見本の進み具合', request: '見本の依頼文' }),
      project(2, { client: 'サンプル客B', kind: 'long', unitPrice: 20000, stage: 'cut', cutAt: day(-1), dueDate: day(0), editor: '見本の編集者', feeUnit: 8000 }),
      project(3, { title: '画面の幅からはみ出さないかを見るための、とても長い見本の動画の題です'.repeat(2), dueDate: day(-2) }),
      project(4, { client: 'サンプル客B', kind: 'long', unitPrice: 1500, priceUnit: 'minute', minutes: 12, extras: [{ name: 'サムネイル', price: 2000, qty: 1 }], outsources: [{ work: 'サムネイル', to: '見本の外注先', amount: 1000 }] }),
      project(5, { ...done, published: youtube('sample00005', 'shorts/') }),
      project(6, { ...done, client: 'サンプル客B', kind: 'long', unitPrice: 20000, published: youtube('sample00006', 'watch?v=') }),
      ...Array.from({ length: 8 }, (_, i) => project(7 + i, { dueDate: day(4 + i) })),
    ];
  }

  window.sampleData = async () => {
    if (location.port !== TEST_PORT) return `見本データの画面（ポート ${TEST_PORT}）でだけ動かす`;
    const others = state.projects.filter((p) => !p.id.startsWith(PREFIX)).length;
    if (others) return `見本でない案件が ${others} 件あるので、入れ替えずに止めた`;
    const list = projects();
    await applyData({ projects: list, invoices: [], deleted: [], worklogs: [], quotes: [] });
    return `見本を ${list.length} 件入れた`;
  };
})();
