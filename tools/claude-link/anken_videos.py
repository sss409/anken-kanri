"""案件の、いまこの PC にある動画を新しい順に出す（0.69.0。案件の詳細のプレビューが preview_server.pyw から使う）

  python tools/claude-link/anken_videos.py <案件 id>

見る所は 3 つ。どれも読むだけで、写しにも受け箱にも書かない。
  自動編集 … 作業フォルダの版フォルダ v001… の mp4（版ごとに新しい 1 本。案件との結び付けは anken.py の autoedit_links）
  提出     … 提出フォルダ（anken.py の find_deliveries。アプリへの同期を待たずに見る）
  書き出し … 案件の .prproj と同じフォルダにある、名前の合う動画
"""
from __future__ import annotations

import datetime as dt
import json
import re
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import anken  # noqa: E402

VERSION_DIR = re.compile(r'v\d{3}')
NOT_VERSION = re.compile(r'比べ|前後|控え|試し|途中|iter\d', re.I)  # 見比べ・途中の書き出しは、その版の動画ではない
KEEP_VERSIONS = 5
KEEP_EXPORTS = 3


def item(path: Path, label: str, kind: str) -> dict:
    st = path.stat()
    at = dt.datetime.fromtimestamp(st.st_mtime).strftime('%Y-%m-%dT%H:%M')
    return {'path': str(path), 'name': path.name, 'label': label, 'kind': kind, 'size': st.st_size, 'at': at}


def work_videos(folder: Path) -> list[dict]:
    """自動編集の作業フォルダの、版ごとの動画"""
    out = []
    for d in folder.iterdir():
        if not (d.is_dir() and VERSION_DIR.fullmatch(d.name)):
            continue
        files = [f for f in d.glob('*.mp4') if not NOT_VERSION.search(f.stem)]
        if files:
            out.append(item(max(files, key=lambda f: f.stat().st_mtime), f'自動編集 {d.name}', 'work'))
    return sorted(out, key=lambda x: x['at'], reverse=True)[:KEEP_VERSIONS]


def export_videos(p: dict) -> list[dict]:
    """案件の .prproj の隣に書き出した動画"""
    project = (p.get('projectFile') or '').strip()
    folder = Path(project).parent
    if not project or not folder.is_dir():
        return []
    files = [f for f in folder.iterdir() if f.suffix.lower() in anken.VIDEO_EXT and f.is_file() and anken.not_junk(f.name)
             and anken.pf_hit(anken.name_core(f.stem), p.get('title'))]
    return sorted((item(f, '書き出し', 'export') for f in files), key=lambda x: x['at'], reverse=True)[:KEEP_EXPORTS]


def delivered_videos(v: dict, p: dict) -> list[dict]:
    """提出フォルダの動画。同じクライアントの案件だけ渡す（どの案件の物かは、名前の近さを比べて決まる）"""
    if not p.get('client'):
        return []
    same = {k: x for k, x in v['projects'].items() if x.get('client') == p['client']}
    found, _ = anken.find_deliveries({**v, 'projects': same}, only_recent=False)
    return [{**x, 'kind': 'delivery'} for x in found.get(p['id'], [])]


def latest_videos(pid: str) -> list[dict] | None:
    """新しい順。写しにまだ無い案件なら None。同じ動画の写し（大きさと時刻が同じ）は、提出した方だけ残す"""
    v = anken.view(anken.load_mirror(), anken.load_inbox())
    p = v['projects'].get(pid)
    if not p:
        return None
    links = anken.autoedit_links(list(v['projects'].values()))
    works = [x for folder, owner in links.items() if owner == pid for x in work_videos(folder)]
    out, seen = [], set()
    for x in delivered_videos(v, p) + export_videos(p) + works:
        if (x['size'], x['at']) not in seen:
            seen.add((x['size'], x['at']))
            out.append(x)
    return sorted(out, key=lambda x: x['at'], reverse=True)


if __name__ == '__main__':
    print(json.dumps(latest_videos(sys.argv[1]), ensure_ascii=False, indent=1))
