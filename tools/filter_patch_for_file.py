#!/usr/bin/env python3
"""从一个补丁文件中只抽出针对指定源文件的改动。

用法:
  python3 filter_patch_for_file.py <补丁文件> <源文件路径，如 third_party/.../x.cc>
  python3 filter_patch_for_file.py --list-files <补丁文件>
  python3 filter_patch_for_file.py --created-files <补丁文件>

上游补丁有两种文件头：带 `diff --git` 行的，和只有 `--- a/` + `+++ b/` 的，两种都识别。
用于干跑验证：对某个源文件，依次抽出 series 中所有涉及它的上游补丁片段并打上，再打自有补丁。
"""
import sys


def _strip_p1(header_path: str) -> str:
    path = header_path.split('\t', 1)[0].strip()
    if path == '/dev/null':
        return '/dev/null'
    if path.startswith('a/') or path.startswith('b/'):
        return path[2:]
    if '/' in path:
        return path.split('/', 1)[1]
    return path


def _iter_file_headers(lines):
    for i, line in enumerate(lines):
        if line.startswith('--- ') and i + 1 < len(lines) and lines[i + 1].startswith('+++ '):
            old_path = _strip_p1(line[4:])
            new_path = _strip_p1(lines[i + 1][4:])
            yield i, old_path, new_path


def list_files(patch_path: str, created_only: bool = False):
    with open(patch_path, encoding='utf-8', errors='surrogateescape') as f:
        lines = f.read().split('\n')
    seen = set()
    result = []
    for _, old_path, new_path in _iter_file_headers(lines):
        if created_only and old_path != '/dev/null':
            continue
        target = new_path if new_path != '/dev/null' else old_path
        if target and target != '/dev/null' and target not in seen:
            seen.add(target)
            result.append(target)
    return result


def filter_for_file(patch_path: str, target: str) -> str:
    with open(patch_path, encoding='utf-8', errors='surrogateescape') as f:
        lines = f.read().split('\n')
    out, keep = [], False
    for i, line in enumerate(lines):
        if line.startswith('--- ') and i + 1 < len(lines) and lines[i + 1].startswith('+++ '):
            old_path = _strip_p1(line[4:])
            new_path = _strip_p1(lines[i + 1][4:])
            match_path = new_path if new_path != '/dev/null' else old_path
            keep = (match_path == target)
        elif line.startswith('diff ') or line.startswith('Index: '):
            keep = False
        if keep:
            out.append(line)
    if not out:
        return ''
    return '\n'.join(out) + '\n'


def main():
    if len(sys.argv) == 3 and sys.argv[1] == '--list-files':
        for path in list_files(sys.argv[2], created_only=False):
            sys.stdout.write(path + '\n')
        return
    if len(sys.argv) == 3 and sys.argv[1] == '--created-files':
        for path in list_files(sys.argv[2], created_only=True):
            sys.stdout.write(path + '\n')
        return
    if len(sys.argv) != 3:
        sys.stderr.write('Usage: filter_patch_for_file.py [--list-files|--created-files] <patch> [target]\n')
        sys.exit(2)
    sys.stdout.write(filter_for_file(sys.argv[1], sys.argv[2]))


if __name__ == '__main__':
    main()
