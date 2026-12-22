// スマホでの使用感をまとめて測る。画面（index.html・style.css・js）を変えたら、公開の前に必ず動かす。
// 使い方：確認用のサーバー（ポート 8771・見本データだけ）を幅 375 で開き、ページの中で次を実行する。約 30 秒。
//   (0, eval)(await (await fetch('tools/mobile_check.js', { cache: 'reload' })).text()); await mobileCheck()
// 進み具合のボタンを実際に押すので、見本データの画面でだけ動く。
(() => {
  const TEST_PORT = '8771';
  const MIN_TAP = 32; // これより小さいボタンは押しにくい（px）
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  const nav = () => document.getElementById('tabs');
  const view = () => document.querySelector('.view.active');
  const seen = (el) => el.getClientRects().length > 0;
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

  async function checkStyle(style, report) {
    document.querySelector(`[data-tab-style="${style}"]`).click();
    for (const tab of [...nav().querySelectorAll('button')].filter(seen).map((b) => b.dataset.tab)) {
      nav().querySelector(`[data-tab="${tab}"]`).click();
      await wait(150);
      const bad = [...checkPlace(), ...checkWidth(), ...checkEdge(), ...await checkScroll(), ...await checkPress()];
      for (const text of bad) report.直す.push(`${style}・${tab}：${text}`);
      if (style === 'top') report.小さいボタン[tab] = smallButtons();
    }
  }

  window.mobileCheck = async () => {
    if (location.port !== TEST_PORT) return `見本データの画面（ポート ${TEST_PORT}）でだけ動かす`;
    if (innerWidth > 430) return `幅を 375 にしてから動かす（今は ${innerWidth}）`;
    const before = document.documentElement.dataset.tabs;
    const report = { 版: document.getElementById('app-version').textContent, 幅: innerWidth, 直す: [], 小さいボタン: {} };
    for (const style of ['top', 'side']) await checkStyle(style, report);
    document.querySelector(`[data-tab-style="${before}"]`).click();
    report.結果 = report.直す.length ? `直す所 ${report.直す.length} 件` : '合格';
    return JSON.stringify(report, null, 1);
  };
})();
