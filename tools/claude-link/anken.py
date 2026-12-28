"""案件管理アプリ ⇔ Claude（仮想カンパニー .company）の連携ツール

アプリは同期のたびに、マイドライブの「案件管理（Claude連携）」フォルダへ
  anken-kanri.json  … 写し（アプリだけが書く。ここでは読むだけ）
を書き、同じフォルダの
  claude-inbox.json … 受け箱（このツールだけが書く。アプリは読むだけ）
の変更（パッチ）を取り込む。取り込んだ結果は写しの claude.results に出る。

使い方（Python 3.10 以上・標準ライブラリだけ）。アプリの画面でできる操作はすべてここからできる（対応表は docs/Claude連携.md）:
  見る   status / list [--all|--done] / show <案件> / billing [月] / director [月] / calendar [月] / clients [--period]
         trash / price / extra-item / editor / setting（引数なしで今の値）
  案件   add / set <案件> ... / done <案件> / undone <案件> / delete <案件>（ゴミ箱へ）/ restore <案件>（ゴミ箱から）
  請求   bill <月> <クライアント> [--invoiced 日付|今日|なし] [--paid 日付|今日|なし]（請求書の発行・入金の済／未）
         invoice <月> <クライアント> | invoice --project <案件>（請求書の PDF・CSV を作って「発行済」にする）
  設定   price <クライアント> ... / extra-item add|set|remove / editor add|remove / setting --my-name ...
  データ export [--out] / import <ファイル> --yes
  .company  company [--dry-run] / link <jobファイル> <案件>
  提出   deliveries [--dry-run] [--all]（提出フォルダの動画を案件に入れる。company でも毎回する）
  開く   projectfiles [--dry-run]（PC の .prproj を案件に入れて、一覧に「開く」を出す。company でも毎回する）
  自動編集 autoedit [--dry-run]（自動編集の動画ができた案件に「自動編集済み」の日を入れる。company でも毎回する）
  公開   publish --file <json> [--dry-run]（YouTube・X に公開された動画を案件に入れる。反応分析部の pub_watch.py が使う）
<案件> は id の先頭 6 文字以上か、案件名・クライアント名の一部。
書き込む前に、写し・受け箱・書き換える jobs のファイルを <.company>/.anken/backup/<日時>/ に必ずコピーする。
"""
from __future__ import annotations

import argparse
import copy
import datetime as dt
import html
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import time
import uuid
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import anken_bills as bl  # noqa: E402  請求の決まり（js/billing.js と同じ計算）

LINK_DIR = Path(os.environ.get('ANKEN_LINK_DIR', r'G:\マイドライブ\案件管理（Claude連携）'))
COMPANY = Path(os.environ.get('ANKEN_COMPANY', r'E:\個人フォルダ\.company'))
MIRROR = LINK_DIR / 'anken-kanri.json'
INBOX = LINK_DIR / 'claude-inbox.json'
WORK = COMPANY / '.anken'
STATE = WORK / 'state.json'
MIRROR_CACHE = WORK / 'mirror-cache.json'  # drive-sync.cjs が書いた写しの控え（G:\ に届くまでの間）
DRIVE_SYNC = Path(__file__).with_name('drive-sync.cjs')
BACKUP = WORK / 'backup'
LOG = WORK / 'log.txt'
BY = os.environ.get('ANKEN_BY', '秘書')
WROTE = []  # この 1 回で受け箱に書いたパッチの id（終わりにまとめて同期する）

STAGES = {'作業中': None, 'カット済み': 'cut', '初稿提出': 'draft', '修正中': 'revision', '完了': 'done'}
STAGE_OF_APP = {None: '作業中', 'cut': 'カット済み', 'draft': '初稿提出', 'revision': '修正中'}
RESULT_LABEL = {'applied': '取り込み済み', 'partial': '一部取り込み', 'already': '取り込み済み（同じ値）',
                'conflict': '競合（アプリの値を残した）', 'skipped': '取り込まれず', 'error': 'エラー'}
KIND_LABEL = {'short': 'ショート', 'long': 'ロング'}
# delete・restore・invoice・settings・import の操作はアプリ 0.18.0 から取り込める（古い版は「知らない操作」で捨てる）
MIN_APP = (0, 18, 0)
DEL = object()  # 設定の項目を消す印

# Windows のコンソールでも日本語を出す
for s in (sys.stdout, sys.stderr):
    try:
        s.reconfigure(encoding='utf-8')
    except Exception:
        pass


class Stop(Exception):
    pass


def now_iso() -> str:
    return dt.datetime.now(dt.timezone.utc).isoformat(timespec='milliseconds').replace('+00:00', 'Z')


def today() -> str:
    return dt.date.today().isoformat()


def log(msg: str) -> None:
    WORK.mkdir(parents=True, exist_ok=True)
    with LOG.open('a', encoding='utf-8') as f:
        f.write(f'{dt.datetime.now().isoformat(timespec="seconds")} {msg}\n')


# ---------- 写し・受け箱 ----------

def read_json(path: Path) -> dict:
    try:
        text = path.read_text(encoding='utf-8-sig')
    except FileNotFoundError:
        raise Stop(f'{path} がありません。アプリの設定 →「Claude 連携」をオンにして、同期してください')
    try:
        return json.loads(text or '{}')
    except json.JSONDecodeError as e:
        raise Stop(f'{path.name} が JSON として読めません（{e}）')


def load_mirror() -> dict:
    m = read_json(MIRROR)
    # Claude から同期した直後は、G:\ の写しより控えの方が新しい
    if MIRROR_CACHE.exists():
        c = read_json(MIRROR_CACHE)
        if c.get('app') == 'anken-kanri-mirror' and str(c.get('savedAt', '')) > str(m.get('savedAt', '')):
            m = c
    if m.get('app') != 'anken-kanri-mirror':
        raise Stop(f'{MIRROR.name} がまだ空です。アプリを開いて同期してください')
    return m


def load_inbox() -> dict:
    ib = read_json(INBOX)
    ib.setdefault('patches', [])
    return ib


def device_text(d: dict | None) -> str:
    return f'{d.get("label", "不明")} #{d.get("id", "?")}' if d else '端末の記録なし（0.16.0 以前）'


def local_time(iso: str) -> str:
    try:
        return dt.datetime.fromisoformat(iso.replace('Z', '+00:00')).astimezone().strftime('%m/%d %H:%M:%S')
    except Exception:
        return iso or '?'


def mirror_age_note(m: dict) -> str:
    try:
        saved = dt.datetime.fromisoformat(m['savedAt'].replace('Z', '+00:00'))
    except Exception:
        return ''
    mins = (dt.datetime.now(dt.timezone.utc) - saved).total_seconds() / 60
    local = saved.astimezone().strftime('%m/%d %H:%M')
    by = f'・{device_text(m["device"])} が書いた' if m.get('device') else ''
    if mins > 24 * 60:
        return f'写しは {local} のもの{by}（1 日以上前。アプリを開いて同期すると新しくなる）'
    return f'写しは {local} のもの{by}'


def backup(*paths: Path) -> Path:
    stamp = dt.datetime.now().strftime('%Y%m%d-%H%M%S-%f')[:-3]
    dest = BACKUP / stamp
    dest.mkdir(parents=True, exist_ok=True)
    for p in paths:
        if p.exists():
            # .company の案件は どれも「進行.md」なので、.company からの場所を名前にする（clients__<クライアント>__<シリーズ>__…__進行.md）
            try:
                name = p.resolve().relative_to(COMPANY.resolve()).as_posix().replace('/', '__')
            except ValueError:
                name = p.name
            shutil.copy2(p, dest / name)
    # 古いバックアップは 60 個まで残す
    olds = sorted(d for d in BACKUP.iterdir() if d.is_dir())
    for d in olds[:-60]:
        shutil.rmtree(d, ignore_errors=True)
    return dest


def write_inplace(path: Path, text: str) -> None:
    """ファイルを置き換えずに中身だけ書き換える（Google ドライブ上のファイル ID を変えない＝アプリが読み続けられる）"""
    data = text.encode('utf-8')
    with path.open('r+b') as f:
        f.seek(0)
        f.write(data)
        f.truncate()
        f.flush()
        os.fsync(f.fileno())


def done_ids(m: dict) -> set[str]:
    return {r.get('id') for r in m.get('claude', {}).get('results', [])}


def pending(m: dict, ib: dict) -> list[dict]:
    d = done_ids(m)
    return [p for p in ib['patches'] if p.get('id') not in d]


def save_patches(new: list[dict], m: dict, ib: dict, extra_backup: tuple[Path, ...] = ()) -> None:
    """受け箱にパッチを足す（取り込み済みのものは消す）。書く前にバックアップ"""
    dest = backup(MIRROR, INBOX, *extra_backup)
    keep = pending(m, ib)
    out = {'app': 'anken-kanri-inbox', 'version': 1, 'updatedAt': now_iso(),
           'note': 'Claude が書く受け箱。アプリは同期のたびに読み、結果を anken-kanri.json の claude.results に出す',
           'patches': keep + new}
    write_inplace(INBOX, json.dumps(out, ensure_ascii=False, indent=1))
    WROTE.extend(p['id'] for p in new)
    for p in new:
        log(f'受け箱に追加 {p["op"]} {p.get("projectId") or p.get("project", {}).get("id")} '
            f'{json.dumps(p.get("after") or p.get("project"), ensure_ascii=False)} （バックアップ {dest.name}）')


# ---------- 案件 ----------

def get_path(obj, path):
    for k in path:
        if isinstance(obj, dict):
            obj = obj.get(k)
        elif isinstance(obj, list) and str(k).isdigit() and int(k) < len(obj):
            obj = obj[int(k)]
        else:
            return None
    return obj


def set_path(obj: dict, path: list, value, remove: bool = False) -> dict:
    root = copy.deepcopy(obj or {})
    cur = root
    for k in path[:-1]:
        nxt = cur[int(k)] if isinstance(cur, list) else cur.get(k)
        if not isinstance(nxt, (dict, list)):
            nxt = {}
            if isinstance(cur, list):
                cur[int(k)] = nxt
            else:
                cur[k] = nxt
        cur = nxt
    last = path[-1]
    if isinstance(cur, list):
        if remove:
            cur.pop(int(last))
        else:
            cur[int(last)] = value
    elif remove:
        cur.pop(last, None)
    else:
        cur[last] = value
    return root


def view(m: dict, ib: dict) -> dict:
    """写しのデータに、まだ取り込まれていない受け箱の変更を重ねたもの（案件・請求・ゴミ箱・設定。重ねた物は _pending に印）"""
    d = m['data']
    ps = {p['id']: dict(p) for p in d['projects']}
    inv = {r['key']: dict(r) for r in d.get('invoices') or []}
    trash = {x['id']: dict(x) for x in d.get('deleted') or []}
    st = copy.deepcopy(d.get('settings') or {})
    for patch in sorted(pending(m, ib), key=lambda x: x.get('at', '')):
        op, pid = patch.get('op'), patch.get('projectId')
        if op == 'add':
            p = dict(patch['project'])
            p.setdefault('status', 'active')
            p['_pending'] = True
            ps.setdefault(p['id'], p)
        elif op == 'update' and pid in ps:
            ps[pid].update(patch.get('after', {}))
            ps[pid]['_pending'] = True
        elif op == 'delete' and pid in ps:
            trash[pid] = {'id': pid, 'deletedAt': patch['at'], 'by': patch.get('by'), 'project': ps.pop(pid), '_pending': True}
        elif op == 'restore' and pid not in ps:
            snap = (trash.get(pid) or {}).get('project') or patch.get('project')
            if snap:
                ps[pid] = {**snap, '_pending': True}
        elif op == 'invoice':
            bl.apply_invoice(ps.values(), inv, st, patch, slips=app_version(m) >= SLIP_APP)
        elif op == 'settings':
            for c in patch.get('changes', []):
                st = set_path(st, c['path'], c.get('after'), bool(c.get('remove')))
        elif op == 'import':
            data = patch.get('data') or {}
            keep = {p['id'] for p in data.get('projects', [])}
            for p in ps.values():
                if p['id'] not in keep:
                    trash[p['id']] = {'id': p['id'], 'deletedAt': patch['at'], 'by': patch.get('by'), 'project': p, '_pending': True}
            ps = {p['id']: {**p, '_pending': True} for p in data.get('projects', [])}
            if data.get('settings'):
                st = copy.deepcopy(data['settings'])
    return {'projects': ps, 'invoices': inv, 'trash': trash, 'settings': st}


def projects_view(m: dict, ib: dict) -> list[dict]:
    """写しの案件に、まだ取り込まれていない受け箱の変更を重ねたもの（_pending に印）"""
    return list(view(m, ib)['projects'].values())


def find_project(ps: list[dict], q: str) -> dict:
    hits = [p for p in ps if p['id'] == q] or [p for p in ps if len(q) >= 6 and p['id'].startswith(q)]
    if not hits:
        words = q.split()
        hits = [p for p in ps if all(w in f'{p.get("client", "")} {p.get("title", "")}' for w in words)]
        exact = [p for p in hits if p.get('title') == q]
        hits = exact or hits
    if len(hits) == 1:
        return hits[0]
    if not hits:
        raise Stop(f'「{q}」に当たる案件がありません')
    lines = '\n'.join(f'  {p["id"][:8]}  {p.get("client")}  {p.get("title")}  納期 {p.get("dueDate")}' for p in hits[:20])
    raise Stop(f'「{q}」に当たる案件が {len(hits)} 件あります。id の先頭で指定してください\n{lines}')


def stage_label(p: dict) -> str:
    if p.get('status') == 'done':
        return '完了'
    return STAGE_OF_APP.get(p.get('stage'), '作業中')


def units(p: dict) -> float:
    if p.get('priceUnit') == 'minute':
        return int(float(p.get('minutes') or 0)) * p.get('count', 0)
    return p.get('count', 0)


def amount(p: dict) -> float:
    extra = sum((x.get('price') or 0) * (x.get('qty') or 0) for x in p.get('extras') or [])
    return (p.get('unitPrice') or 0) * units(p) + extra


def base_amount(p: dict) -> float:
    return (p.get('unitPrice') or 0) * units(p)


def outsource_amount(p: dict) -> float:
    return sum(float(x.get('amount') or 0) for x in p.get('outsources') or [])


def fee(p: dict) -> float:
    """払うお金＝担当編集者の委託費（委託単価 × 本数・尺）＋外注費（アプリの feeOf と同じ）"""
    return float(p.get('feeUnit') or 0) * units(p) + outsource_amount(p)


def yen(n: float) -> str:
    return f'¥{int(round(n)):,}'


def row(p: dict) -> str:
    mark = ' ※アプリ取り込み待ち' if p.get('_pending') else ''
    prog = f' ・ {p["progress"]}' if p.get('progress') else ''
    kind = {'short': 'ショート', 'long': 'ロング'}.get(p.get('kind'), p.get('kind'))
    pay = []
    if p.get('feeUnit') is not None:
        pay.append(f'委託単価 {yen(p["feeUnit"])}{"/分" if p.get("priceUnit") == "minute" else ""}')
    for x in p.get('outsources') or []:
        pay.append(f'外注 {x.get("work") or "?"}→{x.get("to") or "?"} {yen(x.get("amount") or 0)}')
    paid = f'（{"・".join(pay)}）' if pay else ''
    return (f'{p.get("dueDate")}  {p["id"][:8]}  [{p.get("client")}] {p.get("title") or "（案件名なし）"}'
            f'（{kind}）  {stage_label(p)}{prog}  {yen(amount(p))}{paid}{mark}')


def stage_fields(label: str, p: dict | None) -> dict:
    if label not in STAGES:
        raise Stop(f'段階は {"・".join(STAGES)} のどれかで指定してください')
    if label == '完了':
        return {'status': 'done', 'completedAt': (p or {}).get('completedAt') or today()}
    st = STAGES[label]
    out = {'status': 'active', 'completedAt': None, 'stage': st}
    if st and not (p or {}).get(f'{st}At'):
        out[f'{st}At'] = today()
    if not st and (p or {}).get('cutAt'):
        out['cutAt'] = None   # 作業中に戻す＝カット済みの取り消し（見回りが AI の作業を取り消す）
    return out


def make_update(m: dict, ib: dict, pid: str, after: dict, note: str = '') -> dict | None:
    """after のうち、いまの値と違うものだけのパッチ。before は写しの値（取り込み待ちのパッチがあればその after）"""
    base = next((p for p in m['data']['projects'] if p['id'] == pid), None)
    view = next(p for p in projects_view(m, ib) if p['id'] == pid)
    after = {k: v for k, v in after.items() if view.get(k) != v}
    if not after:
        return None
    before = {}
    for k in after:
        before[k] = (base or {}).get(k)
        for patch in sorted(pending(m, ib), key=lambda x: x.get('at', '')):
            if patch.get('op') == 'add' and patch.get('project', {}).get('id') == pid:
                before[k] = patch['project'].get(k)   # まだ取り込まれていない追加
            elif patch.get('projectId') == pid and k in patch.get('after', {}):
                before[k] = patch['after'][k]
    return {'id': f'c-{uuid.uuid4().hex[:12]}', 'at': now_iso(), 'by': BY, 'op': 'update',
            'projectId': pid, 'before': before, 'after': after, 'note': note}


def new_patch(op: str, note: str = '', **kw) -> dict:
    return {'id': f'c-{uuid.uuid4().hex[:12]}', 'at': now_iso(), 'by': BY, 'op': op, **kw, 'note': note}


def app_version(m: dict) -> tuple:
    nums = re.findall(r'\d+', m.get('appVersion') or '')
    return tuple(int(x) for x in nums[:3]) if len(nums) >= 3 else (0, 0, 0)


def need_app(m: dict, what: str) -> None:
    """新しい操作は、写しを書いたアプリが 0.18.0 以降の時だけ受け箱に書く（古い版は知らない操作として捨ててしまう）"""
    if app_version(m) < MIN_APP:
        raise Stop(f'{what}はアプリ v{".".join(map(str, MIN_APP))} 以降が取り込みます。写しは v{m.get("appVersion") or "?"} が書いたもの。'
                   '新しい版を公開して、アプリを開いて同期してから使ってください')


def invoice_patch(v: dict, key: str, after: dict, note: str = '') -> dict | None:
    cur = v['invoices'].get(key) or {}
    after = {k: x for k, x in after.items() if cur.get(k) != x}
    if not after:
        return None
    return new_patch('invoice', note, key=key, before={k: cur.get(k) for k in after}, after=after)


def settings_patch(v: dict, changes: list[tuple[list, object]], note: str = '') -> dict | None:
    """changes: [(path, 値 or DEL)]。いまの値と同じものは省く"""
    out = []
    st = v['settings']
    for path, val in changes:
        cur = get_path(st, path)
        if val is DEL:
            if cur is not None:
                out.append({'path': path, 'before': cur, 'remove': True})
                st = set_path(st, path, None, True)
        elif cur != val:
            out.append({'path': path, 'before': cur, 'after': val})
            st = set_path(st, path, val)
    return new_patch('settings', note, changes=out) if out else None


def save_and_say(patches: list, m: dict, ib: dict, say: str) -> None:
    patches = [p for p in patches if p]
    if not patches:
        print('変える所はありません（もう同じ値）')
        return
    save_patches(patches, m, ib)
    print(f'受け箱に追加しました: {say}')


# ---------- 提出した動画（deliveries） ----------
# クライアントごとの提出フォルダを見て、案件名と合う動画を案件の deliveries に入れる（アプリ 0.19.0 から出る）
# どのフォルダを見るかは <.company>/.anken/deliveries.json（無ければ E:\<クライアント>\提出 があればそこを見る形で作る。別の場所は手で書く）

DELIVERY_APP = (0, 19, 0)
DELIVERY_CONF = WORK / 'deliveries.json'
VIDEO_EXT = {'.mp4', '.mov', '.m4v'}
DELIVERY_SKIP_DIRS = ['frameio', '_frameio_手元に無い', 'サムネイル', 'test']
DELIVERY_KEEP = 12  # 1 案件に残す数（新しい方から）
DELIVERY_ROOT_ENV = os.environ.get('ANKEN_DELIVERY_ROOT')  # テスト用：<ここ>\<クライアント>\提出 を見る
VERSION_RE = re.compile(r'【\s*([初一二三四五六七八九十\d]+)\s*稿\s*】|【\s*((?:修正|完成|最終)[^】]*)\s*】')
CORE_DROP_RE = re.compile(r'【\s*(?:[初一二三四五六七八九十\d]+\s*稿|(?:修正|完成|最終)[^】]*)\s*】')
CORE_SYMBOL_RE = re.compile(r'[\s_\-－ー・･、。,.!！?？()（）「」『』\[\]［］~〜【】]+')


def delivery_conf(clients) -> dict:
    """{'roots': {クライアント: [フォルダ]}, 'skipDirs': [...]}。初めて出たクライアントは、いまあるフォルダで足す（あとで手で直せる）"""
    conf = json.loads(DELIVERY_CONF.read_text(encoding='utf-8')) if DELIVERY_CONF.exists() else {}
    roots = conf.get('roots') or {}
    added = False
    for c in sorted(set(clients)):
        if roots.get(c):   # 空のクライアントは、既定の場所ができていれば足す
            continue
        if DELIVERY_ROOT_ENV:
            cand = [str(Path(DELIVERY_ROOT_ENV) / c / '提出')]
        else:
            cand = [rf'E:\{c}\提出']
        found = [r for r in cand if Path(r).is_dir()]
        if found or c not in roots:
            roots[c] = found
            added = True
    if added or not DELIVERY_CONF.exists():
        conf = {'説明': 'クライアントごとに、提出した動画を置くフォルダ（下のフォルダも全部見る）。空なら見ない（E:/<クライアント>/提出 ができたら自動で足す）。skipDirs の名前のフォルダは見ない',
                'roots': roots, 'skipDirs': conf.get('skipDirs') or DELIVERY_SKIP_DIRS}
        WORK.mkdir(parents=True, exist_ok=True)
        DELIVERY_CONF.write_text(json.dumps(conf, ensure_ascii=False, indent=1), encoding='utf-8')
    conf.setdefault('skipDirs', DELIVERY_SKIP_DIRS)
    return conf


