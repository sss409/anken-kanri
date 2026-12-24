// プライベート表示で、個人情報の欄とサムネイルが隠れているかを見る。mobile_check.js と pc_check.js が読み込んで使う。
// 入力欄を足すと、隠すか「隠さなくてよい欄」に入れるまで、ここで見つかる（0.64.0。請求書の欄とサムネイルが見えていた）。
(() => {
  // 打ち込む文字に、名前・連絡先・金額が入らない欄
  const OPEN = ['#ar-start', '#ar-end', '#ar-q', '#extra-add-name', '#qt-item-add-name', '#work-kind-add-name', '#share-text',
    '#rule-month', '#rule-project', '#f-minutes', '#iv-adjust-pct', '#qt-adjust-pct', '#f-count', '[id^="f-repeat-"]', '[data-qk="qty"]', '[data-extra-key="name"]', '[data-extra-key="qty"]',
    '[data-out-key="work"]', '[data-item-key="name"]', '[data-qdef-key="name"]'].join(',');
  const TYPED = 'textarea, input:not([type]), input:is([type="text"], [type="tel"], [type="email"], [type="url"], [type="number"], [type="search"])';
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  const nameOf = (el) => el.id || Object.entries(el.dataset).map(([k, v]) => `${k}=${v}`).join(' ') || el.className || el.tagName;

  function openInputs(doc) {
    const css = (el) => doc.defaultView.getComputedStyle(el);
    return [...doc.querySelectorAll(TYPED)].filter((el) => !el.matches(OPEN) && css(el).webkitTextSecurity === 'none' && css(el).filter === 'none')
      .map((el) => `欄「${nameOf(el)}」が隠れない`);
  }

  // アイコンは別の絵に差し替わる（content）。ほかの画像は、消えているかだけを見る
  function openImages(doc) {
    const css = (el) => doc.defaultView.getComputedStyle(el);
    return [...doc.querySelectorAll('img')].filter((el) => css(el).visibility !== 'hidden' && css(el).content === 'normal')
      .map((el) => `画像「${nameOf(el.parentElement)}」が隠れない`);
  }

  // 編集者・外注先の名前（0.65.0）。文字・説明の吹き出し・入力の候補に残っていないか
  function openWorkers(doc) {
    const bad = [...doc.querySelectorAll('input:is([list="client-options"], [list="editor-options"], [list="outsource-to-options"])')]
      .map((el) => `欄「${nameOf(el)}」の候補に名前が出る`);
    const names = doc.defaultView.eval('privateWorkerNames()').filter((n) => n.length > 2);
    const texts = [doc.body.innerText, ...[...doc.querySelectorAll('[title], [aria-label]')].map((el) => `${el.title} ${el.getAttribute('aria-label') ?? ''}`)];
    if (names.some((n) => texts.some((t) => t.includes(n)))) bad.push('編集者か外注先の名前が文字で見える');
    return bad;
  }

  window.privateCheck = async (doc = document) => {
    const root = doc.documentElement;
    const before = root.classList.contains('private') ? 'on' : 'off';
    const tab = doc.querySelector('.view.active').id.replace('view-', '');
    const bad = new Set();
    doc.querySelector('#private-seg [data-private="on"]').click();
    for (const b of doc.querySelectorAll('#tabs [data-tab]')) {
      b.click();
      if (b.dataset.tab === 'share') doc.getElementById('share-all').click();
      await wait(60);
      if (b.dataset.tab === 'share' && !doc.querySelector('.share-card img')) bad.add('実績公開に見本の動画が無く、サムネイルを確かめられない');
      for (const text of [...openInputs(doc), ...openImages(doc), ...openWorkers(doc)]) bad.add(text);
    }
    doc.querySelector(`#tabs [data-tab="${tab}"]`).click();
    doc.querySelector(`#private-seg [data-private="${before}"]`).click();
    return [...bad].map((text) => `プライベート表示：${text}`);
  };
})();
