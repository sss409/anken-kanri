"""プレビュー用のサーバー（preview_server.pyw）を、空いているポートで動かして確かめる。

  python tools/open-file/test_preview_server.py
"""
import http.client
import importlib.machinery
import importlib.util
import json
import tempfile
import threading
import unittest
from pathlib import Path
from unittest import mock
from urllib.parse import urlencode

SRC = Path(__file__).with_name('preview_server.pyw')
loader = importlib.machinery.SourceFileLoader('preview_server', str(SRC))
ps = importlib.util.module_from_spec(importlib.util.spec_from_loader('preview_server', loader))
loader.exec_module(ps)

APP = 'https://sss409.github.io'
DATA = bytes(range(256)) * 40


class Preview(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.video = Path(tmp.name) / '【初稿】見本 & 100%.mp4'
        self.video.write_bytes(DATA)
        self.secret = Path(tmp.name) / 'メモ.txt'
        self.secret.write_text('x', encoding='utf-8')
        self.server = ps.PreviewServer(0)
        threading.Thread(target=self.server.serve_forever, daemon=True).start()
        self.addCleanup(self.server.server_close)
        self.addCleanup(self.server.shutdown)
        self.port = self.server.server_address[1]

    def get(self, path, method='GET', **headers):
        con = http.client.HTTPConnection('127.0.0.1', self.port, timeout=5)
        self.addCleanup(con.close)
        con.request(method, path, headers=headers)
        res = con.getresponse()
        return res, res.read()

    def video_url(self, path=None, token=None):
        return '/video?' + urlencode({'t': token or self.server.token, 'path': str(path or self.video)})

    def test_token_only_for_app(self):
        res, body = self.get('/status', Origin=APP)
        self.assertEqual((res.status, json.loads(body)['token']), (200, self.server.token))
        self.assertEqual(res.getheader('Access-Control-Allow-Origin'), APP)
        for headers in ({}, {'Origin': 'https://example.com'}, {'Origin': 'null'}, {'Origin': APP + '.example.com'}):
            res, body = self.get('/status', **headers)
            self.assertEqual(res.status, 403)
            self.assertNotIn(self.server.token.encode(), body)
            self.assertIsNone(res.getheader('Access-Control-Allow-Origin'))

    def test_other_host_name(self):
        res, _ = self.get('/status', Origin=APP, Host='example.com')
        self.assertEqual(res.status, 403)

    def test_preflight(self):
        res, _ = self.get('/status', 'OPTIONS', Origin=APP)
        self.assertEqual((res.status, res.getheader('Access-Control-Allow-Private-Network')), (204, 'true'))
        self.assertEqual(self.get('/status', 'OPTIONS', Origin='https://example.com')[0].status, 403)

    def test_whole_and_part(self):
        res, body = self.get(self.video_url())
        self.assertEqual((res.status, body, res.getheader('Content-Type')), (200, DATA, 'video/mp4'))
        for ask, part in (('bytes=100-199', DATA[100:200]), ('bytes=10000-', DATA[10000:]), ('bytes=-5', DATA[-5:]), ('bytes=0-999999', DATA)):
            res, body = self.get(self.video_url(), Range=ask)
            self.assertEqual((res.status, body), (206, part), ask)
        self.assertEqual(self.get(self.video_url(), Range='bytes=999999-')[0].status, 416)
        res, body = self.get(self.video_url(), 'HEAD')
        self.assertEqual((res.status, res.getheader('Content-Length'), body), (200, str(len(DATA)), b''))

    def test_refuse(self):
        self.assertEqual(self.get(self.video_url(token='x'))[0].status, 403)
        self.assertEqual(self.get(self.video_url(token='あ'))[0].status, 403)
        for path in (self.secret, self.video.with_name('無い.mp4'), r'\\server\share\a.mp4', 'a.mp4', self.video.parent):
            self.assertEqual(self.get(self.video_url(path))[0].status, 404, path)
        self.assertEqual(self.get('/')[0].status, 404)

    def test_videos(self):
        def ask(pid, token=None):
            res, body = self.get('/videos?' + urlencode({'t': token or self.server.token, 'id': pid}), Origin=APP)
            return res.status, json.loads(body)
        with mock.patch.object(ps, 'find_videos', return_value=[{'path': 'E:\\見本.mp4'}]) as find:
            self.assertEqual(ask('t1'), (200, {'videos': [{'path': 'E:\\見本.mp4'}]}))
            self.assertEqual(ask('t1', 'x')[0], 403)
            self.assertEqual(ask('../t1')[0], 400)
            find.assert_called_once_with('t1')
        with mock.patch.object(ps, 'find_videos', return_value=None):
            self.assertEqual(ask('t1')[0], 404)
        with mock.patch.object(ps, 'find_videos', side_effect=OSError('無い')):
            self.assertEqual(ask('t1')[0], 500)

    def test_stops_when_source_changes(self):
        server = ps.PreviewServer(0)
        self.addCleanup(server.server_close)
        t = threading.Thread(target=server.serve_forever, daemon=True)
        t.start()
        with mock.patch.object(ps, 'FRESH_SECONDS', 0), mock.patch.object(ps, 'source_stamp', side_effect=[[1], [1], [2]]):
            server.stop_when_idle(limit=60, every=0.02)
        t.join(5)
        self.assertFalse(t.is_alive())

    def test_only_one(self):
        with self.assertRaises(OSError):
            ps.PreviewServer(self.port)

    def test_stops_when_idle(self):
        server = ps.PreviewServer(0)
        self.addCleanup(server.server_close)
        t = threading.Thread(target=server.serve_forever, daemon=True)
        t.start()
        server.stop_when_idle(limit=0.05, every=0.02)
        t.join(5)
        self.assertFalse(t.is_alive())


if __name__ == '__main__':
    unittest.main()
