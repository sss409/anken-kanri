"""公開リポジトリに個人情報が混ざっていないか調べる。

このリポジトリは誰でも見られる。クライアント・編集者の名前、自分の名前・電話・住所・口座、案件名、動画の題などを
アプリの実データ（PC の中の写し）から読み、git のファイルと突き合わせる。言葉の一覧はこのファイルに書かない。

  python tools/check_private.py            今のファイル（git が見ている物）を調べる
  python tools/check_private.py --staged   これからコミットする中身を調べる（コミットの前に自動で動く）
  python tools/check_private.py --history  過去の履歴も全部調べる（コミットの文も）
  python tools/check_private.py --install  コミットと push の前に自動で動くようにする（この PC だけ）
  python tools/check_private.py --push     push の前のフックから呼ばれる（送るコミットの中身と文・枝とタグの名前）

見つかれば 1、実データが読めず調べられない時は 2 で終わる（どちらもコミットは止まる）。
足したい言葉は <.company>/.anken/private_words.txt に 1 行 1 つ（「-言葉」で、見つけても良い言葉にできる）。
"""
import re
import subprocess
import sys
import unicodedata
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / 'tools' / 'claude-link'))
import anken  # noqa: E402

EXTRA = anken.WORK / 'private_words.txt'
SEEN = anken.WORK / 'private_seen.txt'  # 前に実データにあった言葉（アプリから消しても調べ続ける。自動で足す）
KEEP = ('名前', 'リンク', '案件名', '動画の題', '動画')
SKIP = ('js/vendor/',)
BINARY_OK = ('icons/',)  # 中身を字で調べられない物を置いてよい所
NO_BLOB = '0' * 40
# 例として使ってよい形（000-0000 など）は patterns() の後で除く
PATTERNS = {
    'メール': r'[A-Za-z0-9._%+-]+@(?!users[.]noreply[.]github[.]com|anthropic\.com|example\.)[A-Za-z0-9-]+\.[A-Za-z]{2,}',
    '電話': r'(?<![\d-])0\d{1,3}-\d{2,4}-\d{4}(?!\d)',
    '郵便番号': r'〒\s?\d{3}-\d{4}',
    '登録番号': r'(?<![A-Za-z0-9])T\d{13}(?!\d)',
    'PC の利用者': r'[Uu]sers[\\/]+(?!Public|<|\$|%)[A-Za-z0-9._-]+',
    'チャンネル': r'(?<![A-Za-z0-9_-])UC[A-Za-z0-9_-]{22}(?![A-Za-z0-9_-])',
}
PLACEHOLDER = re.compile(r'0{3}-0{4}')  # 見本の番号


def flat(s) -> str:
    return unicodedata.normalize('NFKC', str(s)).casefold()


def git(*args) -> bytes:
    r = subprocess.run(['git', *args], cwd=ROOT, capture_output=True, creationflags=getattr(subprocess, 'CREATE_NO_WINDOW', 0))
    if r.returncode:
        raise SystemExit(f'git {args[0]} に失敗しました: {r.stderr.decode("utf-8", "replace").strip()}')
    return r.stdout


def private_words(data: dict) -> dict:
    """言葉 → 種類。短すぎて普通の文にも出る物は入れない"""
    st = data.get('settings') or {}
    out = {}

    def put(kind, value, least):
        s = flat(value or '').strip()
        if len(s) >= least and not (s.isdigit() and len(s) < 6):
            out.setdefault(s, kind)

    names = [p.get('client') for p in data['projects']] + [p.get('editor') for p in data['projects']]
    for key in ('clientPrices', 'clientColors', 'clientLinks', 'clientIconFrom', 'clientFolders', 'clientVideos', 'billingRules', 'honorifics', 'addressees', 'billOptions'):
        names += list(st.get(key) or {})
    names += list((st.get('addressees') or {}).values()) + list(st.get('editors') or []) + [st.get('myName')]
    names += [v.get('editor') for v in (st.get('clientPrices') or {}).values()]
    for n in names:
        put('名前', n, 2)
        for part in re.split(r'[\s　・]+', str(n or '')):
            put('名前', part, 3)
    put('電話', st.get('myTel'), 8)
    put('メール', st.get('myMail'), 6)
    for v in (st.get('myAddressInfo') or {}).values():
        put('住所', v, 4)
    for v in (st.get('bankInfo') or {}).values():
        put('口座', v, 4)
    for links in (st.get('clientLinks') or {}).values():
        for url in (links or {}).values():
            put('リンク', str(url or '').rstrip('/').split('/')[-1].lstrip('@'), 4)
    for p in data['projects']:
        put('案件名', p.get('title'), 5)
        for v in list((p.get('published') or {}).values()) + ((p.get('publishCheck') or {}).get('cands') or []):
            if isinstance(v, dict):
                put('動画', v.get('id'), 8)
    for rows in (st.get('clientVideos') or {}).values():
        for v in rows:
            put('動画の題', v.get('title'), 6)
            put('動画', v.get('id'), 8)
    remember(out)
    if EXTRA.exists():
        for line in EXTRA.read_text(encoding='utf-8-sig').splitlines():
            word = line.strip()
            if word.startswith('-'):
                out.pop(flat(word[1:]), None)
            elif word:
                out[flat(word)] = '足した言葉'
    return out