def name_core(s: str) -> str:
    """比べるための形：全角半角・大文字小文字をそろえ、稿の印・「コピー_」・日付の頭（1119_）・記号と空白を取る"""
    import unicodedata
    s = unicodedata.normalize('NFKC', s or '').lower()
    s = CORE_DROP_RE.sub('', s)
    s = re.sub(r'(?:コピー_)+', '', s)
    s = re.sub(r'^\s*\d{4}_', '', s)
    return CORE_SYMBOL_RE.sub('', s)


def version_label(name: str) -> str:
    """【初稿】→ 初稿、【二稿】→ 二稿、【修正版】→ 修正版。印が無ければ「提出」"""
    m = VERSION_RE.search(name)
    label = (f'{m.group(1)}稿' if m.group(1) else m.group(2).strip()) if m else ''
    extra = '・'.join(t for t in ('横動画', '縦動画') if f'【{t}】' in name)
    return '・'.join(x for x in (label, extra) if x) or '提出'


def stem_label(name: str) -> str:
    """フォルダ名で合った動画（「カット.mp4」など）は、ファイル名そのものを稿の名前にする"""
    return re.sub(r'\.[^.]+$', '', name).strip() or '提出'



def scan_videos(roots: list[str], skip: set[str]) -> list[dict]:
    out = []
    for r in roots:
        base = Path(r)
        if not base.is_dir():
            continue
        for dirpath, dirnames, filenames in os.walk(base):
            dirnames[:] = [d for d in dirnames if d not in skip and not d.startswith('.')]
            for f in filenames:
                fp = Path(dirpath) / f
                if fp.suffix.lower() not in VIDEO_EXT:
                    continue
                try:
                    st = fp.stat()
                except OSError:
                    continue
                at = dt.datetime.fromtimestamp(st.st_mtime).strftime('%Y-%m-%dT%H:%M')
                out.append({'path': str(fp), 'name': fp.name, 'label': version_label(fp.name), 'size': st.st_size, 'at': at,
                            '_core': name_core(fp.stem), '_dir': name_core(fp.parent.name) if fp.parent != base else ''})
    return out


def delivery_window(p: dict) -> tuple[str, str]:
    """提出として数える日付の範囲：着手の 3 日前から、完了の 14 日後（進行中は今日の 14 日後）まで"""
    start = (dt.date.fromisoformat((p.get('startDate') or p.get('dueDate'))[:10]) - dt.timedelta(days=3)).isoformat()
    end_base = p.get('completedAt') if p.get('status') == 'done' and p.get('completedAt') else today()
    end = (dt.date.fromisoformat(end_base[:10]) + dt.timedelta(days=14)).isoformat()
    return start, end


def name_hit(c: str, tcore: str) -> int:
    return min(len(c), len(tcore)) if len(c) >= 3 and len(tcore) >= 3 and (c in tcore or tcore in c) else 0


def match_score(video: dict, tcore: str) -> int:
    """合えば、重なった文字の長さ（長いほど確か）。合わなければ 0。3 文字未満は数えない"""
    return max(name_hit(video['_core'], tcore), name_hit(video['_dir'], tcore))


def find_deliveries(v: dict, only_recent: bool = True) -> tuple[dict, list[str]]:
    """{案件id: [提出した動画]} と、気になる点（同じ動画が 2 件に同じくらい合う など）"""
    allps = [p for p in v['projects'].values() if p.get('client')]
    ps = allps
    if only_recent:
        limit = (dt.date.fromisoformat(today()) - dt.timedelta(days=60)).isoformat()
        ps = [p for p in ps if p.get('status') != 'done' or (p.get('completedAt') or p.get('dueDate') or '') >= limit]
    conf = delivery_conf(p['client'] for p in allps)
    skip = set(conf.get('skipDirs') or [])
    found, notes = {p['id']: [] for p in ps}, []
    by_client: dict[str, list[dict]] = {}
    for p in ps:
        by_client.setdefault(p['client'], []).append(p)
    for client, cps in by_client.items():
        roots = conf['roots'].get(client) or []
        if not roots:
            continue
        for vd in scan_videos(roots, skip):
            day = vd['at'][:10]
            hits = []
            for p in cps:
                lo, hi = delivery_window(p)
                if lo <= day <= hi:
                    sc = match_score(vd, name_core(p.get('title')))
                    if sc:
                        # 着手より前にできた動画は、その案件の提出ではない（同じ素材の別案件と分ける。11/27）
                        began = (p.get('startDate') or p.get('dueDate') or '')[:10]
                        hits.append(((sc, 1 if began <= day else 0), p))
            if not hits:
                continue
            hits.sort(key=lambda h: (-h[0][0], -h[0][1]))
            # オーナーが選んだ案件（deliveries.json の pins: {動画の名前: 案件id}）を先にする（11/28 P-54）
            pin = (conf.get('pins') or {}).get(vd['name'])
            if pin:
                hits = [h for h in hits if str(h[1]['id']).startswith(pin)] or hits
            if len(hits) > 1 and hits[0][0] == hits[1][0]:
                notes.append(f'⚠ {vd["name"]} は {len(hits)} 件の案件に同じくらい合うので入れなかった: '
                             + '・'.join(h[1].get('title') or '' for h in hits[:3]))
                continue
            best = hits[0][1]
            item = {k: x for k, x in vd.items() if not k.startswith('_')}
            if not name_hit(vd['_core'], name_core(best.get('title'))) and item['label'] == '提出':
                item['label'] = stem_label(vd['name'])
            found[best['id']].append(item)
    for pid in found:
        found[pid] = sorted(found[pid], key=lambda x: (x['at'], x['name']))[-DELIVERY_KEEP:]
    return found, notes


def delivery_patches(m: dict, ib: dict, only_recent: bool = True) -> tuple[list, list[str]]:
    v = view(m, ib)
    found, notes = find_deliveries(v, only_recent)
    patches, report = [], []
    for pid, items in found.items():
        p = v['projects'][pid]
        cur = p.get('deliveries') or []
        if items == cur:
            continue
        patch = make_update(m, ib, pid, {'deliveries': items}, '提出フォルダから')
        if patch:
            patches.append(patch)
            old = {c.get('path') for c in cur}
            new = [x for x in items if x['path'] not in old]
            report.append(f'→ 「{p.get("title")}」: 提出した動画 {len(items)} 本'
                          + (f'（新しく {len(new)}: ' + '・'.join(x['name'] for x in new[:3]) + (' ほか' if len(new) > 3 else '') + '）' if new else ''))
    return patches, report + notes


def cmd_deliveries(a) -> None:
    m, ib = load_mirror(), load_inbox()
    patches, report = delivery_patches(m, ib, not a.all)
    print('\n'.join(report) or '新しく提出した動画はありません')
    print(f'見るフォルダの設定: {DELIVERY_CONF}')
    if not patches:
        return
    if a.dry_run:
        print('（--dry-run なので書いていません）')
        return
    if app_version(m) < DELIVERY_APP:
        raise Stop(f'提出した動画はアプリ v{".".join(map(str, DELIVERY_APP))} 以降が取り込みます。写しは v{m.get("appVersion") or "?"} が書いたもの。'
                   '新しい版を公開して、アプリを開いて同期してから使ってください')
    save_patches(patches, m, ib)
    print('受け箱に追加しました')


# ---------- 公開の記録（published・publishCheck、アプリ 0.40.0 から一覧に出る） ----------

PUBLISH_APP = (0, 40, 0)
PUBLISH_URL = re.compile(r'https://(www\.youtube\.com/(watch\?v=|shorts/)[\w-]{11}|x\.com/\w+/status/\d+)')


def merge_published(cur: dict | None, new: dict) -> dict:
    """オーナーが手で決めた物（by: hand）は残す。手で貼った同じ動画の題・公開日を埋めるのと、まだ空いているサイトを足すのだけ"""
    if not cur or cur.get('by') != 'hand':
        return new
    out = dict(cur)
    for site in ('youtube', 'x'):
        v, old = new.get(site), cur.get(site)
        if v and not cur.get('none') and v['id'] not in (cur.get('not') or []) and (not old or old.get('id') == v['id']):
            # 手で入れた公開日・一覧から選んだ題はそのまま残し、空いている所だけ埋める
            out[site] = {**v, **{k: x for k, x in old.items() if x}} if old else v
    return out


def publish_after(p: dict, row: dict) -> dict:
    """1 件分の入力 {published?, publishCheck?} を確かめて、書く値にする"""
    after = {}
    for v in [(row.get('published') or {}).get(s) for s in ('youtube', 'x')] + (row.get('publishCheck') or {}).get('cands', []):
        if v and not PUBLISH_URL.fullmatch(v.get('url') or ''):
            raise Stop(f'公開の URL の形が違います: {v.get("url")}')
    if row.get('published'):
        after['published'] = merge_published(p.get('published'), row['published'])
    if 'publishCheck' in row:
        after['publishCheck'] = row['publishCheck']
    return after


def cmd_publish(a) -> None:
    rows = json.loads(Path(a.file).read_text(encoding='utf-8'))
    if not a.dry_run:
        run_drive_sync(quiet_missing=True)   # オーナーが今決めた物を読んでから書く
    m, ib = load_mirror(), load_inbox()
    if not a.dry_run and app_version(m) < PUBLISH_APP:
        raise Stop(f'公開の記録はアプリ v{".".join(map(str, PUBLISH_APP))} 以降が取り込みます。写しは v{m.get("appVersion") or "?"} が書いたもの')
    ps = {p['id']: p for p in projects_view(m, ib)}
    patches = []
    for pid, row in rows.items():
        patch = make_update(m, ib, pid, publish_after(ps[pid], row), '公開の見張り') if pid in ps else None
        if patch:
            patches.append(patch)
            print(f'{ps[pid]["client"]} {ps[pid]["title"]}: {json.dumps(patch["after"], ensure_ascii=False)}')
    if not patches:
        print('公開の記録に変わりはありません')
    elif a.dry_run:
        print('（--dry-run なので書いていません）')
    else:
        save_patches(patches, m, ib)
        print(f'受け箱に追加しました（{len(patches)} 件）')


VIDEOS_APP = (0, 43, 0)
HEX_COLOR_APP = (0, 44, 0)  # クライアントの色を #rrggbb で持つ
ICON_FROM_APP = (0, 47, 0)  # Twitch のリンクと、アイコンに使う所


def cmd_videos(a) -> None:
    """クライアントごとの動画の一覧（settings.clientVideos）。案件の詳細の「動画から選ぶ」に出る。ファイルに無いクライアントは消す"""
    new = json.loads(Path(a.file).read_text(encoding='utf-8'))
    for v in (v for vs in new.values() for v in vs):
        if not PUBLISH_URL.fullmatch(v.get('url') or ''):
            raise Stop(f'動画の URL の形が違います: {v.get("url")}')
    m, ib = load_mirror(), load_inbox()
    if app_version(m) < VIDEOS_APP:
        raise Stop(f'動画の一覧はアプリ v{".".join(map(str, VIDEOS_APP))} 以降が取り込みます。写しは v{m.get("appVersion") or "?"} が書いたもの')
    v = view(m, ib)
    gone = [c for c in v['settings'].get('clientVideos') or {} if c not in new]
    patch = settings_patch(v, [(['clientVideos', c], vs) for c, vs in new.items()] + [(['clientVideos', c], DEL) for c in gone], '公開の見張り')
    if not patch:
        print('動画の一覧に変わりはありません')
        return
    names = '・'.join(f'{c["path"][1]} {len(c.get("after") or [])} 本' for c in patch['changes'])
    if a.dry_run:
        print(f'動画の一覧: {names}（--dry-run なので書いていません）')
        return
    save_patches([patch], m, ib)
    print(f'動画の一覧を受け箱に追加しました（{names}）')


# ---------- プロジェクトファイル（projectFile、アプリ 0.31.0 から一覧に「開く」が出る） ----------
# 案件に .prproj のパスが入っていないと「開く」が出ない。手で入れなくて済むよう、
#  1. .company の進行メモ（進行.md・経過.md）に書いてある .prproj（案件名と合う物を先・次に新しい物）
#  2. 無ければ、クライアントのフォルダ（E:\<クライアント> と提出フォルダの親）にある、案件名と合う .prproj（新しい物）
# を入れる。オーナーが手で入れた・直したパスは上書きしない（このツールが前に入れた値のままの時だけ新しくする）

PFILE_APP = (0, 31, 0)
PFILE_STATE = WORK / 'projectfiles.json'
PRPROJ_RE = re.compile(r'[A-Za-z]:\\[^\n\r`"*?<>|]*?\.prproj', re.I)
PFILE_SKIP_DIRS = {'Adobe Premiere Pro Auto-Save', 'Auto-Save', 'Motion Graphics Template Media',
                   'Adobe Premiere Pro Video Previews', 'Adobe Premiere Pro Audio Previews',
                   'Adobe Premiere Pro Captured and Generated', '$RECYCLE.BIN', 'node_modules'}
PFILE_DEPTH = 6


def usable_prproj(path: str) -> bool:
    p = Path(path)
    return p.suffix.lower() == '.prproj' and 'Auto-Save' not in path and p.is_file()


def mtime_of(path: str) -> float:
    try:
        return Path(path).stat().st_mtime
    except OSError:
        return 0.0


PFILE_JUNK_RE = re.compile(r'控え|backup|バックアップ|没|test|テスト|仕上げ前|コピー|_old|share|共有', re.I)


def not_junk(path: str) -> bool:
    """控え・テスト・コピー・共有用は、ほかに無い時だけ選ぶ"""
    return not PFILE_JUNK_RE.search(path)


def pf_hit(core: str, title: str) -> int:
    """案件名と合う長さ。案件名の【OW】のような印を除いた形でも比べる（ファイル名には付けないことが多い）"""
    return max(name_hit(core, name_core(title)), name_hit(core, name_core(re.sub(r'【[^】]*】', '', title or ''))))


def pick_prproj(paths, title: str) -> str:
    """案件名と合う物を先に、次に控え・テストでない物、同じなら新しい物"""
    cand = sorted({x for x in paths if usable_prproj(x)},
                  key=lambda x: (pf_hit(name_core(Path(x).stem), title) > 0, not_junk(x), mtime_of(x)), reverse=True)
    return cand[0] if cand else ''


def job_prproj_paths(job: Path) -> list[str]:
    out = []
    for f in ('進行.md', '経過.md'):
        fp = job.parent / f if job.name == '進行.md' else job
        try:
            out += PRPROJ_RE.findall(fp.read_text(encoding='utf-8', errors='replace'))
        except OSError:
            pass
        if job.name != '進行.md':
            break
    return [x.strip() for x in out]


def scan_prproj(roots: list[str]) -> list[dict]:
    out, seen = [], set()
    for r in roots:
        base = Path(r)
        if not base.is_dir() or str(base) in seen:
            continue
        seen.add(str(base))
        depth0 = len(base.parts)
        for dirpath, dirnames, filenames in os.walk(base):
            if len(Path(dirpath).parts) - depth0 >= PFILE_DEPTH:
                dirnames[:] = []
            dirnames[:] = [d for d in dirnames if d not in PFILE_SKIP_DIRS and not d.startswith('.')]
            for f in filenames:
                if f.lower().endswith('.prproj'):
                    fp = str(Path(dirpath) / f)
                    out.append({'path': fp, '_core': name_core(Path(f).stem), 'at': mtime_of(fp)})
    return out


def find_projectfiles(v: dict) -> dict:
    """{案件id: パス}（入れてよい案件だけ）"""
    limit = (dt.date.fromisoformat(today()) - dt.timedelta(days=60)).isoformat()
    ps = [p for p in v['projects'].values() if p.get('client')
          and (p.get('status') != 'done' or (p.get('completedAt') or p.get('dueDate') or '') >= limit)]
    auto = json.loads(PFILE_STATE.read_text(encoding='utf-8')) if PFILE_STATE.exists() else {}
    ps = [p for p in ps if not (p.get('projectFile') or '').strip() or (p.get('projectFile') or '').strip() == auto.get(p['id'])]
    found = {}
    from_job = {}
    for job in job_files():
        _, fm = read_fm(job)
        if fm.get('anken_id'):
            from_job.setdefault(fm['anken_id'], []).extend(job_prproj_paths(job))
    rest = []
    for p in ps:
        hit = pick_prproj(from_job.get(p['id'], []), p.get('title'))
        if hit:
            found[p['id']] = hit
        if not hit or not not_junk(hit):   # 控えしか書いていなければ、フォルダの本体を探す（無ければ控えのまま）
            rest.append(p)
    if rest:
        dconf = delivery_conf(p['client'] for p in v['projects'].values() if p.get('client'))
        by_client: dict[str, list[dict]] = {}
        for p in rest:
            by_client.setdefault(p['client'], []).append(p)
        for client, cps in by_client.items():
            roots = [rf'E:\{client}'] + [str(Path(r).parent) for r in dconf['roots'].get(client) or []]
            files = scan_prproj(roots)
            for p in cps:
                title = p.get('title')
                lo, _ = delivery_window(p)
                hits = [f for f in files if pf_hit(f['_core'], title)
                        and dt.date.fromtimestamp(f['at']).isoformat() >= lo]
                hits = [f for f in hits if not_junk(f['path'])] or ([] if p['id'] in found else hits)
                if hits:
                    found[p['id']] = max(hits, key=lambda f: (not_junk(f['path']), pf_hit(f['_core'], title), f['at']))['path']
    return found


def projectfile_patches(m: dict, ib: dict) -> tuple[list, list[str], dict]:
    v = view(m, ib)
    found = find_projectfiles(v)
    patches, report = [], []
    for pid, path in found.items():
        p = v['projects'][pid]
        patch = make_update(m, ib, pid, {'projectFile': path}, 'PC の .prproj から')
        if patch:
            patches.append(patch)
            report.append(f'→ 「{p.get("title")}」: プロジェクトファイル {path}')
    return patches, report, found


def save_pfile_state(found: dict) -> None:
    auto = json.loads(PFILE_STATE.read_text(encoding='utf-8')) if PFILE_STATE.exists() else {}
    auto.update(found)
    WORK.mkdir(parents=True, exist_ok=True)
    PFILE_STATE.write_text(json.dumps(auto, ensure_ascii=False, indent=1), encoding='utf-8')


def cmd_projectfiles(a) -> None:
    m, ib = load_mirror(), load_inbox()
    patches, report, found = projectfile_patches(m, ib)
    print('\n'.join(report) or '新しく入れるプロジェクトファイルはありません')
    if not patches:
        return
    if a.dry_run:
        print('（--dry-run なので書いていません）')
        return
    if app_version(m) < PFILE_APP:
        raise Stop(f'プロジェクトファイルはアプリ v{".".join(map(str, PFILE_APP))} 以降が取り込みます。アプリを開いて同期してから使ってください')
    save_patches(patches, m, ib)
    save_pfile_state(found)
    print('受け箱に追加しました')


# ---------- 自動編集済み（autoEditAt、アプリ 0.53.0 から進行メモの頭に出る） ----------
# 自動編集の作業フォルダ（auto-edit/work/<フォルダ>）の版フォルダ v001… に確認用の mp4 があれば「済み」。日付は最初の mp4 の日。
# 案件との結び付けは、1. 00_案件メモ.md の案件 id 2. 同じメモの「- プロジェクト:」の .prproj 名とアプリの projectFile
#  3. .company の進行.md に書いてある作業フォルダ（1・2 で別の案件に付いた物・2 件以上の進行.md に出る物は使わない）
# 1 度入れた日付は変えない・消さない（後で mp4 を片付けても「済み」のまま）

AUTOEDIT_APP = (0, 53, 0)
AUTOEDIT_WORK = Path(os.environ.get('ANKEN_AUTOEDIT_WORK', r'E:\個人フォルダ\auto-edit\work'))
AUTOEDIT_ID_RE = re.compile(r'案件 ?id[:： ]*([0-9a-f]{8}[0-9a-f-]*)')
AUTOEDIT_PRPROJ_RE = re.compile(r'^- プロジェクト[:：].*?([^\\/`\n]+\.prproj)', re.M)
AUTOEDIT_JOB_RE = re.compile(r'auto-edit[\\/]work[\\/]([^\\/\s`、。（）()]+)')


def autoedit_day(folder: Path) -> str:
    """最初の確認用の mp4 ができた日（まだなら空）"""
    times = [f.stat().st_mtime for d in folder.iterdir() if d.is_dir() and re.fullmatch(r'v\d{3}', d.name) for f in d.glob('*.mp4')]
    return dt.date.fromtimestamp(min(times)).isoformat() if times else ''


def autoedit_owner(folder: Path, ps: list[dict]) -> str:
    """案件メモから分かる案件の id（分からない・1 件に決まらない時は空）"""
    memo = folder / '00_案件メモ.md'
    if not memo.is_file():
        return ''
    text = memo.read_text(encoding='utf-8', errors='replace')
    ids = AUTOEDIT_ID_RE.findall(text)
    if ids:
        hit = [p['id'] for p in ps if p['id'].startswith(ids[0])]
    else:
        names = {x.lower() for x in AUTOEDIT_PRPROJ_RE.findall(text)[:1]}
        hit = [p['id'] for p in ps if re.split(r'[\\/]', p.get('projectFile') or '')[-1].strip().lower() in names]
    return hit[0] if len(hit) == 1 else ''


