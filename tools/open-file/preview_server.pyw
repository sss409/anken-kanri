"""案件の詳細のプレビュー用に、この PC の動画をアプリのページへ渡す小さなサーバー（0.68.0）

アプリの「プレビューを出す」を押すと、受け口（open_file.pyw）が pythonw で裏に起こす。黒い窓は出ない。
守り：
  - 127.0.0.1 だけで待つ（ほかの端末からは届かない）。Host も確かめる
  - 合言葉（起動ごとの乱数）は、案件管理アプリのページにだけ渡す。動画は合言葉が無いと渡さない
  - 渡すのは、ドライブから始まるパスの動画だけ。読むだけで、書き換えはしない
/videos は、案件の最新の動画（自動編集の版・提出・書き出し）の一覧を返す。探すのは tools/claude-link/anken_videos.py。
しばらく使われないか、このサーバーの元のファイルが新しくなったら、自分で終わる（次に使う時に新しい方が起きる）。
"""
import json
import re
import secrets
import socket
import sys
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, urlsplit

VERSION = '1.1.0'
PORT = 8097
IDLE_SECONDS = 6 * 3600
CHUNK = 256 * 1024
LINK_DIR = Path(__file__).resolve().parent.parent / 'claude-link'
SOURCES = [Path(__file__).resolve(), *(LINK_DIR / n for n in ('anken.py', 'anken_bills.py', 'anken_videos.py'))]
FRESH_SECONDS = 60  # 使っている間は、元のファイルが新しくなっても終わらない
FIND_LOCK = threading.Lock()
# 案件管理アプリのページ（公開しているページと、この PC の確認用）
ORIGINS = {'https://sss409.github.io'} | {f'http://{h}:{p}' for h in ('localhost', '127.0.0.1') for p in (8770, 8771)}
# .mov も中身はたいてい H.264 なので、ブラウザが再生を試せるよう mp4 として渡す
TYPES = {'.mp4': 'video/mp4', '.m4v': 'video/mp4', '.mov': 'video/mp4', '.webm': 'video/webm'}


def check_video(path: str) -> str:
    """渡してよければ空、だめなら理由を返す"""
    if len(path) < 3 or not path[0].isalpha() or path[1:3] not in (':\\', ':/'):
        return 'ドライブから始まるパスではない'
    if Path(path).suffix.lower() not in TYPES:
        return '動画ではない'
    return '' if Path(path).is_file() else '見つからない'


def find_videos(pid: str) -> list[dict] | None:
    """案件の動画を新しい順に。知らない案件なら None。読み込みは初めて聞かれた時だけ（再生だけなら要らない）"""
    with FIND_LOCK:
        if str(LINK_DIR) not in sys.path:
            sys.path.insert(0, str(LINK_DIR))
        import anken_videos
        return anken_videos.latest_videos(pid)


def source_stamp() -> list[int]:
    return [p.stat().st_mtime_ns if p.is_file() else 0 for p in SOURCES]


def parse_range(header: str | None, size: int) -> tuple[int, int] | None:
    """Range の見出し → (始め, 終わり)。範囲の外なら None。見出しが無い・読めない時は全部"""
    whole = (0, size - 1)
    if not header or not header.startswith('bytes=') or ',' in header:
        return whole
    first, _, last = header[6:].strip().partition('-')
    if not (first or last) or not (first + last).isdecimal():
        return whole
    if not first:
        return (max(0, size - int(last)), size - 1) if int(last) and size else None
    start, end = int(first), min(int(last), size - 1) if last else size - 1
    return (start, end) if start <= end else None


class PreviewServer(ThreadingHTTPServer):
    daemon_threads = True
    allow_reuse_address = False  # Windows では、同じポートに 2 つ立ってしまうのを防ぐ

    def __init__(self, port: int = PORT):
        self.token = secrets.token_urlsafe(24)
        self.last_used = time.monotonic()
        super().__init__(('127.0.0.1', port), Handler)

    def server_bind(self) -> None:
        if hasattr(socket, 'SO_EXCLUSIVEADDRUSE'):
            self.socket.setsockopt(socket.SOL_SOCKET, socket.SO_EXCLUSIVEADDRUSE, 1)
        super().server_bind()

    def handle_error(self, request, client_address) -> None:
        """途中で閉じた接続などは黙って捨てる（pythonw には書き出す先が無い）"""

    def stop_when_idle(self, limit: float = IDLE_SECONDS, every: float = 60) -> None:
        """使われない時間が続くか、元のファイルが新しくなったら終わる"""
        stamp = source_stamp()
        while (idle := time.monotonic() - self.last_used) < limit:
            if idle > FRESH_SECONDS and source_stamp() != stamp:
                break
            time.sleep(every)
        self.shutdown()


