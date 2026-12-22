// ボタンを押した時に、押した場所が画面の上で動かないようにする（0.56.1）。
// 一覧は押すたびに描き直すので、札が増えて行が伸びる・上の帯が出入りするだけで、指の下のボタンがずれていた。
// 押す前の位置を覚え、描き直しの直後（画面に出る前）にスクロールで戻す。
const Hold = (() => {
  const HOLD_MS = 1500; // 保存を待ってから描き直す物があるので、押してからこの間だけ見る
  // わざと別の場所へ動かすボタンと、自分で位置を決めている画面は対象にしない
  const SKIP = '[data-bill-month], #view-archive, #tabs, #tab-groups, .timeline';
  const ITEMS = 'button, [data-detail], [data-id]';
  let held = null;

  const keyOf = (el) => (el.id ? `#${el.id}` : Object.keys(el.dataset).length ? `${el.tagName} ${JSON.stringify(el.dataset)}` : null);
  const topOf = (el) => el.getBoundingClientRect().top;
  const headerHeight = () => document.querySelector('.app-header').offsetHeight;

  // 見えている物を「目印の名前 → 要素」で返す。同じ名前が 2 つある時は先の物
  function visibleItems(root) {
    const map = new Map();
    for (const el of root.querySelectorAll(ITEMS)) {
      const key = keyOf(el);
      if (key && !map.has(key) && el.getClientRects().length) map.set(key, el);
    }
    return map;
  }

  // 押した物が消えた時のために、上にある物（近い順）、下にある物の順で控える
  function marksAround(root, pressed) {
    const y = pressed ? topOf(pressed) : 0;
    const pressedKey = pressed && keyOf(pressed);
    // 完了などで行ごと別の場所へ移ることがあるので、押した物と同じ行の中の物は目印にしない
    const row = pressed?.closest('[data-detail]');
    const rank = (m) => (m.key === pressedKey ? -1 : m.top <= y ? y - m.top : 1e6 + m.top);
    return [...visibleItems(root)]
      .filter(([key, el]) => key === pressedKey || !row?.contains(el))
      .map(([key, el]) => ({ key, top: topOf(el) }))
      .filter((m) => m.key === pressedKey || (m.top >= 0 && m.top <= innerHeight))
      .sort((a, b) => rank(a) - rank(b));
  }

  function remember(e) {
    held = null;
    const el = e.target.closest?.('button, [data-detail]');
    if (!el || el.closest(SKIP)) return;
    const box = el.closest('#project-detail-body, .page-view');
    if (!box && el.closest('dialog, .toast')) return;
    const root = box ?? document.querySelector('.view.active');
    if (!root) return;
    const inside = root.contains(el);
    held = { box, root, inside, marks: inside ? marksAround(root, el) : [], header: headerHeight(), y: scrollY, until: performance.now() + HOLD_MS };
  }

  function release() {
    held = null;
    document.querySelector('main').style.minHeight = '';
  }

  // 中身が短くなってもスクロール位置が飛ばないように、足りない分だけ下に余白を置く
  function scrollPage(y) {
    const main = document.querySelector('main');
    main.style.minHeight = '';
    const short = y + innerHeight - document.body.offsetHeight; // scrollHeight は画面の高さより小さくならないので使わない
    if (short > 0) main.style.minHeight = `${main.offsetHeight + short}px`;
    window.scrollTo({ top: y, behavior: 'instant' });
  }

  // 一番上にいて、もう上へ送れない時は、押したボタンの段の上に足りない分のすき間を残す（次に描き直すまで）
  function padAbove(el, px) {
    const line = el.closest('.actions, .pc-btns, .status-col');
    if (line) line.style.paddingTop = `${parseFloat(getComputedStyle(line).paddingTop) + px}px`;
  }

  function restore() {
    if (!held) return;
    if (performance.now() > held.until || !held.root.isConnected) { held = null; return; }
    const { box, root, marks } = held;
    if (!box && !root.classList.contains('active')) { held = null; return; }
    const now = marks.length ? visibleItems(root) : new Map();
    const mark = marks.find((m) => now.has(m.key));
    const moved = mark ? topOf(now.get(mark.key)) - mark.top : null;
    if (box) { if (moved) box.scrollTop += moved; return; }
    const want = mark ? scrollY + moved : held.y + headerHeight() - held.header;
    const y = Math.max(0, want);
    if (Math.abs(y - scrollY) >= 1 || y + innerHeight > document.documentElement.scrollHeight) scrollPage(y);
    if (want <= -1 && mark) padAbove(now.get(mark.key), -want);
  }

  function start() {
    document.addEventListener('click', remember, true);
    for (const type of ['touchmove', 'wheel', 'keydown']) document.addEventListener(type, () => { held = null; }, { capture: true, passive: true });
    new MutationObserver(restore).observe(document.body, { childList: true, subtree: true, characterData: true, attributes: true, attributeFilter: ['hidden', 'class', 'open'] });
  }

  return { start, release };
})();

Hold.start();
