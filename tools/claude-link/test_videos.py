"""案件の最新の動画の探し方（anken_videos.py）を、仮のフォルダで確かめる。

  python tools/claude-link/test_videos.py
"""
import os
import tempfile
import unittest
from pathlib import Path
from unittest import mock

import anken_videos as av


def put(path: Path, at: int, data: str = '') -> Path:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(data or str(path), encoding='utf-8')
    os.utime(path, (1_800_000_000 + at * 60,) * 2)
    return path


class Videos(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.tmp = Path(tmp.name)

    def test_work_picks_newest_of_each_version(self):
        put(self.tmp / 'v001' / '確認.mp4', 1)
        put(self.tmp / 'v002' / '確認.mp4', 2)
        put(self.tmp / 'v002' / '確認_演出.mp4', 3)
        put(self.tmp / 'v002' / '前後の比べ_v001_v002.mp4', 4)
        put(self.tmp / 'v002_試し1' / '確認.mp4', 5)
        put(self.tmp / 'tmp' / 's1.mp4', 6)
        (self.tmp / 'v003').mkdir()
        self.assertEqual([(x['label'], x['name']) for x in av.work_videos(self.tmp)],
                         [('自動編集 v002', '確認_演出.mp4'), ('自動編集 v001', '確認.mp4')])

    def test_export_beside_project(self):
        put(self.tmp / '①見本の案件.mp4', 1)
        put(self.tmp / '別の動画.mp4', 2)
        p = {'title': '①見本の案件', 'projectFile': str(self.tmp / '①見本の案件.prproj')}
        self.assertEqual([x['name'] for x in av.export_videos(p)], ['①見本の案件.mp4'])
        self.assertEqual(av.export_videos({'title': '見本'}), [])

    def test_newest_first_and_copies_once(self):
        work = self.tmp / 'sample-1'
        put(work / 'v001' / '確認.mp4', 1, '同じ')
        put(work / 'v002' / '確認.mp4', 9)
        sent = av.item(put(self.tmp / '【初稿】見本.mp4', 1, '同じ'), '初稿', 'delivery')
        v = {'projects': {'a': {'id': 'a', 'title': '見本'}}}
        with mock.patch.multiple(av.anken, load_mirror=dict, load_inbox=dict, view=lambda m, ib: v,
                                 autoedit_links=lambda ps: {work: 'a', self.tmp / '無い': 'b'}), \
                mock.patch.object(av, 'delivered_videos', return_value=[sent]):
            self.assertEqual([x['label'] for x in av.latest_videos('a')], ['自動編集 v002', '初稿'])
            self.assertIsNone(av.latest_videos('無い'))


if __name__ == '__main__':
    unittest.main()
