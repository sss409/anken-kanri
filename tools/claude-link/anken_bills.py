"""請求の決まり（js/billing.js と同じ計算）。何月分にするかの決め方と、請求書 1 枚ずつの中身。

アプリの js/billing.js を直したら、ここも同じに直す。
"""
from __future__ import annotations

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
                      'invoicedAt': r.get('invoicedAt') or single, 'paidAt': r.get('paidAt'), 'pendingSync': r.get('_pending')})
    for p in [x for x in rest if is_active(x)]:
        bills.append({'type': 'project', 'no': None, 'key': None, 'projects': [p], 'invoicedAt': p.get('invoicedAt'),
                      'paidAt': p.get('paidAt'), 'pendingSync': p.get('_pending')})
    rest = [p for p in rest if not is_active(p)]
    if rest:
        no = next(n for n in range(1, 999) if n not in used)
        bills.append({'type': 'open', 'no': no, 'key': bill_key(month, client, no), 'projects': rest,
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
    elif slips and not was_active and not isinstance(r.get('projectIds'), list):
        r['projectIds'] = [p['id'] for p in ready_to_bill(opened, settings)]
