"""案件管理アプリの「開く」の受け口（anken-open: のリンクを受けて、PC のファイルを既定のアプリで開く）

Windows に anken-open: を登録すると（install.ps1）、ブラウザでリンクを押した時に pythonw がこれを起こす。
黒い窓を出さないため pythonw で動かし、開くのは os.startfile（ダブルクリックと同じ）。
どのサイトからでもリンクは作れるので、開くのはローカルのドライブにある、決めた種類のファイルとフォルダだけ。
"""
import os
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


def main() -> int:
    if len(sys.argv) < 2:
        return 1
    path = path_from_url(sys.argv[1])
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
