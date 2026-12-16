"""日次の突き合わせのテスト（P-34・P-46、2026-11-27）
  python test_daily.py
暦（曜日・ISO 週・次の月曜・月末 3 日前・次の 1 日）、前の日次から黙って消えた未完了、昨日の枠の実績の書き忘れ、
台帳の重なり、company の anken-app.md に入る場所を確かめる。本物の .company は触らない（一時フォルダで回す）。
"""
import datetime as dt
import io
import json
import os
import sys
import tempfile
from pathlib import Path
from types import SimpleNamespace

tmp = Path(tempfile.mkdtemp(prefix='daily-'))
os.environ['ANKEN_COMPANY'] = str(tmp / 'company')
os.environ['ANKEN_LINK_DIR'] = str(tmp / 'link')
os.environ['ANKEN_NO_DRIVE_SYNC'] = '1'
sys.path.insert(0, str(Path(__file__).resolve().parent))
import anken  # noqa: E402

sys.stdout.reconfigure(encoding='utf-8')
OK = []
D = dt.date.fromisoformat


def check(name, cond, info=''):
    OK.append(bool(cond))
    print(('OK  ' if cond else 'NG  ') + name + ('' if cond else f'  {info}'))


TODOS = tmp / 'company' / 'secretary' / 'todos'
TODOS.mkdir(parents=True)
LEDGER = tmp / 'company' / 'ceo' / 'proposals' / '台帳.md'
LEDGER.parent.mkdir(parents=True)


def daily(date, head, tasks, actual='- '):
    (TODOS / f'{date}.md').write_text(
        f'---\ndate: "{date}"\n---\n\n# {head}\n\n## オーナーがやること\n' + '\n'.join(tasks)
        + f'\n\n## 枠の実績\n{actual}\n\n## メモ・振り返り\n', encoding='utf-8')


# ---- 1. 暦 ----
cal = '\n'.join(anken.calendar_lines(D('2026-11-27')))
check('11/27 は金・W48', '2026-11-27（金）' in cal and '2026-W48' in cal, cal)
check('次の月曜は 11/30（W49）', '2026-11-30（月）（あと3日・2026-W49）' in cal, cal)
check('11 月の月末 3 日前は 11/27（今日）', '月末 3 日前（請求）: 2026-11-27（金）（今日）' in cal, cal)
check('次の 1 日は 12/1（火）', '2026-12-01（火）（あと4日）' in cal, cal)
check('月曜の「次の月曜」は 7 日後', '2026-12-07（月）（あと7日' in '\n'.join(anken.calendar_lines(D('2026-11-30'))))
check('月末 3 日前を過ぎたら翌月の分（12/29 → 1/28）', anken.bill_day(D('2026-12-29')) == D('2027-01-28'))
check('2 月（28 日）は 2/25', anken.bill_day(D('2027-02-01')) == D('2027-02-25'))
check('年をまたぐ ISO 週（2027-01-01 は 2026-W53）', anken.iso_week(D('2027-01-01')) == '2026-W53')

