import unittest

from ci_scope import should_run_extension_checks


class CiScopeTests(unittest.TestCase):
    def test_skips_heavy_jobs_for_docs_templates_and_python_checks(self):
        self.assertFalse(
            should_run_extension_checks([
                "README.md",
                "README.ja.md",
                "CHANGELOG.md",
                "CONTRIBUTING.md",
                ".github/ISSUE_TEMPLATE/bug.yml",
                "tools/check_actionlint.py",
                "tools/test_check_actionlint.py",
                "tools/check_gitleaks.py",
                "tools/ci_scope.py",
            ])
        )

    def test_runs_heavy_jobs_for_extension_code_or_mixed_changes(self):
        self.assertTrue(should_run_extension_checks(["README.md", "src/extension.ts"]))
        self.assertTrue(should_run_extension_checks(["package.json"]))
        self.assertTrue(should_run_extension_checks([".github/workflows/ci.yml"]))
        self.assertTrue(should_run_extension_checks([]))
        self.assertTrue(should_run_extension_checks(None))


if __name__ == "__main__":
    unittest.main()
