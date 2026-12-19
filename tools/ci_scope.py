"""Classify changed paths to skip heavy CI jobs on non-extension edits."""

from __future__ import annotations

import json
import os
import subprocess
import sys

NON_EXTENSION_EXACT = frozenset({
    "README.md",
    "README.ja.md",
    "CHANGELOG.md",
    "CONTRIBUTING.md",
    "LICENSE",
    "SECURITY.md",
})
NON_EXTENSION_PREFIXES = (
    ".github/ISSUE_TEMPLATE/",
    ".github/PULL_REQUEST_TEMPLATE",
    "docs/",
)
NON_EXTENSION_TOOL_FILES = frozenset({
    "tools/check_actionlint.py",
    "tools/test_check_actionlint.py",
    "tools/check_gitleaks.py",
    "tools/test_check_gitleaks.py",
    "tools/ci_scope.py",
    "tools/test_ci_scope.py",
})


def should_run_extension_checks(paths: list[str] | None) -> bool:
    if not paths:
        return True
    for raw in paths:
        path = raw.strip().replace("\\", "/")
        if not path:
            continue
        if path in NON_EXTENSION_EXACT or path in NON_EXTENSION_TOOL_FILES:
            continue
        if path.startswith(NON_EXTENSION_PREFIXES):
            continue
        if path.endswith(".md"):
            continue
        return True
    return False


def _changed_files(base: str, head: str) -> list[str] | None:
    try:
        output = subprocess.check_output(
            ["git", "diff", "--name-only", f"{base}...{head}"],
            text=True,
        )
    except (OSError, subprocess.CalledProcessError):
        return None
    return [line for line in output.splitlines() if line.strip()]


def main() -> int:
    event_name = os.environ.get("GITHUB_EVENT_NAME", "")
    run_extension = True
    if event_name == "pull_request":
        base = os.environ.get("BASE_SHA", "")
        head = os.environ.get("HEAD_SHA", "")
        if base and head:
            run_extension = should_run_extension_checks(_changed_files(base, head))
    output_path = os.environ.get("GITHUB_OUTPUT")
    line = f"run_extension={'true' if run_extension else 'false'}\n"
    if output_path:
        with open(output_path, "a", encoding="utf-8") as handle:
            handle.write(line)
    else:
        sys.stdout.write(line)
    print(json.dumps({"event": event_name, "run_extension": run_extension}))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