def autoedit_links(ps: list[dict]) -> dict:
    """{作業フォルダ: 案件id}（どの案件か分かる物だけ。詳細のプレビュー anken_videos.py も使う）"""
    if not AUTOEDIT_WORK.is_dir():
        return {}
    folders = {d.name: d for d in AUTOEDIT_WORK.iterdir() if d.is_dir() and not d.name.startswith('_') and '控え' not in d.name}
    owner = {n: autoedit_owner(d, ps) for n, d in folders.items()}
    said: dict[str, set] = {}
    for job in job_files():
        text, fm = read_fm(job)
        short = fm.get('anken_id') or ''
        ids = [p['id'] for p in ps if p['id'].startswith(short)] if len(short) >= 8 else []  # 頭の 8 文字だけの id もある
        pid = ids[0] if len(ids) == 1 else short
        for n in AUTOEDIT_JOB_RE.findall(text) if pid else []:
            said.setdefault(n, set()).add(pid)
    links = {d: owner[n] or (next(iter(said[n])) if len(said.get(n, ())) == 1 else '') for n, d in folders.items()}
    return {d: pid for d, pid in links.items() if pid}


def find_autoedit(ps: list[dict]) -> dict:
    """{案件id: 自動編集ができた日}"""
    found: dict[str, str] = {}
    for d, pid in autoedit_links(ps).items():
        day = autoedit_day(d)
        if day:
            found[pid] = min(day, found.get(pid, day))
    return found


def autoedit_patches(m: dict, ib: dict) -> tuple[list, list[str]]:
    ps = projects_view(m, ib)
    found = find_autoedit(ps)
    patches, report = [], []
    for p in ps:
        if p.get('status') == 'done' or p.get('autoEditAt') or p['id'] not in found:
            continue
        patches.append(make_update(m, ib, p['id'], {'autoEditAt': found[p['id']]}, '自動編集の作業フォルダから'))
        report.append(f'→ 「{p.get("title")}」: 自動編集済み {found[p["id"]]}')
    return patches, report


def cmd_autoedit(a) -> None:
    m, ib = load_mirror(), load_inbox()
    patches, report = autoedit_patches(m, ib)
    print('\n'.join(report) or '新しく自動編集済みになった案件はありません')
    if not patches:
        return
    if a.dry_run:
        print('（--dry-run なので書いていません）')
        return
    if app_version(m) < AUTOEDIT_APP:
        raise Stop(f'自動編集済みはアプリ v{".".join(map(str, AUTOEDIT_APP))} 以降が取り込みます。アプリを開いて同期してから使ってください')
    save_patches(patches, m, ib)
    print('受け箱に追加しました')


# ---------- 日付・月 ----------

def parse_day(v: str | None, what: str):
    """「今日」「なし」「2026-11-19」「11/19」「2026/11/19」→ 'YYYY-MM-DD' / None。v が None なら DEL（指定なし）"""
    if v is None:
        return DEL
    t = v.strip()
    if t in ('今日', 'today'):
        return today()
    if t in ('なし', '未', 'none', '-', ''):
        return None
    mt = re.fullmatch(r'(?:(\d{4})[-/])?(\d{1,2})[-/](\d{1,2})', t)
    if not mt:
        raise Stop(f'{what} は「YYYY-MM-DD」「M/D」「今日」「なし」のどれか: {v}')
    y = int(mt.group(1) or dt.date.today().year)
    try:
        return dt.date(y, int(mt.group(2)), int(mt.group(3))).isoformat()
    except ValueError:
        raise Stop(f'{what} の日付がありません: {v}')


def parse_month(v: str | None) -> str:
    if not v:
        return today()[:7]
    t = v.strip()
    mt = re.fullmatch(r'(\d{4})[-/年]?(\d{1,2})月?', t)
    if not mt:
        raise Stop(f'月は「YYYY-MM」で: {v}')
    return f'{int(mt.group(1)):04d}-{int(mt.group(2)):02d}'


def shift_month(ym: str, n: int) -> str:
    y, mo = int(ym[:4]), int(ym[5:7]) - 1 + n
    return f'{y + mo // 12:04d}-{mo % 12 + 1:02d}'


def month_end(ym: str) -> str:
    return (dt.date.fromisoformat(shift_month(ym, 1) + '-01') - dt.timedelta(days=1)).isoformat()


def month_label(ym: str) -> str:
    return f'{int(ym[:4])}年{int(ym[5:7])}月'


def parse_yen(v, what: str, allow_none: bool = True):
    t = str(v).strip().replace(',', '').replace('円', '').replace('¥', '')
    if allow_none and t in ('', 'なし', 'none', '-'):
        return None
    try:
        f = float(t)
    except ValueError:
        raise Stop(f'{what} は数字（円）{"か「なし」" if allow_none else ""}: {v}')
    if f < 0:
        raise Stop(f'{what} は 0 以上: {v}')
    return int(f) if f.is_integer() else f


# ---------- コマンド ----------

def cmd_status(a) -> None:
    m, ib = load_mirror(), load_inbox()
    print(f'アプリ v{m.get("appVersion")}  {mirror_age_note(m)}')
    pend = pending(m, ib)
    print(f'受け箱の取り込み待ち: {len(pend)} 件')
    for p in pend:
        print(f'  {p["at"]} {p["op"]} {p.get("projectId") or p["project"]["id"]} {json.dumps(p.get("after") or {"title": p["project"].get("title")}, ensure_ascii=False)}')
    res = m.get('claude', {}).get('results', [])[:10]
    if res:
        print('最近の取り込み結果:')
        for r in res:
            dev = f'［{device_text(r["device"])}］' if r.get('device') else ''
            print(f'  {local_time(r.get("at", ""))} {RESULT_LABEL.get(r.get("result"), r.get("result"))} {r.get("title", "")}{dev} {r.get("detail", "")}')
    writes = m.get('writes', [])[:8]
    if writes:
        print('写しを書いた端末（新しい順）:')
        for w in writes:
            print(f'  {local_time(w.get("at", ""))} {device_text(w)}')


def cmd_list(a) -> None:
    m, ib = load_mirror(), load_inbox()
    ps = projects_view(m, ib)
    if a.done:
        ps = [p for p in ps if p.get('status') == 'done']
    elif not a.all:
        ps = [p for p in ps if p.get('status') != 'done']
    ps.sort(key=lambda p: (p.get('status') == 'done', p.get('dueDate') or ''))
    if a.json:
        print(json.dumps(ps, ensure_ascii=False, indent=1))
        return
    print(mirror_age_note(m))
    for p in ps:
        print(row(p))


def cmd_show(a) -> None:
    m, ib = load_mirror(), load_inbox()
    p = find_project(projects_view(m, ib), a.query)
    print(json.dumps(p, ensure_ascii=False, indent=1))


def parse_fee(v):
    """--fee の値。数字＝委託単価（1本あたり／1分あたりの案件は1分あたり。アプリと同じ）、なし・0・空＝委託単価を消す"""
    if v is None:
        return None
    t = str(v).strip().replace(',', '').replace('円', '').replace('¥', '')
    if t in ('', 'なし', '0', 'none', '-'):
        return ('clear',)
    try:
        f = float(t)
    except ValueError:
        raise Stop(f'--fee は数字（円）か「なし」: {v}')
    return int(f) if f.is_integer() else f


def apply_outsources(current, specs):
    """--outsource 業務:外注先:金額 を当てた新しい外注の一覧。同じ業務・外注先の行は金額を差し替え、金額が 0・なし なら消す"""
    out = [dict(x) for x in (current or [])]
    for spec in specs or []:
        parts = re.split(r'[:：]', spec)
        if len(parts) != 3:
            raise Stop(f'--outsource は「業務:外注先:金額」の形（例: テロップ:外注先A:4000）: {spec}')
        work, to, amt = (x.strip() for x in parts)
        amt = amt.replace(',', '').replace('円', '').replace('¥', '')
        idx = next((i for i, x in enumerate(out) if (x.get('work') or '') == work and (x.get('to') or '') == to), None)
        if amt in ('', '0', 'なし', '-'):
            if idx is not None:
                out.pop(idx)
            continue
        try:
            n = float(amt)
        except ValueError:
            raise Stop(f'--outsource の金額が数字ではありません: {spec}')
        n = int(n) if n.is_integer() else n
        if idx is None:
            out.append({'work': work, 'to': to, 'amount': n})
        else:
            out[idx] = {**out[idx], 'amount': n}
    return out


def cmd_add(a) -> None:
    m, ib = load_mirror(), load_inbox()
    kind = {'short': 'short', 'long': 'long', 'ショート': 'short', 'ロング': 'long', '横動画': 'long'}.get(a.kind)
    if not kind:
        raise Stop('--kind は short（ショート）か long（ロング・横動画）')
    unit = 'minute' if a.per_minute else 'video'
    price = a.price
    if price is None:
        cp = (m['data'].get('settings') or {}).get('clientPrices', {}).get(a.client) or {}
        key = 'short' if kind == 'short' else ('longMin' if unit == 'minute' else 'long')
        if cp.get('longUnit') == 'minute' and key == 'longMin':
            price = cp.get('longMin', cp.get('long'))
        else:
            price = cp.get(key)
        if price is None:
            last = [p for p in m['data']['projects'] if p.get('client') == a.client and p.get('kind') == kind
                    and p.get('priceUnit', 'video') == unit]
            last.sort(key=lambda p: p.get('createdAt') or '')
            price = last[-1]['unitPrice'] if last else None
        if price is None:
            raise Stop(f'{a.client} の単価がアプリにありません。--price で入れてください')
    for p in projects_view(m, ib):
        if p.get('client') == a.client and p.get('title') == a.title and p.get('status') != 'done':
            raise Stop(f'同じクライアント・案件名の進行中の案件がもうあります: {row(p)}')
    proj = {'id': str(uuid.uuid4()), 'client': a.client, 'title': a.title, 'kind': kind, 'unitPrice': price,
            'count': a.count, 'priceUnit': unit if kind == 'long' else 'video', 'minutes': a.minutes,
            'extras': [], 'startDate': a.start or today(), 'dueDate': a.due,
            'billingMonth': a.billing or a.due[:7], 'memo': a.memo or '', 'progress': a.progress or '', 'request': a.request or '',
            'status': 'active', 'completedAt': None, 'stage': None}
    if not a.billing:   # クライアントごとの決め方どおりの月（アプリの入力画面と同じ）
        proj['billingMonth'] = bl.auto_month(proj, view(m, ib)['settings'])
    if a.editor is not None:
        proj['editor'] = a.editor
    fee = parse_fee(a.fee)
    if fee is not None:
        proj['feeUnit'] = None if fee == ('clear',) else fee
    if a.outsource:
        proj['outsources'] = apply_outsources([], a.outsource)
    if a.extra:
        proj['extras'] = apply_extras([], a.extra)
    if unit == 'minute' and not a.minutes:
        raise Stop('1分あたりの単価の時は --minutes（1本の尺・分）を入れてください')
    if a.due < proj['startDate']:
        raise Stop(f'納期 {a.due} が着手日 {proj["startDate"]} より前になっています')
    if a.stage:
        proj.update(stage_fields(a.stage, None))
    patch = {'id': f'c-{uuid.uuid4().hex[:12]}', 'at': now_iso(), 'by': BY, 'op': 'add', 'project': proj, 'note': a.note or ''}
    save_patches([patch], m, ib)
    print(f'受け箱に追加しました\n{row({**proj, "_pending": True})}')


def cmd_set(a) -> None:
    m, ib = load_mirror(), load_inbox()
    p = find_project(projects_view(m, ib), a.query)
    after = {}
    for opt, key in (('due', 'dueDate'), ('start', 'startDate'), ('billing', 'billingMonth'), ('title', 'title'),
                     ('memo', 'memo'), ('progress', 'progress'), ('request', 'request'), ('editor', 'editor')):
        v = getattr(a, opt)
        if v is not None:
            after[key] = v
    fee_v = parse_fee(a.fee)
    if fee_v is not None:
        after['feeUnit'] = None if fee_v == ('clear',) else fee_v
    if a.outsource:
        after['outsources'] = apply_outsources(p.get('outsources'), a.outsource)
    if a.stage:
        after.update(stage_fields(a.stage, p))
    # 単価・本数・種別・数え方・追加料金（入力画面の「単価」「追加料金」の節）
    if a.client is not None:
        if not a.client.strip():
            raise Stop('クライアント名は空にできません')
        after['client'] = a.client.strip()
    if a.price is not None:
        after['unitPrice'] = parse_yen(a.price, '--price', allow_none=False)
    if a.count is not None:
        if a.count < 1:
            raise Stop('--count は 1 以上')
        after['count'] = a.count
    kind = p.get('kind')
    if a.kind is not None:
        kind = {'short': 'short', 'long': 'long', 'ショート': 'short', 'ロング': 'long', '横動画': 'long'}.get(a.kind)
        if not kind:
            raise Stop('--kind は short（ショート）か long（ロング・横動画）')
        after['kind'] = kind
    unit = p.get('priceUnit') or 'video'
    if a.per_minute and kind != 'long':
        raise Stop('1分あたりの単価はロング（横動画）だけ')
    if a.per_minute:
        unit = 'minute'
    if a.per_video or kind == 'short':
        unit = 'video'
    if unit == 'minute' and kind != 'long':
        raise Stop('1分あたりの単価はロング（横動画）だけ')
    if unit != (p.get('priceUnit') or 'video'):
        after['priceUnit'] = unit
    if a.minutes is not None:
        after['minutes'] = int(float(a.minutes))
    if unit == 'video' and p.get('minutes') is not None and (a.per_video or a.kind):
        after['minutes'] = None
    if unit == 'minute' and not (after.get('minutes') or p.get('minutes')):
        raise Stop('1分あたりの単価の時は --minutes（1本の尺・分）を入れてください')
    if a.extra or a.extras_clear:
        after['extras'] = apply_extras([] if a.extras_clear else p.get('extras'), a.extra)
    if a.invoiced is not None:
        after['invoicedAt'] = parse_day(a.invoiced, '--invoiced')
        if after['invoicedAt'] is None:
            after['invoiceSnapshot'] = None  # 発行前に戻す時は控えも外す（アプリの「作り直す」と同じく、次に作る時に新しく作る）
        need_app(m, '案件別の請求書の発行済み')
    if 'dueDate' in after or 'startDate' in after:
        s, d = after.get('startDate', p.get('startDate')), after.get('dueDate', p.get('dueDate'))
        if s and d and d < s:
            raise Stop(f'納期 {d} が着手日 {s} より前になります')
    patch = make_update(m, ib, p['id'], after, a.note or '')
    if not patch:
        print('変える所はありません（もう同じ値）')
        return
    save_patches([patch], m, ib)
    print(f'受け箱に追加しました: {json.dumps(patch["after"], ensure_ascii=False)}')


def apply_extras(current, specs):
    """--extra 名前:単価[:回数] を当てた追加料金の一覧。同じ名前は差し替え、単価が なし・空 なら消す"""
    out = [dict(x) for x in (current or [])]
    for spec in specs or []:
        parts = re.split(r'[:：]', spec)
        if len(parts) not in (2, 3) or not parts[0].strip():
            raise Stop(f'--extra は「名前:単価[:回数]」の形（例: 切り抜き選定:2000:2）: {spec}')
        name = parts[0].strip()
        idx = next((i for i, x in enumerate(out) if (x.get('name') or '') == name), None)
        price = parse_yen(parts[1], f'--extra {name} の単価')
        if price is None:
            if idx is not None:
                out.pop(idx)
            continue
        qty = int(parts[2]) if len(parts) == 3 and parts[2].strip() else 1
        if qty < 1:
            raise Stop(f'--extra {name} の回数は 1 以上')
        item = {'name': name, 'price': price, 'qty': qty}
        if idx is None:
            out.append(item)
        else:
            out[idx] = item
    return out


def cmd_done(a) -> None:
    m, ib = load_mirror(), load_inbox()
    p = find_project(projects_view(m, ib), a.query)
    after = stage_fields('完了', p) if a.cmd == 'done' else {'status': 'active', 'completedAt': None}
    patch = make_update(m, ib, p['id'], after, a.note or '')
    save_and_say([patch], m, ib, f'{"完了" if a.cmd == "done" else "進行中に戻す"} {row(p)}')


def cmd_delete(a) -> None:
    m, ib = load_mirror(), load_inbox()
    need_app(m, '案件の削除（ゴミ箱）')
    p = find_project(projects_view(m, ib), a.query)
    patch = new_patch('delete', a.note or '', projectId=p['id'], seen=p.get('updatedAt'))
    save_patches([patch], m, ib)
    print(f'受け箱に追加しました。アプリが取り込むとゴミ箱に移ります（設定 › ゴミ箱、または `restore {p["id"][:8]}` で戻せます）\n{row(p)}')


def trash_list(v: dict) -> list[dict]:
    ps = v['projects']
    items = [d for d in v['trash'].values() if d.get('project') and d['id'] not in ps]
    return sorted(items, key=lambda d: d.get('deletedAt') or '', reverse=True)


def cmd_trash(a) -> None:
    m, ib = load_mirror(), load_inbox()
    items = trash_list(view(m, ib))
    if not items:
        print('ゴミ箱は空です（0.18.0 より前に消した案件は中身が残っていないので出ません）')
        return
    for d in items:
        by = f'{d["by"]}が' if d.get('by') and d['by'] != 'アプリ' else ''
        print(f'{local_time(d.get("deletedAt", ""))} に{by}削除  {row(d["project"])}{" ※アプリ取り込み待ち" if d.get("_pending") else ""}')


def cmd_restore(a) -> None:
    m, ib = load_mirror(), load_inbox()
    need_app(m, 'ゴミ箱から戻す操作')
    v = view(m, ib)
    items = trash_list(v)
    d = find_project([{**x['project'], '_trash': x} for x in items], a.query)['_trash']
    patch = new_patch('restore', a.note or '', projectId=d['id'], project=d['project'])
    save_patches([patch], m, ib)
    print(f'受け箱に追加しました\n{row(d["project"])}')


# ---------- 請求・ディレクター・カレンダー・クライアント（タブの中身を文字で） ----------

def client_order(v: dict, names) -> list[str]:
    order = v['settings'].get('clientOrder') or []
    return sorted(names, key=lambda n: (order.index(n) if n in order else len(order), n))


def billing_rows(v: dict, ym: str) -> list[dict]:
    rows = {}
    for p in v['projects'].values():
        if p.get('billingMonth') != ym:
            continue
        r = rows.setdefault(p['client'], {'client': p['client'], 'short': [0, 0], 'long': [0, 0], 'total': 0, 'fee': 0, 'pending': 0, 'items': []})
        r[p.get('kind', 'short')][0] += p.get('count', 0)
        r[p.get('kind', 'short')][1] += amount(p)
        r['total'] += amount(p)
        r['fee'] += fee(p)
        r['pending'] += p.get('status') != 'done'
        r['items'].append(p)
    if v['settings'].get('clientOrder'):
        return [rows[n] for n in client_order(v, rows)]
    return sorted(rows.values(), key=lambda r: -r['total'])


def bills(v: dict, ym: str, client: str) -> list[dict]:
    """その月・そのクライアントの請求書を 1 枚ずつ（最後がまだ請求していない分）"""
    out = bl.bills_of(v['projects'].values(), v['invoices'].values(), ym, client)
    for b in out:
        b['total'] = bl.bill_amount_of(b, sum(amount(p) for p in b['projects']), v['settings'])
        b['pending'] = sum(p.get('status') != 'done' for p in b['projects'])
    return out


def slip_name(b: dict) -> str:
    if b['type'] == 'project':
        return f'案件別「{b["projects"][0].get("title") or "案件名なし"}」'
    if b['type'] == 'open':
        return f'{b["no"]}枚目（まだ請求していない分）' if b['no'] > 1 else '1枚目'
    return f'{b["no"]}枚目'


def slip_state(b: dict) -> str:
    inv = f'請求書 発行済 {b["invoicedAt"]}' if b['invoicedAt'] else '請求書 未発行'
    paid = f'入金済 {b["paidAt"]}' if b['paidAt'] else '振込 未確認'
    return f'{inv} ・ {paid}{" ※アプリ取り込み待ち" if b["pendingSync"] else ""}'


def bill_state(v: dict, ym: str, client: str) -> str:
    bs = bills(v, ym, client)
    if len(bs) == 1:
        return slip_state(bs[0])
    return ' ｜ '.join(f'{slip_name(b)} {len(b["projects"])}件 {yen(b["total"])} {slip_state(b)}' for b in bs)


def open_bills(v: dict) -> list[dict]:
    cur = today()[:7]
    out = []
    for ym in sorted({p.get('billingMonth') for p in v['projects'].values() if p.get('billingMonth') and p['billingMonth'] <= cur}):
        for r in billing_rows(v, ym):
            out += [{'month': ym, 'client': r['client'], 'total': b['total'], 'pending': b['pending'], 'invoiced': bool(b['invoicedAt'])}
                    for b in bills(v, ym, r['client']) if not b['paidAt']]
    return out


def add_slip_args(s) -> None:
    s.add_argument('--no', type=int, help='何枚目の請求書か（同じ月に請求書が 2 枚以上ある時）')
    s.add_argument('--projects', help='この請求書に入れる案件（id の頭をカンマ区切り）。省くと、請求できる動画が全部入る')


def pick_slip(a, bs: list[dict], prefer) -> dict:
    """--no があればその請求書、無ければ prefer に合う 1 枚。決められない時は並びを見せて止まる"""
    if a.no:
        hit = [b for b in bs if b['no'] == a.no]
    elif a.projects:   # 選んだ案件が全部入っている 1 枚
        qs = [q for q in re.split(r'[,、\s]+', a.projects) if q]
        hit = [b for b in bs if all(any(p['id'].startswith(q) for p in b['projects']) for q in qs)]
    else:
        hit = bs if len(bs) == 1 else [b for b in bs if prefer(b)]
    if len(hit) != 1:
        raise Stop('どの請求書か決められません。--no で選んでください:\n' + '\n'.join(
            f'- {slip_name(b)}（{len(b["projects"])}件 {yen(b["total"])}）{slip_state(b)}' for b in bs))
    return hit[0]


