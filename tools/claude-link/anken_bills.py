"""請求の決まり（js/billing.js と同じ計算）。何月分にするかの決め方と、請求書 1 枚ずつの中身。

アプリの js/billing.js を直したら、ここも同じに直す。
"""
from __future__ import annotations

import math
import re
import unicodedata

BILLING_BY = {'due': '納期の月', 'draft': '初稿を出した月', 'done': '完了した月', 'start': '着手した月'}
KEY_RE = re.compile(r'^(\d{4}-\d{2})\|(.+?)(?:\|(\d+))?$')
TITLE_MONTH_RE = re.compile(r'(?:(\d{4})年\s*)?(?<!\d)(\d{1,2})月(?!\s*\d)')


def rule_of(settings: dict, client: str) -> dict:
    """そのクライアントの決め方。決めていなければ納期の月"""
    r = ((settings or {}).get('billingRules') or {}).get(client) or {}
    return {'by': r.get('by') if r.get('by') in BILLING_BY else 'due', 'titleMonth': bool(r.get('titleMonth'))}


def rule_text(rule: dict) -> str:
    return BILLING_BY[rule['by']] + ('（案件名に「○月」があればその月）' if rule['titleMonth'] else '')


def title_month(title: str, due: str) -> str | None:
    """案件名の「11月」「2026年11月」を読む。年が無ければ納期にいちばん近い年"""
    m = TITLE_MONTH_RE.search(unicodedata.normalize('NFKC', title or ''))
    if not m or not 1 <= int(m[2]) <= 12:
        return None
    mon = int(m[2])
    if m[1]:
        return f'{m[1]}-{mon:02d}'
    y, d = int(due[:4]), int(due[:4]) * 12 + int(due[5:7])
    best = min((y - 1, y, y + 1), key=lambda n: abs(n * 12 + mon - d))
    return f'{best}-{mon:02d}'


def auto_month(p: dict, settings: dict) -> str:
    """決め方どおりの請求月。日付が決まっていない間は納期の月"""
    rule = rule_of(settings, p.get('client'))
    by_title = title_month(p.get('title'), p['dueDate']) if rule['titleMonth'] else None
    if by_title:
        return by_title
    date = {'due': p['dueDate'], 'start': p.get('startDate'), 'done': p.get('completedAt'),
            'draft': p.get('draftAt') or p.get('completedAt')}[rule['by']]
    return (date or p['dueDate'])[:7]


def bill_key(month: str, client: str, no: int = 1) -> str:
    return f'{month}|{client}' + (f'|{no}' if no > 1 else '')


def parse_key(key: str) -> tuple[str, str, int]:
    m = KEY_RE.match(key or '')
    return (m[1], m[2], int(m[3] or 1)) if m else ('', '', 1)


def is_active(r: dict | None) -> bool:
    """発行か入金が付いている記録（＝中身が決まった請求書）"""
    return bool(r and (r.get('invoicedAt') or r.get('paidAt')))


TAX_RATE = 10
TAX_MODES = {'none': 'なし', 'add': '10%を足す', 'in': '込み（内税）'}


def tax_mode_of(x: dict | None) -> str:
    """設定・見積書・請求の記録の taxMode（無い・知らない値は none）"""
    mode = (x or {}).get('taxMode')
    return mode if mode in TAX_MODES else 'none'


def with_tax(total, mode: str) -> dict:
    """請求書 1 枚の合計に消費税を入れる（端数は切り捨て。none の時は tax を付けない）"""
    if mode == 'add':
        tax = math.floor(total * TAX_RATE / 100)
        return {'total': total + tax, 'tax': {'mode': mode, 'rate': TAX_RATE, 'subtotal': total, 'amount': tax}}
    if mode == 'in':
        tax = math.floor(total * TAX_RATE / (100 + TAX_RATE))
        return {'total': total, 'tax': {'mode': mode, 'rate': TAX_RATE, 'subtotal': total - tax, 'amount': tax}}
    return {'total': total}


def tax_lines(d: dict) -> list[tuple]:
    """用紙と CSV の合計の行（見出し, 金額）"""
    t = d.get('tax')
    if not t:
        return [('合計金額', d['total'])]
    if t['mode'] == 'add':
        return [('小計', t['subtotal']), (f'消費税（{t["rate"]}%）', t['amount']), ('合計金額', d['total'])]
    return [('合計金額', d['total']), (f'うち消費税（{t["rate"]}%）', t['amount'])]


# ---------- 源泉徴収税額・インボイス調整費（0.66.0。js/billing.js と同じ計算） ----------

