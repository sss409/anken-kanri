// 請求書・見積書の用紙で、メールアドレスの有り無しで宛名・金額・表の位置が動かないかを見る。mobile_check.js と pc_check.js が読み込んで使う。
// 0.63.0 でメールアドレスの行を足した時、宛名と請求額が 1 行分下がった（0.67.1 で直した）。
(() => {
  const PARTS = { 宛名: '.ip-to', 自分の名前: '.ip-from-name', 金額: '.ip-amount', 表: '.ip-table' };
  const SAMPLE = {
    to: 'サンプル客A', myName: '見本の名前', address: ['見本の住所1', '見本の住所2'], tel: '000-0000-0000', issue: '2026-12-24', due: '2027-01-31',
    items: [{ no: 1, name: '見本の作業', qty: 1, price: 1000, amount: 1000 }], sum: 1000, total: 1000, bank: ['見本の銀行'], note: '',
  };

  // アプリの用紙を見本の中身で描き、PDF と同じ幅の写しで位置を測る
  function measure(doc, data) {
    const win = doc.defaultView;
    const paper = doc.getElementById('invoice-paper');
    const before = paper.innerHTML;
    const inv = win.eval('inv');
    const keep = { mode: inv.mode, snapshot: inv.snapshot };
    const copy = doc.createElement('div');
    copy.className = 'invoice-paper pdf-render';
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
    const box = (sel) => copy.querySelector(sel)?.getBoundingClientRect();
    const top = box('.ip-title').top;
    const at = Object.fromEntries(Object.entries(PARTS).map(([name, sel]) => [name, box(sel).top - top]));
    const text = doc.createRange();
    if (data.mail) text.selectNodeContents(copy.querySelector('.ip-from').lastElementChild);
    const mail = data.mail ? text.getBoundingClientRect() : null;
    const amount = box('.ip-amount');
    const hit = mail && ((mail.left < amount.right && mail.bottom > amount.top) || mail.bottom > box('.ip-table').top);
    copy.remove();
    return { at, hit };
  }

  window.paperCheck = (doc = document) => {
    const bad = [];
    for (const [kind, subject] of [['件名なし', ''], ['件名あり', '見本の件名']]) {
      const plain = measure(doc, { ...SAMPLE, subject });
      const mailed = measure(doc, { ...SAMPLE, subject, mail: 'name@example.com' });
      for (const name of Object.keys(PARTS)) {
        const gap = mailed.at[name] - plain.at[name];
        if (Math.abs(gap) > 0.5) bad.push(`用紙（${kind}）：メールアドレスを載せると${name}が ${gap.toFixed(1)}px 動く`);
      }
      if (mailed.hit) bad.push(`用紙（${kind}）：メールアドレスが金額か表に重なる`);
    }
    return bad;
  };
})();
