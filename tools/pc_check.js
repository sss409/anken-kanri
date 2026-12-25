// PC での見え方をまとめて測る。画面を変えたら、スマホの mobile_check.js と両方を、公開の前に必ず動かす。
// 使い方：確認用のサーバー（ポート 8771・見本データだけ）を PC の幅で開き、ページの中で次を実行する。約 60 秒。
//   (0, eval)(await (await fetch('tools/pc_check.js', { cache: 'reload' })).text()); await pcCheck()
// 同じ画面を枠の中に開き、枠の幅を変えて測る。560・700 は、PC の窓を細くした時。
(() => {
  const TEST_PORT = '8771';
  const WIDTHS = [560, 700, 900, 1100, 1280, 1600, 1920];
  const MIN_WIDTHS = [560, 900, 1280]; // タブの大きさ「最小」で測る幅
  const WIDE = 861; // これ以上の幅では、タブを上か左に出す
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  // 閉じた折りたたみ（details）の中は、位置があっても画面には出ていない（0.62.0）
  const seen = (el) => el.getClientRects().length > 0 && el.checkVisibility();

  // 幅を変えた後、画面の描き直しが 2 回済むまで待つ（合図が遅れて届く画面でも、変わる途中を測らない）
  const settle = (win) => Promise.race([wait(4000), new Promise((r) => win.requestAnimationFrame(() => win.requestAnimationFrame(r)))]);

  // 一覧の中身の幅。html の clientWidth は、空けてあるだけの場所を引かないので使わない
  const pageWidth = (doc) => doc.documentElement.getBoundingClientRect().width;

  async function openFrame() {
    const f = document.createElement('iframe');
    f.style.cssText = 'position:fixed;left:0;top:0;height:800px;width:1280px;z-index:9999';
    document.body.append(f);
    await new Promise((r) => { f.onload = r; f.src = './'; });
    await wait(1000);
    return f;
  }

  // タブが全部見えているか、いらない矢印が出ていないか、置き場所が PC の形か
  function checkTabs(doc, width, style) {
    const bad = [];
    const nav = doc.getElementById('tabs');
    const box = nav.getBoundingClientRect();
    const cut = [...nav.querySelectorAll('button')].filter(seen).filter((b) => {
      const r = b.getBoundingClientRect();
      return r.left < box.left - 1 || r.right > box.right + 1 || r.bottom > box.bottom + 1;
    });
    if (cut.length) bad.push(`タブが ${cut.length} 個隠れている`);
    if (!cut.length && [...nav.querySelectorAll('.tabs-more')].some(seen)) bad.push('全部見えているのに続きの矢印が出ている');
    if (width >= WIDE && style === 'top' && !nav.closest('.app-header')) bad.push('タブがヘッダーの中にない');
    if (width >= WIDE && style === 'top') {
      const tools = doc.querySelector('.header-tools').getBoundingClientRect();
      if (tools.left < box.right && tools.top < box.bottom && tools.bottom > box.top) bad.push('タブと右上のボタンが重なる');
    }
    return bad;
  }

  // 「最小」で名前が消えて絵だけになり、マウスを乗せた時の名前があるか
  function checkMin(doc) {
    const tabs = [...doc.querySelectorAll('#tabs button')].filter(seen);
    const named = tabs.filter((b) => [...b.querySelectorAll('span')].some(seen));
    const noTitle = tabs.filter((b) => !b.title || !b.getAttribute('aria-label'));
    return [...(named.length ? [`名前が出たままのタブが ${named.length} 個`] : []), ...(noTitle.length ? [`乗せても名前が出ないタブが ${noTitle.length} 個`] : [])];
  }

  // 全面で開く物も、一覧と同じ分だけスクロールバーの場所を空けているか（二重に空けても、空けなくても、開いた時に横へずれる）
  function checkLayers(doc, main) {
    const win = doc.defaultView;
    const bad = [];
    const layers = [['sheet-open', 'project-form'], ['page-open', 'settings-view'], ['invoice-open', 'invoice-view']];
    const measure = (name, el) => {
      if (el.clientWidth !== main) bad.push(`${name}の中身の幅が ${el.clientWidth}px（一覧は ${main}px）`);
      if (el.getBoundingClientRect().right !== win.innerWidth) bad.push(`${name}の右に、後ろの空きが残る`);
    };
    for (const [cls, id] of layers) {
      const el = doc.getElementById(id);
      doc.body.classList.add(cls);
      if (cls === 'page-open') el.classList.add('open');
      measure(id, el);
      doc.body.classList.remove(cls);
      el.classList.remove('open');
    }
    const detail = doc.getElementById('project-detail');
    detail.showModal();
    for (const part of ['head', 'foot', 'body']) measure(`詳細の${part}`, detail.querySelector(`.pd-${part}`));
    detail.close();
    if (pageWidth(doc) !== main) bad.push('全面の物を閉じた後、一覧の幅が元に戻らない');
    return bad;
  }

  window.pcCheck = async () => {
    if (location.port !== TEST_PORT) return `見本データの画面（ポート ${TEST_PORT}）でだけ動かす`;
    if (!matchMedia('(hover: hover) and (pointer: fine)').matches) return 'PC の表示（マウス）にしてから動かす';
    const { tabs: before, tabSize: beforeSize } = document.documentElement.dataset;
    const f = await openFrame();
    const doc = f.contentDocument;
    const report = { 版: doc.getElementById('app-version').textContent, 直す: [] };
    for (const [style, size] of [['top', 'normal'], ['side', 'normal'], ['top', 'min'], ['side', 'min']]) {
      doc.querySelector(`[data-tab-style="${style}"]`).click();
      doc.querySelector(`[data-tab-size-pref="${size}"]`).click();
      const label = size === 'min' ? `${style}・最小` : style;
      if (size === 'min') for (const text of checkMin(doc)) report.直す.push(`${label}：${text}`);
      for (const width of size === 'min' ? MIN_WIDTHS : WIDTHS) {
        f.style.width = `${width}px`;
        await settle(f.contentWindow);
        await wait(50);
        const main = pageWidth(doc);
        for (const b of [...doc.querySelectorAll('#tabs button')].filter(seen)) {
          b.click();
          await wait(20);
          const over = doc.documentElement.scrollWidth - f.contentWindow.innerWidth;
          const slip = pageWidth(doc) - main;
          const bad = [...checkTabs(doc, width, style), ...(over > 0 ? [`横に ${over}px はみ出す`] : []), ...(slip ? [`スクロールバーの分、中身の幅が ${slip}px 変わる`] : [])];
          for (const text of bad) report.直す.push(`${label}・幅${width}・${b.dataset.tab}：${text}`);
        }
        for (const text of checkLayers(doc, main)) report.直す.push(`${label}・幅${width}：${text}`);
      }
    }
    doc.querySelector(`[data-tab-style="${before}"]`).click();
    doc.querySelector(`[data-tab-size-pref="${beforeSize}"]`).click();
    (0, eval)(await (await fetch('tools/private_check.js', { cache: 'reload' })).text());
    report.直す.push(...await window.privateCheck(doc));
    (0, eval)(await (await fetch('tools/preview_check.js', { cache: 'reload' })).text());
    for (const width of MIN_WIDTHS) {
      f.style.width = `${width}px`;
      await settle(f.contentWindow);
      report.直す.push(...await window.previewCheck(doc));
    }
    (0, eval)(await (await fetch('tools/paper_check.js', { cache: 'reload' })).text());
    report.直す.push(...window.paperCheck(doc));
    f.remove();
    report.結果 = report.直す.length ? `直す所 ${report.直す.length} 件` : '合格';
    return JSON.stringify(report, null, 1);
  };
})();