def slip_projects(a, m: dict, v: dict, bs: list[dict], b: dict) -> list[dict]:
    """その請求書に入れる案件。まだ請求していない分なら、--projects で選んだ物か、今請求できる物"""
    if not a.projects:
        return bl.ready_to_bill(b['projects'], v['settings']) if b['type'] == 'open' else b['projects']
    if app_version(m) < SLIP_APP:
        raise Stop(f'請求書に入れる案件を選ぶのはアプリ v{".".join(map(str, SLIP_APP))} 以降が取り込みます')
    pool = {p['id']: p for x in bs if x is b or x['type'] == 'open' for p in x['projects']}
    out = []
    for q in re.split(r'[,、\s]+', a.projects.strip()):
        hit = [p for i, p in pool.items() if i.startswith(q)]
        if len(hit) != 1:
            raise Stop(f'「{q}」は、この請求書に入れられる案件ではありません')
        out.append(hit[0])
    return out


def slip_ids(a, m: dict, b: dict, ps: list[dict]) -> dict:
    """請求の記録に残す中身。古い版のアプリは知らない項目を断るので送らない"""
    if app_version(m) < SLIP_APP:
        if b['no'] > 1:
            raise Stop(f'追加の請求書はアプリ v{".".join(map(str, SLIP_APP))} 以降が取り込みます。アプリを開いて同期してから使ってください')
        return {}
    return {'projectIds': [p['id'] for p in ps]} if b['type'] == 'open' or a.projects else {}


def cmd_billing(a) -> None:
    m, ib = load_mirror(), load_inbox()
    v = view(m, ib)
    ym = parse_month(a.month)
    rows = billing_rows(v, ym)
    if a.tsv:   # 請求タブの「表をコピー」と同じ並び
        print('\t'.join(['クライアント', 'ショート本数', 'ショート金額', 'ロング本数', 'ロング金額', '請求額', '請求書発行日', '入金確認日']))
        for r in rows:
            for b in bills(v, ym, r['client']):   # 請求書 1 枚で 1 行
                part = {k: [p for p in b['projects'] if p.get('kind', 'short') == k] for k in ('short', 'long')}
                nums = [x for k in ('short', 'long') for x in (sum(p.get('count', 0) for p in part[k]), int(sum(amount(p) for p in part[k])))]
                print('\t'.join(str(x) for x in [r['client'], *nums, int(b['total']), b['invoicedAt'] or '', b['paidAt'] or '']))
        return
    print(f'{mirror_age_note(m)}\n# {month_label(ym)} の請求（請求月で数える）')
    if not rows:
        print('- 案件なし')
    billed = {r['client']: sum(b['total'] for b in bills(v, ym, r['client'])) for r in rows}   # 消費税の扱いも入れた額
    for r in rows:
        undone = f'（未完了 {r["pending"]}件）' if r['pending'] else ''
        print(f'- {r["client"]}{undone}: ショート {r["short"][0]}本 {yen(r["short"][1])} / ロング {r["long"][0]}本 {yen(r["long"][1])} '
              f'＝ {yen(billed[r["client"]])} — {bill_state(v, ym, r["client"])}')
        for p in sorted(r['items'], key=lambda p: p.get('dueDate') or ''):
            print(f'    {p["id"][:8]} {KIND_LABEL.get(p.get("kind"), "")} {p.get("title") or "（案件名なし）"} '
                  f'{"完了" if p.get("status") == "done" else "納期 " + str(p.get("dueDate"))} {yen(amount(p))}'
                  f'{" 請求書発行 " + p["invoicedAt"] if p.get("invoicedAt") else ""}')
    if rows:
        paid = sum(b['total'] for r in rows for b in bills(v, ym, r['client']) if b['paidAt'])
        print(f'- 合計 {yen(sum(billed.values()))}（入金済 {yen(paid)}）')
    ob = open_bills(v)
    print(f'\n# 入金待ち・未請求（今月まで） {len(ob)}件 ・ {yen(sum(b["total"] for b in ob))}')
    for b in ob:
        print(f'- {b["month"]} {b["client"]}: {"入金待ち" if b["invoiced"] else "未請求"} {yen(b["total"])}'
              f'{"（未完了 " + str(b["pending"]) + "件）" if b["pending"] else ""}')
    issued = [r['snapshot'] for r in v['invoices'].values() if r.get('invoicedAt') and r.get('snapshot')]
    issued += [p['invoiceSnapshot'] for p in v['projects'].values() if p.get('invoicedAt') and p.get('invoiceSnapshot')]
    if issued:
        print(f'\n# 発行した請求書 {len(issued)}件（新しい順）')
        for s in sorted(issued, key=lambda s: s.get('savedAt') or '', reverse=True)[:20]:
            print(f'- {local_time(s.get("savedAt", ""))} {"案件別" if s.get("mode") == "project" else "クライアント別"} {s.get("fileName")} {yen(s["data"]["total"])}')


def cmd_bill(a) -> None:
    m, ib = load_mirror(), load_inbox()
    v = view(m, ib)
    ym = parse_month(a.month)
    clients = {p['client'] for p in v['projects'].values() if p.get('billingMonth') == ym}
    client = a.client if a.client in clients else next((c for c in clients if a.client in c), None)
    if not client:
        raise Stop(f'{month_label(ym)} が請求月の「{a.client}」の案件がありません（請求タブに出ないので付けられません）。'
                   f'この月のクライアント: {"・".join(sorted(clients)) or "なし"}')
    r = next(x for x in billing_rows(v, ym) if x['client'] == client)
    if a.invoiced is None and a.paid is None:
        print(f'{month_label(ym)} {client} {yen(sum(b["total"] for b in bills(v, ym, client)))}（{len(r["items"])}件）— {bill_state(v, ym, client)}')
        return
    need_app(m, '請求書・入金の状態')
    bs = bills(v, ym, client)
    b = pick_slip(a, bs, lambda x: not x['paidAt'] if a.paid else not x['invoicedAt'])
    if b['type'] == 'project':
        raise Stop('案件別の請求書です。発行は set <案件> --invoiced、入金はアプリの請求タブで付けてください')
    ps = slip_projects(a, m, v, bs, b)
    after = {}
    for opt, key in (('invoiced', 'invoicedAt'), ('paid', 'paidAt')):
        val = parse_day(getattr(a, opt), f'--{opt}')
        if val is not DEL:
            after[key] = val
    undone = sum(p.get('status') != 'done' for p in ps)
    if undone and after.get('paidAt'):
        print(f'⚠ この請求書には未完了の案件が {undone}件あります（入金済みにはします）')
    if any(after.values()):
        after.update(slip_ids(a, m, b, ps))
    patch = invoice_patch(v, b['key'], after, a.note or '')
    dates = {k: x for k, x in after.items() if k != 'projectIds'}
    save_and_say([patch], m, ib, f'{month_label(ym)} {client} {slip_name(b)} {yen(sum(amount(p) for p in ps))}（{len(ps)}件） {json.dumps(dates, ensure_ascii=False)}')


def editor_label(name: str) -> str:
    return name or '自分'


def cmd_director(a) -> None:
    m, ib = load_mirror(), load_inbox()
    v = view(m, ib)
    ym = parse_month(a.month)
    rows = billing_rows(v, ym)
    eds, outs = {}, {}
    for p in v['projects'].values():
        if p.get('billingMonth') != ym:
            continue
        e = eds.setdefault(p.get('editor') or '', {'count': 0, 'sales': 0, 'fee': 0, 'out': 0, 'nofee': 0, 'clients': set()})
        e['count'] += p.get('count', 0)
        e['sales'] += amount(p)
        e['fee'] += fee(p)
        e['out'] += outsource_amount(p)
        e['nofee'] += bool(p.get('editor')) and p.get('feeUnit') is None
        e['clients'].add(p['client'])
        for x in p.get('outsources') or []:
            o = outs.setdefault(x.get('to') or '', {'count': 0, 'amount': 0, 'works': {}})
            o['count'] += 1
            o['amount'] += float(x.get('amount') or 0)
            o['works'][x.get('work') or '?'] = o['works'].get(x.get('work') or '?', 0) + 1
    ed_rows = sorted(eds.items(), key=lambda kv: (kv[0] == '', -kv[1]['fee'], kv[0]))
    out_rows = sorted(outs.items(), key=lambda kv: (kv[0] == '', -kv[1]['amount'], kv[0]))
    if a.tsv:   # ディレクタータブの「表をコピー」と同じ
        print('\t'.join(['クライアント', '請求額', '委託費', '純利益']))
        for r in rows:
            print('\t'.join(str(int(x)) if isinstance(x, float) else str(x) for x in [r['client'], r['total'], r['fee'], r['total'] - r['fee']]))
        print('\n' + '\t'.join(['編集者', '本数', '売上', '委託費', '純利益']))
        for n, e in ed_rows:
            print('\t'.join(str(x) for x in [editor_label(n), e['count'], int(e['sales']), int(e['fee']), int(e['sales'] - e['fee'])]))
        if out_rows:
            print('\n' + '\t'.join(['外注先', '業務', '件数', '外注費']))
            for n, o in out_rows:
                print('\t'.join(str(x) for x in [n or '（外注先なし）', '・'.join(o['works']), o['count'], int(o['amount'])]))
        return
    sales, fees = sum(r['total'] for r in rows), sum(r['fee'] for r in rows)
    rate = lambda pr, s: f'{round(pr / s * 100)}%' if s else '—'
    print(f'{mirror_age_note(m)}\n# {month_label(ym)} 売上 {yen(sales)} ・ 委託費 {yen(fees)} ・ 純利益 {yen(sales - fees)} ・ 利益率 {rate(sales - fees, sales)}')
    print('\n## 編集者別')
    for n, e in ed_rows:
        print(f'- {editor_label(n)}: {e["count"]}本 売上 {yen(e["sales"])} 委託費 {yen(e["fee"])}'
              f'{"（うち外注 " + yen(e["out"]) + "）" if e["out"] else ""} 純利益 {yen(e["sales"] - e["fee"])}'
              f'{" ※委託単価なし " + str(e["nofee"]) + "件" if e["nofee"] else ""}  [{"・".join(sorted(e["clients"]))}]')
    if out_rows:
        print('\n## 外注先別')
        for n, o in out_rows:
            print(f'- {n or "（外注先なし）"}: {"・".join(f"{w}×{c}" if c > 1 else w for w, c in o["works"].items())} {o["count"]}件 {yen(o["amount"])}')
    print('\n## クライアント別')
    for r in rows:
        print(f'- {r["client"]}: 請求 {yen(r["total"])} 委託費 {yen(r["fee"])} 純利益 {yen(r["total"] - r["fee"])} {rate(r["total"] - r["fee"], r["total"])}')
    active = sorted([p for p in v['projects'].values() if p.get('status') != 'done'], key=lambda p: p.get('dueDate') or '')
    print(f'\n## 進行中の担当状況 {len(active)}件')
    for n in sorted({p.get('editor') or '' for p in active}, key=lambda n: (n == '', n)):
        print(f'- {editor_label(n)}: ' + ' / '.join(f'{p.get("dueDate")} [{p["client"]}] {p.get("title") or "（案件名なし）"}'
                                                     for p in active if (p.get('editor') or '') == n))
    print(f'\n登録している委託先: {"・".join(v["settings"].get("editors") or []) or "なし"}')


def cmd_calendar(a) -> None:
    m, ib = load_mirror(), load_inbox()
    ym = parse_month(a.month)
    ps = [p for p in projects_view(m, ib) if (p.get('dueDate') or '')[:7] == ym and (a.done or p.get('status') != 'done')]
    print(f'{mirror_age_note(m)}\n# {month_label(ym)} の納期（{"完了も含む" if a.done else "進行中"}）')
    for p in sorted(ps, key=lambda p: p.get('dueDate') or ''):
        print(f'- {row(p)}  （着手 {p.get("startDate")}）')
    if not ps:
        print('- なし')


def cmd_clients(a) -> None:
    m, ib = load_mirror(), load_inbox()
    v = view(m, ib)
    per = (a.period or 'all').strip()
    if per in ('all', '全期間'):
        inside, label = (lambda bm: True), '全期間'
    elif '..' in per or '〜' in per:
        f, t = sorted(parse_month(x) for x in re.split(r'\.\.|〜', per))
        inside, label = (lambda bm: f <= (bm or '') <= t), f'{month_label(f)}〜{month_label(t)}'
    else:
        mo = parse_month(per)
        inside, label = (lambda bm: bm == mo), month_label(mo)
    ps = [p for p in v['projects'].values() if inside(p.get('billingMonth'))]
    names = client_order(v, {p['client'] for p in ps})
    if a.client:
        names = [n for n in names if a.client in n]
    print(f'{mirror_age_note(m)}\n# クライアント（{label}・請求月で数える）')
    bills = [b for b in open_bills(v) if inside(b['month'])]
    t = today()
    for n in names:
        mine = [p for p in ps if p['client'] == n]
        started = [p for p in mine if p.get('status') != 'done' and (p.get('startDate') or '') <= t]
        upcoming = [p for p in mine if p.get('status') != 'done' and (p.get('startDate') or '') > t]
        done = [p for p in mine if p.get('status') == 'done']
        unbilled = sum(b['total'] for b in bills if b['client'] == n and not b['invoiced'])
        waiting = sum(b['total'] for b in bills if b['client'] == n and b['invoiced'])
        print(f'\n## {n}  着手中 {len(started)} ・ 着手前 {len(upcoming)} ・ 完了 {len(done)} ・ {yen(sum(amount(p) for p in mine))}'
              f'{" ・ 未請求 " + yen(unbilled) if unbilled else ""}{" ・ 入金待ち " + yen(waiting) if waiting else ""}')
        for label2, lst in (('着手中', started), ('着手前', upcoming), ('完了', done)):
            for p in sorted(lst, key=lambda p: p.get('dueDate') or ''):
                print(f'  {label2}  {row(p)}')


# ---------- 単価タブ・委託先・設定 ----------

PRICE_KEYS = {'short': 'short', 'long': 'long', 'long_min': 'longMin', 'editor': 'editor',
              'fee_short': 'feeShort', 'fee_long': 'feeLong', 'fee_long_min': 'feeLongMin'}


def client_price(v: dict, client: str) -> dict:
    """アプリの clientPrice と同じ（0.13.0 までの longUnit: minute は 1分あたりとして読む）"""
    cp = (v['settings'].get('clientPrices') or {}).get(client)
    if not cp or cp.get('longUnit') != 'minute':
        return cp
    rest = {k: x for k, x in cp.items() if k != 'longUnit'}
    return {**rest, 'long': None, 'longMin': rest.get('longMin', cp.get('long')), 'feeLong': None,
            'feeLongMin': rest.get('feeLongMin', cp.get('feeLong'))}


def price_clients(v: dict) -> list[str]:
    names = set((v['settings'].get('clientPrices') or {}).keys()) | {p['client'] for p in v['projects'].values()}
    return client_order(v, names)


SOCIAL_HELP = {'youtube': 'YouTube のチャンネルのリンク（youtube.com/@… など）を入れてください',
               'x': 'X のアカウントのリンク（x.com/… など）を入れてください',
               'twitch': 'Twitch のチャンネルのリンク（twitch.tv/… など）を入れてください'}


def social_ok(kind: str, raw: str) -> bool:
    """アプリの parseSocial と同じ見分け方（読めるリンクか）"""
    t = raw.strip()
    if kind == 'youtube' and re.fullmatch(r'@[^\s/?#]+', t):
        return True
    t = t if re.match(r'https?://', t, re.I) else 'https://' + t
    mt = re.match(r'https?://(?:www\.|m\.)?([^/]+)(/[^?#]*)?', t, re.I)
    if not mt:
        return False
    host, parts = mt.group(1).lower(), [x for x in (mt.group(2) or '').split('/') if x]
    if kind == 'youtube':
        return host.endswith('youtube.com') and bool(parts) and (parts[0].startswith('@') or (parts[0] in ('channel', 'c', 'user') and len(parts) > 1))
    if kind == 'twitch':
        return host == 'twitch.tv' and bool(parts) and bool(re.fullmatch(r'[A-Za-z0-9_]{2,25}', parts[0])) and parts[0].lower() not in (
            'videos', 'directory', 'downloads', 'p', 'settings', 'search', 'subscriptions', 'wallet', 'jobs', 'turbo')
    return host in ('x.com', 'twitter.com') and bool(parts) and parts[0] not in ('home', 'i', 'intent', 'search', 'explore', 'hashtag', 'share')


def client_color(text: str, m: dict):
    """--color の値：#rrggbb はその色のまま（アプリ 0.44.0〜）、数は色相、「なし」は元の色"""
    s = text.strip().lower()
    if s in ('なし', '元の色', ''):
        return DEL
    if re.fullmatch(r'#[0-9a-f]{6}', s):
        if app_version(m) < HEX_COLOR_APP:
            raise Stop(f'#rrggbb の色はアプリ v{".".join(map(str, HEX_COLOR_APP))} 以降が取り込みます。写しは v{m.get("appVersion") or "?"} が書いたもの')
        return s
    if not s.isdecimal():
        raise Stop('--color は #rrggbb（例 #1a2b3c）、色相 0〜359、「なし」のどれかです')
    return int(s) % 360


def cmd_price(a) -> None:
    m, ib = load_mirror(), load_inbox()
    v = view(m, ib)
    changes = []
    if a.client:
        name = a.client.strip()
        for opt, key in PRICE_KEYS.items():
            val = getattr(a, opt)
            if val is None:
                continue
            val = val.strip() if key == 'editor' else parse_yen(val, f'--{opt.replace("_", "-")}')
            changes.append((['clientPrices', name, key], val))
        if changes and (v['settings'].get('clientPrices') or {}).get(name, {}).get('longUnit') == 'minute':
            # 古い形の設定は、アプリと同じく今の形に直してから変える
            changes.insert(0, (['clientPrices', name], client_price(v, name)))
        rule = bl.rule_of(v['settings'], name)
        new_rule = {'by': a.billing_by or rule['by'], 'titleMonth': rule['titleMonth'] if a.title_month is None else a.title_month == 'on'}
        if a.billing_by or a.title_month:
            if app_version(m) < SLIP_APP:
                raise Stop(f'請求の決め方はアプリ v{".".join(map(str, SLIP_APP))} 以降が取り込みます。写しは v{m.get("appVersion") or "?"} が書いたもの')
            changes.append((['billingRules', name], new_rule))
        if a.add and not changes and name not in (v['settings'].get('clientPrices') or {}):
            changes.append((['clientPrices', name], {}))
        if a.clear:
            changes = [(['clientPrices', name], DEL)]
        if a.color is not None:
            changes.append((['clientColors', name], client_color(a.color, m)))
        if (a.twitch is not None or a.icon) and app_version(m) < ICON_FROM_APP:
            raise Stop(f'Twitch のリンクとアイコンの選択はアプリ v{".".join(map(str, ICON_FROM_APP))} 以降が取り込みます。写しは v{m.get("appVersion") or "?"} が書いたもの')
        links = dict((v['settings'].get('clientLinks') or {}).get(name) or {})
        for kind in SOCIAL_HELP:
            val = getattr(a, kind)
            if val is not None:
                if val.strip() and not social_ok(kind, val):
                    raise Stop(SOCIAL_HELP[kind])
                links[kind] = val.strip()
                changes.append((['clientLinks', name, kind], val.strip()))
        if a.icon:
            if not links.get(a.icon):
                raise Stop(f'「{name}」には {a.icon} のリンクがありません。--{a.icon} URL も一緒に付けてください')
            changes.append((['clientIconFrom', name], a.icon))
        if a.move:
            names = price_clients(v)
            if name not in names:
                raise Stop(f'「{name}」は単価タブにありません')
            i = names.index(name)
            j = {'up': i - 1, 'down': i + 1, 'top': 0, 'bottom': len(names) - 1}.get(a.move)
            if j is None:
                j = int(a.move) - 1
            names.insert(max(0, min(len(names) - 1, j)), names.pop(i))
            changes.append((['clientOrder'], names))
    if not changes:
        names = [n for n in price_clients(v) if not a.client or a.client in n]
        for n in names:
            cp = client_price(v, n) or {}
            parts = [f'{lab} {yen(cp[k])}' for k, lab in (('short', 'ショート'), ('long', 'ロング/本'), ('longMin', 'ロング/分')) if cp.get(k) is not None]
            fees = [f'{lab} {yen(cp[k])}' for k, lab in (('feeShort', 'ショート'), ('feeLong', 'ロング/本'), ('feeLongMin', 'ロング/分')) if cp.get(k) is not None]
            links = v['settings'].get('clientLinks', {}).get(n, {})
            color = v['settings'].get('clientColors', {}).get(n)
            print(f'- {n}: {" / ".join(parts) or "単価なし"}{" ・ 担当 " + cp["editor"] if cp.get("editor") else ""}'
                  f' ・ 請求 {bl.rule_text(bl.rule_of(v["settings"], n))}'
                  f'{" ・ 委託 " + " / ".join(fees) if fees else ""}{" ・ 色 " + str(color) if color is not None else ""}'
                  f'{" ・ " + " ".join(x for x in links.values() if x) if any(links.values()) else ""}')
        items = v['settings'].get('extraItems') or []
        print('追加料金の項目: ' + (' / '.join(f'{x.get("name")} {yen(x.get("price") or 0)}' for x in items) or 'なし'))
        return
    need_app(m, '単価タブの変更')
    save_and_say([settings_patch(v, changes, a.note or '')], m, ib, f'{a.client} の単価タブ')