# ---- 2. 黙って消えた持ち越し ----
daily('2026-11-20', '2026-11-20 (金)', ['- [ ] 古い手順書を見直す | 担当: AI（開発部）'])
daily('2026-11-21', '2026-11-21 (土)', ['- [ ] 古い手順書を見直す | 担当: AI（開発部）'])
daily('2026-11-26', '2026-11-26 (木)', [
    '- [ ] うにさんに返事（受けた一言・テロップの種類）| 担当: オーナー | 初出: 2026-11-25',
    '- [ ] 請求の下書きを見る（サンプル客B ¥10,000・サンプル客A ¥20,000）| 担当: オーナー | 初出: 2026-11-26',
    '- [ ] 週次レビュー 2026-W47 を見る | 担当: オーナー | 初出: 2026-11-20',
    '- [ ] 古い手順書を見直す | 担当: AI（開発部）',
    '- [ ] 新しい依頼の素材を落とす | 担当: オーナー | 初出: 2026-11-25',
    '- [x] 終わった物 | 完了: 2026-11-26',
])  # 枠の実績は空
daily('2026-11-27', '2026-11-26 (木)', [   # 見出しを前の日から写したまま（曜日・日付の誤り）
    '- [ ] うにさんに返事（受けた一言・テロップの種類）| 担当: オーナー | 初出: 2026-11-25',
    '- [ ] 請求を送る（サンプル客B ¥10,000・サンプル客A ¥20,000）| 担当: オーナー | 初出: 2026-11-26',
    '- [ ] （持ち越し 7 日）週次レビュー 2026-W47 を見る | 担当: オーナー | 初出: 2026-11-20',
    '- [x] 昨日の枠の実績を記録（240 分）| 完了: 2026-11-27',
])
out = '\n'.join(anken.carry_check(D('2026-11-27')))
check('見出しの日付・曜日の誤りを出す', '⚠ 今日の日次の見出しが「2026-11-26（木）」→ 正しくは **2026-11-27（金）**' in out, out)
check('消えた未完了は 2 件', '今日の日次に無い未完了 **2 件**' in out, out)
check('言い換え・前置きの付いた行は持ち越し扱い', 'うにさん' not in out and '請求' not in out and '週次レビュー' not in out, out)
check('初出の無いタスクは前の日次をさかのぼる（日次の無い日は飛ばして 11/20 まで）', '古い手順書を見直す（初出 11/20・持ち越し 7 日' in out, out)
check('初出ありは書いてある日から数える', '新しい依頼の素材を落とす（初出 11/25・持ち越し 2 日' in out, out)
check('[x] の物は数えない', '終わった物' not in out, out)
check('昨日の実績の書き忘れ（今日の日次の記録を指す）', '⚠ 実績の書き忘れ: 2026-11-26（木） の「枠の実績」が空（今日の日次に「昨日の枠の実績を記録（240 分）」' in out, out)

# 続いていればさかのぼる＋3 日越えの印
daily('2026-11-22', '2026-11-22 (日)', ['- [ ] 古い手順書を見直す | 担当: AI（開発部）'])
for d in ('2026-11-23', '2026-11-24', '2026-11-25'):
    daily(d, d + ' (x)', ['- [ ] 古い手順書を見直す | 担当: AI（開発部）'], actual='- 合計 約 60 分')
out = '\n'.join(anken.carry_check(D('2026-11-27')))
check('初出の無いタスクは続いた最初の日（11/20）から数え、3 日越えに印', '⚠ 3 日越え 古い手順書を見直す（初出 11/20・持ち越し 7 日' in out, out)

# 実績が書いてあれば言わない／テンプレの文だけなら言う
daily('2026-11-26', '2026-11-26 (木)', ['- [ ] うにさんに返事 | 初出: 2026-11-25'], actual='- 合計 約 240 分')
out = '\n'.join(anken.carry_check(D('2026-11-27')))
check('実績が書いてあれば書き忘れを出さない', '書き忘れ' not in out, out)
daily('2026-11-26', '2026-11-26 (木)', ['- [ ] うにさんに返事 | 初出: 2026-11-25'], actual='（翌朝に「昨日の枠、だいたい何分でした？」の答えを書く）\n- ')
out = '\n'.join(anken.carry_check(D('2026-11-27')))
check('テンプレの案内だけなら書き忘れ', '⚠ 実績の書き忘れ' in out, out)
check('全部持ち越していれば「どれも今日の日次にある」', 'どれも今日の日次にある' in out, out)

# 今日の日次がまだ無い朝 → 前の日次の未完了を全部出す（写す元）
out = '\n'.join(anken.carry_check(D('2026-11-28')))
check('今日の日次が無い朝は前の日の未完了を全部出す', '今日の日次はまだ無い' in out and '未完了 **3 件**' in out, out)