class Handler(BaseHTTPRequestHandler):
    protocol_version = 'HTTP/1.1'
    timeout = 60

    def log_message(self, *args) -> None:
        """記録は残さない"""

    def allowed_origin(self) -> str:
        origin = self.headers.get('Origin', '')
        return origin if origin in ORIGINS else ''

    def allowed_host(self) -> bool:
        port = self.server.server_address[1]
        return self.headers.get('Host') in (f'127.0.0.1:{port}', f'localhost:{port}')

    def send_head(self, code: int, headers: dict) -> None:
        self.send_response(code)
        for name, value in headers.items():
            self.send_header(name, str(value))
        if self.allowed_origin():
            self.send_header('Access-Control-Allow-Origin', self.allowed_origin())
        self.send_header('Vary', 'Origin')
        self.send_header('X-Content-Type-Options', 'nosniff')
        self.send_header('Cache-Control', 'no-store')
        self.end_headers()

    def send_json(self, code: int, data: dict) -> None:
        body = json.dumps(data, ensure_ascii=False).encode('utf-8')
        self.send_head(code, {'Content-Type': 'application/json; charset=utf-8', 'Content-Length': len(body)})
        if self.command != 'HEAD':
            self.wfile.write(body)

    def do_OPTIONS(self) -> None:
        if not (self.allowed_host() and self.allowed_origin()):
            self.send_json(403, {'error': '許していないページ'})
            return
        self.send_head(204, {'Access-Control-Allow-Methods': 'GET, HEAD', 'Access-Control-Allow-Private-Network': 'true', 'Content-Length': 0})

    def do_HEAD(self) -> None:
        self.do_GET()

    def do_GET(self) -> None:
        if not self.allowed_host():
            self.send_json(403, {'error': '許していない宛先'})
            return
        url = urlsplit(self.path)
        if url.path == '/status':
            self.send_status()
        elif url.path == '/video':
            self.send_video(parse_qs(url.query))
        elif url.path == '/videos':
            self.send_list(parse_qs(url.query))
        else:
            self.send_json(404, {'error': '無い場所'})

    def send_status(self) -> None:
        if not self.allowed_origin():
            self.send_json(403, {'error': '許していないページ'})
            return
        self.server.last_used = time.monotonic()
        self.send_json(200, {'version': VERSION, 'token': self.server.token})

    def check_token(self, query: dict) -> bool:
        ok = secrets.compare_digest(query.get('t', [''])[0].encode(), self.server.token.encode())
        if not ok:
            self.send_json(403, {'error': '合言葉が違う'})
        return ok

    def send_list(self, query: dict) -> None:
        pid = query.get('id', [''])[0]
        if not self.check_token(query):
            return
        if not re.fullmatch(r'[\w-]{1,64}', pid):
            self.send_json(400, {'error': '案件の id ではない'})
            return
        self.server.last_used = time.monotonic()
        try:
            videos = find_videos(pid)
        except Exception as e:  # 写しがまだ無い・ドライブが外れているなど。一覧だけ諦めて、再生は続ける
            self.send_json(500, {'error': f'{type(e).__name__}: {e}'})
            return
        if videos is None:
            self.send_json(404, {'error': '写しにまだ無い案件'})
            return
        self.send_json(200, {'videos': videos})

    def send_video(self, query: dict) -> None:
        path = query.get('path', [''])[0]
        if not self.check_token(query):
            return
        why = check_video(path)
        if why:
            self.send_json(404, {'error': why})
            return
        self.server.last_used = time.monotonic()
        with open(path, 'rb') as f:
            size = f.seek(0, 2)
            span = parse_range(self.headers.get('Range'), size)
            if span is None:
                self.send_head(416, {'Content-Range': f'bytes */{size}', 'Content-Length': 0})
                return
            start, end = span
            head = {'Content-Type': TYPES[Path(path).suffix.lower()], 'Accept-Ranges': 'bytes', 'Content-Length': end - start + 1}
            if self.headers.get('Range'):
                head['Content-Range'] = f'bytes {start}-{end}/{size}'
            self.send_head(206 if self.headers.get('Range') else 200, head)
            if self.command != 'HEAD':
                self.copy_part(f, start, end - start + 1)

    def copy_part(self, f, start: int, left: int) -> None:
        f.seek(start)
        while left > 0:
            data = f.read(min(CHUNK, left))
            if not data:
                self.close_connection = True
                return
            self.wfile.write(data)
            self.server.last_used = time.monotonic()
            left -= len(data)


def main() -> int:
    try:
        server = PreviewServer()
    except OSError:
        return 1  # もう動いている（か、ポートがふさがっている）
    threading.Thread(target=server.stop_when_idle, daemon=True).start()
    server.serve_forever()
    return 0


if __name__ == '__main__':
    sys.exit(main())
