#!/usr/bin/env bash
# 一键本机/租用 Apple Silicon Mac 编译脚本（针对 16 GB RAM / 150 GB+ 磁盘优化）
# 包含：依赖安装、拉取 Chromium 148 源码压缩包、打补丁、GN 配置（关闭 ThinLTO 与 symbol_level=0）、
#       caffeinate 防休眠编译、ad-hoc 签名并打包为 .dmg。
# 支持断点续编：若中途中断，重新执行本脚本会跳过已完成的步骤，直接续跑 ninja。

set -euo pipefail

_root_dir="$(cd "$(dirname "$0")/.." && pwd)"
_download_cache="$_root_dir/build/download_cache"
_src_dir="$_root_dir/build/src"
_main_repo="$_root_dir/ungoogled-chromium"
_log_file="$_root_dir/build/local_build.log"
_jobs="${NINJA_JOBS:-6}"

export PATH="$HOME/bin:$HOME/.local/bin:/opt/homebrew/bin:/usr/local/bin:$PATH"
for _pybin in "$HOME"/Library/Python/*/bin; do
  [[ -d "$_pybin" ]] && export PATH="$_pybin:$PATH"
done
mkdir -p "$_root_dir/build" "$HOME/bin"

echo "=== [1/6] 环境与磁盘预检 ===" | tee -a "$_log_file"
echo "CPU: $(sysctl -n machdep.cpu.brand_string) ($(sysctl -n hw.ncpu) cores)" | tee -a "$_log_file"
echo "RAM: $(( $(sysctl -n hw.memsize) / 1024 / 1024 / 1024 )) GB" | tee -a "$_log_file"
df -h "$_root_dir" | tee -a "$_log_file"

if ! xcodebuild -version >/dev/null 2>&1; then
  echo "ERROR: xcodebuild 不可用。请确认已安装完整版 Xcode，如已安装请执行：" >&2
  echo "  sudo xcode-select -s /Applications/Xcode.app/Contents/Developer && sudo xcodebuild -license accept" >&2
  exit 1
fi
xcodebuild -version | tee -a "$_log_file"

echo "=== [2/6] 安装构建工具依赖 (ninja / greadlink / python 包) ===" | tee -a "$_log_file"
if ! command -v greadlink >/dev/null 2>&1; then
  if command -v brew >/dev/null 2>&1; then
    brew install coreutils
  else
    cat > "$HOME/bin/greadlink" <<'EOF'
#!/usr/bin/env bash
python3 -c 'import os, sys; print(os.path.realpath(sys.argv[-1]))' "$@"
EOF
    chmod +x "$HOME/bin/greadlink"
    echo "Created lightweight greadlink shim at $HOME/bin/greadlink" | tee -a "$_log_file"
  fi
fi
if ! command -v ninja >/dev/null 2>&1; then
  if command -v brew >/dev/null 2>&1; then
    brew install ninja
  else
    python3 -m pip install --user -i https://pypi.tuna.tsinghua.edu.cn/simple ninja || \
      python3 -m pip install --user ninja
    for _pybin in "$HOME"/Library/Python/*/bin; do
      [[ -d "$_pybin" ]] && export PATH="$_pybin:$PATH"
    done
  fi
fi
python3 -c "import socks, httplib2" 2>/dev/null || \
  python3 -m pip install --user -i https://pypi.tuna.tsinghua.edu.cn/simple PySocks httplib2 || \
  python3 -m pip install --break-system-packages PySocks httplib2 || \
  python3 -m pip install --user PySocks httplib2

