"""画面を開かずにできる検査を、同時に全部回す。画面の検査は .claude/skills/verify/SKILL.md の手順でする。

  python tools/verify.py

1 つでも NG があれば 1 で終わる。「調べられない」は、この PC の実データが無い所（クラウドなど）で出る。
"""
import re
import subprocess
import sys
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
LIMIT = 180  # 1 つの検査の時間の上限（秒）
NO_WINDOW = getattr(subprocess, 'CREATE_NO_WINDOW', 0)


def commands() -> dict:
    """名前 → 実行する命令。テストは test_*.py・test_*.cjs を置けば自動で入る。"""
    jobs = {'個人情報': [sys.executable, 'tools/check_private.py']}
    for f in sorted((ROOT / 'tools').rglob('test_*')):
        runner = {'.py': sys.executable, '.cjs': 'node'}.get(f.suffix)
        if runner:
            jobs[f.name] = [runner, str(f)]
    for f in [*sorted((ROOT / 'js').glob('*.js')), ROOT / 'sw.js']:
        jobs[f'文法 {f.name}'] = ['node', '--check', str(f)]
    return jobs


def run(cmd: list) -> tuple:
    try:
        r = subprocess.run(cmd, cwd=ROOT, capture_output=True, timeout=LIMIT, creationflags=NO_WINDOW)
    except subprocess.TimeoutExpired:
        return 1, f'{LIMIT} 秒で終わらない'
    except FileNotFoundError:
        return 1, f'{cmd[0]} が入っていない'
    return r.returncode, (r.stdout + r.stderr).decode('utf-8', 'replace').strip()


def check_version() -> tuple:
    """アプリの版と、変更履歴の一番上の版が同じか。"""
    app = re.search(r"APP_VERSION = '([\d.]+)'", (ROOT / 'js/app.js').read_text(encoding='utf-8'))
    log = re.search(r'^## ([\d.]+)', (ROOT / 'CHANGELOG.md').read_text(encoding='utf-8'), re.M)
    got = [m.group(1) if m else 'なし' for m in (app, log)]
    return int(got[0] != got[1] or 'なし' in got), f'app.js は {got[0]}・CHANGELOG.md は {got[1]}'


def main() -> int:
    sys.stdout.reconfigure(encoding='utf-8')
    jobs = commands()
    with ThreadPoolExecutor(max_workers=4) as pool:
        results = dict(zip(jobs, pool.map(run, jobs.values())))
    results['版の番号'] = check_version()
    bad = 0
    for name, (code, out) in results.items():
        unknown = name == '個人情報' and code == 2
        bad += bool(code) and not unknown
        print(f"{'OK' if not code else '調べられない' if unknown else 'NG'}  {name}")
        if code:
            print('    ' + '\n    '.join(out.splitlines()[-15:]))
    print(f'NG {bad} 件 / {len(results)} 件')
    return int(bad > 0)


if __name__ == '__main__':
    sys.exit(main())