def remember(out: dict) -> None:
    """今までに見た言葉を out に足し、新しい言葉を控える"""
    rows = SEEN.read_text(encoding='utf-8').splitlines() if SEEN.exists() else []
    seen = {w: kind for kind, _, w in (row.partition('\t') for row in rows) if w}
    new = [f'{kind}\t{w}' for w, kind in out.items() if kind in KEEP and w not in seen and '\n' not in w]
    if new:
        with SEEN.open('a', encoding='utf-8', newline='\n') as f:
            f.write('\n'.join(new) + '\n')
    for w, kind in seen.items():
        out.setdefault(w, kind)


def scan_blob(name: str, path: str, raw: bytes, words: dict) -> list:
    hits = scan(name, path, words)
    if b'\0' not in raw:
        return hits + scan(name, raw.decode('utf-8', 'replace'), words)
    return hits if path.startswith(BINARY_OK) else hits + [(name, 0, '中身を調べられないファイル', path)]


def scan(name: str, text: str, words: dict) -> list:
    hits = []
    for no, line in enumerate(text.splitlines(), 1):
        low = flat(line)
        found = [(kind, w) for w, kind in words.items() if w in low]
        found += [(kind, m.group()) for kind, rx in PATTERNS.items() for m in re.finditer(rx, line) if not PLACEHOLDER.search(m.group())]
        hits += [(name, no, kind, w) for kind, w in found]
    return hits


def scan_files(words: dict, staged: bool) -> list:
    args = ('diff', '--cached', '--name-only', '--diff-filter=ACMR', '-z') if staged else ('ls-files', '-z')
    hits = []
    for f in filter(None, git(*args).decode('utf-8').split('\0')):
        if f.startswith(SKIP):
            continue
        raw = git('show', f':{f}') if staged else (ROOT / f).read_bytes() if (ROOT / f).exists() else b''
        hits += scan_blob(f, f, raw, words)
    return hits


def scan_commits(words: dict, *revs) -> list:
    """revs で選んだコミットの、どの版かに 1 度でもあった中身・作者・コミットの文"""
    hits = []
    for line in git('rev-list', '--objects', *revs).decode('utf-8', 'replace').splitlines():
        sha, _, path = line.partition(' ')
        if not path or path.startswith(SKIP) or git('cat-file', '-t', sha).strip() != b'blob':
            continue
        hits += scan_blob(f'{sha[:8]} {path}', path, git('cat-file', 'blob', sha), words)
    log = git('log', '--format=%h %an %ae %cn %ce %B', *revs).decode('utf-8', 'replace')
    return hits + scan('コミットの文', log, words)


def scan_push(words: dict) -> list:
    """git が渡す「手元の名前 手元の番号 送り先の名前 送り先の番号」の行から、まだ公開していない物を全部調べる"""
    hits = []
    for line in sys.stdin.read().splitlines():
        _, local, remote, _ = line.split()
        if local == NO_BLOB:  # 枝を消すだけ
            continue
        hits += scan('枝・タグの名前', remote, words)
        if git('cat-file', '-t', local).strip() == b'tag':
            hits += scan(remote, git('cat-file', 'tag', local).decode('utf-8', 'replace'), words)
        hits += scan_commits(words, local, '--not', '--remotes=origin')
        # 送る先端は全部見る（後から増えたクライアントの名前が、前からある文に入っていないか）
        hits += scan_commits(words, '--no-walk', local)
    return hits


def install() -> None:
    folder = Path(git('rev-parse', '--git-path', 'hooks').decode('utf-8').strip())
    for name, mode in (('pre-commit', '--staged'), ('pre-push', '--push')):
        hook = ROOT / folder / name
        if hook.exists() and 'check_private.py' not in hook.read_text(encoding='utf-8'):
            raise SystemExit(f'{hook} が既にあるので、上書きしません')
        hook.parent.mkdir(exist_ok=True)
        hook.write_text(f'#!/bin/sh\nexec python tools/check_private.py {mode}\n', encoding='utf-8', newline='\n')
    print('✓ コミットと push の前に自動で調べます')


def find_hits(words: dict) -> list:
    if '--push' in sys.argv:
        return scan_push(words)
    if '--history' in sys.argv:
        return scan_commits(words, '--branches', '--tags', '--remotes')
    return scan_files(words, '--staged' in sys.argv)


def main() -> int:
    sys.stdout.reconfigure(encoding='utf-8')
    if '--install' in sys.argv:
        install()
        return 0
    try:
        words = private_words(anken.load_mirror()['data'])
    except (anken.Stop, OSError, KeyError) as e:
        print(f'⚠ 実データが読めないので、個人情報が無いか調べられません（{e}）')
        return 2
    hits = find_hits(words)
    for name, no, kind, w in hits:
        print(f'⚠ {name}:{no} {kind}「{w}」')
    print(f'個人情報らしい物 {len(hits)} 件' if hits else '✓ 個人情報は見つかりません')
    return 1 if hits else 0


if __name__ == '__main__':
    sys.exit(main())
