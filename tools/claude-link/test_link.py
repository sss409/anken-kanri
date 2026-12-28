"""連携のテスト（Google ドライブ・本物の .company を使わない）
  python test_link.py
一時フォルダに写し・受け箱・.company の jobs を作り、anken.py（Claude 側）と fake-app.cjs（アプリ側＝本物の claude-link.js）を交互に動かす。
"""
import datetime as dt
import json
import os
os.environ['ANKEN_NO_DRIVE_SYNC'] = '1'  # テストでは本物のドライブにつながない
import subprocess
import sys
import tempfile
import time
from pathlib import Path

HERE = Path(__file__).resolve().parent
OK = []


def check(name, cond, info=''):
    OK.append(bool(cond))
    print(('OK  ' if cond else 'NG  ') + name + ('' if cond else f'  {info}'))


def load_inbox_patches(link):
    return json.loads((link / 'claude-inbox.json').read_text(encoding='utf-8')).get('patches') or []


def test_billing(claude, app, appdata, link):
    """請求の決め方と追加の請求書（0.37.0）：後から増えた動画が、入金済みの請求書に混ざらない"""
    name, t = 'まとめ払い', '2026-11-10T00:00:00.000Z'
    d = appdata()
    for i, (start, due, draft) in enumerate([('2026-11-20', '2026-12-05', '2026-11-28'), ('2026-12-02', '2026-12-10', '2026-12-08'), ('2026-12-12', '2026-12-28', None)]):
        d['projects'].append({'id': f'bbbbbbb{i}-0000-4000-8000-000000000001', 'client': name, 'title': f'動画{i}', 'kind': 'short', 'unitPrice': 4000,
                              'count': 1, 'priceUnit': 'video', 'minutes': None, 'extras': [], 'startDate': start, 'dueDate': due, 'billingMonth': '2026-12',
                              'memo': '', 'status': 'done' if draft else 'active', 'completedAt': due if draft else None, 'draftAt': draft,
                              'stage': None, 'createdAt': t, 'updatedAt': t})
    # 0.36 までの記録（どの動画を入れたかが無い）：12 月の全部が入金済み扱い
    d['invoices'].append({'key': f'2026-12|{name}', 'month': '2026-12', 'client': name, 'invoicedAt': None, 'paidAt': '2026-12-01', 'updatedAt': t})
    (link / 'appdata.json').write_text(json.dumps(d), encoding='utf-8')
    app({})

    def months():
        return [p['billingMonth'] for p in sorted(appdata()['projects'], key=lambda p: p['id']) if p['client'] == name]

    def inv(key):
        return next((r for r in appdata()['invoices'] if r['key'] == key), {})

    rc, out = claude('price', name, '--billing-by', 'draft')
    app()
    check('請求の決め方: 入金済みの動画は動かない', rc == 0 and months() == ['2026-12'] * 3, out)
    claude('bill', '2026-12', name, '--no', '1', '--paid', 'なし')
    app()
    rc, out = claude('price', name, '--billing-by', 'due')
    app()
    rc, out = claude('price', name, '--billing-by', 'draft')
    app()
    check('請求の決め方: 未請求の動画は初稿を出した月になる', rc == 0 and months() == ['2026-11', '2026-12', '2026-12'], (out, months()))
    rc, out = claude('bill', '2026-11', name, '--paid', '2026-12-01')
    app()
    check('入金に、入れた動画が残る', rc == 0 and inv(f'2026-11|{name}').get('projectIds') == ['bbbbbbb0-0000-4000-8000-000000000001'], out)
    claude('set', '動画1', '--billing', '2026-11')
    app()
    rc, out = claude('billing', '2026-11')
    check('後から同じ月に増えた動画は未請求のまま', rc == 0 and inv(f'2026-11|{name}')['projectIds'] == ['bbbbbbb0-0000-4000-8000-000000000001'] and '未請求' in out, out)
    rc, out = claude('bill', '2026-11', name, '--projects', 'bbbbbbb1', '--invoiced', '2026-12-31')
    app()
    r = inv(f'2026-11|{name}|2')
    check('追加の請求書（2 枚目）', rc == 0 and r.get('invoicedAt') == '2026-12-31' and r.get('projectIds') == ['bbbbbbb1-0000-4000-8000-000000000001'], out)


