#!/usr/bin/env bash
# 增量编译补丁差异应用脚本（WP0.2）
#
# 在复用上一次 CI 的 build_src.tar.zst 解压出的 build/src 时：
#   1. 确定上一次构建已应用的 patches/zg/*.patch（优先读 build/src/.zg_patches_state/，
#      否则按 BASE_SHA 从 git 历史提取，兼容首次构建 46352700759）；
#   2. 对比当前 HEAD 的 patches/series 中的 zg/ 补丁列表与 sha256：
#      - 公共未变更前缀直接跳过，不触碰源文件时间戳（保持 ninja 增量缓存）；
#      - 从第一个差异点起，先逆序反打旧补丁，再正序打入新/修改的补丁；
#   3. 将当前已应用的 zg/ 补丁快照写入 build/src/.zg_patches_state/，供下一次增量编译使用。

set -euo pipefail

_root_dir="$(cd "$(dirname "$0")" && pwd)"
_src_dir="$_root_dir/build/src"
_state_dir="$_src_dir/.zg_patches_state"
_base_sha="${1:-}"

if [[ ! -d "$_src_dir" ]]; then
  echo "ERROR: $_src_dir not found (did github_unpack_archive.sh run?)" >&2
  exit 1
fi

read_zg_series() {
  local series_file="$1"
  while IFS= read -r line || [[ -n "$line" ]]; do
    line="${line%%#*}"
    line="$(echo "$line" | xargs)"
    [[ -z "$line" ]] && continue
    if [[ "$line" == zg/* ]]; then
      echo "$line"
    fi
  done < "$series_file"
}

sha256_of() {
  shasum -a 256 "$1" | awk '{print $1}'
}

TMP_OLD="$(mktemp -d "${TMPDIR:-/tmp}/zg-delta-old.XXXXXX")"
trap 'rm -rf "$TMP_OLD"' EXIT

OLD_LIST=()
if [[ -f "$_state_dir/series" ]]; then
  echo "Loading previously applied zg patches from $_state_dir"
  while IFS= read -r rel; do
    [[ -n "$rel" ]] || continue
    OLD_LIST+=("$rel")
    mkdir -p "$TMP_OLD/$(dirname "$rel")"
    cp "$_state_dir/$rel" "$TMP_OLD/$rel"
  done < <(read_zg_series "$_state_dir/series")
else
  if [[ -z "$_base_sha" ]]; then
    echo "ERROR: $_state_dir/series missing and no base_sha provided" >&2
    exit 1
  fi
  echo "Loading previously applied zg patches from git commit $_base_sha"
  git -C "$_root_dir" show "${_base_sha}:patches/series" > "$TMP_OLD/series"
  while IFS= read -r rel; do
    [[ -n "$rel" ]] || continue
    OLD_LIST+=("$rel")
    mkdir -p "$TMP_OLD/$(dirname "$rel")"
    git -C "$_root_dir" show "${_base_sha}:patches/${rel}" > "$TMP_OLD/$rel"
  done < <(read_zg_series "$TMP_OLD/series")
fi

NEW_LIST=()
while IFS= read -r rel; do
  [[ -n "$rel" ]] && NEW_LIST+=("$rel")
done < <(read_zg_series "$_root_dir/patches/series")

echo "Old zg patches (${#OLD_LIST[@]}): ${OLD_LIST[*]:-<none>}"
echo "New zg patches (${#NEW_LIST[@]}): ${NEW_LIST[*]:-<none>}"

# 计算公共完全一致的前缀长度
common=0
min_len=${#OLD_LIST[@]}
if [[ ${#NEW_LIST[@]} -lt $min_len ]]; then
  min_len=${#NEW_LIST[@]}
fi

while [[ $common -lt $min_len ]]; do
  old_rel="${OLD_LIST[$common]}"
  new_rel="${NEW_LIST[$common]}"
  if [[ "$old_rel" != "$new_rel" ]]; then
    break
  fi
  old_hash="$(sha256_of "$TMP_OLD/$old_rel")"
  new_hash="$(sha256_of "$_root_dir/patches/$new_rel")"
  if [[ "$old_hash" != "$new_hash" ]]; then
    break
  fi
  echo "  [skip unchanged] $new_rel"
  common=$((common + 1))
done

# 逆序反打从 common 起的旧补丁
if [[ $common -lt ${#OLD_LIST[@]} ]]; then
  for (( idx=${#OLD_LIST[@]}-1; idx>=common; idx-- )); do
    rel="${OLD_LIST[$idx]}"
    echo "  [reverse] $rel"
    patch -p1 --ignore-whitespace --no-backup-if-mismatch --reverse \
      -d "$_src_dir" -i "$TMP_OLD/$rel"
  done
fi

# 正序打入从 common 起的新补丁
if [[ $common -lt ${#NEW_LIST[@]} ]]; then
  for (( idx=common; idx<${#NEW_LIST[@]}; idx++ )); do
    rel="${NEW_LIST[$idx]}"
    echo "  [apply] $rel"
    patch -p1 --ignore-whitespace --no-backup-if-mismatch --forward \
      -d "$_src_dir" -i "$_root_dir/patches/$rel"
  done
fi

# 保存新的 zg 补丁状态到 build/src/.zg_patches_state/
rm -rf "$_state_dir"
mkdir -p "$_state_dir/zg"
: > "$_state_dir/series"
for rel in "${NEW_LIST[@]+"${NEW_LIST[@]}"}"; do
  echo "$rel" >> "$_state_dir/series"
  mkdir -p "$_state_dir/$(dirname "$rel")"
  cp "$_root_dir/patches/$rel" "$_state_dir/$rel"
done

# 清除旧的完成标记，确保 github_build.sh 正常执行 ninja 与打包
rm -f "$_root_dir/build_finished_"*.log

echo "Delta patch sync complete (skipped=$common, reversed=$((${#OLD_LIST[@]} - common)), applied=$((${#NEW_LIST[@]} - common)))."
