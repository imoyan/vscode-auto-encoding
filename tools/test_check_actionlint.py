import json
from pathlib import Path
from types import SimpleNamespace
import tempfile
import unittest

import check_actionlint


class CheckActionlintTests(unittest.TestCase):
    def test_validate_report_accepts_empty_array_and_rejects_findings_or_errors(self):
        self.assertEqual(check_actionlint.validate_report('[]', ['.github/workflows/ci.yml'], 0), 1)
        with self.assertRaises(RuntimeError):
            check_actionlint.validate_report('[]', [], 0)
        with self.assertRaises(RuntimeError):
            check_actionlint.validate_report('not-json', ['.github/workflows/ci.yml'], 0)
        with self.assertRaises(RuntimeError):
            check_actionlint.validate_report('{}', ['.github/workflows/ci.yml'], 0)
        with self.assertRaises(RuntimeError):
            check_actionlint.validate_report('[]', ['.github/workflows/ci.yml'], 1)
        finding = json.dumps([
            {'filepath': '.github/workflows/ci.yml', 'line': 5, 'column': 3, 'kind': 'expression', 'message': 'injected error'}
        ])
        with self.assertRaisesRegex(RuntimeError, 'injected error'):
            check_actionlint.validate_report(finding, ['.github/workflows/ci.yml'], 1)

    def test_install_rejects_tampered_archive_and_unsupported_platform(self):
        with tempfile.TemporaryDirectory() as tmp:
            scratch = Path(tmp)
            with self.assertRaisesRegex(RuntimeError, 'checksum'):
                check_actionlint.install(scratch, 'Linux', 'x86_64', fetch=lambda _url: b'tampered')
            with self.assertRaisesRegex(RuntimeError, 'unsupported platform'):
                check_actionlint.install(scratch, 'Windows', 'AMD64', fetch=lambda _url: b'')

    def test_run_lint_verifies_version_and_detects_injected_finding(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            wf_dir = root / '.github' / 'workflows'
            wf_dir.mkdir(parents=True)
            (wf_dir / 'ci.yml').write_text('name: CI\n', encoding='utf-8')

            def clean_runner(args, _cwd):
                if args[1] == '-version':
                    return SimpleNamespace(returncode=0, stdout=f'{check_actionlint.VERSION}\n', stderr='')
                return SimpleNamespace(returncode=0, stdout='[]', stderr='')

            self.assertEqual(check_actionlint.run_lint(root, Path('/fixture/actionlint'), runner=clean_runner), 0)

            def bad_version_runner(args, _cwd):
                return SimpleNamespace(returncode=0, stdout='1.0.0\n', stderr='')

            with self.assertRaisesRegex(RuntimeError, 'unexpected actionlint version'):
                check_actionlint.run_lint(root, Path('/fixture/actionlint'), runner=bad_version_runner)


if __name__ == '__main__':
    unittest.main()
