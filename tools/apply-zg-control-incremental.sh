#!/usr/bin/env bash
set -euo pipefail

# Incrementally applies patches/zg/zg-control-m1.patch into an already-unpacked
# (or already-compiled) Mac build tree at build/src, regenerates Ninja build
# files, runs incremental ninja, ad-hoc signs Chromium.app, and runs the M1
# end-to-end verification suite.

_root_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
_src_dir="$_root_dir/build/src"
_patch="$_root_dir/patches/zg/zg-control-m1.patch"
_jobs="${ZG_JOBS:-6}"

export PATH="$HOME/bin:$HOME/.local/bin:$HOME/Library/Python/3.9/bin:$HOME/Library/Python/3.11/bin:$HOME/Library/Python/3.12/bin:$HOME/Library/Python/3.13/bin:$PATH"
if [[ -d "$_root_dir/build/MacOSX.sdk" ]]; then
  export SDKROOT="$_root_dir/build/MacOSX.sdk"
fi

if [[ ! -d "$_src_dir" ]]; then
  echo "ERROR: $_src_dir not found. Run tools/local-mac-build.sh first." >&2
  exit 1
fi

echo "=== [1/4] 应用 zg-control-m1.patch（增量，不清理已有 .o） ==="
if [[ -f "$_src_dir/chrome/browser/zg_control/zg_control_server.cc" ]]; then
  echo "检测到 zg_control_server.cc 已存在，跳过打补丁。"
else
  cd "$_src_dir"
  patch -p1 --fuzz=0 -i "$_patch"
  echo "zg-control-m1.patch 应用成功！"
fi

echo "=== [2/4] 增量更新 GN & 编译 chrome (ninja -j ${_jobs}) ==="
cd "$_src_dir"
./out/Default/gn gen out/Default --fail-on-unused-args
caffeinate -dimsu ninja -j "$_jobs" -C out/Default chrome

echo "=== [3/4] ad-hoc 重签 Chromium.app 并重新打包 .dmg ==="
xattr -cs out/Default/Chromium.app
codesign --force --deep --sign - out/Default/Chromium.app

_main_repo="$_root_dir/ungoogled-chromium"
_chromium_version="$(cat "$_main_repo/chromium_version.txt")"
_ungoogled_revision="$(cat "$_main_repo/revision.txt")"
_package_revision="$(cat "$_root_dir/revision.txt")"
_dmg_path="$_root_dir/build/zg-kernel_${_chromium_version}-${_ungoogled_revision}.${_package_revision}_arm64-macos.dmg"
rm -f "$_dmg_path"
chrome/installer/mac/pkg-dmg \
  --sourcefile --source out/Default/Chromium.app \
  --target "$_dmg_path" \
  --volname Chromium --symlink /Applications:/Applications \
  --format UDBZ --verbosity 2

echo "=== [4/4] 运行 zg-control M1 端到端验收测试 ==="
if command -v node >/dev/null 2>&1; then
  node "$_root_dir/tools/zg-control-test.cjs" \
    --bin "$_src_dir/out/Default/Chromium.app/Contents/MacOS/Chromium"
else
  echo "未检测到 node，跳过自动测试；可手动运行："
  echo "  node $_root_dir/tools/zg-control-test.cjs --bin $_src_dir/out/Default/Chromium.app/Contents/MacOS/Chromium"
fi

echo "=== 增量编译与验收全部完成！ ==="
ls -lh "$_dmg_path"
shasum -a 256 "$_dmg_path"