echo "=== [3/6] 拉取源码、打补丁与工具链（已拉过会自动跳过） ===" | tee -a "$_log_file"
if [[ ! -f "$_src_dir/.zg_ready" ]]; then
  rm -rf "$_src_dir"
  mkdir -p "$_src_dir/out/Default" "$_download_cache"

  "$_root_dir/retrieve_and_unpack_resource.sh" -d -g arm64 2>&1 | tee -a "$_log_file"

  python3 "$_main_repo/utils/prune_binaries.py" "$_src_dir" "$_main_repo/pruning.list" 2>&1 | tee -a "$_log_file"
  python3 "$_main_repo/utils/patches.py" apply "$_src_dir" "$_main_repo/patches" "$_root_dir/patches" 2>&1 | tee -a "$_log_file"
  python3 "$_main_repo/utils/domain_substitution.py" apply \
    -r "$_main_repo/domain_regex.list" \
    -f "$_main_repo/domain_substitution.list" \
    "$_src_dir" 2>&1 | tee -a "$_log_file"

  mkdir -p "$_src_dir/third_party/llvm-build/Release+Asserts"
  mkdir -p "$_src_dir/third_party/rust-toolchain/bin"
  "$_root_dir/retrieve_and_unpack_resource.sh" -d -p arm64 2>&1 | tee -a "$_log_file"

  # 立刻删下载压缩包缓存，省出 ~4-5 GB 磁盘
  rm -rf "$_download_cache"
  touch "$_src_dir/.zg_ready"
else
  echo "检测到 $_src_dir/.zg_ready，跳过源码拉取与打补丁。" | tee -a "$_log_file"
fi

echo "=== [4/6] 生成 GN 配置（arm64 / symbol_level=0 / use_thin_lto=false） ===" | tee -a "$_log_file"
cd "$_src_dir"
if [[ ! -f "out/Default/build.ninja" ]]; then
  mkdir -p out/Default
  {
    cat "$_main_repo/flags.gn"
    sed 's/^symbol_level=1$/symbol_level=0/' "$_root_dir/flags.macos.gn"
    echo 'target_cpu = "arm64"'
    echo 'use_thin_lto = false'
  } > out/Default/args.gn

  echo "--- args.gn ---" | tee -a "$_log_file"
  cat out/Default/args.gn | tee -a "$_log_file"

  ./tools/gn/bootstrap/bootstrap.py -o out/Default/gn --skip-generate-buildfiles 2>&1 | tee -a "$_log_file"
  ./tools/rust/build_bindgen.py --skip-test 2>&1 | tee -a "$_log_file"
  ./out/Default/gn gen out/Default --fail-on-unused-args 2>&1 | tee -a "$_log_file"
else
  echo "检测到 out/Default/build.ninja，跳过 GN 生成。" | tee -a "$_log_file"
fi

echo "=== [5/6] 开始编译 chrome & chromedriver (ninja -j ${_jobs}，已防休眠) ===" | tee -a "$_log_file"
df -h "$_root_dir" | tee -a "$_log_file"
caffeinate -dimsu ninja -j "$_jobs" -C out/Default chrome chromedriver 2>&1 | tee -a "$_log_file"

echo "=== [6/6] ad-hoc 签名并打包 .dmg ===" | tee -a "$_log_file"
_chromium_version="$(cat "$_main_repo/chromium_version.txt")"
_ungoogled_revision="$(cat "$_main_repo/revision.txt")"
_package_revision="$(cat "$_root_dir/revision.txt")"
_dmg_path="$_root_dir/build/zg-kernel_${_chromium_version}-${_ungoogled_revision}.${_package_revision}_arm64-macos.dmg"

xattr -cs out/Default/Chromium.app
codesign --force --deep --sign - out/Default/Chromium.app

rm -f "$_dmg_path"
chrome/installer/mac/pkg-dmg \
  --sourcefile --source out/Default/Chromium.app \
  --target "$_dmg_path" \
  --volname Chromium --symlink /Applications:/Applications \
  --format UDBZ --verbosity 2 2>&1 | tee -a "$_log_file"

echo "=== 编译与打包全部完成！ ===" | tee -a "$_log_file"
ls -lh "$_dmg_path" | tee -a "$_log_file"
shasum -a 256 "$_dmg_path" | tee -a "$_log_file"