# ---- 3. 台帳の重なり ----
LEDGER.write_text('''# 改善提案の台帳

## 開いている物

| 番号 | 初出 | 出した所 | 中身 | 状態 | 物差し | 結果 |
|---|---|---|---|---|---|---|
| P-01 | 11/15 | 秘書 | 朝の日次づくりの写し間違いを道具で突き合わせる（曜日・持ち越し） | 採用 | - | |
| P-02 | 11/16 | CEO | 朝の日次づくりで写し間違いを道具で突き合わせて持ち越しを出す | 未定 | - | |
| P-03 | 11/16 | CEO | 請求を溜めない | 採用 | - | |
| P-04 | 11/17 | 秘書 | 請求書を月初に下書きする（P-03 の続き） | 未定 | - | |
| P-05 | 11/17 | 秘書 | 朝の日次づくりの写し間違いを道具で突き合わせる（曜日） | 見送り | - | |
| P-10 | 11/18 | 秘書 | 編集者の戻りを AI が先に見る | 採用 | - | |

## 閉じた物

| P-99 | 11/01 | 秘書 | 朝の日次づくりの写し間違いを道具で突き合わせる | 済み | - | |
''', encoding='utf-8')
rows = anken.ledger_rows()
ov = anken.ledger_overlaps(rows)
pairs = {(a, b) for _, a, b in ov}
check('見送り・閉じた物は比べない', all(r[0] not in ('P-05', 'P-99') for r in rows), rows)
check('中身が似た P-01 と P-02 を出す', ('P-01', 'P-02') in pairs, ov)
check('中身に相手の番号がある P-03 と P-04 を出す', ('P-03', 'P-04') in pairs, ov)
check('P-01 と P-10（P-1 の前方一致）は出さない', ('P-01', 'P-10') not in pairs, ov)

# ---- 4. company の anken-app.md に入る ----
def run_company():
    anken.WORK.mkdir(parents=True, exist_ok=True)
    anken.load_mirror = lambda: {'data': {'projects': []}}
    anken.load_inbox = lambda: {'patches': []}
    anken.projects_view = lambda m, ib: []
    anken.job_files = lambda: []
    anken.delivery_patches = lambda m, ib, only_recent=True: ([], [])
    anken.render_summary = lambda m, ib: '---\ngenerated: "x"\n---\n\n# 案件管理アプリから\n\n- 写し\n\n## 進行中（納期順）\n\n- なし\n'
    anken.mirror_age_note = lambda m: ''
    anken.today = lambda: '2026-11-27'
    buf, real = io.StringIO(), sys.stdout
    sys.stdout = buf
    try:
        anken.cmd_company(SimpleNamespace(dry_run=False, no_sync=True))
    finally:
        sys.stdout = real
    return (tmp / 'company' / 'secretary' / 'anken-app.md').read_text(encoding='utf-8'), buf.getvalue()


md, printed = run_company()
i, j = md.find('## 日次の突き合わせ'), md.find('## 進行中')
check('anken-app.md の前置きの後・進行中の前に入る', 0 < md.find('- 写し') < i < j, md[:400])
check('暦・持ち越し・台帳の節がある', all(k in md for k in ('### 暦', '### 持ち越し・実績', '### 台帳で重なっていそうな提案')), md)
check('company の出力にも出す', '2026-W48' in printed, printed)

# 日次のフォルダが無くても止まらない
import shutil  # noqa: E402
shutil.rmtree(TODOS)
md, printed = run_company()
check('日次のフォルダが無くても company は止まらない', '前の日次が見つからない' in md and '## 進行中' in md, md)
check('insert_daily: ## が無い要約でも末尾に足す', anken.insert_daily('', ['## x']) == '## x' and anken.insert_daily('a\n', ['## x']).endswith('## x'))

print(f'\n{sum(OK)}/{len(OK)} OK')
sys.exit(0 if all(OK) else 1)