def cmd_extra_item(a) -> None:
    m, ib = load_mirror(), load_inbox()
    v = view(m, ib)
    items = [dict(x) for x in v['settings'].get('extraItems') or []]
    if a.action == 'list':
        for x in items:
            print(f'- {x.get("name")} {yen(x.get("price") or 0)}')
        if not items:
            print('追加料金の項目はありません')
        return
    if not a.name:
        raise Stop('名前を入れてください')
    idx = next((i for i, x in enumerate(items) if x.get('name') == a.name), None)
    if a.action == 'add':
        items.append({'name': a.name, 'price': parse_yen(a.price or 0, '単価', allow_none=False)})
    elif idx is None:
        raise Stop(f'追加料金の項目「{a.name}」がありません')
    elif a.action == 'remove':
        items.pop(idx)
    else:
        if a.price is not None:
            items[idx]['price'] = parse_yen(a.price, '単価', allow_none=False)
        if a.rename:
            items[idx]['name'] = a.rename.strip()
    need_app(m, '追加料金の項目の変更')
    save_and_say([settings_patch(v, [(['extraItems'], items)], a.note or '')], m, ib, f'追加料金の項目 {a.action} {a.name}')


def cmd_editor(a) -> None:
    m, ib = load_mirror(), load_inbox()
    v = view(m, ib)
    eds = list(v['settings'].get('editors') or [])
    if a.action == 'list' or not a.name:
        print(f'登録している委託先: {"・".join(eds) or "なし"}')
        return
    name = a.name.strip()
    if a.action == 'add' and name not in eds:
        eds.append(name)
    elif a.action == 'remove':
        if name not in eds:
            raise Stop(f'「{name}」は登録していません（登録: {"・".join(eds) or "なし"}）')
        eds.remove(name)
    need_app(m, '委託先の編集者の変更')
    save_and_say([settings_patch(v, [(['editors'], eds)], a.note or '')], m, ib, f'委託先 {a.action} {name}')


SETTING_OPTS = {  # オプション → 設定の場所（請求書の入力欄・ファイル名の画面と同じ）
    'my_name': ['myName'], 'activity': ['activityName'], 'tel': ['myTel'], 'mail': ['myMail'], 'note': ['note'],
    'zip': ['myAddressInfo', 'zip'], 'pref': ['myAddressInfo', 'pref'], 'city': ['myAddressInfo', 'city'], 'building': ['myAddressInfo', 'building'],
    'bank': ['bankInfo', 'bank'], 'branch': ['bankInfo', 'branch'], 'type': ['bankInfo', 'type'], 'number': ['bankInfo', 'number'], 'holder': ['bankInfo', 'holder'],
    'rule_month': ['fileNameRules', 'month'], 'rule_project': ['fileNameRules', 'project'],
}
DEFAULT_NAME_RULES = {'month': '{請求月}月分請求書_{自分の名前}_{宛名}', 'project': '請求書_{動画名}_{自分の名前}_{宛名}'}


def due_rule(val: str) -> dict:
    """「翌月末」「翌々月10日」「3か月後末」を、お支払期限の決め方 { m: 何か月後, d: 日（0 は末日） } にする"""
    hit = re.fullmatch(r'(当月|翌月|翌々月|(\d{1,2})か月後)(?:末|(\d{1,2})日)', val)
    m = int(hit[2]) if hit and hit[2] else {'当月': 0, '翌月': 1, '翌々月': 2}.get(hit[1]) if hit else None
    d = int(hit[3]) if hit and hit[3] else 0
    if m is None or m > 12 or d > 31 or (hit[3] and d < 1):
        raise Stop('--due は「クライアント=翌月末」「クライアント=翌々月10日」「クライアント=3か月後末」')
    return {'m': m, 'd': d}


def bill_option_value(opt: str, val: str) -> dict:
    """--group・--withhold・--adjust・--tax・--due の「=」の右を、設定の値にする"""
    if opt == 'due':
        return {'due': due_rule(val)}
    if opt == 'tax':
        if val not in bl.TAX_MODES:
            raise Stop('--tax は none・add・in（クライアントごとは「クライアント=add」）')
        return {'taxMode': val}
    if opt != 'adjust':
        if val not in ('on', 'off'):
            raise Stop(f'--{opt} は「クライアント=on」か「クライアント=off」')
        return {opt: val == 'on'}
    if val == 'なし':
        return {'adjust': 'none'}
    hit = re.fullmatch(r'(\d+(?:\.\d)?)%|(\d+)', val)
    if not hit or (hit[1] and float(hit[1]) > 100):
        raise Stop('--adjust は「クライアント=3%」（単価の%）「クライアント=1000」（円）「クライアント=なし」')
    return {'adjust': 'pct', 'pct': float(hit[1])} if hit[1] else {'adjust': 'amount', 'yen': int(hit[2])}


def bill_option_changes(a, m: dict, st: dict) -> list[tuple]:
    """クライアントごとの請求のしかたを、設定の変更の形にする（指定していない物は今のまま）"""
    made = {}
    for opt in ('group', 'withhold', 'adjust', 'tax', 'due'):
        for spec in getattr(a, opt) or []:
            if opt == 'tax' and '=' not in spec:   # 共通の設定（cmd_setting が書く）
                continue
            c, _, val = (x.strip() for x in spec.partition('='))
            if not c:
                raise Stop(f'--{opt} は「クライアント=値」の形で')
            old = (st.get('billOptions') or {}).get(c) or {}
            made.setdefault(c, {**old, **bl.bill_options_of(st, c)}).update(bill_option_value(opt, val))
    if made and app_version(m) < CUT_APP:
        raise Stop(f'クライアントごとの請求のしかたはアプリ v{".".join(map(str, CUT_APP))} 以降が取り込みます。写しは v{m.get("appVersion") or "?"} が書いたもの')
    return [(['billOptions', c], o) for c, o in made.items()]


def bill_option_text(st: dict, c: str) -> str:
    o = bl.bill_options_of(st, c)
    adjust = {'none': 'なし', 'pct': f'単価の{o["pct"]:g}%', 'amount': yen(o['yen'])}[o['adjust']]
    due = ((st.get('billOptions') or {}).get(c) or {}).get('due') or {'m': 1, 'd': 0}
    return (f'同じ単価を1行に {"する" if o["group"] else "しない"} ／ インボイス調整費 {adjust} ／ 消費税 {bl.TAX_MODES[bl.client_tax_mode(st, c)]}'
            f' ／ 源泉徴収 {"引く" if o["withhold"] else "なし"} ／ お支払期限 {due["m"]}か月後の{str(due["d"]) + "日" if due["d"] else "末日"}')


def cmd_setting(a) -> None:
    m, ib = load_mirror(), load_inbox()
    v = view(m, ib)
    st = v['settings']
    changes = []
    for opt, path in SETTING_OPTS.items():
        val = getattr(a, opt)
        if val is None:
            continue
        val = val.replace('\\n', '\n') if opt == 'note' else val.strip()
        if opt == 'type' and val not in ('普通', '当座', '貯蓄'):
            raise Stop('--type は 普通・当座・貯蓄')
        if opt.startswith('rule_'):
            val = val or DEFAULT_NAME_RULES[path[1]]
            changes.append((['fileNameRules'], {**DEFAULT_NAME_RULES, **(st.get('fileNameRules') or {}), path[1]: val}))
            continue
        changes.append((path, val))
    for tax in [x for x in a.tax or [] if '=' not in x]:
        if app_version(m) < TAX_APP:
            raise Stop(f'消費税の設定はアプリ v{".".join(map(str, TAX_APP))} 以降が取り込みます。写しは v{m.get("appVersion") or "?"} が書いたもの')
        changes.append((['taxMode'], bill_option_value('tax', tax)['taxMode']))
    changes += bill_option_changes(a, m, st)
    if a.rule_reset:
        changes.append((['fileNameRules'], dict(DEFAULT_NAME_RULES)))
    for spec in a.addressee or []:
        c, _, to = spec.partition('=')
        changes.append((['addressees', c.strip()], to.strip()))
    for spec in a.honorific or []:
        c, _, h = spec.partition('=')
        if h.strip() not in ('様', '御中'):
            raise Stop('--honorific は「クライアント=様」か「クライアント=御中」')
        changes.append((['honorifics', c.strip()], h.strip()))
    if not changes:
        rules = {**DEFAULT_NAME_RULES, **(st.get('fileNameRules') or {})}
        print(f'自分の名前: {st.get("myName") or ""}\n活動名: {st.get("activityName") or ""}\n電話: {st.get("myTel") or ""}\nメール: {st.get("myMail") or ""}')
        print(f'住所: {" ".join(address_lines(my_address(st)))}\n振込先: {" / ".join(bank_lines(st.get("bankInfo") or {}))}')
        print(f'消費税（クライアントごとに決めていない時）: {bl.TAX_MODES[bl.tax_mode_of(st)]}')
        print(f'備考: {(st.get("note") or "").replace(chr(10), " / ")}')
        print(f'ファイル名の決まり: クライアント別 {rules["month"]} ／ 案件別 {rules["project"]}')
        for c, to in (st.get('addressees') or {}).items():
            print(f'宛名 {c}: {to} {(st.get("honorifics") or {}).get(c, "様")}')
        for c in st.get('billOptions') or {}:
            print(f'請求のしかた {c}: {bill_option_text(st, c)}')
        return
    need_app(m, '請求書の設定の変更')
    save_and_say([settings_patch(v, changes, a.note_text or '')], m, ib, '請求書の設定・ファイル名の決まり')


# ---------- 請求書（PDF・CSV。アプリの請求書の画面と同じ中身） ----------

def my_address(st: dict) -> dict:
    if st.get('myAddressInfo'):
        return st['myAddressInfo']
    return {'city': re.sub(r'\s*\n\s*', ' ', st['myAddress'])} if st.get('myAddress') else {}


def address_lines(a: dict) -> list[str]:
    return [x for x in [f'〒{a["zip"]}' if a.get('zip') else '', f'{a.get("pref") or ""}{a.get("city") or ""}', a.get('building') or ''] if x]


def bank_lines(b: dict) -> list[str]:
    b = {**b, 'type': b.get('type') or '普通'}
    line1 = '　'.join(x for x in [' '.join(x for x in [b.get('bank'), b.get('branch')] if x), f'{b["type"]} {b["number"]}' if b.get('number') else ''] if x)
    line2 = f'口座名義：{b["holder"]}' if b.get('holder') else ''
    return [x for x in (line1, line2) if x]


def project_label(p: dict) -> str:
    return p.get('title') or f'{KIND_LABEL.get(p.get("kind"), "")}動画編集'


GROUP_KIND = {'short': 'shorts', 'long': '横動画'}


def invoice_items(ps: list[dict], month: str | None = None) -> list[dict]:
    """明細。month（"2026-12"）を渡すと、同じ単価の動画を「12月分動画制作費 shorts」の 1 行にまとめる"""
    rows = []
    for p in ps:
        kind = KIND_LABEL.get(p.get('kind'), '')
        mins = int(float(p.get('minutes') or 0))
        per_min = p.get('priceUnit') == 'minute'
        times = f'×{p["count"]}本' if p.get('count', 1) > 1 else ''
        what = f'{kind}・{mins}分{times}' if per_min else kind
        name = (f'{p["title"]}（{what}）' if p.get('title') else f'{project_label(p)}（{mins}分{times}）' if per_min else project_label(p))
        price = float(p.get('unitPrice') or 0)
        rows.append({'key': None if per_min or not price else f'v|{p.get("kind")}|{price}',
                     'name': f'{int((month or "0-0")[5:7] or 0)}月分動画制作費 {GROUP_KIND.get(p.get("kind"), "")}',
                     'item': {'name': name, 'qty': units(p), 'price': p.get('unitPrice'), 'amount': base_amount(p)}})
        for x in p.get('extras') or []:
            rows.append({'key': f'x|{x.get("name")}|{float(x.get("price") or 0)}', 'name': x.get('name'),
                         'item': {'name': f'{x.get("name")}（{p["title"]}）' if p.get('title') else x.get('name'), 'qty': x.get('qty'),
                                  'price': x.get('price'), 'amount': (x.get('price') or 0) * (x.get('qty') or 0)}})
    return bl.group_items(rows, month)


def join_names(lst) -> str:
    u = list(dict.fromkeys(x for x in lst if x))
    return f'{"・".join(u[:2])}ほか{len(u) - 2}件' if len(u) > 3 else '・'.join(u)


def apply_name_rule(rule: str, values: dict) -> str:
    name = re.sub(r'\{([^{}]+)\}', lambda mt: values.get(mt.group(1), mt.group(0)), rule)
    name = re.sub(r'[\\/:*?"<>|]', '_', name)
    name = re.sub(r'([_\-・ 　])\1+', r'\1', name)
    name = re.sub(r'^[_\-・ 　]+|[_\-・ 　]+$', '', name)
    return name or '請求書'


def jp_date(s: str) -> str:
    return f'{s[:4]}年{s[5:7]}月{s[8:10]}日' if s else ''


PAPER_CSS = '''
@page { size: A4; margin: 0; }
* { box-sizing: border-box; }
html, body { margin: 0; background: #fff; }
/* アプリの PDF と同じ：A4 の幅（794px）の用紙を描き、高さがはみ出す時は 1 枚に収まるよう縮める */
.invoice-paper { box-sizing: border-box; width: 794px; margin: 0 auto; padding: 36px 60px 36px 61px; background: #fff; color: #1a1a1a;
  font-size: 13px; line-height: 1.5; font-family: "Yu Gothic", "YuGothic", "Meiryo", sans-serif; }
/* 用紙の配置は、今まで送っていた請求書（表計算で作っていた物）と同じにする（0.67.2・D-242）。
   頭の部分は位置を固定し、住所の行数・メールアドレス・件名の有り無しで、宛名・請求額・表が動かないようにする。
   「用紙ここから」〜「用紙ここまで」は style.css と tools/claude-link/anken.py で同じ文字にする（test_link.py が比べる） */
/* 用紙ここから */
.ip-head { position: relative; height: 241px; line-height: 1.2; }
.ip-title { position: absolute; left: 0; right: 0; top: 30px; margin: 0; text-align: center; font-size: 26px; line-height: 1.2; font-weight: 700; letter-spacing: 0; }
.ip-issue { position: absolute; right: 5px; top: 86px; font-size: 11.7px; }
.ip-issue span { margin-right: 28px; }
.ip-to { position: absolute; left: 0; top: 96px; width: 392px; height: 66px; padding: 7px 4px 0; overflow: hidden; border-top: 2px solid #111; font-size: 13px; }
.ip-to span { margin-left: 13px; }
.ip-subject { margin-top: 8px; font-size: 12px; }
.ip-amount { position: absolute; left: 0; top: 164px; width: 392px; height: 40px; border-bottom: 4px double #111; font-weight: 700; }
.ip-amount span { position: absolute; left: 4px; top: 0; font-size: 13px; }
.ip-amount b { position: absolute; right: 8px; top: 12px; font-size: 20.8px; line-height: 1.2; }
.ip-from { position: absolute; right: 0; top: 146px; width: max-content; min-width: 206px; max-width: 272px; height: 86px; display: flex; flex-direction: column; font-size: 10.4px; }
.ip-from > div { flex: 0 1 21.4px; }
.ip-from .ip-from-name { font-size: 11.7px; }
.ip-table, .ip-box { width: 100%; border-collapse: collapse; table-layout: fixed; font-size: 11.5px; line-height: 1.2; }
.ip-table th, .ip-table td, .ip-box th, .ip-box td { box-sizing: border-box; height: 20.5px; padding: 2px 4px; border: 1px solid #222; overflow-wrap: anywhere; }
.ip-table th, .ip-box th { background: #d6dce4; font-weight: 700; -webkit-print-color-adjust: exact; print-color-adjust: exact; }
.ip-table th:nth-child(1) { width: 14.6%; }
.ip-table th:nth-child(3) { width: 10.4%; }
.ip-table th:nth-child(4) { width: 14.6%; }
.ip-table th:nth-child(5) { width: 16.7%; }
.ip-table .n, .ip-table tfoot td { text-align: right; font-variant-numeric: tabular-nums; }
.ip-table .c { text-align: center; }
.ip-table tfoot td { font-weight: 700; font-size: 13.3px; }
.ip-table tfoot .ip-tax td { font-weight: 400; font-size: 11.5px; }
.ip-box { margin-top: 21px; }
.ip-box th { text-align: left; }
.ip-due { position: relative; margin: 30px 0 0; padding-left: 4px; font-size: 11.7px; line-height: 1.2; font-weight: 700; }
.ip-due span { position: absolute; left: 304px; font-weight: 400; }
.ip-due + .ip-box { margin-top: 18px; }
.ip-box .ip-note { height: 41px; vertical-align: top; }
/* 用紙ここまで */
'''
INVOICE_ROWS = 20


def paper_html(d: dict, title: str) -> str:
    e = html.escape
    rows = list(d['items']) + [None] * max(0, INVOICE_ROWS - len(d['items']))
    body = ''.join(
        f'<tr><td class="c">{r["no"]}</td><td>{e(str(r["name"]))}</td><td class="c">{fmt_num(r["qty"])}</td><td class="n">{int(round(r["price"] or 0)):,}</td><td class="n">{int(round(r["amount"])):,}</td></tr>'
        if r else '<tr><td></td><td></td><td></td><td></td><td></td></tr>' for r in rows)
    foot = ''.join(f'<tr{"" if k == bl.final_label(d) else " class=ip-tax"}><td colspan="4">{k}</td><td class="n">{int(round(n)):,}</td></tr>' for k, n in bl.total_lines(d))
    return f'''<!doctype html><html lang="ja"><head><meta charset="utf-8"><title>{e(title)}</title><style>{PAPER_CSS}</style></head><body>
<div class="invoice-paper">
<div class="ip-head"><h1 class="ip-title">請求書</h1>
<div class="ip-issue"><span>発効日:</span>{jp_date(d["issue"])}</div>
<div class="ip-to">{e(d["to"])}<span>{e(d.get("honorific") or "様")}</span></div>
<div class="ip-amount"><span>今回御請求額</span><b>{yen(d["total"])}</b></div>
<div class="ip-from"><div class="ip-from-name">{e(d["myName"])}</div>{"".join(f"<div>{e(x)}</div>" for x in d["address"])}{f"<div>TEL: {e(d['tel'])}</div>" if d.get("tel") else ""}{f"<div class='ip-mail'>Mail: {e(d['mail'])}</div>" if d.get("mail") else ""}</div></div>
<table class="ip-table"><thead><tr><th>No.</th><th>品名・作業内容</th><th>数量</th><th>単価</th><th>金額</th></tr></thead>
<tbody>{body}</tbody><tfoot>{foot}</tfoot></table>
<table class="ip-box"><tr><th>お振込先</th></tr><tr><td>{"　".join(e(x) for x in d["bank"])}</td></tr></table>
<div class="ip-due">お支払期限:<span>{jp_date(d["due"])}</span></div>
<table class="ip-box"><tr><th>備考</th></tr><tr><td class="ip-note">{e(d.get("note") or "").replace(chr(10), "<br>")}</td></tr></table>
</div>
<script>const p = document.querySelector('.invoice-paper'); const h = p.getBoundingClientRect().height;
if (h > 1120) p.style.zoom = String(1120 / h);</script>
</body></html>'''


def fmt_num(x) -> str:
    return str(int(x)) if isinstance(x, float) and x.is_integer() else str(x)


def invoice_csv(d: dict) -> str:
    """アプリの invoiceCsv と同じ（テンプレートと同じ 6 列・同じ行の位置）"""
    def row_(cells=None):
        r = [''] * 6
        for k, x in (cells or {}).items():
            r[k] = x
        return r

    def cell(x):
        s = '' if x is None else fmt_num(x) if isinstance(x, (int, float)) else str(x)
        return f'"{s.replace(chr(34), chr(34) * 2)}"' if re.search(r'[",\r\n]', s) else s
    out = [row_(), row_({1: '請求書'}), row_(), row_({4: '発効日:', 5: jp_date(d['issue'])}), row_({4: d['myName']}),
           row_({1: f'{d["to"]} {d.get("honorific") or "様"}', 4: ' '.join(d['address'])}),
           row_({4: f'TEL：{d["tel"]}' if d.get('tel') else ''}), row_({1: '今回御請求額', 4: f'Mail：{d["mail"]}' if d.get('mail') else ''}), row_({1: yen(d['total'])}), row_(), row_(),
           row_({1: 'No.', 2: '品名・作業内容', 3: '数量', 4: '単価', 5: '金額'})]
    items = list(d['items']) + [None] * max(0, INVOICE_ROWS - len(d['items']))
    for it in items:
        out.append(row_({1: it['no'], 2: it['name'], 3: it['qty'], 4: it['price'], 5: it['amount']}) if it else row_())
    out += [*(row_({1: k, 5: n}) for k, n in bl.total_lines(d)), row_(), row_({1: 'お振込先'})]
    for b in (list(d['bank']) + ['', ''])[:2]:
        out.append(row_({1: b}))
    out += [row_({1: 'お支払期限:', 2: jp_date(d['due'])}), row_(), row_({1: '備考', 2: (d.get('note') or '').replace('\n', ' ')})]
    return '\r\n'.join(','.join(cell(x) for x in r) for r in out) + '\r\n'


def find_browser() -> str | None:
    for p in (r'C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe', r'C:\Program Files\Microsoft\Edge\Application\msedge.exe',
              r'C:\Program Files\Google\Chrome\Application\chrome.exe', shutil.which('msedge') or '', shutil.which('chrome') or ''):
        if p and Path(p).exists():
            return p
    return None


