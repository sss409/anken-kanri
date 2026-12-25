"""案件管理アプリの「開く」の受け口（anken-open: のリンクを受けて、PC のファイルを既定のアプリで開く）

Windows に anken-open: を登録すると（install.ps1）、ブラウザでリンクを押した時に pythonw がこれを起こす。
黒い窓を出さないため pythonw で動かし、開くのは os.startfile（ダブルクリックと同じ）。
どのサイトからでもリンクは作れるので、開くのはローカルのドライブにある、決めた種類のファイルとフォルダだけ。

「配信」タブの「起動する」だけは別で、anken-open:archive-server を受けると、この PC の配信サーバーを起こす。
起こす物は archive-server.txt（この PC だけ・git に入れない）に書いた 1 つに決まっていて、リンクからは変えられない。
anken-open:preview-server は、案件の詳細のプレビュー用のサーバー（同じフォルダの preview_server.pyw）を起こす。
"""
import os
import subprocess
import sys
import time
from pathlib import Path
from urllib.parse import unquote

# 開いてよい種類（実行できる物は入れない）
ALLOWED = {
    '.prproj', '.psd', '.psb', '.aep', '.aet', '.ai', '.mogrt',
    '.mp4', '.mov', '.mkv', '.wav', '.mp3', '.png', '.jpg', '.jpeg',
    '.srt', '.txt', '.md', '.pdf', '.csv', '.xlsx',
}
LOG = Path(__file__).with_name('open_file.log')
# Claude の Adobe を後ろへ送る見張り（keep_behind.ps1）に「オーナーが開いた」と知らせる印（期限の秒）
FRONT_FILE = Path(os.environ.get('TEMP', '')) / 'keep_behind.front'
FRONT_SECONDS = 120
# 「配信」タブの「起動する」で起こす .vbs のパスを 1 行で書いておく
SERVER_WORD = 'archive-server'
SERVER_FILE = Path(__file__).with_name('archive-server.txt')
# 案件の詳細の「プレビューを出す」で起こす物
PREVIEW_WORD = 'preview-server'
PREVIEW_FILE = Path(__file__).with_name('preview_server.pyw')


def log(msg: str) -> None:
    """何を開いたか・断ったかを残す（古い物は 200 行で切る）"""
    try:
        lines = LOG.read_text(encoding='utf-8').splitlines()[-199:] if LOG.exists() else []
        lines.append(f'{time.strftime("%Y-%m-%d %H:%M:%S")} {msg}')
        LOG.write_text('\n'.join(lines) + '\n', encoding='utf-8')
    except OSError:
        pass


def path_from_url(url: str) -> str:
    """anken-open:<URL エンコードしたパス> からパスを取り出す"""
    rest = url.split(':', 1)[1] if url.lower().startswith('anken-open:') else url
    return unquote(rest.lstrip('/') if rest.startswith('//') else rest).strip().strip('"')


def check(path: str) -> str:
    """開いてよければ空、だめなら理由を返す"""
    if len(path) < 3 or path[1:3] not in (':\\', ':/'):
        return 'ドライブから始まるパスではない（ネットワーク上の場所は開かない）'
    p = Path(path)
    if not p.exists():
        return '見つからない'
    if p.is_file() and p.suffix.lower() not in ALLOWED:
        return f'開かない種類（{p.suffix}）'
    return ''


def start_server() -> int:
    """配信サーバーを裏で起こす（古い版が動いていて手が空いていれば、向こうが自分で入れ替える）"""
    try:
        vbs = Path(SERVER_FILE.read_text(encoding='utf-8-sig').strip().strip('"'))
    except OSError:
        log(f'配信サーバーの場所が決まっていない（{SERVER_FILE.name} が無い）')
        return 3
    if vbs.suffix.lower() != '.vbs' or not vbs.is_file():
        log(f'配信サーバーの場所が違う: {vbs}')
        return 3
    subprocess.Popen(['wscript.exe', str(vbs)], creationflags=getattr(subprocess, 'CREATE_NO_WINDOW', 0))
    log('配信サーバーを起こした')
    return 0


def start_preview() -> int:
    """プレビュー用のサーバーを裏で起こす（もう動いていれば、後から起きた方が自分で終わる）"""
    pythonw = Path(sys.executable).with_name('pythonw.exe')
    subprocess.Popen([str(pythonw), str(PREVIEW_FILE)], creationflags=getattr(subprocess, 'CREATE_NO_WINDOW', 0))
    log('プレビュー用のサーバーを起こした')
    return 0


def main() -> int:
    if len(sys.argv) < 2:
        return 1
    path = path_from_url(sys.argv[1])
    if path == SERVER_WORD:
        return start_server()
    if path == PREVIEW_WORD:
        return start_preview()
    why = check(path)
    if why:
        log(f'断った: {path}（{why}）')
        return 2
    try:
        FRONT_FILE.write_text(str(int(time.time()) + FRONT_SECONDS), encoding='utf-8')
    except OSError:
        pass
    os.startfile(path)  # noqa: S606 — 種類と場所を確かめた物だけをダブルクリックと同じに開く
    log(f'開いた: {path}')
    return 0


if __name__ == '__main__':
    sys.exit(main())
