#!/usr/bin/env bash
# 补丁干跑验证工具（WP0.1）
#
# 用法:
#   tools/verify-patches.sh                           # 验证 patches/series 中登记的所有 zg/ 补丁
#   tools/verify-patches.sh --all                     # 验证 series 中 zg/ 补丁 + 未登记的 patches/zg/*.patch
#   tools/verify-patches.sh <patch1> [patch2 ...]     # 按给定顺序验证指定补丁
#   tools/verify-patches.sh --prepare [--include-zg] --out <dir> <file1> [file2 ...]
#                                                     # 准备打完上游补丁链的源文件（供编写新补丁用）
#
# 原理：
#   1. 提取待验证补丁涉及的全部 Chromium 源文件路径；
#   2. 从 chromium.googlesource.com 下载对应版本原始文件（缓存到 build/verify-cache/<ver>/）；
#      若文件由上游补丁从 /dev/null 创建，则跳过下载；
#   3. 依次应用 ungoogled-chromium/patches/series 和 patches/series（zg/ 之前）中涉及这些文件的片段；
#   4. 依次应用待验证的 zg 补丁，输出每个补丁的干跑结果（使用与 ungoogled-chromium/utils/patches.py 相同的 patch 参数）。

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
ROOT_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
FILTER_PY="$SCRIPT_DIR/filter_patch_for_file.py"
UPSTREAM_DIR="$ROOT_DIR/ungoogled-chromium"
CHROMIUM_VERSION="$(tr -d '[:space:]' < "$UPSTREAM_DIR/chromium_version.txt")"
CACHE_DIR="$ROOT_DIR/build/verify-cache/$CHROMIUM_VERSION"
PATCH_BIN="${PATCH_BIN:-patch}"

usage() {
  sed -n '2,16p' "$0" | sed 's/^# \{0,1\}//'
  exit 2
}

MODE="verify"
INCLUDE_ZG_IN_PREPARE=false
PREPARE_OUT=""
VERIFY_ALL=false
ARGS=()

while [[ $# -gt 0 ]]; do
  case "$1" in
    --all)
      VERIFY_ALL=true
      shift
      ;;
    --prepare)
      MODE="prepare"
      shift
      ;;
    --include-zg)
      INCLUDE_ZG_IN_PREPARE=true
      shift
      ;;
    --out)
      [[ $# -ge 2 ]] || usage
      PREPARE_OUT="$2"
      shift 2
      ;;
    -h|--help)
      usage
      ;;
    *)
      ARGS+=("$1")
      shift
      ;;
  esac
done

# 解析 series 文件，忽略空行和注释
read_series() {
  local series_file="$1"
  local base_dir="$2"
  while IFS= read -r line || [[ -n "$line" ]]; do
    line="${line%%#*}"
    line="$(echo "$line" | xargs)"
    [[ -z "$line" ]] && continue
    echo "$base_dir/$line"
  done < "$series_file"
}

# 收集上游补丁链（ungoogled-chromium/patches/series + patches/series 中非 zg/ 补丁）
UPSTREAM_PATCHES=()
while IFS= read -r p; do
  [[ -n "$p" ]] && UPSTREAM_PATCHES+=("$p")
done < <(read_series "$UPSTREAM_DIR/patches/series" "$UPSTREAM_DIR/patches")

REGISTERED_ZG_PATCHES=()
while IFS= read -r p; do
  [[ -z "$p" ]] && continue
  if [[ "$p" == "$ROOT_DIR/patches/zg/"* ]]; then
    REGISTERED_ZG_PATCHES+=("$p")
  else
    UPSTREAM_PATCHES+=("$p")
  fi
done < <(read_series "$ROOT_DIR/patches/series" "$ROOT_DIR/patches")

# 解析待验证补丁列表或待准备文件列表
ZG_PATCHES=()
TARGET_FILES=()

add_unique_file() {
  local f="$1"
  local existing
  for existing in "${TARGET_FILES[@]+"${TARGET_FILES[@]}"}"; do
    [[ "$existing" == "$f" ]] && return 0
  done
  TARGET_FILES+=("$f")
}