def html_to_pdf(src: Path, dest: Path) -> None:
    exe = find_browser()
    if not exe:
        raise Stop('PDF を作るブラウザ（Edge・Chrome）が見つかりません。--html で作って、ブラウザで開いて PDF に保存してください')
    with tempfile.TemporaryDirectory(ignore_cleanup_errors=True) as prof:
        r = subprocess.run([exe, '--headless=new', '--disable-gpu', '--no-first-run', f'--user-data-dir={prof}', '--no-pdf-header-footer',
                            f'--print-to-pdf={dest}', src.resolve().as_uri()], capture_output=True, text=True, timeout=120)
        # 新しい Edge は書き終わる前に戻ってくるので、ファイルができるまで待つ（30 秒まで）
        until = time.monotonic() + 30
        while time.monotonic() < until and not (dest.exists() and dest.stat().st_size):
            time.sleep(0.3)
    if not dest.exists() or dest.stat().st_size == 0:
        raise Stop(f'PDF を作れませんでした（{exe}）: {r.stderr[-500:]}')


def cmd_invoice(a) -> None:
    m, ib = load_mirror(), load_inbox()
    v = view(m, ib)
    st = v['settings']
    if a.project:
        p = find_project(list(v['projects'].values()), a.project)
        target = {'mode': 'project', 'month': p.get('billingMonth'), 'client': p['client'], 'projectId': p['id']}
        ps = [p]
        snap = p.get('invoiceSnapshot') if p.get('invoicedAt') else None
        cur_note = p.get('invoiceNote') or ''
        issue, due = today(), bl.due_date_of(st, p['client'], today()[:7])
        title = f'案件「{project_label(p)}」　{p["client"]}'
    else:
        if not (a.month and a.client):
            raise Stop('invoice <月> <クライアント> か invoice --project <案件>')
        ym = parse_month(a.month)
        clients = {x['client'] for x in v['projects'].values() if x.get('billingMonth') == ym}
        client = a.client if a.client in clients else next((c for c in clients if a.client in c), None)
        if not client:
            raise Stop(f'{month_label(ym)} が請求月の「{a.client}」の案件がありません')
        bs = [b for b in bills(v, ym, client) if b['type'] != 'project']
        if not bs:
            raise Stop('この月の案件は、全部が案件別の請求書です。invoice --project <案件> で出してください')
        slip = pick_slip(a, bs, lambda b: b['type'] == 'open')
        target = {'mode': 'month', 'key': slip['key'], 'month': ym, 'client': client, 'projectId': None}
        ps = sorted(slip_projects(a, m, v, bs, slip), key=lambda x: x.get('dueDate') or '')
        ids = slip_ids(a, m, slip, ps)
        rec = v['invoices'].get(slip['key']) or {}
        snap = rec.get('snapshot') if rec.get('invoicedAt') else None
        cur_note = rec.get('note') or ''
        issue, due = month_end(ym), bl.due_date_of(st, client, ym)
        extra_no = f'（追加 {slip["no"]}枚目）' if slip['no'] > 1 else ''
        title = f'{month_label(ym)}分{extra_no}　{client}'
    # 備考は請求書ごと（アプリ 0.22.0）。--remark で変えると、この請求書に残す（下書きでも）
    note_patch = None
    if a.remark is not None:
        if app_version(m) < NOTE_APP:
            raise Stop(f'請求書ごとの備考はアプリ v{".".join(map(str, NOTE_APP))} 以降が取り込みます。写しは v{m.get("appVersion") or "?"} が書いたもの')
        cur_note = a.remark.replace('\\n', '\n').strip()
        if target['mode'] == 'project':
            note_patch = make_update(m, ib, ps[0]['id'], {'invoiceNote': cur_note}, a.note or '')
        else:
            note_patch = invoice_patch(v, target['key'], {'note': cur_note}, a.note or '')
    options, tax_mode = bl.bill_options_of(st, target['client']), bl.client_tax_mode(st, target['client'])
    group_month = target['month'] if target['mode'] == 'month' else None
    out_dir = Path(a.out) if a.out else Path.home() / 'Downloads'
    out_dir.mkdir(parents=True, exist_ok=True)
    if snap and not a.remake:   # 発行済み：控えをそのまま出す（アプリの「請求書を見る」）
        d, file_name, mark = snap['data'], snap['fileName'], False
        # 明細のまとめ方だけの違い（0.65 までの控えは 1 案件 1 行）は、変わったうちに入れない
        now_items = invoice_items(ps)
        if snap['data']['items'] not in (now_items, invoice_items(ps, group_month)):
            print(f'⚠ 発行した後に案件の内容が変わっています（いまの内容だと {yen(bl.bill_amounts(sum(x["amount"] for x in now_items), tax_mode, options)["total"])}）。直した請求書は --remake で')
        print(f'発行済みの控え（{local_time(snap.get("savedAt", ""))} 保存）を出します')
    else:
        items = invoice_items(ps, group_month if options['group'] else None)
        if not items:
            raise Stop('この月・このクライアントの案件がありません')
        to = (st.get('addressees') or {}).get(target['client']) or target['client']
        d = {'to': to, 'honorific': (st.get('honorifics') or {}).get(target['client'], '様'), 'myName': st.get('myName') or '',
             'address': address_lines(my_address(st)), 'tel': st.get('myTel') or '', 'mail': st.get('myMail') or '',
             'issue': parse_day(a.issue, '--issue') if a.issue else issue, 'due': parse_day(a.due, '--due') if a.due else due,
             'bank': bank_lines(st.get('bankInfo') or {}), 'note': cur_note.strip(),
             'items': items, **bl.bill_amounts(sum(x['amount'] for x in items), tax_mode, options)}
        ym = target['month']
        values = {'クライアント': target['client'], '宛名': f'{d["to"]}{d["honorific"]}', '自分の名前': d['myName'] or '自分の名前',
                  '活動名': st.get('activityName') or '',
                  '動画名': project_label(ps[0]) if target['mode'] == 'project' else join_names(x.get('title') for x in ps),
                  '請求月': str(int(ym[5:7])), '年': ym[:4], '発効日': (d['issue'] or '').replace('-', ''),
                  '種別': join_names(KIND_LABEL.get(x.get('kind')) for x in ps), '担当編集者': join_names(x.get('editor') for x in ps)}
        rules = {**DEFAULT_NAME_RULES, **(st.get('fileNameRules') or {})}
        file_name = apply_name_rule(rules['project' if target['mode'] == 'project' else 'month'], values)
        if target['mode'] == 'month' and slip['no'] > 1:
            file_name += f'_追加{slip["no"]}'
        mark = not a.no_mark
    formats = [f for f in ('pdf', 'csv', 'html') if getattr(a, f)] or ['pdf']
    made = []
    for f in formats:
        dest = out_dir / f'{file_name}.{f}'
        page = paper_html(d, title)
        if f == 'csv':
            dest.write_text('\ufeff' + invoice_csv(d), encoding='utf-8', newline='')
        elif f == 'html':
            dest.write_text(page, encoding='utf-8')
        else:
            with tempfile.TemporaryDirectory() as tmp:
                src = Path(tmp) / 'invoice.html'
                src.write_text(page, encoding='utf-8')
                html_to_pdf(src, dest)
        made.append(dest)
    print('\n'.join(f'作りました: {x}' for x in made))
    print(f'{title}  {yen(d["total"])}（{len(d["items"])}行） 宛名 {d["to"]} {d.get("honorific") or "様"}  発効日 {d["issue"]}  お支払期限 {d["due"]}')
    if note_patch:
        save_and_say([note_patch], m, ib, f'この請求書の備考を「{cur_note.replace(chr(10), " / ") or "（空）"}」にする')
        ib = load_inbox()
    if not mark:
        return
    # 保存したら控えを残し「請求書 発行済」にする（アプリの markIssued と同じ）
    need_app(m, '請求書の発行済み（控え）')
    snapshot = {**target, 'title': title, 'fileName': file_name, 'savedAt': now_iso(), 'data': d}
    if target['mode'] == 'project':
        p = ps[0]
        patch = make_update(m, ib, p['id'], {'invoicedAt': p.get('invoicedAt') or today(), 'invoiceSnapshot': snapshot}, a.note or '')
    else:
        patch = invoice_patch(v, target['key'], {'invoicedAt': rec.get('invoicedAt') or today(), 'snapshot': snapshot, **ids}, a.note or '')
    save_and_say([patch], m, ib, '請求書を「発行済」にして控えを残す')


# ---------- 書き出し・読み込み ----------

def cmd_export(a) -> None:
    m, ib = load_mirror(), load_inbox()
    v = view(m, ib)
    strip = lambda r: {k: x for k, x in r.items() if k != '_pending'}
    data = {'app': 'anken-kanri', 'version': 3, 'exportedAt': now_iso(),
            'projects': [strip(p) for p in v['projects'].values()], 'invoices': [strip(r) for r in v['invoices'].values()],
            'settings': v['settings'] or None}
    out = Path(a.out) if a.out else Path.home() / 'Downloads' / f'案件管理_{today().replace("-", "")}.json'
    out.parent.mkdir(parents=True, exist_ok=True)
    out.write_text(json.dumps(data, ensure_ascii=False, indent=2), encoding='utf-8')
    print(f'書き出しました: {out}（{len(data["projects"])}件。アイコンの画像は写しに無いので入りません）')


def cmd_import(a) -> None:
    m, ib = load_mirror(), load_inbox()
    need_app(m, '読み込み（置き換え）')
    try:
        data = json.loads(Path(a.file).read_text(encoding='utf-8-sig'))
    except (OSError, json.JSONDecodeError) as e:
        raise Stop(f'JSON ファイルとして読めません: {e}')
    if isinstance(data, dict) and data.get('app') == 'anken-kanri-mirror' and data.get('data'):
        data = data['data']   # 写し（バックアップ）もそのまま読める
    lst = data if isinstance(data, list) else data.get('projects') if isinstance(data, dict) else None
    if not isinstance(lst, list):
        raise Stop('案件データが見つかりませんでした')
    data = {'projects': lst} if isinstance(data, list) else {k: data.get(k) for k in ('projects', 'invoices', 'settings') if data.get(k) is not None}
    if isinstance(data.get('settings'), dict):
        data['settings'] = {k: x for k, x in data['settings'].items() if k != 'clientIcons'}
    cur = projects_view(m, ib)
    gone = [p for p in cur if p['id'] not in {x['id'] for x in lst}]
    print(f'{len(lst)}件の案件で、今のデータ（{len(cur)}件）を置き換えます。消える {len(gone)}件はゴミ箱に入ります。'
          '請求書・入金の状態はファイルの中身で置き換わります（ファイルに無い月は「未」に戻る）')
    if not a.yes:
        print('（--yes を付けると受け箱に書きます）')
        return
    save_patches([new_patch('import', a.note or '', data=data)], m, ib)
    print('受け箱に追加しました')


# ---------- .company とそろえる ----------

FM_RE = re.compile(r'\A---\r?\n(.*?)\r?\n---\r?\n', re.S)


def read_fm(path: Path) -> tuple[str, dict]:
    text = path.read_text(encoding='utf-8')
    mt = FM_RE.match(text)
    fm = {}
    if mt:
        for line in mt.group(1).splitlines():
            mm = re.match(r'^([A-Za-z_][\w-]*):\s*(.*?)\s*(#.*)?$', line)
            if mm:
                v = mm.group(2)
                if len(v) >= 2 and v[0] == v[-1] and v[0] in '"\'':
                    v = v[1:-1]
                fm[mm.group(1)] = v
    return text, fm


def write_fm(path: Path, text: str, values: dict) -> str:
    mt = FM_RE.match(text)
    if not mt:
        raise Stop(f'{path.name} に先頭の --- がありません')
    body = mt.group(1)
    for k, v in values.items():
        line = f'{k}: "{v}"'
        pat = re.compile(rf'^{re.escape(k)}:.*$', re.M)
        body = pat.sub(lambda _m: line, body, count=1) if pat.search(body) else body + '\n' + line
    nl = '\r\n' if '\r\n' in mt.group(0) else '\n'
    return f'---{nl}{body}{nl}---{nl}' + text[mt.end():]


def job_values(fm: dict) -> dict:
    return {'due': fm.get('due', ''), 'stage': fm.get('stage', ''), 'progress': fm.get('status', '')}


def app_values(p: dict) -> dict:
    return {'due': p.get('dueDate') or '', 'stage': stage_label(p), 'progress': p.get('progress') or ''}


APP_FIELDS_OF = {'due': ('dueDate',), 'progress': ('progress',), 'stage': ('stage', 'status', 'completedAt')}


def app_field_time(p: dict, field: str) -> str:
    """アプリ 0.25.0 からの項目ごとの変えた時刻（fieldAt）。無ければ ''（案件全体の updatedAt を使う）"""
    fa = p.get('fieldAt') or {}
    if fa and max(fa.values()) < (p.get('updatedAt') or ''):  # 印を知らない古い版のアプリが変えた記録（js/util.js の stampsOf と同じ）
        return p['updatedAt']
    return max((fa.get(k) or '' for k in (*APP_FIELDS_OF.get(field, ()), '*')), default='')


def to_app_fields(field: str, value: str, p: dict) -> dict:
    if field == 'due':
        return {'dueDate': value}
    if field == 'progress':
        return {'progress': value}
    return stage_fields(value, p)


def job_files() -> list[Path]:
    """.company の案件の記録（2026-11-25 から clients/<クライアント>/<シリーズ>/<日付_内容>/進行.md。前の production/jobs/*.md も読む）"""
    new = sorted((COMPANY / 'clients').rglob('進行.md')) if (COMPANY / 'clients').exists() else []
    old = sorted(j for j in (COMPANY / 'production' / 'jobs').glob('*.md') if not j.name.startswith('_'))         if (COMPANY / 'production' / 'jobs').exists() else []
    return [j for j in new + old if '_template' not in j.parts and not j.parent.name.startswith('_')]


def job_key(job: Path) -> str:
    """state.json・知らせに使う名前＝.company からの場所（clients/<クライアント>/<シリーズ>/<日付_内容>/進行.md）"""
    try:
        return job.resolve().relative_to(COMPANY.resolve()).as_posix()
    except ValueError:
        return job.name


# ---------- 作業枠（worklogs、アプリ 0.21.0 から・0.23.0 で種類と休憩） ----------
# オーナーが「演出 始め」「休憩」「戻る」「終わり」と言ったら秘書が書く。記録はアプリの作業枠タブと上の帯に出る
# 記録 1 件 = { id, date, kind, projectId, isBreak, memo, startAt, endAt, deletedAt }（0.21.0 の label・planMin は読むだけ）

WORK_APP = (0, 23, 0)
NOTE_APP = (0, 22, 0)  # 請求書ごとの備考
TAX_APP = (0, 65, 0)  # 消費税の設定
CUT_APP = (0, 67, 0)  # クライアントごとの請求のしかた（調整費は 0.67.0 から単価の%）
SLIP_APP = (0, 37, 0)  # 請求の決め方・請求書ごとの中身（追加の請求書）
DEFAULT_WORK_KINDS = ['編集・演出', '確認・チェック', '連絡・返事', '事務・請求']


def work_kinds(m: dict, ib: dict) -> list[str]:
    k = view(m, ib)['settings'].get('workKinds')
    return k if isinstance(k, list) and k else DEFAULT_WORK_KINDS


def find_kind(kinds: list[str], q: str) -> str:
    """「演出」→「編集・演出」のように、設定の種類に当てる。当たらなければ止める（新しい種類はアプリの設定で足す）"""
    if q in kinds:
        return q
    hits = [k for k in kinds if q in k]
    if len(hits) == 1:
        return hits[0]
    raise Stop(f'作業の種類「{q}」が{"いくつも当たります" if hits else "ありません"}。種類: {"・".join(kinds)}'
               '（足す時は アプリの設定 → 作業の種類、または setting で workKinds）')


def worklogs_view(m: dict, ib: dict) -> dict:
    """写しの作業枠に、まだ取り込まれていない受け箱の worklog を重ねたもの（id → 記録）"""
    out = {r['id']: dict(r) for r in (m.get('data') or {}).get('worklogs') or []}
    for patch in sorted(pending(m, ib), key=lambda x: x.get('at', '')):
        if patch.get('op') != 'worklog':
            continue
        lid = patch.get('logId')
        r = out.setdefault(lid, {'id': lid, 'kind': None, 'isBreak': False, 'memo': '', 'projectId': None, 'endAt': None, 'deletedAt': None})
        r.update(patch.get('after') or {})
        r['_pending'] = True
    return out


def work_minutes(r: dict, now: dt.datetime | None = None) -> int:
    s = dt.datetime.fromisoformat(r['startAt'].replace('Z', '+00:00'))
    e = dt.datetime.fromisoformat(r['endAt'].replace('Z', '+00:00')) if r.get('endAt') else (now or dt.datetime.now(dt.timezone.utc))
    return max(0, round((e - s).total_seconds() / 60))


def work_hhmm(iso: str | None) -> str:
    if not iso:
        return ''
    return dt.datetime.fromisoformat(iso.replace('Z', '+00:00')).astimezone().strftime('%H:%M')


def work_at(v: str | None, date: str, after: str | None = None) -> str:
    """--at HH:MM（その日のその時刻）を ISO に。無ければ今。終わりが始めより前なら翌日"""
    if not v:
        return now_iso()
    mt = re.fullmatch(r'(\d{1,2})[:：](\d{2})', v.strip())
    if not mt:
        raise Stop(f'--at は HH:MM で書いてください: {v}')
    d = dt.datetime.combine(dt.date.fromisoformat(date), dt.time(int(mt[1]), int(mt[2]))).astimezone()
    if after and d < dt.datetime.fromisoformat(after.replace('Z', '+00:00')):
        d += dt.timedelta(days=1)
    return d.astimezone(dt.timezone.utc).isoformat(timespec='milliseconds').replace('+00:00', 'Z')


def work_alive(w: dict) -> list[dict]:
    return [r for r in w.values() if not r.get('deletedAt') and r.get('startAt')]


def work_of_day(w: dict, date: str) -> list[dict]:
    return sorted([r for r in work_alive(w) if r.get('date') == date], key=lambda r: r['startAt'])


def work_running(w: dict) -> dict | None:
    rs = [r for r in work_alive(w) if not r.get('endAt')]
    return max(rs, key=lambda r: r['startAt']) if rs else None


def work_memo(r: dict) -> str:
    if r.get('memo') is not None:
        return r.get('memo') or ''
    lb = r.get('label') or ''
    return '' if re.fullmatch(r'枠\s*\d+', lb) else lb


def work_kind_text(r: dict) -> str:
    return '休憩' if r.get('isBreak') else (r.get('kind') or '（種類なし）')


def work_line(r: dict, ps: dict) -> str:
    p = ps.get(r.get('projectId') or '')
    memo = work_memo(r)
    return (f'- {work_kind_text(r)} {work_hhmm(r["startAt"])}〜{work_hhmm(r.get("endAt")) or "（記録中）"} {work_minutes(r)}分'
            f'{" ・ " + p["client"] + "｜" + (p.get("title") or "") if p else ""}{" ・ " + memo if memo else ""}'
            f'{" ※取り込み待ち" if r.get("_pending") else ""}')


def work_before_break(w: dict, date: str) -> dict | None:
    rs = [r for r in work_of_day(w, date) if not r.get('isBreak')]
    return rs[-1] if rs else None


def work_totals(rs: list[dict], ps: dict) -> list[str]:
    """作業と休憩の合計、種類ごと・案件ごとの内訳"""
    works = [r for r in rs if not r.get('isBreak')]
    total = sum(work_minutes(r) for r in works)
    rest = sum(work_minutes(r) for r in rs if r.get('isBreak'))
    out = [f'作業 {total}分・休憩 {rest}分']

    def by(key, name):
        d: dict = {}
        for r in works:
            d[key(r)] = d.get(key(r), 0) + work_minutes(r)
        return '・'.join(f'{name(k)} {v}分' for k, v in sorted(d.items(), key=lambda x: -x[1]))

    def pname(i):
        p = ps.get(i)
        return f'{p["client"]}｜{p.get("title") or ""}' if p else '（案件なし）'
    if works:
        out.append('種類ごと: ' + by(lambda r: r.get('kind') or '', lambda k: k or '（種類なし）'))
        out.append('案件ごと: ' + by(lambda r: r.get('projectId') or '', pname))
    return out


def work_period(date: str, unit: str) -> tuple[str, str]:
    d = dt.date.fromisoformat(date)
    if unit == 'week':
        s = d - dt.timedelta(days=d.weekday())
        return s.isoformat(), (s + dt.timedelta(days=6)).isoformat()
    if unit == 'month':
        s = d.replace(day=1)
        n = (s.replace(day=28) + dt.timedelta(days=4)).replace(day=1)
        return s.isoformat(), (n - dt.timedelta(days=1)).isoformat()
    return date, date