ADJUST_MODES = ('none', 'rate', 'yen')
ADJUST_RATE = 30


def _whole(v, fallback: int, most: int) -> int:
    try:
        return min(most, max(0, math.floor(float(v))))
    except (TypeError, ValueError, OverflowError):
        return fallback


def cut_of(x: dict | None) -> dict:
    """差し引く物の決め方だけを読む（設定・控え・請求の記録のどれからでも）"""
    x = x or {}
    return {'withhold': bool(x.get('withhold')), 'adjust': x.get('adjust') if x.get('adjust') in ADJUST_MODES else 'none',
            'rate': _whole(x.get('rate'), ADJUST_RATE, 100), 'yen': _whole(x.get('yen'), 0, 10 ** 9)}


def has_cut(cut: dict) -> bool:
    return cut['withhold'] or cut['adjust'] != 'none'


def bill_options_of(settings: dict, client: str) -> dict:
    o = ((settings or {}).get('billOptions') or {}).get(client) or {}
    return {'group': o.get('group') is not False, **cut_of(o)}


def withholding_of(base) -> int:
    """報酬の源泉徴収税額：100 万円まで 10.21%、超えた分は 20.42%。1 円未満は切り捨て"""
    return math.floor(base * 1021 / 10000) if base <= 1000000 else math.floor((base - 1000000) * 2042 / 10000) + 102100


def bill_amounts(total, mode: str, cut: dict) -> dict:
    """請求書 1 枚の額。total は差し引いた後（振り込まれる額）、cut.gross が引く前の合計"""
    d = with_tax(total, mode)
    if not has_cut(cut):
        return d
    tax = d['tax']['amount'] if d.get('tax') else math.floor(total * TAX_RATE / (100 + TAX_RATE))
    adjust = min(d['total'], {'none': 0, 'rate': math.floor(tax * cut['rate'] / 100), 'yen': cut['yen']}[cut['adjust']])
    withhold = withholding_of(d['tax']['subtotal'] if d.get('tax') else total) if cut['withhold'] else 0
    return {**d, 'total': d['total'] - adjust - withhold,
            'cut': {**{k: cut[k] for k in ('withhold', 'adjust', 'rate', 'yen')}, 'gross': d['total'], 'adjustAmount': adjust, 'withholdAmount': withhold}}


NET_LABEL = '差引ご請求額'


def total_lines(d: dict) -> list[tuple]:
    """用紙と CSV の合計の行。差し引く物があれば、その下に引く額と差引後の額を足す"""
    c = d.get('cut')
    if not c:
        return tax_lines(d)
    lines = tax_lines({**d, 'total': c['gross']})
    if c['adjust'] != 'none':
        lines.append((f'インボイス調整費（消費税の{c["rate"]}%）' if c['adjust'] == 'rate' else 'インボイス調整費', -c['adjustAmount']))
    if c['withhold']:
        lines.append(('源泉徴収税額', -c['withholdAmount']))
    return [*lines, (NET_LABEL, d['total'])]


def bill_cut(b: dict, settings: dict) -> dict:
    """まだ請求していない分は今の設定、請求した分はその時の扱いのまま"""
    return cut_of(((settings or {}).get('billOptions') or {}).get(b['client'])) if b['type'] == 'open' else cut_of(b.get('cut'))


def bill_amount_of(b: dict, total, settings: dict) -> int:
    return bill_amounts(total, bill_tax_mode(b, settings), bill_cut(b, settings))['total']


def snapshot_cut(snap: dict | None) -> dict:
    return cut_of(((snap or {}).get('data') or {}).get('cut'))


def group_items(rows: list[dict], month: str | None) -> list[dict]:
    """明細の行をまとめる。rows = [{key, name, item}]。同じ key が 2 件以上なら name の 1 行にし、数量と金額を足す"""
    size = {}
    for r in rows if month else []:
        if r['key']:
            size[r['key']] = size.get(r['key'], 0) + 1
    if any(n > 1 for n in size.values()):   # まとめる時は、動画の行を先に、追加料金を後に置く
        rows = sorted(rows, key=lambda r: bool(r['key'] and r['key'][0] == 'x'))
    made, items = {}, []
    for r in rows:
        if size.get(r['key'], 0) < 2:
            items.append(r['item'])
        elif r['key'] in made:
            made[r['key']]['qty'] += r['item']['qty'] or 0
            made[r['key']]['amount'] += r['item']['amount']
        else:
            made[r['key']] = {**r['item'], 'name': r['name'], 'qty': r['item']['qty'] or 0}
            items.append(made[r['key']])
    return [{'no': i + 1, **it} for i, it in enumerate(items)]


