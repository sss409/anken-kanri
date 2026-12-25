"""受け口（open_file.pyw）の「配信サーバーを起こす」を確かめる。本物のサーバーは起こさない。

  python tools/open-file/test_open_file.py
"""
import importlib.machinery
import importlib.util
import tempfile
import unittest
from pathlib import Path
from unittest import mock

SRC = Path(__file__).with_name('open_file.pyw')
loader = importlib.machinery.SourceFileLoader('open_file', str(SRC))
op = importlib.util.module_from_spec(importlib.util.spec_from_loader('open_file', loader))
loader.exec_module(op)


class StartServer(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.dir = Path(tmp.name)
        self.conf = self.dir / 'archive-server.txt'
        for name, value in (('SERVER_FILE', self.conf), ('LOG', self.dir / 'log.txt')):
            p = mock.patch.object(op, name, value)
            p.start()
            self.addCleanup(p.stop)

    def run_url(self, url):
        with mock.patch.object(op.sys, 'argv', ['open_file.pyw', url]), \
                mock.patch.object(op.subprocess, 'Popen') as popen, \
                mock.patch.object(op.os, 'startfile', create=True) as startfile:
            code = op.main()
        startfile.assert_not_called()
        return code, popen

    def test_starts_only_the_written_file(self):
        vbs = self.dir / '起動.vbs'
        vbs.write_text('', encoding='utf-8')
        self.conf.write_text(f'"{vbs}"\n', encoding='utf-8')
        code, popen = self.run_url('anken-open:archive-server')
        self.assertEqual(code, 0)
        self.assertEqual(popen.call_args.args[0], ['wscript.exe', str(vbs)])

    def test_no_setting(self):
        code, popen = self.run_url('anken-open:archive-server')
        self.assertEqual(code, 3)
        popen.assert_not_called()

    def test_not_vbs(self):
        exe = self.dir / 'x.exe'
        exe.write_text('', encoding='utf-8')
        self.conf.write_text(str(exe), encoding='utf-8')
        code, popen = self.run_url('anken-open:archive-server')
        self.assertEqual(code, 3)
        popen.assert_not_called()

    def test_link_cannot_choose_another(self):
        code, popen = self.run_url('anken-open:archive-server%20C:%5Cx.vbs')
        self.assertNotEqual(code, 0)
        popen.assert_not_called()

    def test_preview_server(self):
        code, popen = self.run_url('anken-open:preview-server')
        self.assertEqual(code, 0)
        exe, script = popen.call_args.args[0]
        self.assertEqual((Path(exe).name, script), ('pythonw.exe', str(op.PREVIEW_FILE)))
        self.assertTrue(op.PREVIEW_FILE.is_file())

    def test_folder_is_allowed(self):
        self.assertEqual(op.check(str(self.dir)), '')
        self.assertNotEqual(op.check(str(self.dir / '無い')), '')


if __name__ == '__main__':
    unittest.main()
