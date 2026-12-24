// 請求書・見積書の用紙が、今まで送っていた請求書と同じ配置かを見る。mobile_check.js と pc_check.js が読み込んで使う。
// 基準は、表計算で作っていた請求書の PDF で測った位置（A4 を 794px 幅にした時の px）。アプリの前の版を基準にしない（0.67.1 はそれで直しきれなかった）。
(() => {
  // 文字の [左, 上]。右そろえの物は [右, 上, 'right']
  const BASE = {
    宛名: ['.ip-to', 65, 141], 請求額の見出し: ['.ip-amount span', 65, 201], 請求額: ['.ip-amount b', 446, 214, 'right'],
    発効日: ['.ip-issue', 729, 123, 'right'], 自分の名前: ['.ip-from-name', 527, 183], 表: ['.ip-table', 61, 277],
  };
  const NEAR = 5; // 書体が違うので、文字の上の余白の差だけ許す
  const SAMPLE = {
    to: 'サンプル客A', myName: '見本の名前', address: ['見本の住所1'], tel: '000-0000-0000', issue: '2026-12-24', due: '2027-01-31',
    items: [{ no: 1, name: '見本の作業', qty: 1, price: 1000, amount: 1000 }], sum: 1000, total: 1000, bank: ['見本の銀行'], note: '',
  };
  const CASES = {
    基本: {}, メールあり: { mail: 'name@example.com' }, 件名あり: { subject: '見本の件名' },
    住所3行とメール: { address: ['〒000-0000', '見本県見本市見本町1-2-3', '見本ビル 101'], mail: 'name@example.com' },
  };

  // アプリの用紙を見本の中身で描き、PDF の 1 ページと同じ形の写しで測る
  function measure(doc, data) {
    const win = doc.defaultView;
    const paper = doc.getElementById('invoice-paper');
    const before = paper.innerHTML;
    const inv = win.eval('inv');
    const keep = { mode: inv.mode, snapshot: inv.snapshot };
    const copy = doc.createElement('div');
    copy.className = 'invoice-paper pdf-render pdf-page';
    try {
      Object.assign(inv, { mode: 'invoice', snapshot: { data } }); // 発行済みの控えとして渡す
      win.renderInvoicePaper();
      copy.innerHTML = paper.innerHTML;
    } finally {
      Object.assign(inv, keep);
      paper.innerHTML = before;
      if (before) win.layoutInvoicePages();
    }
    doc.body.append(copy);
    if (!copy.textContent.includes(data.to)) throw new Error('用紙に見本の中身が入らず、位置を測れない');
    const page = copy.getBoundingClientRect();
    const box = (el) => {
      const r = doc.createRange();
      r.selectNodeContents(el);
      const b = el.matches('.ip-table') ? el.getBoundingClientRect() : r.getClientRects()[0];
      return { left: b.left - page.left, right: b.right - page.left, top: b.top - page.top, bottom: b.bottom - page.top };
    };
    const at = {};
    for (const [name, [sel, , , side]] of Object.entries(BASE)) {
      const el = copy.querySelector(sel);
      const b = box(el);
      if (sel === '.ip-issue') b.right = el.getBoundingClientRect().right - page.left;
      at[name] = { x: b[side || 'left'], y: b.top };
    }
    const from = [...copy.querySelectorAll('.ip-from > div')].map(box);
    const high = page.height;
    copy.remove();
    return { at, from, high };
  }

  window.paperCheck = (doc = document) => {
    const bad = [];
    for (const [kind, extra] of Object.entries(CASES)) {
      const m = measure(doc, { ...SAMPLE, ...extra });
      for (const [name, [, x, y]] of Object.entries(BASE)) {
        const dx = m.at[name].x - x;
        const dy = m.at[name].y - y;
        if (Math.abs(dx) > NEAR || Math.abs(dy) > NEAR) bad.push(`用紙（${kind}）：${name}が今までの請求書から 横${dx.toFixed(1)}・縦${dy.toFixed(1)}px ずれている`);
      }
      m.from.forEach((b, i) => {
        if (i && b.top < m.from[i - 1].bottom - 2) bad.push(`用紙（${kind}）：住所の ${i + 1} 行目が上の行に重なる`);
        if (b.bottom > m.at.表.y) bad.push(`用紙（${kind}）：住所の ${i + 1} 行目が表に重なる`);
        if (b.left < 455) bad.push(`用紙（${kind}）：住所の ${i + 1} 行目が請求額の欄に重なる`);
      });
      if (m.high > 1123) bad.push(`用紙（${kind}）：1 ページに収まらない（${Math.round(m.high)}px）`);
    }
    return bad;
  };
})();
