"""Pinned actionlint gate for GitHub Actions workflows."""
import hashlib
import json
import os
from pathlib import Path
import platform
import subprocess
import sys
import tarfile
import tempfile
import urllib.request

VERSION = '1.7.12'
ASSETS = {
    ('Linux', 'x86_64'): ('linux_amd64', '8aca8db96f1b94770f1b0d72b6dddcb1ebb8123cb3712530b08cc387b349a3d8'),
    ('Linux', 'aarch64'): ('linux_arm64', '325e971b6ba9bfa504672e29be93c24981eeb1c07576d730e9f7c8805afff0c6'),
    ('Darwin', 'arm64'): ('darwin_arm64', 'aba9ced2dee8d27fecca3dc7feb1a7f9a52caefa1eb46f3271ea66b6e0e6953f'),
    ('Darwin', 'x86_64'): ('darwin_amd64', '5b44c3bc2255115c9b69e30efc0fecdf498fdb63c5d58e17084fd5f16324c644'),
}
LIMIT = 32 * 1024 * 1024


def list_workflow_files(root):
    workflows_dir = root / '.github' / 'workflows'
    if not workflows_dir.is_dir():
        raise RuntimeError('missing .github/workflows directory')
    files = sorted(
        str(path.relative_to(root))
        for path in workflows_dir.iterdir()
        if path.is_file() and path.suffix in ('.yml', '.yaml')
    )
    if not files:
        raise RuntimeError('no workflow files found under .github/workflows')
    return files


def install(directory, system_name=None, machine_name=None, fetch=None):
    key = (system_name or platform.system(), machine_name or platform.machine())
    if key not in ASSETS:
        raise RuntimeError(f'unsupported platform: {key[0]}/{key[1]}')
    suffix, digest = ASSETS[key]
    url = f'https://github.com/rhysd/actionlint/releases/download/v{VERSION}/actionlint_{VERSION}_{suffix}.tar.gz'
    if fetch is None:
        with urllib.request.urlopen(url, timeout=60) as response:
            data = response.read(LIMIT + 1)
    else:
        data = fetch(url)
    if len(data) > LIMIT or hashlib.sha256(data).hexdigest() != digest:
        raise RuntimeError('actionlint archive checksum verification failed')
    archive = directory / 'actionlint.tar.gz'
    archive.write_bytes(data)
    binary = directory / 'actionlint'
    with tarfile.open(archive, 'r:gz') as tar:
        members = [member for member in tar.getmembers() if member.name == 'actionlint']
        if len(members) != 1 or not members[0].isfile() or members[0].size > LIMIT:
            raise RuntimeError('actionlint binary missing or unsafe')
        extracted = tar.extractfile(members[0])
        if extracted is None:
            raise RuntimeError('actionlint binary unreadable')
        binary.write_bytes(extracted.read(LIMIT + 1))
    binary.chmod(0o700)
    return binary


def validate_report(raw_stdout, workflow_files, returncode):
    if not workflow_files:
        raise RuntimeError('no workflow files scanned')
    try:
        findings = json.loads(raw_stdout)
    except json.JSONDecodeError as exc:
        raise RuntimeError(f'actionlint returned malformed JSON (status={returncode})') from exc
    if not isinstance(findings, list):
        raise RuntimeError('actionlint report must be a JSON array')
    if findings:
        lines = []
        for item in findings:
            if isinstance(item, dict):
                lines.append(
                    f"{item.get('filepath', '<unknown>')}:{item.get('line', 0)}:{item.get('column', 0)} "
                    f"[{item.get('kind', 'unknown')}] {item.get('message', 'workflow diagnostic')}"
                )
            else:
                lines.append(str(item))
        raise RuntimeError('actionlint reported findings:\n' + '\n'.join(lines))
    if returncode != 0:
        raise RuntimeError(f'actionlint exited with status {returncode} despite zero findings')
    return len(workflow_files)


def run_lint(root, binary, runner=None):
    workflow_files = list_workflow_files(root)
    if runner is None:
        def runner(args, cwd):
            return subprocess.run(
                args,
                cwd=cwd,
                stdin=subprocess.DEVNULL,
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                timeout=60,
                check=False,
                text=True,
            )

    version_result = runner([str(binary), '-version'], root)
    detected = version_result.stdout.splitlines()[0].strip() if version_result.stdout else ''
    if version_result.returncode != 0 or detected != VERSION:
        raise RuntimeError(f'unexpected actionlint version: {detected!r} (expected {VERSION!r})')

    args = [str(binary), '-no-color', '-format', '{{json .}}']
    config_file = root / '.github' / 'actionlint.yaml'
    if config_file.is_file():
        args.extend(['-config-file', str(config_file)])
    args.extend(workflow_files)

    lint_result = runner(args, root)
    scanned = validate_report(lint_result.stdout.strip(), workflow_files, lint_result.returncode)
    print(f'actionlint {VERSION}: files={scanned} findings=0')
    return 0


def main():
    root = Path(__file__).resolve().parents[1]
    explicit = os.environ.get('ACTIONLINT_BIN')
    if explicit:
        return run_lint(root, Path(explicit))
    with tempfile.TemporaryDirectory(prefix='actionlint-gate-') as temporary:
        scratch = Path(temporary)
        scratch.chmod(0o700)
        binary = install(scratch)
        return run_lint(root, binary)


if __name__ == '__main__':
    try:
        sys.exit(main())
    except Exception as exc:
        print(str(exc), file=sys.stderr)
        sys.exit(1)