def main():
    tmp = Path(tempfile.mkdtemp(prefix='anken-link-'))
    link, company = tmp / 'link', tmp / 'company'
    (company / 'production' / 'jobs').mkdir(parents=True)
    (company / 'secretary').mkdir(parents=True)
    link.mkdir()
    env = {**os.environ, 'ANKEN_LINK_DIR': str(link), 'ANKEN_COMPANY': str(company), 'PYTHONIOENCODING': 'utf-8',
           'ANKEN_DELIVERY_ROOT': str(tmp / 'delivery'), 'ANKEN_AUTOEDIT_WORK': str(tmp / 'autoedit')}

    def claude(*args):
        r = subprocess.run([sys.executable, str(HERE / 'anken.py'), *args], env=env, capture_output=True, text=True, encoding='utf-8')
        return r.returncode, r.stdout + r.stderr

    def app(edits=None):
        r = subprocess.run(['node', str(HERE / 'fake-app.cjs'), str(link)] + ([json.dumps(edits, ensure_ascii=False)] if edits else []),
                           capture_output=True, text=True, encoding='utf-8')
        assert r.returncode == 0, r.stderr
        return r.stdout

    def appdata():
        return json.loads((link / 'appdata.json').read_text(encoding='utf-8'))

    def proj(pid):
        return next(p for p in appdata()['projects'] if p['id'] == pid)

    # アプリの最初のデータ（アプリが受け箱を作った状態）
    t0 = '2026-11-10T00:00:00.000Z'
    x = {'id': 'aaaaaaaa-0000-4000-8000-000000000001', 'client': 'サンプル客A', 'title': '1116_見本動画', 'kind': 'long', 'unitPrice': 20000,
         'count': 1, 'priceUnit': 'video', 'minutes': None, 'extras': [], 'startDate': '2026-11-16', 'dueDate': '2026-11-20',
         'billingMonth': '2026-11', 'memo': '', 'status': 'active', 'completedAt': None, 'stage': None, 'createdAt': t0, 'updatedAt': t0}
    (link / 'appdata.json').write_text(json.dumps({'projects': [x], 'invoices': [], 'deleted': [], 'settings': None}), encoding='utf-8')
    (link / 'claude-inbox.json').write_text(json.dumps({'patches': []}), encoding='utf-8')
    rc, out = claude('status')
    check('写しが無い時は止まる', rc == 1 and '同期してください' in out, out)
    app()

    # 1. Claude が段階・進行メモ・納期を変える → アプリが取り込む
    rc, out = claude('set', '1116_見本動画', '--stage', '初稿提出', '--progress', 'カット初稿提出済み・戻り待ち', '--due', '2026-11-18')
    check('set が受け箱に書く', rc == 0, out)
    rc, out = claude('list')
    check('list に取り込み待ちが出る', '取り込み待ち' in out and '初稿提出' in out, out)
    out = app()
    p = proj(x['id'])
    check('アプリが取り込む', p['stage'] == 'draft' and p['dueDate'] == '2026-11-18' and p['progress'].startswith('カット') and p['draftAt'], out)
    check('取り込んだ記録が写しに出る', 'applied' in out)
    rc, out = claude('status')
    check('取り込み済みは受け箱から消える（次の書き込みで）', '取り込み待ち: 0' in out, out)
    out = app()
    check('2 回目の同期で同じパッチを当て直さない', out.strip() == '', out)

    # 2. 同じ項目を両方で変えた：アプリの方が後 → アプリを残す
    claude('set', '1116_見本動画', '--due', '2026-11-19')
    time.sleep(0.05)
    out = app({x['id']: {'dueDate': '2026-11-21'}})
    check('アプリが後に変えたらアプリの値', proj(x['id'])['dueDate'] == '2026-11-21' and 'conflict' in out, out)

    # 3. 同じ項目を両方で変えた：Claude の方が後 → Claude の値
    d = appdata()
    d['projects'][0].update({'dueDate': '2026-11-22', 'updatedAt': '2026-01-01T00:00:00.000Z'})  # 古い時刻のアプリの変更（写しにまだ出ていない）
    (link / 'appdata.json').write_text(json.dumps(d), encoding='utf-8')
    claude('set', '1116_見本動画', '--due', '2026-11-18')  # 写しは 11-21 のまま
    out = app()
    check('Claude が後に変えたら Claude の値', proj(x['id'])['dueDate'] == '2026-11-18', out)

    # 4. 別の項目を同時に変えた → 両方残る
    claude('set', '1116_見本動画', '--progress', '戻り来た・修正中')
    out = app({x['id']: {'memo': 'アプリで書いたメモ'}})
    p = proj(x['id'])
    check('別の項目は両方残る', p['memo'] == 'アプリで書いたメモ' and p['progress'] == '戻り来た・修正中', out)

    # 5. 案件の追加（2 回同期しても 1 件）
    rc, out = claude('add', '--client', 'サンプル客A', '--title', '1120_テスト', '--kind', 'long', '--due', '2026-11-25', '--start', '2026-11-20', '--price', '15000')
    check('add', rc == 0, out)
    app()
    app()
    check('追加は 1 件だけ', sum(1 for p in appdata()['projects'] if p['title'] == '1120_テスト') == 1)
    rc, out = claude('add', '--client', 'サンプル客A', '--title', '1120_テスト', '--kind', 'long', '--due', '2026-11-25', '--start', '2026-11-20', '--price', '15000')
    check('同じ案件は二重に足さない', rc == 1, out)
    # 追加してすぐ（アプリが取り込む前に）変えても、競合にならない
    claude('add', '--client', 'サンプル客A', '--title', '1121_続けて', '--kind', 'long', '--due', '2026-11-26', '--start', '2026-11-21', '--price', '15000', '--progress', 'はじめ')  # 着手日を決めておく（無いと今日になり、11/27 から納期より後で止まった）
    claude('set', '1121_続けて', '--progress', 'つぎ')
    out = app()
    p = next(p for p in appdata()['projects'] if p['title'] == '1121_続けて')
    check('追加の直後の変更も取り込まれる', p['progress'] == 'つぎ' and 'conflict' not in out, out)
    # 依頼メッセージ（改行も残る）：add で入れ・set で変え・写しから show で読める
    req1 = 'お世話になっております！\n1:23:45〜1:25:10 をショートに'
    claude('add', '--client', 'サンプル客A', '--title', '1122_依頼', '--kind', 'short', '--due', '2026-11-27', '--start', '2026-11-21', '--price', '5000', '--request', req1)
    app()
    p = next(p for p in appdata()['projects'] if p['title'] == '1122_依頼')
    check('add の依頼メッセージをアプリが取り込む', p.get('request') == req1, p)
    req2 = req1 + '\n【注意点】顔を大きめに'
    claude('set', '1122_依頼', '--request', req2)
    app()
    rc, out = claude('show', '1122_依頼')
    check('set の依頼メッセージが取り込まれ show で読める',
          next(p for p in appdata()['projects'] if p['title'] == '1122_依頼').get('request') == req2 and json.loads(out).get('request') == req2, out)
    claude('delete', '1122_依頼')
    app()
    # 写しの記録が消えても（別の端末など）二重に足さない
    m = json.loads((link / 'anken-kanri.json').read_text(encoding='utf-8'))
    ib = json.loads((link / 'claude-inbox.json').read_text(encoding='utf-8'))
    add_patch = {'id': 'c-again', 'at': '2026-11-16T00:00:00.000Z', 'by': '秘書', 'op': 'add',
                 'project': next(p for p in m['data']['projects'] if p['title'] == '1120_テスト')}
    ib['patches'].append(add_patch)
    (link / 'claude-inbox.json').write_text(json.dumps(ib), encoding='utf-8')
    out = app()
    check('同じ id の追加は「取り込み済み」', 'already' in out, out)

    # 6. .company とそろえる
    job = company / 'production' / 'jobs' / '2026-11-16-hoeru-yoko-bd.md'
    job.write_text('---\ncreated: "2026-11-16"\nproject: "サンプル客A 横動画"\nstatus: 確認待ち（カット初稿提出済み）\ndue: "2026-11-18"\n---\n\n# 本文\n', encoding='utf-8')
    rc, out = claude('link', job.name, '1116_見本動画')
    check('link', rc == 0 and 'anken_id' in job.read_text(encoding='utf-8'), out)
    rc, out = claude('company')
    check('company が動く', rc == 0, out)
    app()
    text = job.read_text(encoding='utf-8')
    check('jobs に段階が入る', 'stage: "初稿提出"' in text, text)
    check('本文は変えない', text.endswith('# 本文\n'))
    check('秘書の一覧ができる', '1116_見本動画' in (company / 'secretary' / 'anken-app.md').read_text(encoding='utf-8'))
    # .company で納期を変える → アプリへ
    time.sleep(0.05)
    job.write_text(job.read_text(encoding='utf-8').replace('due: "2026-11-18"', 'due: "2026-11-19"'), encoding='utf-8')
    rc, out = claude('company')
    app()
    check('.company の納期の変更がアプリに出る', proj(x['id'])['dueDate'] == '2026-11-19', out)
    # アプリで段階を変える → .company へ
    app({x['id']: {'status': 'done', 'completedAt': '2026-11-18'}})
    rc, out = claude('company')
    check('アプリの完了が .company に出る', 'stage: "完了"' in job.read_text(encoding='utf-8'), out)
    rc, out = claude('company')
    check('2 回目は何も変えない', 'そろえる所はありません' in out, out)
    check('バックアップがある', any((company / '.anken' / 'backup').iterdir()))

    # 7. 0.18.0 の操作（画面でできることを全部）
    def mirror():
        return json.loads((link / 'anken-kanri.json').read_text(encoding='utf-8'))

    # 古いアプリが書いた写しには新しい操作を書かない（古い版は捨ててしまうので）
    env_old = {**os.environ, 'FAKE_APP_VERSION': '0.17.0'}
    subprocess.run(['node', str(HERE / 'fake-app.cjs'), str(link)], env=env_old, capture_output=True)
    rc, out = claude('bill', '2026-11', 'サンプル客A', '--paid', '今日')
    check('古いアプリの写しなら新しい操作は止める', rc == 1 and '0.18.0' in out, out)
    app()

    # 完了・戻す
    rc, out = claude('undone', '1116_見本動画')
    app()
    check('undone で進行中に戻る', proj(x['id'])['status'] == 'active' and proj(x['id'])['completedAt'] is None, out)
    claude('done', '1116_見本動画')
    app()
    check('done で完了', proj(x['id'])['status'] == 'done')

    # 単価・本数・数え方・追加料金・案件別の請求書
    rc, out = claude('set', '1116_見本動画', '--per-minute', '--minutes', '12', '--price', '1500', '--extra', 'サムネイル:2000', '--extra', '選定:1000:2')
    app()
    p = proj(x['id'])
    check('set で単価・数え方・追加料金', p['priceUnit'] == 'minute' and p['minutes'] == 12 and p['unitPrice'] == 1500
          and [e['name'] for e in p['extras']] == ['サムネイル', '選定'] and p['extras'][1]['qty'] == 2, out)
    rc, out = claude('set', '1116_見本動画', '--per-video', '--price', '20000', '--extra', 'サムネイル:なし')
    app()
    p = proj(x['id'])
    check('1本あたりに戻す・追加料金を消す', p['priceUnit'] == 'video' and p['minutes'] is None and [e['name'] for e in p['extras']] == ['選定'], out)
    rc, out = claude('set', '1116_見本動画', '--kind', 'short', '--per-minute', '--minutes', '3')
    check('ショートで 1分あたりは止める', rc == 1, out)

    # 請求書・入金の状態
    rc, out = claude('bill', '2026-11', 'サンプル客A', '--invoiced', '2026-11-30', '--paid', '12/5')
    check('bill が受け箱に書く', rc == 0, out)
    rc, out = claude('billing', '2026-11')
    check('billing に取り込み待ちが重なる', '入金済 2026-12-05' in out and '取り込み待ち' in out, out)
    out = app()
    r = next(r for r in appdata()['invoices'] if r['key'] == '2026-11|サンプル客A')
    check('アプリが請求・入金の状態を取り込む', r['invoicedAt'] == '2026-11-30' and r['paidAt'] == '2026-12-05' and r['updatedAt'], out)
    rc, out = claude('bill', '2026-11', '別のクライアント', '--paid', '今日')
    check('その月に案件の無いクライアントは止める', rc == 1, out)
    # アプリで後から入金を外していたら、アプリを残す
    claude('bill', '2026-11', 'サンプル客A', '--paid', '2026-12-06', '--no', '1')
    time.sleep(0.05)
    d = appdata()
    for r in d['invoices']:
        if r['key'] == '2026-11|サンプル客A':
            r.update({'paidAt': None, 'updatedAt': '2099-01-01T00:00:00.000Z'})
    (link / 'appdata.json').write_text(json.dumps(d), encoding='utf-8')
    out = app()
    r = next(r for r in appdata()['invoices'] if r['key'] == '2026-11|サンプル客A')
    check('請求の状態もアプリが後ならアプリの値', r['paidAt'] is None and 'conflict' in out, out)

    # ゴミ箱
    rc, out = claude('delete', '1120_テスト')
    out = app()
    t = next(p for p in appdata()['projects'] if p['title'] == '1121_続けて')
    d = appdata()
    check('delete でゴミ箱へ（中身が残る）', not any(p['title'] == '1120_テスト' for p in d['projects'])
          and any(z.get('project', {}).get('title') == '1120_テスト' for z in d['deleted']), out)
    rc, out = claude('trash')
    check('trash に出る', '1120_テスト' in out, out)
    claude('restore', '1120_テスト')
    out = app()
    check('restore で戻る', sum(1 for p in appdata()['projects'] if p['title'] == '1120_テスト') == 1, out)
    claude('delete', '1121_続けて')
    time.sleep(0.05)
    out = app({t['id']: {'memo': '消される前にアプリで書いた'}})
    check('Claude が見た後にアプリで変えた案件は消さない', any(p['id'] == t['id'] for p in appdata()['projects']) and 'conflict' in out, out)

    # 単価タブ・委託先・追加料金の項目・請求書の設定
    d = appdata()
    d['settings'] = {'clientPrices': {'サンプル客A': {'short': 5000}}, 'updatedAt': '2026-11-10T00:00:00.000Z', 'clientIcons': {'サンプル客A': {'src': 'data:x'}}}
    (link / 'appdata.json').write_text(json.dumps(d), encoding='utf-8')
    app()
    claude('price', 'サンプル客A', '--long-min', '1500', '--editor', '担当サンプル', '--fee-long-min', '500', '--color', '29', '--x', 'https://x.com/example')
    claude('price', '新しいクライアント', '--add')
    claude('editor', 'add', '担当サンプル')
    claude('extra-item', 'add', 'サムネイル', '2000')
    claude('setting', '--my-name', 'テスト 太郎', '--mail', 'test@example.com', '--bank', 'テスト銀行', '--number', '1234567', '--addressee', 'サンプル客A=株式会社テスト',
           '--honorific', 'サンプル客A=御中', '--rule-month', '{年}{請求月}_{宛名}')
    # 取り込む前にアプリで別のクライアントの単価を変える → 両方残る
    d = appdata()
    d['settings']['clientPrices']['サンプル客B'] = {'short': 4000}
    d['settings']['updatedAt'] = '2099-01-01T00:00:00.000Z'
    (link / 'appdata.json').write_text(json.dumps(d), encoding='utf-8')
    out = app()
    st = appdata()['settings']
    cp = st['clientPrices']
    check('単価タブ（単価・担当・委託・色・リンク）', cp['サンプル客A'] == {'short': 5000, 'longMin': 1500, 'editor': '担当サンプル', 'feeLongMin': 500}
          and st['clientColors']['サンプル客A'] == 29 and st['clientLinks']['サンプル客A']['x'] == 'https://x.com/example', json.dumps(st, ensure_ascii=False))
    check('別の所の変更は両方残る（設定）', cp.get('サンプル客B') == {'short': 4000} and '新しいクライアント' in cp, out)
    check('委託先・追加料金の項目・請求書の設定', st['editors'] == ['担当サンプル'] and st['extraItems'] == [{'name': 'サムネイル', 'price': 2000}]
          and st['myName'] == 'テスト 太郎' and st['myMail'] == 'test@example.com' and st['bankInfo']['number'] == '1234567' and st['addressees']['サンプル客A'] == '株式会社テスト'
          and st['honorifics']['サンプル客A'] == '御中' and st['fileNameRules']['month'] == '{年}{請求月}_{宛名}', json.dumps(st, ensure_ascii=False))
    check('アイコンの画像はそのまま', st['clientIcons'] == {'サンプル客A': {'src': 'data:x'}})
    claude('price', '新しいクライアント', '--clear')
    claude('editor', 'remove', '担当サンプル')
    out = app()
    st = appdata()['settings']
    check('単価の設定を消す・委託先を外す', '新しいクライアント' not in st['clientPrices'] and st['editors'] == [], out)
    claude('price', 'サンプル客B', '--move', 'top')
    app()
    check('並びを変える', appdata()['settings']['clientOrder'][0] == 'サンプル客B', appdata()['settings'].get('clientOrder'))

    # Twitch のリンクと、アイコンに使う所（0.47.0〜）
    os.environ['FAKE_APP_VERSION'] = '0.46.0'; app(); del os.environ['FAKE_APP_VERSION']
    rc, out = claude('price', 'サンプル客A', '--twitch', 'https://www.twitch.tv/example')
    check('アプリが 0.47.0 より前なら Twitch を書かない', rc == 1 and '0.47.0' in out, out)
    app()
    rc, out = claude('price', 'サンプル客A', '--icon', 'twitch')
    check('リンクの無い所はアイコンにできない', rc != 0 and 'リンクがありません' in out, out)
    rc, out = claude('price', 'サンプル客A', '--twitch', 'https://www.twitch.tv/directory')
    check('チャンネルでない Twitch のリンクは断る', rc != 0, out)
    claude('price', 'サンプル客A', '--twitch', 'https://www.twitch.tv/example', '--icon', 'twitch')
    out = app()
    st = appdata()['settings']
    check('Twitch のリンクとアイコンに使う所', st['clientLinks']['サンプル客A'] == {'x': 'https://x.com/example', 'twitch': 'https://www.twitch.tv/example'}
          and st['clientIconFrom'] == {'サンプル客A': 'twitch'}, out)

    # クライアントの色：#rrggbb はそのままの色、「なし」で元の色
    rc, out = claude('price', 'サンプル客A', '--color', '#1A2B3C')
    app()
    check('色を #rrggbb のまま入れる', rc == 0 and appdata()['settings']['clientColors'].get('サンプル客A') == '#1a2b3c', out)
    for bad in ('#12', '-5', 'あか'):
        rc, out = claude('price', 'サンプル客A', '--color', bad)
        check(f'変な色（{bad}）は止める', rc == 1 and '--color' in out, out)
    claude('price', 'サンプル客A', '--color', 'なし')
    app()
    check('色を元に戻す', 'サンプル客A' not in appdata()['settings']['clientColors'], appdata()['settings']['clientColors'])
    os.environ['FAKE_APP_VERSION'] = '0.43.0'; app(); del os.environ['FAKE_APP_VERSION']
    rc, out = claude('price', 'サンプル客A', '--color', '#1a2b3c')
    check('アプリが 0.44.0 より前なら #rrggbb の色を書かない', rc == 1 and '0.44.0' in out, out)
    app()

    # 消費税（0.65.0〜）
    import anken_bills as bl
    cases = [(n, mode) for n in (0, 1, 9, 10, 11, 109, 110, 12345, 99999, 1234567) for mode in ('none', 'add', 'in')]
    js = ("const fs=require('fs');const m=new Function(fs.readFileSync(process.argv[1],'utf8')+';return withTax')();"
          "console.log(JSON.stringify(JSON.parse(process.argv[2]).map(([n,t])=>m(n,t))))")
    r = subprocess.run(['node', '-e', js, str(Path(__file__).resolve().parents[2] / 'js' / 'billing.js'), json.dumps(cases)],
                       capture_output=True, text=True, encoding='utf-8', creationflags=getattr(subprocess, 'CREATE_NO_WINDOW', 0))
    check('消費税の計算がアプリと同じ', r.returncode == 0 and json.loads(r.stdout) == [bl.with_tax(n, t) for n, t in cases], r.stdout + r.stderr)
    check('消費税は端数切り捨て', bl.with_tax(12345, 'add')['total'] == 13579 and bl.with_tax(12345, 'in')['tax']['amount'] == 1122)
    os.environ['FAKE_APP_VERSION'] = '0.64.0'; app(); del os.environ['FAKE_APP_VERSION']
    rc, out = claude('setting', '--tax', 'add')
    check('アプリが 0.65.0 より前なら消費税を書かない', rc == 1 and '0.65.0' in out, out)
    app()
    claude('setting', '--tax', 'add')
    app()
    check('消費税の設定が入る', appdata()['settings'].get('taxMode') == 'add', appdata()['settings'].get('taxMode'))
    taxdir = tmp / 'tax'
    rc, out = claude('invoice', '2026-11', 'サンプル客A', '--no', '1', '--csv', '--html', '--no-mark', '--out', str(taxdir))
    made = next(taxdir.glob('*.csv')).read_text(encoding='utf-8-sig') if rc == 0 else ''
    check('請求書に小計・消費税・合計が載る', all(x in made for x in ('小計', '消費税（10%）', '合計金額'))
          and 'ip-tax' in next(taxdir.glob('*.html')).read_text(encoding='utf-8'), out + made)
    claude('setting', '--tax', 'none')
    app()

    # 明細のまとめ・源泉徴収税額・インボイス調整費（0.66.0〜。0.67.0 で調整費を単価の%に。rate・yen は 0.66 で請求した分）
    root = Path(__file__).resolve().parents[2] / 'js'
    cuts = [{}, {'withhold': True}, {'adjust': 'rate'}, {'adjust': 'rate', 'rate': 50, 'withhold': True}, {'adjust': 'yen', 'yen': 1000}, {'adjust': 'yen', 'yen': 10 ** 8},
            {'adjust': 'pct'}, {'adjust': 'pct', 'pct': 2.5, 'withhold': True}, {'adjust': 'pct', 'pct': 100}, {'adjust': 'amount', 'yen': 1000, 'withhold': True}, {'adjust': 'amount', 'yen': 10 ** 8}]
    opts = [{}, {'taxMode': 'in'}, {'adjust': 'rate', 'rate': 30}, {'adjust': 'yen', 'yen': 500, 'rate': 30}, {'adjust': 'pct', 'pct': 2.5, 'rate': 30, 'group': False},
            {'due': {'m': 2, 'd': 0}}, {'due': {'m': 0, 'd': 31}}, {'due': {'m': 13, 'd': 1}}, {'due': {'m': 1, 'd': 10}}]
    cases = [(n, mode, c) for n in (0, 1, 11, 12345, 74000, 999999, 1000000, 1000001, 1234567) for mode in ('none', 'add', 'in') for c in cuts]
    vids = [{'title': t, 'kind': k, 'unitPrice': u, 'count': n, 'extras': x} for t, k, u, n, x in (
        ('動画1', 'short', 4000, 1, []), ('動画2', 'short', 4000, 2, [{'name': 'サムネ', 'price': 500, 'qty': 1}]), ('動画3', 'long', 9000, 1, []),
        ('動画4', 'short', 5000, 1, [{'name': 'サムネ', 'price': 500, 'qty': 2}]), ('動画5', 'long', 9000, 1, [{'name': '特急', 'price': 800, 'qty': 1}]))]
    js = ("const fs=require('fs');const [,u,b,a]=process.argv;const m=new Function(fs.readFileSync(u,'utf8')+';'+fs.readFileSync(b,'utf8')+"
          "';return {billAmounts,cutOf,totalLines,billItems,billOptionsOf,clientTaxMode,dueDateOf,dueRuleOf}')();const q=JSON.parse(a);"
          "console.log(JSON.stringify({amounts:q.cases.map(([n,t,c])=>{const d=m.billAmounts(n,t,m.cutOf(c));return [d,m.totalLines(d)]}),"
          "opts:q.opts.map((o)=>{const s={taxMode:'add',billOptions:{A:o}};return [m.billOptionsOf(s,'A'),m.clientTaxMode(s,'A'),m.dueDateOf(s,'A','2026-12'),m.dueDateOf(s,'A','2027-01')]}),"
          "rules:[['2026-12','2027-01-31'],['2026-12','2027-02-10'],['2026-12','2026-11-30'],['2026-12','']].map(([b,d])=>m.dueRuleOf(b,d)),"
          "items:[m.billItems(q.vids,'2026-12'),m.billItems(q.vids)]}))")
    r = subprocess.run(['node', '-e', js, str(root / 'util.js'), str(root / 'billing.js'), json.dumps({'cases': cases, 'vids': vids, 'opts': opts})],
                       capture_output=True, text=True, encoding='utf-8', creationflags=getattr(subprocess, 'CREATE_NO_WINDOW', 0))
    got = json.loads(r.stdout) if r.returncode == 0 else {}
    want = [[d, [list(x) for x in bl.total_lines(d)]] for d in (bl.bill_amounts(n, t, bl.cut_of(c)) for n, t, c in cases)]
    check('源泉徴収・調整費の計算と合計の行がアプリと同じ', got.get('amounts') == want, r.stderr[-600:])
    sets = [{'taxMode': 'add', 'billOptions': {'A': o}} for o in opts]
    want = [[bl.bill_options_of(s, 'A'), bl.client_tax_mode(s, 'A'), bl.due_date_of(s, 'A', '2026-12'), bl.due_date_of(s, 'A', '2027-01')] for s in sets]
    check('クライアントごとの設定・お支払期限の読み方がアプリと同じ', got.get('opts') == want, f'{got.get("opts")} / {want}')
    check('お支払期限の決め方を日付から読む', got.get('rules') == [{'m': 1, 'd': 0}, {'m': 2, 'd': 10}, None, None], got.get('rules'))
    check('前の「消費税の30%」は「単価の3%」に読み替える', want[2][0]['adjust'] == 'pct' and want[2][0]['pct'] == 3 and want[3][0]['adjust'] == 'amount', want[2])
    lines = lambda mode, c: bl.total_lines(bl.bill_amounts(26500, mode, bl.cut_of(c)))
    check('調整費は税抜の単価にかけ、その後に消費税を足す', lines('add', {'adjust': 'pct', 'pct': 3, 'withhold': True}) == [
        ('小計', 26500), ('インボイス調整費（3%）', -795), ('調整後の小計', 25705), ('消費税（10%）', 2570), ('合計金額', 28275), ('源泉徴収税額', -2624), ('差引ご請求額', 25651)],
        lines('add', {'adjust': 'pct', 'pct': 3, 'withhold': True}))
    check('0.66 で請求した分は前の計算のまま', lines('add', {'adjust': 'rate', 'rate': 30, 'withhold': True})[-1] == ('差引ご請求額', 25650), lines('add', {'adjust': 'rate', 'rate': 30, 'withhold': True}))
    import anken as ak
    grouped = ak.invoice_items(vids, '2026-12')
    check('明細がアプリと同じ', got.get('items') == [grouped, ak.invoice_items(vids)], f'{got.get("items")} / {grouped}')
    check('同じ単価の動画を 1 行にまとめ、数量を足す', [(x['name'], x['qty'], x['amount']) for x in grouped] == [
        ('12月分動画制作費 shorts', 3, 12000), ('12月分動画制作費 横動画', 2, 18000), ('動画4（ショート）', 1, 5000), ('サムネ', 3, 1500), ('特急（動画5）', 1, 800)]
        and sum(x['amount'] for x in grouped) == sum(x['amount'] for x in ak.invoice_items(vids)), grouped)
    check('源泉徴収は国税庁の例と同じ', [bl.withholding_of(n) for n in (100000, 110000, 1000000, 1500000)] == [10210, 11231, 102100, 204200])
    os.environ['FAKE_APP_VERSION'] = '0.66.0'; app(); del os.environ['FAKE_APP_VERSION']
    rc, out = claude('setting', '--withhold', 'サンプル客A=on')
    check('アプリが 0.67.0 より前なら請求のしかたを書かない', rc == 1 and '0.67.0' in out, out)
    app()
    for bad in ('サンプル客A=あ', 'サンプル客A=120%'):
        rc, out = claude('setting', '--adjust', bad)
        check(f'変な調整費（{bad}）は止める', rc == 1 and '--adjust' in out, out)
    rc, out = claude('setting', '--due', 'サンプル客A=あさって')
    check('変なお支払期限の決め方は止める', rc == 1 and '--due' in out, out)
    claude('setting', '--tax', 'サンプル客A=add', '--withhold', 'サンプル客A=on', '--adjust', 'サンプル客A=3%', '--due', 'サンプル客A=翌々月10日')
    app()
    o = (appdata()['settings'].get('billOptions') or {}).get('サンプル客A')
    check('請求のしかたの設定が入る', o and o['withhold'] and o['adjust'] == 'pct' and o['pct'] == 3 and o['group'] and o['taxMode'] == 'add'
          and o['due'] == {'m': 2, 'd': 10} and appdata()['settings'].get('taxMode') == 'none', o)
    cutdir = tmp / 'cut'
    rc, out = claude('invoice', '2026-11', 'サンプル客A', '--no', '1', '--csv', '--html', '--no-mark', '--out', str(cutdir))
    made = next(cutdir.glob('*.csv')).read_text(encoding='utf-8-sig') if rc == 0 else ''
    check('請求書に調整費・源泉徴収・差引が載る', all(x in made for x in ('インボイス調整費（3%）', '調整後の小計', '源泉徴収税額', '差引ご請求額', '2027年01月10日')), out + made)
    claude('setting', '--tax', 'サンプル客A=none', '--withhold', 'サンプル客A=off', '--adjust', 'サンプル客A=なし', '--due', 'サンプル客A=翌月末')
    app()

    # 請求書（CSV・HTML）→ 発行済み・控え
    outdir = tmp / 'invoices'
    rc, out = claude('invoice', '2026-11', 'サンプル客A', '--no', '1', '--csv', '--html', '--out', str(outdir))
    check('invoice が CSV・HTML を作る', rc == 0 and len(list(outdir.glob('*.csv'))) == 1 and len(list(outdir.glob('*.html'))) == 1, out)
    csv = next(outdir.glob('*.csv')).read_text(encoding='utf-8-sig')
    check('ファイル名の決まり・宛名・振込先が入る', next(outdir.glob('*.csv')).name.startswith('202611_株式会社テスト御中')
          and '株式会社テスト 御中' in csv and 'テスト銀行' in csv and '1234567' in csv, out)
    app()
    r = next(r for r in appdata()['invoices'] if r['key'] == '2026-11|サンプル客A')
    before = claude('billing', '2026-11')[1]
    claude('setting', '--tax', 'サンプル客A=add', '--withhold', 'サンプル客A=on')
    app()
    r2 = next(r for r in appdata()['invoices'] if r['key'] == '2026-11|サンプル客A')
    b2 = next(b for b in bl.bills_of(appdata()['projects'], appdata()['invoices'], '2026-11', 'サンプル客A') if b['key'] == r2['key'])
    check('発行した後に消費税の設定を変えても、発行した分は変わらない', bl.bill_tax_mode(b2, appdata()['settings']) == 'none' and not bl.has_cut(bl.bill_cut(b2, appdata()['settings'])) and r2['snapshot'] == r['snapshot'], before)
    claude('setting', '--tax', 'サンプル客A=none', '--withhold', 'サンプル客A=off')
    app()
    check('請求書を作ると発行済み・控えが残る', r['invoicedAt'] == '2026-11-30' and r['snapshot']['fileName'].startswith('202611'), r)
    rc, out = claude('invoice', '2026-11', 'サンプル客A', '--no', '1', '--csv', '--out', str(tmp / 'again'))
    check('発行済みなら控えを出す（受け箱に書かない）', '控え' in out and '受け箱' not in out, out)
    rc, out = claude('invoice', '--project', '1120_テスト', '--csv', '--out', str(outdir))
    app()
    check('案件別の請求書', rc == 0 and next(p for p in appdata()['projects'] if p['title'] == '1120_テスト').get('invoiceSnapshot'), out)
    if __import__('shutil').which('msedge') or Path(r'C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe').exists():
        rc, out = claude('invoice', '2026-11', 'サンプル客A', '--no', '1', '--pdf', '--no-mark', '--remake', '--out', str(tmp / 'pdf'))
        pdf = list((tmp / 'pdf').glob('*.pdf'))
        check('PDF を作る（Edge）', rc == 0 and pdf and pdf[0].read_bytes()[:4] == b'%PDF', out)

    # 備考は請求書ごと（0.22.0）。前の版の共通の備考は使わない
    claude('setting', '--note', '別のクライアントのメモ')
    app()
    rc, out = claude('invoice', '2026-11', 'サンプル客A', '--no', '1', '--html', '--no-mark', '--remake', '--remark', 'この請求書の備考', '--out', str(tmp / 'note1'))
    app()
    page = next((tmp / 'note1').glob('*.html')).read_text(encoding='utf-8')
    r = next(r for r in appdata()['invoices'] if r['key'] == '2026-11|サンプル客A')
    check('備考: --remark がこの請求書に入り、アプリにも残る', rc == 0 and 'この請求書の備考' in page and '別のクライアントのメモ' not in page
          and r.get('note') == 'この請求書の備考', out)
    rc, out = claude('invoice', '2026-11', 'サンプル客A', '--no', '1', '--html', '--no-mark', '--remake', '--out', str(tmp / 'note2'))
    page = next((tmp / 'note2').glob('*.html')).read_text(encoding='utf-8')
    check('備考: 次に作る時も同じ請求書の備考を使う', rc == 0 and 'この請求書の備考' in page, out)
    rc, out = claude('invoice', '--project', '1120_テスト', '--html', '--no-mark', '--remake', '--out', str(tmp / 'note3'))
    page = next((tmp / 'note3').glob('*.html')).read_text(encoding='utf-8')
    check('備考: 別の請求書には入らない（共通の備考も使わない）', rc == 0 and 'この請求書の備考' not in page and '別のクライアントのメモ' not in page, out)
    rc, out = claude('invoice', '--project', '1120_テスト', '--html', '--no-mark', '--remake', '--remark', '案件別の備考', '--out', str(tmp / 'note4'))
    app()
    check('備考: 案件別の請求書は案件に残る', rc == 0 and next(p for p in appdata()['projects'] if p['title'] == '1120_テスト').get('invoiceNote') == '案件別の備考', out)

    # 書き出し・読み込み
    rc, out = claude('export', '--out', str(tmp / 'export.json'))
    ex = json.loads((tmp / 'export.json').read_text(encoding='utf-8'))
    check('export', rc == 0 and ex['app'] == 'anken-kanri' and len(ex['projects']) == len(appdata()['projects']), out)
    one = dict(ex, projects=ex['projects'][:1])
    (tmp / 'one.json').write_text(json.dumps(one, ensure_ascii=False), encoding='utf-8')
    rc, out = claude('import', str(tmp / 'one.json'))
    check('import は --yes が無いと書かない', rc == 0 and '--yes' in out, out)
    claude('import', str(tmp / 'one.json'), '--yes')
    app()
    d = appdata()
    check('import で置き換え・消えた分はゴミ箱', len(d['projects']) == 1 and len([z for z in d['deleted'] if z.get('project')]) >= 2, out)
    claude('import', str(tmp / 'export.json'), '--yes')
    app()
    check('元の書き出しで戻せる', len(appdata()['projects']) == len(ex['projects']))

    # 提出した動画（提出フォルダ → deliveries）
    sub = tmp / 'delivery' / 'サンプル客A' / '提出' / '横動画' / '1116_見本動画'
    (sub / 'frameio').mkdir(parents=True)
    t18 = time.mktime((2026, 11, 18, 12, 0, 0, 0, 0, -1))
    for name, t in (('【初稿】1118_見本動画.mp4', t18), ('【二稿】1118_見本動画.mp4', t18 + 86400), ('カット.mp4', t18 - 86400),
                    ('frameio/【初稿】1118_見本動画.mp4', t18), ('../関係ない動画.mp4', t18), ('メモ.txt', t18)):
        f = sub / name
        f.write_bytes(b'0' * 10)
        os.utime(f, (t, t))
    old = sub.parent / '【初稿】1116_見本動画.mp4'   # 着手より 3 日以上前の同じ名前は数えない
    old.write_bytes(b'0'); os.utime(old, (t18 - 30 * 86400,) * 2)
    rc, out = claude('deliveries', '--dry-run')
    check('deliveries --dry-run は書かない', rc == 0 and '書いていません' in out and '3 本' in out, out)
    os.environ['FAKE_APP_VERSION'] = '0.18.0'; app(); del os.environ['FAKE_APP_VERSION']
    rc, out = claude('deliveries')
    check('アプリが 0.19.0 より前なら止める', rc == 1 and '0.19.0' in out, out)
    app()
    rc, out = claude('deliveries')
    app()
    dl = proj(x['id']).get('deliveries') or []
    check('提出した動画が案件に入る（古い順・frameio と関係ない物・古い物は入らない）',
          rc == 0 and [d['label'] for d in dl] == ['カット', '初稿', '二稿'] and all(d['path'].endswith('.mp4') for d in dl)
          and dl[-1]['at'] == '2026-11-19T12:00', json.dumps(dl, ensure_ascii=False))
    rc, out = claude('deliveries')
    check('変わらなければ書かない', rc == 0 and '新しく提出した動画はありません' in out, out)
    rc, out = claude('company')
    check('company でも提出を見る（変わらなければ何もしない）', rc == 0 and '提出した動画' not in out, out)
    (sub / '【三稿】1118_見本動画.mp4').write_bytes(b'0')
    rc, out = claude('company')
    app()
    check('company が新しい提出を入れる', rc == 0 and '提出した動画 4 本' in out
          and (proj(x['id']).get('deliveries') or [{}])[-1].get('label') == '三稿', out)

    # 公開の記録（published・publishCheck、0.40.0）
    pf = tmp / 'publish.json'
    yt = {'id': 'abcdefghijk', 'url': 'https://www.youtube.com/shorts/abcdefghijk', 'title': '公開した題', 'at': '2026-11-25'}

    def publish(row, *opt):
        pf.write_text(json.dumps({x['id']: row}, ensure_ascii=False), encoding='utf-8')
        r = claude('publish', '--file', str(pf), *opt)
        app()
        return r
    os.environ['FAKE_APP_VERSION'] = '0.39.0'; app(); del os.environ['FAKE_APP_VERSION']
    pf.write_text(json.dumps({x['id']: {'published': {'by': 'auto', 'youtube': yt}}}), encoding='utf-8')
    rc, out = claude('publish', '--file', str(pf))
    check('アプリが 0.40.0 より前なら公開を書かない', rc == 1 and '0.40.0' in out, out)
    app()
    rc, out = publish({'published': {'by': 'auto', 'youtube': yt}}, '--dry-run')
    check('publish --dry-run は書かない', rc == 0 and not proj(x['id']).get('published'), out)
    chk = {'since': '2026-11-20', 'cands': [yt]}
    rc, out = publish({'publishCheck': chk})
    check('候補と待ち始めの日が入る', rc == 0 and proj(x['id']).get('publishCheck') == chk, out)
    rc, out = publish({'published': {'by': 'auto', 'youtube': yt}})
    check('見つけた公開が入る', rc == 0 and proj(x['id'])['published']['youtube'] == yt, out)
    rc, out = publish({'published': {'by': 'auto', 'youtube': yt}})
    check('同じ公開は書き直さない', rc == 0 and '変わりはありません' in out, out)
    app({x['id']: {'published': {'by': 'hand', 'none': True}}})
    publish({'published': {'by': 'auto', 'youtube': yt}})
    check('手で「公開しない」にした物は上書きしない', proj(x['id'])['published'] == {'by': 'hand', 'none': True})
    app({x['id']: {'published': {'by': 'hand', 'not': [yt['id']]}}})
    publish({'published': {'by': 'auto', 'youtube': yt}})
    check('「違う」と言われた動画は入れない', 'youtube' not in proj(x['id'])['published'])
    app({x['id']: {'published': {'by': 'hand', 'youtube': {**yt, 'title': '', 'at': None}}}})
    publish({'published': {'by': 'auto', 'youtube': yt}})
    check('手で貼った動画の題と公開日を埋める', proj(x['id'])['published'] == {'by': 'hand', 'youtube': yt})
    xp = {'id': '1000000000000000001', 'url': 'https://x.com/someone/status/1000000000000000001', 'title': '投稿の文', 'at': '2026-11-24'}
    both = {'since': '2026-11-20', 'cands': [{**xp, 'like': ['似た言葉']}], 'x': 'ok'}
    publish({'published': {'by': 'auto', 'youtube': yt, 'x': xp}, 'publishCheck': both})
    check('手で YouTube を決めた案件に、見つけた X を足す', proj(x['id'])['published'] == {'by': 'hand', 'youtube': yt, 'x': xp}
          and proj(x['id'])['publishCheck'] == both)
    app({x['id']: {'published': {'by': 'hand', 'youtube': yt, 'not': [xp['id']]}}})
    publish({'published': {'by': 'auto', 'youtube': yt, 'x': xp}})
    check('「違う」と言われた X の投稿は入れない', 'x' not in proj(x['id'])['published'])
    rc, out = publish({'published': {'by': 'auto', 'youtube': {**yt, 'url': 'javascript:alert(1)'}}})
    check('変な URL は止める', rc == 1, out)
    app({x['id']: {'published': {'by': 'hand', 'youtube': {**yt, 'title': '', 'at': '2026-11-01'}}}})
    publish({'published': {'by': 'auto', 'youtube': yt}})
    check('手で入れた公開日は残し、題だけ埋める', proj(x['id'])['published'] == {'by': 'hand', 'youtube': {**yt, 'at': '2026-11-01'}})

    # 自動編集済み（autoEditAt、0.53.0）
    was = proj(x['id']).get('status')
    app({x['id']: {'status': 'active'}})
    work = tmp / 'autoedit' / 'sample-1'
    (work / 'v001').mkdir(parents=True)
    (work / '00_案件メモ.md').write_text(f'- 案件 id: {x["id"]}\n', encoding='utf-8')
    rc, out = claude('autoedit')
    check('動画がまだなら自動編集済みにしない', rc == 0 and 'ありません' in out, out)
    mp4 = work / 'v001' / '確認.mp4'
    mp4.write_bytes(b'x')
    os.utime(mp4, (1795600000, 1795600000))
    day = dt.date.fromtimestamp(1795600000).isoformat()
    rc, out = claude('autoedit', '--dry-run')
    app()
    check('autoedit --dry-run は書かない', rc == 0 and day in out and not proj(x['id']).get('autoEditAt'), out)
    os.environ['FAKE_APP_VERSION'] = '0.52.0'; app(); del os.environ['FAKE_APP_VERSION']
    rc, out = claude('autoedit')
    check('アプリが 0.53.0 より前なら自動編集済みを書かない', rc == 1 and '0.53.0' in out, out)
    app()
    memo = proj(x['id']).get('progress')
    rc, out = claude('autoedit'); app()
    check('自動編集済みの日が入り、進行メモは変わらない', rc == 0 and proj(x['id']).get('autoEditAt') == day
          and proj(x['id']).get('progress') == memo, out)
    mp4.unlink(); claude('autoedit'); app()
    check('動画を片付けても自動編集済みのまま', proj(x['id']).get('autoEditAt') == day)
    app({x['id']: {'status': was}})

    # 進行.md の anken_id が頭の 8 文字だけでも、作業フォルダが案件に結び付く
    (tmp / 'autoedit' / 'sample-2').mkdir()
    short_job = tmp / 'company' / 'clients' / '見本' / '短いid' / '進行.md'
    short_job.parent.mkdir(parents=True)
    short_job.write_text(f'---\nanken_id: "{x["id"][:8]}"\n---\nauto-edit/work/sample-2\n', encoding='utf-8')
    code = f'import anken; print({{d.name: v for d, v in anken.autoedit_links([{{"id": {x["id"]!r}}}]).items()}}.get("sample-2"))'
    r = subprocess.run([sys.executable, '-c', code], cwd=HERE, env=env, capture_output=True, text=True, encoding='utf-8',
                       creationflags=getattr(subprocess, 'CREATE_NO_WINDOW', 0))
    check('進行.md の短い id でも作業フォルダが結び付く', r.stdout.strip() == x['id'], r.stdout + r.stderr)
    short_job.unlink()

    # 動画の一覧（settings.clientVideos、0.43.0）
    def videos(data, *opt):
        pf.write_text(json.dumps(data, ensure_ascii=False), encoding='utf-8')
        r = claude('videos', '--file', str(pf), *opt)
        app()
        return r, appdata()['settings'].get('clientVideos')
    os.environ['FAKE_APP_VERSION'] = '0.42.0'; app(); del os.environ['FAKE_APP_VERSION']
    pf.write_text(json.dumps({'テスト客': [yt]}), encoding='utf-8')
    rc, out = claude('videos', '--file', str(pf))
    check('アプリが 0.43.0 より前なら動画の一覧を書かない', rc == 1 and '0.43.0' in out, out)
    app()
    (rc, out), cv = videos({'テスト客': [yt]}, '--dry-run')
    check('videos --dry-run は書かない', rc == 0 and not cv, out)
    (rc, out), cv = videos({'テスト客': [yt, {**xp, 'tall': True}], 'テスト客2': [yt]})
    check('クライアントごとの動画の一覧が入る（縦動画の印も）', rc == 0 and cv == {'テスト客': [yt, {**xp, 'tall': True}], 'テスト客2': [yt]}, out)
    (rc, out), _ = videos({'テスト客': [yt, {**xp, 'tall': True}], 'テスト客2': [yt]})
    check('同じ一覧は書き直さない', rc == 0 and '変わりはありません' in out, out)
    (rc, out), cv = videos({'テスト客': [xp]})
    check('一覧の入れ替えと、無くなったクライアント', rc == 0 and cv == {'テスト客': [xp]}, out)
    (rc, out), cv = videos({'テスト客': [{**yt, 'url': 'javascript:alert(1)'}]})
    check('動画の一覧の変な URL は止める', rc == 1 and cv == {'テスト客': [xp]}, out)

    # 作業枠（worklogs、0.21.0・0.23.0 で種類と休憩）
    os.environ['FAKE_APP_VERSION'] = '0.22.0'; app(); del os.environ['FAKE_APP_VERSION']
    rc, out = claude('work', 'start', '演出')
    check('作業枠: アプリが 0.23.0 より前なら止める', rc == 1 and '0.23.0' in out, out)
    app()
    rc, out = claude('work', 'start', '演出', '--at', '9:00')
    check('作業枠: 種類の一部で始める（演出 → 編集・演出）', rc == 0 and '編集・演出 を始める' in out, out)
    rc, out = claude('work', 'start', '--project', x['id'][:8], '--at', '9:30')
    check('作業枠: 案件だけ押すと種類を引き継いで次を始める', rc == 0 and '編集・演出 を終える（30分）' in out and '編集・演出｜' in out, out)
    rc, out = claude('work', 'break', '--at', '9:50')
    check('作業枠: 休憩', rc == 0 and '（20分）' in out and '休憩 を始める' in out, out)
    rc, out = claude('work', 'resume', '--at', '10:00')
    check('作業枠: 休憩から戻ると前の種類と案件', rc == 0 and '休憩 を終える（10分）' in out and '編集・演出｜' in out, out)
    rc, out = claude('work', 'start', 'ないもの')
    check('作業枠: 無い種類は止める', rc == 1 and 'ありません' in out, out)
    rc, out = claude('work', 'start', '返事', '--at', '10:10')
    check('作業枠: 種類だけ押すと案件を引き継ぐ', rc == 0 and '連絡・返事｜' in out, out)
    rc, out = claude('work', 'end', '--at', '10:30', '--memo', 'うにさん')
    check('作業枠: 終える（メモ付き）', rc == 0 and '連絡・返事 を終える' in out and '20分' in out, out)
    rc, out = claude('work', 'edit', '--kind', '確認')
    check('作業枠: 後から種類を直す', rc == 0 and '記録を直す（kind・isBreak）' in out, out)
    app()
    logs = sorted([r for r in appdata().get('worklogs', []) if not r.get('deletedAt')], key=lambda r: r['startAt'])
    check('作業枠: アプリに 5 件（休憩 1・案件の引き継ぎ・メモ・直した種類）',
          len(logs) == 5 and [bool(r.get('isBreak')) for r in logs] == [False, False, True, False, False]
          and [r.get('kind') for r in logs] == ['編集・演出', '編集・演出', None, '編集・演出', '確認・チェック']
          and [r.get('projectId') for r in logs] == [None, x['id'], None, x['id'], x['id']]
          and logs[-1].get('memo') == 'うにさん' and all(r.get('endAt') for r in logs),
          json.dumps(logs, ensure_ascii=False))
    rc, out = claude('work', 'list')
    check('作業枠: list で作業・休憩・種類ごと', rc == 0 and '作業 80分・休憩 10分' in out and '編集・演出 60分' in out and '確認・チェック 20分' in out, out)
    rc, out = claude('work', 'list', '--week')
    check('作業枠: list --week', rc == 0 and '作業 80分・休憩 10分' in out, out)
    rc, out = claude('work', 'end')
    check('作業枠: 記録中が無ければ end は止める', rc == 1 and '記録中の作業がありません' in out, out)
    rc, out = claude('company')
    md = (Path(env['ANKEN_COMPANY']) / 'secretary' / 'anken-app.md')
    check('作業枠: company の anken-app.md に今日の合計と内訳', rc == 0 and md.exists() and '今日' in md.read_text(encoding='utf-8')
          and '作業 80分・休憩 10分' in md.read_text(encoding='utf-8') and '種類ごと' in md.read_text(encoding='utf-8'), out)

    test_billing(claude, app, appdata, link)

    # 請求書の用紙の見た目は、アプリと連携で同じ決まりを使う（D-242）
    root = Path(__file__).resolve().parents[2]
    paper = [f.read_text(encoding='utf-8').split('/* 用紙ここから */')[1].split('/* 用紙ここまで */')[0] for f in (root / 'style.css', root / 'tools' / 'claude-link' / 'anken.py')]
    check('用紙: アプリと連携の配置の決まりが同じ', paper[0] == paper[1])

    print(f'\n{sum(OK)}/{len(OK)} OK  （一時フォルダ {tmp}）')
    return 0 if all(OK) else 1


if __name__ == '__main__':
    sys.exit(main())