def cmd_work(a) -> None:
    m, ib = load_mirror(), load_inbox()
    w = worklogs_view(m, ib)
    date = a.date or today()
    ps = {p['id']: p for p in projects_view(m, ib)}
    if a.action == 'list':
        unit = 'week' if a.week else 'month' if a.month else 'day'
        f, t = work_period(date, unit)
        rs = sorted([r for r in work_alive(w) if f <= (r.get('date') or '') <= t], key=lambda r: r['startAt'])
        print(f'{date if unit == "day" else f + "〜" + t} の作業枠: {len(rs)}件')
        for x in (work_totals(rs, ps) if rs else []):
            print(x)
        if unit == 'day':
            for r in rs:
                print(work_line(r, ps))
        else:
            for d in sorted({r['date'] for r in rs}):
                day = [r for r in rs if r['date'] == d]
                print(f'- {d}: 作業 {sum(work_minutes(r) for r in day if not r.get("isBreak"))}分'
                      f'・休憩 {sum(work_minutes(r) for r in day if r.get("isBreak"))}分')
        return
    if app_version(m) < WORK_APP:
        raise Stop(f'作業枠（種類・休憩）はアプリ v{".".join(map(str, WORK_APP))} 以降が取り込みます。写しは v{m.get("appVersion") or "?"} が書いたもの。'
                   '新しい版を公開して、アプリを開いて同期してから使ってください')
    cur = work_running(w)
    patches, say = [], []
    pid = None
    if a.project:
        pid = None if a.project in ('なし', '-') else find_project(list(ps.values()), a.project)['id']
    kq = a.kind_opt or a.kind
    if a.action == 'end':
        if not cur:
            raise Stop('記録中の作業がありません（list で今日の記録を見られます）')
        end = work_at(a.at, cur['date'], cur['startAt'])
        after, before = {'endAt': end}, {'endAt': None}
        if a.memo is not None:
            after['memo'], before['memo'] = a.memo, cur.get('memo')
        patches.append(new_patch('worklog', a.note or '', logId=cur['id'], before=before, after=after))
        say.append(f'{work_kind_text(cur)} を終える（{work_hhmm(cur["startAt"])}〜{work_hhmm(end)} {work_minutes({**cur, "endAt": end})}分）')
    elif a.action == 'edit':
        # いちばん新しい記録（または --id）の中身を後から入れる
        if a.id:
            r = next((x for x in work_alive(w) if x['id'].startswith(a.id)), None)
        else:
            rs = work_of_day(w, date)
            r = rs[-1] if rs else None
        if not r:
            raise Stop('直す記録がありません（list で見て --id で指定できます）')
        after, before = {}, {}
        if kq:
            after['kind'], before['kind'] = find_kind(work_kinds(m, ib), kq), r.get('kind')
            after['isBreak'], before['isBreak'] = False, bool(r.get('isBreak'))
        if a.project:
            after['projectId'], before['projectId'] = pid, r.get('projectId')
        if a.memo is not None:
            after['memo'], before['memo'] = a.memo, r.get('memo')
        if not after:
            raise Stop('--kind・--project・--memo のどれかを入れてください')
        patches.append(new_patch('worklog', a.note or '', logId=r['id'], before=before, after=after))
        say.append(f'{work_kind_text(r)} {work_hhmm(r["startAt"])} の記録を直す（{"・".join(after)}）')
    else:  # start / break / resume
        start = work_at(a.at, date)
        if a.action == 'break':
            if cur and cur.get('isBreak'):
                raise Stop('もう休憩中です')
            fields = {'isBreak': True, 'kind': None, 'projectId': None}
        elif a.action == 'resume':
            prev = work_before_break(w, date)
            fields = {'isBreak': False, 'kind': (prev or {}).get('kind'), 'projectId': (prev or {}).get('projectId')}
        else:
            # アプリのボタンと同じ：種類だけなら案件を引き継ぎ、案件だけなら種類を引き継ぐ（休憩中なら休憩の前の作業から）
            base = None
            if cur:
                base = work_before_break(w, date) if cur.get('isBreak') else cur
            kind = find_kind(work_kinds(m, ib), kq) if kq else None
            if kq and a.project:
                fields = {'kind': kind, 'projectId': pid}
            elif kq:
                fields = {'kind': kind, 'projectId': (base or {}).get('projectId')}
            elif a.project:
                fields = {'kind': (base or {}).get('kind'), 'projectId': pid}
            else:
                fields = {'kind': None, 'projectId': None}
            fields['isBreak'] = False
        if cur:
            patches.append(new_patch('worklog', '次を始めたので終える', logId=cur['id'], before={'endAt': None}, after={'endAt': start}))
            say.append(f'{work_kind_text(cur)} を終える（{work_minutes({**cur, "endAt": start})}分）')
        after = {'date': date, **fields, 'memo': a.memo or '', 'startAt': start, 'endAt': None, 'deletedAt': None}
        patches.append(new_patch('worklog', a.note or '', logId=f'w-{uuid.uuid4().hex[:12]}', after=after))
        p = ps.get(fields.get('projectId') or '')
        say.append(f'{work_kind_text(after)}{"｜" + p["client"] + " " + (p.get("title") or "") if p else ""} を始める（{work_hhmm(start)}）')
    save_and_say(patches, m, ib, ' → '.join(say))


def cmd_link(a) -> None:
    m, ib = load_mirror(), load_inbox()
    job = Path(a.job)
    if not job.is_absolute():
        job = next((c for c in (COMPANY / job, COMPANY / 'clients' / job, COMPANY / 'production' / 'jobs' / job) if c.exists()), COMPANY / job)
    p = find_project(projects_view(m, ib), a.query)
    text, fm = read_fm(job)
    dest = backup(job)
    new = write_fm(job, text, {'anken_id': p['id']})
    job.write_text(new, encoding='utf-8', newline='')
    log(f'結び付け {job_key(job)} ⇔ {p["id"]} （バックアップ {dest.name}）')
    print(f'{job_key(job)} ⇔ {row(p)}\n次に `company` を実行すると、納期・段階・進行メモがそろいます')


def run_drive_sync(quiet_missing: bool = False) -> bool:
    """Claude から同期 1 回分（drive-sync.cjs）。ログイン前なら quiet_missing で黙って飛ばす"""
    if os.environ.get('ANKEN_NO_DRIVE_SYNC'):
        return False
    try:
        r = subprocess.run(['node', str(DRIVE_SYNC), 'sync'], capture_output=True, text=True, encoding='utf-8', timeout=120,
                           creationflags=getattr(subprocess, 'CREATE_NO_WINDOW', 0))
    except (OSError, subprocess.TimeoutExpired) as e:
        print(f'⚠ Claude からの同期ができませんでした（{e}）。前の写しで続けます')
        return False
    if r.returncode == 3 and quiet_missing:
        print(f'（Claude からの同期は未設定: {r.stderr.strip().lstrip("✗ ")}）')
        return False
    out = (r.stdout + r.stderr).strip()
    if r.returncode != 0:
        print(f'⚠ Claude からの同期ができませんでした: {out}。前の写しで続けます')
        return False
    last = out.splitlines()[-1] if out else ''
    warns = [l for l in out.splitlines() if l.startswith('⚠')]
    print('\n'.join(warns + [last]))
    return True


def sync_after_write() -> None:
    """受け箱に書いた時は、アプリを待たずにその場で同期 1 回分をする（できない時は、アプリの次の同期で入る）"""
    if WROTE and run_drive_sync(quiet_missing=True):
        done = done_ids(load_mirror())
        left = [i for i in WROTE if i not in done]
        print(f'⚠ まだ取り込まれていない変更が {len(left)} 件あります（`status` で確かめてください）' if left
              else f'→ アプリのデータに入りました（{len(WROTE)} 件）。開いている画面には十数秒で出ます')


def cmd_sync(a) -> None:
    if not run_drive_sync():
        raise Stop('同期できませんでした')


def cmd_company(a) -> None:
    if not a.dry_run and not a.no_sync:
        run_drive_sync(quiet_missing=True)
    m, ib = load_mirror(), load_inbox()
    view = {p['id']: p for p in projects_view(m, ib)}
    state = json.loads(STATE.read_text(encoding='utf-8')) if STATE.exists() else {}
    patches, job_writes, report = [], {}, []
    for job in job_files():
        key = job_key(job)
        text, fm = read_fm(job)
        pid = fm.get('anken_id')
        if not pid:
            continue
        p = view.get(pid)
        if not p:
            report.append(f'⚠ {key}: アプリに案件 {pid[:8]} がありません（削除された？）')
            continue
        jv, av = job_values(fm), app_values(p)
        prev = state.get(key) or next((v for v in state.values() if v.get('id') == pid), {})  # 場所を移した記録は前の名前の値を使う
        base = prev.get('values', {})
        job_time = dt.datetime.fromtimestamp(job.stat().st_mtime, dt.timezone.utc).isoformat(timespec='milliseconds').replace('+00:00', 'Z')
        app_time = p.get('updatedAt') or ''
        to_job, to_app = {}, {}
        # 項目ごとに「その値を、それぞれの側で初めて見た時刻」を覚える（P-49、2026-11-27）。
        # 前は両方で変わった時に、アプリは案件全体の更新時刻・.company はファイルの更新時刻で比べていたので、
        # アプリで別の項目を触っただけでアプリが新しいことになり、.company の新しい progress が古い値で上書きされた
        prev_seen = prev.get('seen', {})
        seen = {}
        for f in ('due', 'stage', 'progress'):
            ps = prev_seen.get(f, {})
            sj = ps.get('job') if ps.get('job') and ps['job'][0] == jv[f] else [jv[f], job_time]
            sa = ps.get('app') if ps.get('app') and ps['app'][0] == av[f] else [av[f], app_field_time(p, f) or app_time]
            seen[f] = {'job': sj, 'app': sa}
        for f in ('due', 'stage', 'progress'):
            j, ap, b = jv[f], av[f], base.get(f)
            if j == ap:
                continue
            if not j and f != 'progress':   # .company 側が空なら、アプリの値を入れる
                to_job[f] = ap
            elif b is not None and j == b:  # .company は変わっていない → アプリの変更を反映
                to_job[f] = ap
            elif b is not None and ap == b:  # アプリは変わっていない → .company の変更を反映
                to_app[f] = j
            else:                           # 両方変わった（初めての時も）→ 後から変えた方（その値を初めて見た時刻で比べる）、同じならアプリ
                tj, ta = seen[f]['job'][1] or '', seen[f]['app'][1] or ''
                winner = 'company' if tj > ta else 'app'
                (to_app if winner == 'company' else to_job)[f] = j if winner == 'company' else ap
                report.append(f'⚠ {key}: {f} が両方で変わっていた（.company「{j}」/ アプリ「{ap}」）→ '
                              f'{"後から変えた .company" if winner == "company" else "アプリ"}の値にした')
        if to_job:
            new_vals = {{'progress': 'status'}.get(k, k): v for k, v in to_job.items()}
            job_writes[job] = write_fm(job, text, new_vals)
            report.append(f'→ .company {key}: {json.dumps(new_vals, ensure_ascii=False)}')
        if to_app:
            fields = {}
            for f, v in to_app.items():
                fields.update(to_app_fields(f, v, p))
            patch = make_update(m, ib, pid, fields, f'.company {key} から')
            if patch:
                patches.append(patch)
                report.append(f'→ アプリ「{p.get("title")}」: {json.dumps(patch["after"], ensure_ascii=False)}')
        merged = {f: (to_app.get(f) or to_job.get(f) or jv[f] or av[f]) for f in ('due', 'stage', 'progress')}
        for k in [k for k, v in state.items() if v.get('id') == pid and k != key]:
            del state[k]   # 移す前の名前は消す
        for f in ('due', 'stage', 'progress'):   # そろえた後は両方とも merged。時刻は勝った側の物を残す
            src = 'app' if f in to_job else 'job'
            t = seen[f][src][1]
            seen[f] = {'job': [merged[f], t], 'app': [merged[f], t]}
        state[key] = {'id': pid, 'values': merged, 'seen': seen}
    # 提出フォルダの動画（アプリ 0.19.0 から。古い版の写しなら書かずに知らせる）
    try:
        d_patches, d_report = delivery_patches(m, {**ib, 'patches': (ib.get('patches') or []) + patches})
    except Exception as e:  # 提出フォルダが読めなくても、ほかのそろえは続ける
        d_patches, d_report = [], [f'⚠ 提出フォルダを見られなかった: {e}']
    if d_patches and app_version(m) < DELIVERY_APP:
        d_report.append(f'（提出した動画 {len(d_patches)} 件分は、アプリ v{".".join(map(str, DELIVERY_APP))} を開いて同期してから入れる）')
        d_patches = []
    patches += d_patches
    report += d_report
    # プロジェクトファイル（アプリ 0.31.0 から一覧に「開く」が出る）
    pf_found = {}
    try:
        pf_patches, pf_report, pf_found = projectfile_patches(m, {**ib, 'patches': (ib.get('patches') or []) + patches})
    except Exception as e:
        pf_patches, pf_report = [], [f'⚠ プロジェクトファイルを探せなかった: {e}']
    if pf_patches and app_version(m) < PFILE_APP:
        pf_patches = []
    patches += pf_patches
    report += pf_report
    # 自動編集済み（アプリ 0.53.0 から進行メモの頭に出る）
    try:
        ae_patches, ae_report = autoedit_patches(m, {**ib, 'patches': (ib.get('patches') or []) + patches})
    except Exception as e:
        ae_patches, ae_report = [], [f'⚠ 自動編集の作業フォルダを見られなかった: {e}']
    if ae_patches and app_version(m) < AUTOEDIT_APP:
        ae_patches, ae_report = [], []
    patches += ae_patches
    report += ae_report
    if a.dry_run:
        print('\n'.join(report) or 'そろえる所はありません')
        print('\n（--dry-run なので書いていません）')
        return
    if patches or job_writes:
        dest = backup(MIRROR, INBOX, STATE, *job_writes.keys())
        for job, new in job_writes.items():
            job.write_text(new, encoding='utf-8', newline='')
            log(f'.company に反映 {job_key(job)} （バックアップ {dest.name}）')
        if patches:
            save_patches(patches, m, ib)
            if pf_patches:
                save_pfile_state(pf_found)
    summary = render_summary(m, load_inbox())  # 今書いたパッチも重ねて出す
    try:  # 日次の突き合わせ（P-34・P-46）。作れなくても、そろえは止めない
        daily = daily_check_lines()
    except Exception as e:
        daily = ['## 日次の突き合わせ（P-34・P-46）', '', f'- ⚠ 作れなかった: {e}', '']
    summary = insert_daily(summary, daily)
    WORK.mkdir(parents=True, exist_ok=True)
    STATE.write_text(json.dumps(state, ensure_ascii=False, indent=1), encoding='utf-8')
    out = COMPANY / 'secretary' / 'anken-app.md'
    out.write_text(summary, encoding='utf-8')
    print('\n'.join(report) or 'そろえる所はありません')
    print('\n'.join(daily))
    print(f'{out} を作り直しました（{mirror_age_note(m)}）')


def render_summary(m: dict, ib: dict) -> str:
    ps = projects_view(m, ib)
    t = today()
    cur = t[:7]
    nxt = (dt.date.fromisoformat(cur + '-01') + dt.timedelta(days=32)).strftime('%Y-%m')
    prv = (dt.date.fromisoformat(cur + '-01') - dt.timedelta(days=1)).strftime('%Y-%m')
    active = sorted([p for p in ps if p.get('status') != 'done'], key=lambda p: p.get('dueDate') or '')
    lines = ['---', f'generated: "{dt.datetime.now().isoformat(timespec="minutes")}"',
             'source: "案件管理アプリの写し（tools/claude-link/anken.py company が作る。手で書かない）"', '---', '',
             '# 案件管理アプリから（納期・請求・入金）', '',
             f'- {mirror_age_note(m)}。単価・請求・入金はアプリが正。ここは毎回作り直す', '']
    w = worklogs_view(m, ib)
    psd = {p['id']: p for p in ps}
    yday = (dt.date.fromisoformat(t) - dt.timedelta(days=1)).isoformat()
    if any(work_of_day(w, d) for d in (yday, t)):
        lines += ['## 作業枠（アプリの作業枠タブ。日次の「枠の実績」はここから写す）', '']
        for d, name in ((yday, '昨日'), (t, '今日')):
            day = work_of_day(w, d)
            if day:
                tot = work_totals(day, psd)
                lines.append(f'- **{name} {d}**: {tot[0]}')
                lines += ['  - ' + x for x in tot[1:]]
                lines += ['  ' + work_line(r, psd) for r in day]
        lines.append('')
    lines += ['## 進行中（納期順）', '']
    if not active:
        lines.append('- なし')
    for p in active:
        left = (dt.date.fromisoformat(p['dueDate']) - dt.date.fromisoformat(t)).days if p.get('dueDate') else None
        when = '' if left is None else (f'{-left}日超過' if left < 0 else '今日' if left == 0 else f'あと{left}日')
        prog = f' ・ {p["progress"]}' if p.get('progress') else ''
        ed = f' ・ 担当 {p["editor"]}' if p.get('editor') else ''
        pend = ' ※アプリ取り込み待ち' if p.get('_pending') else ''
        lines.append(f'- **{p["dueDate"]}（{when}）** [{p.get("client")}] {p.get("title") or "（案件名なし）"} — '
                     f'{stage_label(p)}{prog}{ed} ・ {yen(amount(p))} ・ 請求 {p.get("billingMonth")} ・ id `{p["id"][:8]}`{pend}')
    inv = {r['key']: r for r in m['data'].get('invoices', [])}
    lines += ['', '## 請求・入金（請求月ごと・クライアント別、請求書の額）', '']
    for month in (prv, cur, nxt):
        rows = {}
        for p in ps:
            if p.get('billingMonth') == month:
                rows.setdefault(p.get('client'), []).append(p)
        lines.append(f'### {month}')
        if not rows:
            lines += ['- 案件なし', '']
            continue
        total = 0
        for client, cps in sorted(rows.items()):
            undone = sum(1 for p in cps if p.get('status') != 'done')
            bs = bl.bills_of(ps, inv.values(), month, client)
            sums = [bl.bill_amount_of(b, sum(amount(p) for p in b['projects']), m['data'].get('settings') or {}) for b in bs]
            s = sum(sums)
            total += s
            says = [('入金済み ' + b['paidAt']) if b['paidAt'] else ('請求書送付 ' + b['invoicedAt']) if b['invoicedAt'] else '請求前' for b in bs]
            st = says[0] if len(bs) == 1 else ' ／ '.join(f'{x} {yen(n)}（{len(b["projects"])}件）' for x, b, n in zip(says, bs, sums))
            lines.append(f'- {client}: {yen(s)}（{len(cps)}件{f"・うち進行中 {undone}" if undone else ""}）— {st}')
        lines += [f'- 合計 {yen(total)}', '']
    prices = (m['data'].get('settings') or {}).get('clientPrices', {})
    if prices:
        lines += ['## クライアントの単価（アプリの単価タブ）', '']
        for c, cp in prices.items():
            parts = [f'{k} {yen(cp[k])}' for k in ('short', 'long', 'longMin') if cp.get(k) is not None]
            lines.append(f'- {c}: {" / ".join(parts) or "未設定"}{(" ・ 担当 " + cp["editor"]) if cp.get("editor") else ""}')
        lines.append('')
    res = m.get('claude', {}).get('results', [])[:8]
    warn = [r for r in res if r.get('result') in ('conflict', 'partial', 'error', 'skipped')]
    if warn:
        lines += ['## Claude の変更で取り込まれなかった物（確認する）', '']
        lines += [f'- {r.get("at", "")[:16]} {r.get("title", "")} {RESULT_LABEL.get(r.get("result"))}: {r.get("detail", "")}' for r in warn]
        lines.append('')
    return '\n'.join(lines)


# ---------- 日次の突き合わせ（P-34・P-46、2026-11-27） ----------
# 日次を前の日から写して作ると、曜日の誤りが何日も写り、未完了のタスクが黙って消えた（11/19〜11/22）。
# 暦・前の日次との差・昨日の実績の書き忘れ・台帳の重なりを機械で出し、秘書は「やる／AI に回す／やめる」を付けるだけにする。

WEEKDAY_JP = '月火水木金土日'
CARRY_SAME = 0.45   # 前の日のタスクと今日の行がこれ以上似ていれば「持ち越した」とみなす
CARRY_NEAR = 0.3    # 消えた物のうち、これ以上似た行があれば「近い行」として添える
LEDGER_SAME = 0.22  # 台帳の中身がこれ以上似ていれば「重なっていそう」
TASK_RE = re.compile(r'^\s*- \[( |x|X)\] (.*)$')
DAILY_RE = re.compile(r'^\d{4}-\d{2}-\d{2}\.md$')


def todos_dir() -> Path:
    return COMPANY / 'secretary' / 'todos'


def jp_day(d: dt.date) -> str:
    return f'{d.isoformat()}（{WEEKDAY_JP[d.weekday()]}）'


def iso_week(d: dt.date) -> str:
    y, w, _ = d.isocalendar()
    return f'{y}-W{w:02d}'


def bill_day(d: dt.date) -> dt.date:
    """今日以後で一番近い「月末の 3 日前」"""
    first_next = (d.replace(day=1) + dt.timedelta(days=32)).replace(day=1)
    bill = first_next - dt.timedelta(days=4)
    if bill < d:
        bill = (first_next + dt.timedelta(days=32)).replace(day=1) - dt.timedelta(days=4)
    return bill


def calendar_lines(d: dt.date) -> list[str]:
    """今日・週の番号・次の暦の日付（次の月曜＝週次レビュー・月末 3 日前＝請求・次の 1 日＝月の見通し）"""
    nmon = d + dt.timedelta(days=(7 - d.weekday()) % 7 or 7)
    first_next = (d.replace(day=1) + dt.timedelta(days=32)).replace(day=1)
    bill = bill_day(d)

    def left(x):
        n = (x - d).days
        return '今日' if n == 0 else f'あと{n}日'
    w = iso_week(d)
    return [f'- 今日: **{jp_day(d)}** ・ 週の番号 **{w}**（ISO 週。週次 `reviews/{w}.md` と組織の見直し `org/reviews/{w}.md` で同じ番号）',
            f'- 次の月曜（週次レビュー・組織と使用量の見直し）: {jp_day(nmon)}（{left(nmon)}・{iso_week(nmon)}）',
            f'- 月末 3 日前（請求）: {jp_day(bill)}（{left(bill)}）',
            f'- 次の 1 日（月の見通し）: {jp_day(first_next)}（{left(first_next)}）']


