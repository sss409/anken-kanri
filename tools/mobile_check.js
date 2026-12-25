// スマホでの使用感をまとめて測る。画面（index.html・style.css・js）を変えたら、公開の前に必ず動かす。
// 使い方：確認用のサーバー（ポート 8771・見本データだけ）を幅 375 で開き、ページの中で次を実行する。約 60 秒。
//   (0, eval)(await (await fetch('tools/mobile_check.js', { cache: 'reload' })).text()); await mobileCheck()
// 終わるまで同じ呼び出しの中で待つ（離れると確認用ブラウザーが画面を描かなくなり、測れない）。
// 進み具合のボタンを実際に押すので、見本データの画面でだけ動く。
(() => {
  const TEST_PORT = '8771';
  const MIN_TAP = 32; // これより小さいボタンは押しにくい（px）
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  // 次に画面が描かれるまで待つ。裏に回った画面では描かれないので、5 秒で false を返す
  const frame = () => Promise.race([new Promise((r) => requestAnimationFrame(() => r(true))), wait(5000).then(() => false)]);
  const nav = () => document.getElementById('tabs');
  const view = () => document.querySelector('.view.active');
  // 閉じた折りたたみ（details）の中は、位置があっても画面には出ていない（0.62.0）
  const seen = (el) => el.getClientRects().length > 0 && el.checkVisibility();
  const nameOf = (el) => el.id || el.textContent.trim().slice(0, 10) || el.className || el.tagName;
  const maxScroll = () => document.documentElement.scrollHeight - innerHeight;

  // 固定のタブが、貼り付く・動く物の中に入っていないか（スマホではスクロール中に消えることがある）
  function checkPlace() {
    const bad = [];
    for (let el = nav().parentElement; el && el !== document.documentElement; el = el.parentElement) {
      const s = getComputedStyle(el);
      if (['sticky', 'fixed'].includes(s.position) || s.transform !== 'none' || s.filter !== 'none') bad.push(`タブが ${nameOf(el)} の中にある`);
    }
    return bad;
  }

  function checkWidth() {
    const over = document.documentElement.scrollWidth - innerWidth;
    return over > 0 ? [`横に ${over}px はみ出す`] : [];
  }

  // 上から下まで送り、タブが動かず、何にも隠されないかを見る
  async function checkScroll() {
    const bad = new Set();
    scrollTo(0, 0);
    const first = nav().getBoundingClientRect();
    for (let i = 0; i <= 10; i++) {
      scrollTo(0, (maxScroll() * i) / 10);
      await wait(16);
      const r = nav().getBoundingClientRect();
      if (Math.abs(r.top - first.top) > 1) bad.add('スクロールでタブが動く');
      for (const f of [0.15, 0.5, 0.85]) {
        const top = document.elementFromPoint(r.left + r.width * f, r.top + r.height * f);
        if (!nav().contains(top)) bad.add(`タブが ${top ? nameOf(top) : '画面の外'} に隠れる`);
      }
    }
    const last = [...view().querySelectorAll('button, [data-detail]')].filter(seen).pop();
    const style = document.documentElement.dataset.tabs;
    if (last && style === 'top' && last.getBoundingClientRect().bottom > first.top) bad.add(`一番下の「${nameOf(last)}」がタブの下から出てこない`);
    scrollTo(0, 0);
    return [...bad];
  }

  function checkEdge() {
    if (document.documentElement.dataset.tabs !== 'top') return [];
    const r = nav().getBoundingClientRect();
    const gap = Math.min(r.left, innerWidth - r.right, innerHeight - r.bottom);
    return gap < 8 ? [`タブが画面の端まで ${Math.round(gap)}px しかない`] : [];
  }

  // 横に続きがある時に、端の印が出て、端のタブが途中で切れて見えるか（続きに気づけるか）
  async function checkMore() {
    if (document.documentElement.dataset.tabs !== 'top') return [];
    const bad = [];
    const n = nav();
    const rest = n.scrollWidth - n.clientWidth;
    const on = (side) => n.querySelector(`[data-more="${side}"]`).getClientRects().length > 0;
    const keep = n.scrollLeft;
    for (const [at, left, right] of [[0, false, rest > 4], [rest, rest > 4, false]]) {
      n.scrollLeft = at;
      const ok = () => on('left') === left && on('right') === right;
      // スクロールの合図は、画面が描かれる時に届く。時間でなく、描かれた回数で待つ
      for (let i = 0; i < 6 && !ok(); i++) {
        if (!await frame()) return ['画面が描かれていないので、続きの印を測れない（画面を表に出して、もう一度動かす）'];
        await wait(50);
      }
      if (!ok()) bad.push(`タブを ${Math.round(at)}px 送った時の続きの印が合わない`);
      if (rest <= 4) continue;
      const box = n.getBoundingClientRect();
      const edge = at === 0 ? box.right : box.left;
      const cut = [...n.querySelectorAll('button')].filter(seen).map((b) => b.getBoundingClientRect()).find((r) => r.left < edge && r.right > edge);
      const shown = cut ? (at === 0 ? edge - cut.left : cut.right - edge) / cut.width : 0;
      if (at === 0 && (shown < 0.2 || shown > 0.8)) bad.push(`端のタブが途中で切れて見えない（${Math.round(shown * 100)}%）`);
    }
    n.scrollLeft = keep;
    return bad;
  }

  // 進み具合のボタンを押し、押した所が指の下から動かないかを見る
  async function checkPress() {
    const bad = [];
    for (let i = 0; i < Math.min(3, view().querySelectorAll('[data-stage]').length); i++) {
      const b = [...view().querySelectorAll('[data-stage]')].filter(seen)[i];
      if (!b) break;
      const { stage, id } = b.dataset;
      const find = () => view().querySelector(`[data-stage="${stage}"][data-id="${id}"]`);
      for (let n = 0; n < 2; n++) { // 2 回目で元に戻す
        const from = find().getBoundingClientRect();
        find().click();
        await wait(300);
        const to = find()?.getBoundingClientRect();
        const move = to ? Math.round(Math.max(Math.abs(to.top - from.top), Math.abs(to.left - from.left))) : 0;
        if (move > 1) bad.push(`「${stage}」を押すと ${move}px 動く`);
      }
    }
    return bad;
  }

  function smallButtons() {
    const small = [...document.querySelectorAll('.app-header button, #tabs button, .view.active button')].filter(seen).filter((b) => {
      const r = b.getBoundingClientRect();
      return r.height < MIN_TAP || r.width < MIN_TAP;
    });
    return [...new Set(small.map((b) => { const r = b.getBoundingClientRect(); return `${nameOf(b)} ${Math.round(r.width)}×${Math.round(r.height)}`; }))];
  }

  // 「最小」で名前が消えて絵だけになり、名前が読み上げ用に残り、指で押せる大きさがあるか
  function checkMin() {
    const bad = [];
    for (const b of [...nav().querySelectorAll('button')].filter(seen)) {
      const r = b.getBoundingClientRect();
      if ([...b.querySelectorAll('span')].some(seen)) bad.push(`${b.dataset.tab} の名前が出たまま`);
      if (!b.getAttribute('aria-label')) bad.push(`${b.dataset.tab} の読み上げ用の名前がない`);
      if (r.width < MIN_TAP || r.height < 40) bad.push(`${b.dataset.tab} が小さい（${Math.round(r.width)}×${Math.round(r.height)}）`);
    }
    return bad;
  }

  async function checkStyle(style, size, report) {
    document.querySelector(`[data-tab-style="${style}"]`).click();
    document.querySelector(`[data-tab-size-pref="${size}"]`).click();
    const label = size === 'min' ? `${style}・最小` : style;
    for (const text of [...await checkMore(), ...(size === 'min' ? checkMin() : [])]) report.直す.push(`${label}：${text}`);
    for (const tab of [...nav().querySelectorAll('button')].filter(seen).map((b) => b.dataset.tab)) {
      nav().querySelector(`[data-tab="${tab}"]`).click();
      await wait(150);
      const bad = [...checkPlace(), ...checkWidth(), ...checkEdge(), ...await checkScroll(), ...await checkPress()];
      for (const text of bad) report.直す.push(`${label}・${tab}：${text}`);
      if (label === 'top') report.小さいボタン[tab] = smallButtons();
    }
  }

  window.mobileCheck = async () => {
    if (location.port !== TEST_PORT) return `見本データの画面（ポート ${TEST_PORT}）でだけ動かす`;
    if (innerWidth > 430) return `幅を 375 にしてから動かす（今は ${innerWidth}）`;
    const { tabs: before, tabSize: beforeSize } = document.documentElement.dataset;
    const report = { 版: document.getElementById('app-version').textContent, 幅: innerWidth, 直す: [], 小さいボタン: {} };
    for (const size of ['normal', 'min']) for (const style of ['top', 'side']) await checkStyle(style, size, report);
    document.querySelector(`[data-tab-style="${before}"]`).click();
    document.querySelector(`[data-tab-size-pref="${beforeSize}"]`).click();
    (0, eval)(await (await fetch('tools/private_check.js', { cache: 'reload' })).text());
    report.直す.push(...await window.privateCheck());
    (0, eval)(await (await fetch('tools/preview_check.js', { cache: 'reload' })).text());
    report.直す.push(...await window.previewCheck());
    (0, eval)(await (await fetch('tools/paper_check.js', { cache: 'reload' })).text());
    report.直す.push(...window.paperCheck());
    report.結果 = report.直す.length ? `直す所 ${report.直す.length} 件` : '合格';
    return JSON.stringify(report, null, 1);
  };
})();