def snapshot_tax_mode(snap: dict | None) -> str:
    return tax_mode_of({'taxMode': (((snap or {}).get('data') or {}).get('tax') or {}).get('mode')})


def bill_tax_mode(b: dict, settings: dict) -> str:
    """まだ請求していない分は今の設定、請求した分はその時の扱いのまま"""
    return tax_mode_of(settings) if b['type'] == 'open' else b.get('taxMode') or 'none'


def bills_of(projects, invoices, month: str, client: str) -> list[dict]:
    """その月・そのクライアントの請求書の並び：発行・入金の付いた物 → 案件別 → まだ請求していない分（open）"""
    rest = [p for p in projects if p.get('billingMonth') == month and p.get('client') == client]
    recs = []
    for r in invoices:
        mon, cl, no = parse_key(r.get('key'))
        if (mon, cl) == (month, client) and is_active(r):
            recs.append((no, r))
    bills, used = [], set()
    for no, r in sorted(recs, key=lambda x: x[0]):
        used.add(no)
        ids = r.get('projectIds')
        mine = [p for p in rest if not isinstance(ids, list) or p['id'] in ids]
        if not mine:
            continue
        rest = [p for p in rest if p not in mine]
        single = max(p['invoicedAt'] for p in mine) if all(p.get('invoicedAt') for p in mine) else None
        bills.append({'type': 'month', 'no': no, 'key': r['key'], 'projects': mine,
                      'invoicedAt': r.get('invoicedAt') or single, 'paidAt': r.get('paidAt'), 'pendingSync': r.get('_pending'),
                      'taxMode': snapshot_tax_mode(r['snapshot']) if r.get('invoicedAt') and r.get('snapshot') else tax_mode_of(r),
                      'client': client, 'cut': snapshot_cut(r['snapshot']) if r.get('invoicedAt') and r.get('snapshot') else cut_of(r.get('billCut'))})
    for p in [x for x in rest if is_active(x)]:
        bills.append({'type': 'project', 'no': None, 'key': None, 'projects': [p], 'invoicedAt': p.get('invoicedAt'),
                      'paidAt': p.get('paidAt'), 'pendingSync': p.get('_pending'),
                      'taxMode': snapshot_tax_mode(p.get('invoiceSnapshot')) if p.get('invoicedAt') else 'none',
                      'client': client, 'cut': snapshot_cut(p.get('invoiceSnapshot')) if p.get('invoicedAt') else cut_of(None)})
    rest = [p for p in rest if not is_active(p)]
    if rest:
        no = next(n for n in range(1, 999) if n not in used)
        bills.append({'type': 'open', 'no': no, 'key': bill_key(month, client, no), 'client': client, 'projects': rest,
                      'invoicedAt': None, 'paidAt': None, 'pendingSync': None})
    return bills


def ready_to_bill(projects: list[dict], settings: dict) -> list[dict]:
    """今、請求書に入れてよい動画（決め方の日が来た物）。1 本も無ければ全部"""
    ready = [p for p in projects if p.get('status') == 'done'
             or (rule_of(settings, p.get('client'))['by'] == 'draft' and p.get('draftAt'))]
    return ready or projects


def apply_invoice(projects, inv: dict, settings: dict, patch: dict, slips: bool = True) -> None:
    """取り込み待ちの請求のパッチを、アプリと同じ形で当てる（発行・入金が付いたら入れた動画を残す。slips=False は 0.36 までのアプリ）"""
    key = patch['key']
    month, client, _ = parse_key(key)
    opened = next((b['projects'] for b in bills_of(projects, inv.values(), month, client) if b['type'] == 'open'), [])
    r = inv.setdefault(key, {'key': key, 'month': month, 'client': client, 'invoicedAt': None, 'paidAt': None})
    was_active = is_active(r)
    r.update(patch.get('after', {}))
    r['_pending'] = True
    if not is_active(r):
        r['projectIds'] = None
        r['taxMode'] = None
        r['billCut'] = None
        return
    if (patch.get('after') or {}).get('snapshot'):
        r['taxMode'] = snapshot_tax_mode(r['snapshot'])
        r['billCut'] = snapshot_cut(r['snapshot'])
    elif not was_active:   # 請求した時の税の扱いを残す
        r['taxMode'] = tax_mode_of(settings)
        r['billCut'] = cut_of(((settings or {}).get('billOptions') or {}).get(client))
    if slips and not was_active and not isinstance(r.get('projectIds'), list):
        r['projectIds'] = [p['id'] for p in ready_to_bill(opened, settings)]