def _norm(s: str, drop_paren: bool = False) -> str:
    if drop_paren:
        prev = None
        while prev != s:
            prev, s = s, re.sub(r'（[^（）]*）|\([^()]*\)', '', s)
    return re.sub(r'[\s`*_|:：・、。,.\-—→「」『』【】()（）\[\]＋+／/]', '', s).lower()


def _bigrams(s: str) -> set:
    return {s[i:i + 2] for i in range(len(s) - 1)} or ({s} if s else set())


def text_sim(a: str, b: str) -> float:
    """文字の 2 つ組の重なり（かっこの中を入れた形・抜いた形の高い方）。短い方がほぼ入っていれば高め"""
    best = 0.0
    for drop in (False, True):
        A, B = _bigrams(_norm(a, drop)), _bigrams(_norm(b, drop))
        if not A or not B:
            continue
        inter = len(A & B)
        best = max(best, 2 * inter / (len(A) + len(B)))
        if min(len(A), len(B)) >= 6:
            best = max(best, 0.9 * inter / min(len(A), len(B)))
    return best


def task_body(t: str) -> str:
    return t.split('|')[0].strip()


def task_first(t: str) -> str | None:
    m = re.search(r'初出[:：]\s*(\d{4}-\d{2}-\d{2})', t)
    return m.group(1) if m else None


def read_tasks(path: Path) -> list[tuple[bool, str]]:
    out = []
    for line in path.read_text(encoding='utf-8').splitlines():
        m = TASK_RE.match(line)
        if m:
            out.append((m.group(1) != ' ', m.group(2)))
    return out


def dailies() -> list[tuple[dt.date, Path]]:
    d = todos_dir()
    if not d.exists():
        return []
    out = []
    for p in d.iterdir():
        if DAILY_RE.match(p.name):
            try:
                out.append((dt.date.fromisoformat(p.stem), p))
            except ValueError:
                pass
    return sorted(out)


def first_seen(body: str, before: dt.date, files: list[tuple[dt.date, Path]]) -> dt.date | None:
    """初出の書いていないタスクは、前の日次をさかのぼって似た行が最初に出た日を探す（続いている間だけ）"""
    first = None
    for d, p in reversed([x for x in files if x[0] < before]):
        if any(text_sim(body, task_body(t)) >= CARRY_SAME for _, t in read_tasks(p)):
            first = d
        else:
            break
    return first


def section_text(path: Path, title: str) -> str | None:
    """「## <title>」の節の中身（無ければ None）"""
    lines, on, found = [], False, False
    for line in path.read_text(encoding='utf-8').splitlines():
        if line.startswith('## '):
            if on:
                break
            on = line[3:].strip().startswith(title)
            found = found or on
            continue
        if on:
            lines.append(line)
    return '\n'.join(lines) if found else None


def section_empty(text: str) -> bool:
    for line in text.splitlines():
        s = line.strip()
        if not s or s in ('-', '- [ ]') or s.startswith('<!--'):
            continue
        if re.fullmatch(r'（[^）]*）|\([^)]*\)', s):   # テンプレの「（翌朝に…）」
            continue
        return False
    return True


def carry_check(d: dt.date) -> list[str]:
    files = dailies()
    prev = [x for x in files if x[0] < d]
    if not prev:
        return ['- 前の日次が見つからない（`secretary/todos/`）']
    pd, pp = prev[-1]
    cur_path = todos_dir() / f'{d.isoformat()}.md'
    has_cur = cur_path.exists()
    cur = read_tasks(cur_path) if has_cur else []
    lines = []
    if has_cur:  # 今日の日次の見出しの日付・曜日（前の日から写した時の誤りの元）
        m = re.search(r'^# (\d{4}-\d{2}-\d{2})\s*[（(](.)[）)]', cur_path.read_text(encoding='utf-8'), re.M)
        if m and (m.group(1) != d.isoformat() or m.group(2) != WEEKDAY_JP[d.weekday()]):
            lines.append(f'- ⚠ 今日の日次の見出しが「{m.group(1)}（{m.group(2)}）」→ 正しくは **{jp_day(d)}**')
    unfinished = [t for done, t in read_tasks(pp) if not done]
    gone = []
    for t in unfinished:
        body = task_body(t)
        best, near = 0.0, ''
        for _, c in cur:
            s = text_sim(body, task_body(c))
            if s > best:
                best, near = s, task_body(c)
        if has_cur and best >= CARRY_SAME:
            continue
        f = task_first(t)
        try:
            f = dt.date.fromisoformat(f) if f else None
        except ValueError:
            f = None
        f = f or first_seen(body, pd, files) or pd
        gone.append((t, (d - f).days, f, near if best >= CARRY_NEAR else ''))
    if not has_cur:
        lines.append(f'- 今日の日次はまだ無い → 前の日次（{jp_day(pd)}）の未完了 **{len(gone)} 件**（持ち越しの元。初出を残して写し、3 日越えには「やる／AI に回す／やめる」）')
    elif gone:
        lines.append(f'- ⚠ 前の日次（{jp_day(pd)}）にあって今日の日次に無い未完了 **{len(gone)} 件**（黙って消えた持ち越し。終わったなら [x] に、でなければ「やる／AI に回す／やめる」）')
    else:
        lines.append(f'- 前の日次（{jp_day(pd)}）の未完了 {len(unfinished)} 件は、どれも今日の日次にある')
    for t, days, f, near in sorted(gone, key=lambda x: -x[1]):
        mark = '⚠ 3 日越え ' if days > 3 else ''
        who = re.search(r'担当[:：]\s*([^|]+)', t)
        lines.append(f'  - {mark}{task_body(t)}（初出 {f.month}/{f.day}・持ち越し {days} 日{"・" + who.group(1).strip() if who else ""}）'
                     + (f' ← 近い行「{near[:40]}」' if near else ''))
    sec = section_text(pp, '枠の実績')
    if sec is not None and section_empty(sec):
        rec = next((t for done, t in cur if done and '枠の実績' in t), '')
        lines.append(f'- ⚠ 実績の書き忘れ: {jp_day(pd)} の「枠の実績」が空'
                     + (f'（今日の日次に「{task_body(rec)}」とある → 昨日の欄に写す）' if rec else '（オーナーに 1 問だけ聞いて書く）'))
    return lines


def ledger_rows() -> list[tuple[str, str, str]]:
    """台帳の「開いている物」のうち、見送り・済み・やめた以外の (番号, 中身, 状態)"""
    p = COMPANY / 'ceo' / 'proposals' / '台帳.md'
    if not p.exists():
        return []
    text = p.read_text(encoding='utf-8')
    text = text.split('## 開いている物', 1)[-1].split('## 閉じた物', 1)[0]
    rows = []
    for line in text.splitlines():
        if not line.startswith('| P-'):
            continue
        c = [x.strip() for x in line.strip().strip('|').split('|')]
        if len(c) < 5 or re.match(r'(見送り|済み|やめた)', c[4]):
            continue
        rows.append((c[0], c[3], c[4]))
    return rows


def ledger_overlaps(rows) -> list[tuple[float, str, str]]:
    """中身の文字の重なりが大きい組、または中身に相手の番号が出てくる組"""
    out = []
    for i, (a, x, _) in enumerate(rows):
        for b, y, _ in rows[i + 1:]:
            A, B = _bigrams(_norm(x, True)), _bigrams(_norm(y, True))
            s = 2 * len(A & B) / (len(A) + len(B)) if A and B else 0.0
            if s >= LEDGER_SAME or re.search(rf'{re.escape(b)}(?!\d)', x) or re.search(rf'{re.escape(a)}(?!\d)', y):
                out.append((s, a, b))
    return sorted(out, reverse=True)


def daily_check_lines(d: dt.date | None = None) -> list[str]:
    d = d or dt.date.fromisoformat(today())
    lines = ['## 日次の突き合わせ（P-34・P-46。日次を作る・書き直す前に読む）', '', '### 暦', '']
    lines += calendar_lines(d)
    lines += ['', '### 持ち越し・実績', '']
    try:
        lines += carry_check(d)
    except Exception as e:
        lines.append(f'- ⚠ 日次を読めなかった: {e}')
    lines += ['', '### 台帳で重なっていそうな提案（文字の重なり。同じ物なら 1 つにまとめる）', '']
    try:
        rows = {r[0]: r for r in ledger_rows()}
        ov = ledger_overlaps(list(rows.values()))[:6]
        lines += [f'- {a} と {b}（{f"文字の重なり {s:.2f}" if s >= LEDGER_SAME else "中身に相手の番号"}）: 「{rows[a][1][:30]}…」／「{rows[b][1][:30]}…」'
                  for s, a, b in ov] or ['- なし']
    except Exception as e:
        lines.append(f'- ⚠ 台帳を読めなかった: {e}')
    lines.append('')
    return lines


def insert_daily(summary: str, daily: list[str]) -> str:
    """anken-app.md の前置き（frontmatter・見出し・写しの新しさ）の後、最初の「## 」の前に入れる"""
    block = '\n'.join(daily)
    i = summary.find('\n## ')
    if i < 0:
        return (summary.rstrip('\n') + '\n\n' if summary.strip() else '') + block
    return summary[:i + 1] + block + '\n' + summary[i + 1:]


def cmd_daily(a) -> None:
    d = dt.date.fromisoformat(a.date) if a.date else None
    print('\n'.join(daily_check_lines(d)))


def main() -> int:
    ap = argparse.ArgumentParser(description='案件管理アプリ ⇔ Claude の連携')
    sub = ap.add_subparsers(dest='cmd', required=True)
    sub.add_parser('status', help='写しの新しさ・取り込み待ち・最近の結果')
    s = sub.add_parser('list', help='案件タブ（--done で完了済みタブ）')
    s.add_argument('--all', action='store_true'); s.add_argument('--done', action='store_true'); s.add_argument('--json', action='store_true')
    s = sub.add_parser('show', help='1 件の中身'); s.add_argument('query')
    s = sub.add_parser('add', help='案件を足す（入力画面の「追加」）')
    s.add_argument('--client', required=True); s.add_argument('--title', required=True)
    s.add_argument('--kind', required=True); s.add_argument('--due', required=True)
    s.add_argument('--price', type=float); s.add_argument('--count', type=int, default=1)
    s.add_argument('--per-minute', action='store_true'); s.add_argument('--minutes', type=float)
    s.add_argument('--start'); s.add_argument('--billing'); s.add_argument('--memo'); s.add_argument('--progress'); s.add_argument('--request', help='依頼メッセージ（クライアントから来た依頼の文）')
    s.add_argument('--stage'); s.add_argument('--editor'); s.add_argument('--note')
    s.add_argument('--fee', help='委託単価（円。1分あたりの案件は1分あたり）。「なし」で消す')
    s.add_argument('--outsource', action='append', help='一部の業務の外注「業務:外注先:金額」（何回でも）')
    s.add_argument('--extra', action='append', help='追加料金「名前:単価[:回数]」（何回でも）')
    s = sub.add_parser('set', help='案件を変える（入力画面の「更新」・段階のボタン）'); s.add_argument('query')
    for o in ('due', 'start', 'billing', 'title', 'memo', 'progress', 'request', 'editor', 'stage', 'note', 'client', 'kind', 'price', 'minutes'):
        s.add_argument(f'--{o}')
    s.add_argument('--count', type=int)
    s.add_argument('--per-minute', action='store_true', help='単価を 1分あたりに（ロングだけ。--minutes も）')
    s.add_argument('--per-video', action='store_true', help='単価を 1本あたりに')
    s.add_argument('--fee', help='委託単価（円。1分あたりの案件は1分あたり）。「なし」で消す')
    s.add_argument('--outsource', action='append', help='一部の業務の外注「業務:外注先:金額」（何回でも、0・なしで消す）')
    s.add_argument('--extra', action='append', help='追加料金「名前:単価[:回数]」（同じ名前は差し替え、単価 なし で消す）')
    s.add_argument('--extras-clear', action='store_true', help='追加料金を全部外す（--extra と一緒なら入れ直し）')
    s.add_argument('--invoiced', help='案件別の請求書を発行した日（今日・日付・なし）')
    for name, hl in (('done', '完了にする（「完了」ボタン）'), ('undone', '進行中に戻す（完了済みタブの「戻す」）'),
                     ('delete', 'ゴミ箱に移す（入力画面の「削除」）'), ('restore', 'ゴミ箱から戻す')):
        s = sub.add_parser(name, help=hl); s.add_argument('query'); s.add_argument('--note')
    sub.add_parser('trash', help='ゴミ箱の中身')
    s = sub.add_parser('billing', help='請求タブ（--tsv で「表をコピー」と同じ）'); s.add_argument('month', nargs='?'); s.add_argument('--tsv', action='store_true')
    s = sub.add_parser('bill', help='請求書の発行・振込の確認の済／未（請求タブのボタン）')
    s.add_argument('month'); s.add_argument('client'); s.add_argument('--invoiced'); s.add_argument('--paid'); s.add_argument('--note')
    add_slip_args(s)
    s = sub.add_parser('director', help='ディレクタータブ（--tsv で「表をコピー」と同じ）'); s.add_argument('month', nargs='?'); s.add_argument('--tsv', action='store_true')
    s = sub.add_parser('calendar', help='カレンダータブ（その月の納期）'); s.add_argument('month', nargs='?'); s.add_argument('--done', action='store_true')
    s = sub.add_parser('clients', help='クライアントタブ'); s.add_argument('--period', help='all・YYYY-MM・YYYY-MM..YYYY-MM'); s.add_argument('--client')
    s = sub.add_parser('price', help='単価タブ（クライアントの単価・担当・委託単価・色・並び・リンク）'); s.add_argument('client', nargs='?')
    for o in PRICE_KEYS:
        s.add_argument(f'--{o.replace("_", "-")}', dest=o)
    s.add_argument('--color', help='#rrggbb（例 #1a2b3c）か色相 0〜359、「なし」で元の色'); s.add_argument('--move', help='up・down・top・bottom・何番目')
    s.add_argument('--youtube'); s.add_argument('--x'); s.add_argument('--twitch')
    s.add_argument('--icon', choices=['youtube', 'x', 'twitch'], help='アイコンに使う所'); s.add_argument('--add', action='store_true', help='クライアントを一覧に足すだけ')
    s.add_argument('--billing-by', choices=list(bl.BILLING_BY), help='請求の「何月分」の決め方：due 納期・draft 初稿を出した・done 完了した・start 着手した 月')
    s.add_argument('--title-month', choices=['on', 'off'], help='案件名に「○月」があればその月にする')
    s.add_argument('--clear', action='store_true', help='このクライアントの単価の設定を消す（案件は残る）'); s.add_argument('--note')
    s = sub.add_parser('extra-item', help='単価タブの追加料金の項目')
    s.add_argument('action', choices=['list', 'add', 'set', 'remove']); s.add_argument('name', nargs='?'); s.add_argument('price', nargs='?')
    s.add_argument('--rename'); s.add_argument('--note')
    s = sub.add_parser('editor', help='委託先の編集者（ディレクタータブ）')
    s.add_argument('action', choices=['list', 'add', 'remove']); s.add_argument('name', nargs='?'); s.add_argument('--note')
    s = sub.add_parser('setting', help='請求書の設定（自分の名前・住所・振込先・備考・宛名）とファイル名の決まり')
    for o in SETTING_OPTS:
        s.add_argument(f'--{o.replace("_", "-")}', dest=o)
    s.add_argument('--tax', action='append', help='消費税：クライアント=none（なし）|add（10%%を足す）|in（込み（内税））。クライアントを書かなければ、決めていない所の共通')
    s.add_argument('--due', action='append', help='お支払期限の決め方：クライアント=翌月末|翌々月10日|3か月後末')
    s.add_argument('--rule-reset', action='store_true'); s.add_argument('--addressee', action='append', help='クライアント=宛名')
    s.add_argument('--group', action='append', help='クライアント=on|off（同じ単価の動画を 1 行にまとめる）')
    s.add_argument('--withhold', action='append', help='クライアント=on|off（源泉徴収税額を引く）')
    s.add_argument('--adjust', action='append', help='インボイス調整費：クライアント=3%%（単価の%%。消費税を足す前に引く）|1000（円）|なし')
    s.add_argument('--honorific', action='append', help='クライアント=様|御中'); s.add_argument('--why', dest='note_text', help='受け箱に残す理由')
    s = sub.add_parser('invoice', help='請求書の PDF・CSV を作り「発行済」にする（発行済みなら控えを出す）')
    s.add_argument('month', nargs='?'); s.add_argument('client', nargs='?'); s.add_argument('--project')
    add_slip_args(s)
    s.add_argument('--issue'); s.add_argument('--due'); s.add_argument('--out')
    s.add_argument('--pdf', action='store_true'); s.add_argument('--csv', action='store_true'); s.add_argument('--html', action='store_true')
    s.add_argument('--remake', action='store_true', help='控えがあっても今の内容で作り直す'); s.add_argument('--no-mark', action='store_true', help='発行済みにしない（下書き）')
    s.add_argument('--remark', help='この請求書の備考（請求書ごと。空の "" で消す。改行は \\n）')
    s.add_argument('--note')
    s = sub.add_parser('export', help='書き出し（アプリの「書き出し」と同じ形の JSON）'); s.add_argument('--out')
    s = sub.add_parser('import', help='読み込み（置き換え。消える案件はゴミ箱へ）'); s.add_argument('file'); s.add_argument('--yes', action='store_true'); s.add_argument('--note')
    s = sub.add_parser('company', help='Claude から同期してから、.company の jobs とそろえ、anken-app.md を作り直す'); s.add_argument('--dry-run', action='store_true'); s.add_argument('--no-sync', action='store_true', help='Claude からの同期をしない')
    s = sub.add_parser('daily', help='日次の突き合わせだけを出す（暦・黙って消えた持ち越し・実績の書き忘れ・台帳の重なり。P-34・P-46）'); s.add_argument('--date', help='YYYY-MM-DD（無ければ今日）')
    sub.add_parser('sync', help='Claude から同期 1 回分（アプリを開かずに受け箱を取り込み、写しを新しくする。drive-sync.cjs）')
    s = sub.add_parser('deliveries', help='提出フォルダの動画を案件に入れる（--all で古い完了済みも）')
    s.add_argument('--dry-run', action='store_true'); s.add_argument('--all', action='store_true')
    s = sub.add_parser('publish', help='YouTube・X に公開された動画を案件に入れる（pub_watch.py が使う）')
    s.add_argument('--file', required=True, help='{案件id: {published, publishCheck}} の JSON'); s.add_argument('--dry-run', action='store_true')
    s = sub.add_parser('videos', help='クライアントごとの動画の一覧を入れる（案件の詳細の「動画から選ぶ」。pub_watch.py が使う）')
    s.add_argument('--file', required=True, help='{クライアント: [{id, url, title, at, sec?, thumb?}]} の JSON'); s.add_argument('--dry-run', action='store_true')
    s = sub.add_parser('projectfiles', help='PC の .prproj を案件のプロジェクトファイルに入れる（一覧に「開く」が出る）')
    s.add_argument('--dry-run', action='store_true')
    s = sub.add_parser('autoedit', help='自動編集の動画ができた案件に「自動編集済み」の日を入れる（進行メモの頭に出る）')
    s.add_argument('--dry-run', action='store_true')
    s = sub.add_parser('link', help='jobs のファイルに案件を結び付ける'); s.add_argument('job'); s.add_argument('query')
    s = sub.add_parser('work', help='作業枠（start [種類] で始める・break で休憩・resume で戻る・end で終える・edit で中身を後から・list で合計）')
    s.add_argument('action', choices=['start', 'break', 'resume', 'end', 'edit', 'list'])
    s.add_argument('kind', nargs='?', help='作業の種類（「演出」のように一部でもよい）')
    s.add_argument('--kind', dest='kind_opt', help='edit で入れる種類'); s.add_argument('--project', help='結び付ける案件（「なし」で外す）')
    s.add_argument('--memo', help='一言メモ'); s.add_argument('--id', help='edit で直す記録の id の先頭（無ければその日のいちばん新しい記録）')
    s.add_argument('--week', action='store_true', help='list を週で'); s.add_argument('--month', action='store_true', help='list を月で')
    s.add_argument('--at', help='時刻 HH:MM（無ければ今）'); s.add_argument('--date', help='YYYY-MM-DD（無ければ今日）'); s.add_argument('--note')
    a = ap.parse_args()
    for k in ('price', 'minutes'):
        v = getattr(a, k, None)
        if isinstance(v, float) and v.is_integer():
            setattr(a, k, int(v))
    try:
        {'status': cmd_status, 'list': cmd_list, 'show': cmd_show, 'add': cmd_add, 'set': cmd_set,
         'done': cmd_done, 'undone': cmd_done, 'delete': cmd_delete, 'restore': cmd_restore, 'trash': cmd_trash,
         'billing': cmd_billing, 'bill': cmd_bill, 'director': cmd_director, 'calendar': cmd_calendar, 'clients': cmd_clients,
         'price': cmd_price, 'extra-item': cmd_extra_item, 'editor': cmd_editor, 'setting': cmd_setting, 'invoice': cmd_invoice,
         'export': cmd_export, 'import': cmd_import,
         'company': cmd_company, 'daily': cmd_daily, 'sync': cmd_sync, 'deliveries': cmd_deliveries, 'projectfiles': cmd_projectfiles, 'autoedit': cmd_autoedit, 'publish': cmd_publish, 'videos': cmd_videos, 'link': cmd_link, 'work': cmd_work}[a.cmd](a)
        sync_after_write()
    except Stop as e:
        print(f'止めました: {e}', file=sys.stderr)
        return 1
    return 0


if __name__ == '__main__':
    sys.exit(main())