resolve_patch_path() {
  local p="$1"
  if [[ -f "$p" ]]; then
    echo "$(cd "$(dirname "$p")" && pwd)/$(basename "$p")"
  elif [[ -f "$ROOT_DIR/$p" ]]; then
    echo "$(cd "$(dirname "$ROOT_DIR/$p")" && pwd)/$(basename "$ROOT_DIR/$p")"
  elif [[ -f "$ROOT_DIR/patches/$p" ]]; then
    echo "$(cd "$(dirname "$ROOT_DIR/patches/$p")" && pwd)/$(basename "$ROOT_DIR/patches/$p")"
  else
    echo "ERROR: patch not found: $p" >&2
    exit 1
  fi
}

if [[ "$MODE" == "verify" ]]; then
  if [[ ${#ARGS[@]} -gt 0 ]]; then
    for arg in "${ARGS[@]}"; do
      ZG_PATCHES+=("$(resolve_patch_path "$arg")")
    done
  else
    for p in "${REGISTERED_ZG_PATCHES[@]+"${REGISTERED_ZG_PATCHES[@]}"}"; do
      ZG_PATCHES+=("$p")
    done
    if $VERIFY_ALL; then
      for p in "$ROOT_DIR/patches/zg/"*.patch; do
        [[ -f "$p" ]] || continue
        found=false
        for existing in "${ZG_PATCHES[@]+"${ZG_PATCHES[@]}"}"; do
          [[ "$existing" == "$p" ]] && found=true && break
        done
        $found || ZG_PATCHES+=("$p")
      done
    fi
  fi

  if [[ ${#ZG_PATCHES[@]} -eq 0 ]]; then
    echo "No zg patches to verify."
    exit 0
  fi

  for p in "${ZG_PATCHES[@]}"; do
    while IFS= read -r f; do
      [[ -n "$f" ]] && add_unique_file "$f"
    done < <(python3 "$FILTER_PY" --list-files "$p")
  done
else
  if [[ ${#ARGS[@]} -eq 0 ]]; then
    echo "ERROR: --prepare requires at least one source file path" >&2
    usage
  fi
  for f in "${ARGS[@]}"; do
    add_unique_file "$f"
  done
  if $INCLUDE_ZG_IN_PREPARE; then
    for p in "${REGISTERED_ZG_PATCHES[@]+"${REGISTERED_ZG_PATCHES[@]}"}"; do
      ZG_PATCHES+=("$p")
    done
  fi
fi

# 检查哪些目标文件由上游补丁从 /dev/null 创建
is_created_by_patches() {
  local target="$1"
  shift
  local p created
  for p in "$@"; do
    while IFS= read -r created; do
      [[ "$created" == "$target" ]] && return 0
    done < <(python3 "$FILTER_PY" --created-files "$p")
  done
  return 1
}

# 下载（或复用缓存）原始 Chromium 源文件
fetch_chromium_file() {
  local rel_path="$1"
  local dest_file="$2"
  local cached="$CACHE_DIR/$rel_path"

  if [[ ! -f "$cached" ]]; then
    mkdir -p "$(dirname "$cached")"
    local url="https://chromium.googlesource.com/chromium/src/+/refs/tags/${CHROMIUM_VERSION}/${rel_path}?format=TEXT"
    local tmp_b64="${cached}.b64.tmp"
    echo "  [fetch] $rel_path (Chromium $CHROMIUM_VERSION)"
    if ! curl -fsSL --retry 3 "$url" -o "$tmp_b64"; then
      rm -f "$tmp_b64"
      echo "ERROR: failed to download $url" >&2
      return 1
    fi
    base64 -d < "$tmp_b64" > "${cached}.tmp"
    mv "${cached}.tmp" "$cached"
    rm -f "$tmp_b64"
  else
    echo "  [cache] $rel_path"
  fi
  mkdir -p "$(dirname "$dest_file")"
  cp "$cached" "$dest_file"
}

if [[ "$MODE" == "prepare" ]]; then
  WORKDIR="${PREPARE_OUT:-$ROOT_DIR/build/verify-prepared}"
  rm -rf "$WORKDIR"
  mkdir -p "$WORKDIR"
else
  WORKDIR="$(mktemp -d "${TMPDIR:-/tmp}/zg-verify-patches.XXXXXX")"
  trap 'rm -rf "$WORKDIR"' EXIT
fi

TREE_DIR="$WORKDIR/src"
mkdir -p "$TREE_DIR"

echo "=== zg-kernel patch dry-run (Chromium $CHROMIUM_VERSION) ==="
echo "Target files (${#TARGET_FILES[@]}):"
for f in "${TARGET_FILES[@]}"; do
  if is_created_by_patches "$f" "${UPSTREAM_PATCHES[@]}"; then
    echo "  [new-by-upstream] $f"
  elif [[ "$MODE" == "verify" ]] && is_created_by_patches "$f" "${ZG_PATCHES[@]}"; then
    echo "  [new-by-zg] $f"
  else
    fetch_chromium_file "$f" "$TREE_DIR/$f"
  fi
done

echo ""
echo "Applying upstream patch chain to target files..."
UPSTREAM_APPLIED=0
for f in "${TARGET_FILES[@]}"; do
  for p in "${UPSTREAM_PATCHES[@]}"; do
    # 先快速 grep 过滤，避免对不相关补丁反复启动 Python
    if ! grep -Fq "$f" "$p"; then
      continue
    fi
    filtered="$WORKDIR/filtered.patch"
    python3 "$FILTER_PY" "$p" "$f" > "$filtered"
    if [[ ! -s "$filtered" ]]; then
      continue
    fi
    rel_p="${p#"$ROOT_DIR/"}"
    if ! "$PATCH_BIN" -p1 --ignore-whitespace --no-backup-if-mismatch --forward -d "$TREE_DIR" -i "$filtered" > "$WORKDIR/patch.out" 2>&1; then
      echo "  [FAIL upstream] $rel_p -> $f"
      cat "$WORKDIR/patch.out"
      exit 1
    fi
    UPSTREAM_APPLIED=$((UPSTREAM_APPLIED + 1))
    echo "  [ok upstream] $rel_p -> $f"
  done
done
echo "Upstream hunks applied: $UPSTREAM_APPLIED"

if [[ "$MODE" == "prepare" ]]; then
  if $INCLUDE_ZG_IN_PREPARE && [[ ${#ZG_PATCHES[@]} -gt 0 ]]; then
    echo ""
    echo "Applying registered zg patches..."
    for p in "${ZG_PATCHES[@]}"; do
      rel_p="${p#"$ROOT_DIR/"}"
      for f in "${TARGET_FILES[@]}"; do
        grep -Fq "$f" "$p" || continue
        filtered="$WORKDIR/filtered.patch"
        python3 "$FILTER_PY" "$p" "$f" > "$filtered"
        [[ -s "$filtered" ]] || continue
        "$PATCH_BIN" -p1 --ignore-whitespace --no-backup-if-mismatch --forward -d "$TREE_DIR" -i "$filtered"
        echo "  [ok zg] $rel_p -> $f"
      done
    done
  fi
  echo ""
  echo "Prepared tree ready at: $TREE_DIR"
  exit 0
fi

echo ""
echo "Verifying zg patches (${#ZG_PATCHES[@]})..."
PASS_COUNT=0
FAIL_COUNT=0

for p in "${ZG_PATCHES[@]}"; do
  rel_p="${p#"$ROOT_DIR/"}"
  out_log="$WORKDIR/zg_patch.out"
  if "$PATCH_BIN" -p1 --ignore-whitespace --no-backup-if-mismatch --forward -d "$TREE_DIR" -i "$p" > "$out_log" 2>&1; then
    if grep -Eqi '(fuzz|offset)' "$out_log"; then
      echo "  [PASS with fuzz/offset] $rel_p"
      sed 's/^/    /' "$out_log"
    else
      echo "  [PASS clean] $rel_p"
    fi
    PASS_COUNT=$((PASS_COUNT + 1))
  else
    echo "  [FAIL] $rel_p"
    sed 's/^/    /' "$out_log"
    FAIL_COUNT=$((FAIL_COUNT + 1))
  fi
done

echo ""
echo "Summary: $PASS_COUNT passed, $FAIL_COUNT failed."
[[ "$FAIL_COUNT" -eq 0 ]]
