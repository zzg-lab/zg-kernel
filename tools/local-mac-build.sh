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
# Xcode 27+ 的 .tbd 文件新增了 arm64e.x1-* 架构标识，LLVM 22.1 的 ld64.lld 不认识；
# 若检测到，则用 APFS 写时复制克隆一份 SDK 到 build/MacOSX.sdk 并剥离 arm64e.x* 条目（不改动系统 Xcode）。
_raw_sdk="$(python3 -c 'import os, sys; print(os.path.realpath(sys.argv[1]))' "$(xcrun --show-sdk-path)")"
_patched_sdk="$_root_dir/build/MacOSX.sdk"
_extra_gn_sdk=""
if grep -q "arm64e\.x" "$_raw_sdk/usr/lib/libSystem.tbd" 2>/dev/null; then
  if [[ ! -f "$_patched_sdk/.zg_tbd_patched" ]]; then
    echo "检测到新版 Xcode SDK 含 arm64e.x* 架构标识，正在生成兼容 LLVM 22 的本地 SDK 副本..." | tee -a "$_log_file"
    rm -rf "$_patched_sdk"
    cp -cR "$_raw_sdk" "$_patched_sdk"
    python3 - "$_patched_sdk" <<'PYEOF'
import os, re, sys

root = sys.argv[1]
pat_list = re.compile(r'(targets:\s*\[)([^\]]*)(\])', re.S)
pat_arch = re.compile(r'^arm64e?\.x\d+-')
patched_files = 0

for dirpath, _, filenames in os.walk(root):
    for fn in filenames:
        if not fn.endswith('.tbd'):
            continue
        p = os.path.join(dirpath, fn)
        if os.path.islink(p):
            continue
        with open(p, 'r', encoding='utf-8', errors='replace') as f:
            txt = f.read()
        if 'arm64e.x' not in txt and 'arm64.x' not in txt:
            continue
        def repl(m):
            items = [x.strip() for x in m.group(2).split(',') if x.strip()]
            kept = [x for x in items if not pat_arch.match(x)]
            if not kept:
                return m.group(0)
            return m.group(1) + ' ' + ', '.join(kept) + ' ' + m.group(3)
        new_txt = pat_list.sub(repl, txt)
        if new_txt != txt:
            os.chmod(p, os.stat(p).st_mode | 0o200)
            with open(p, 'w', encoding='utf-8') as f:
                f.write(new_txt)
            patched_files += 1

print(f"Patched {patched_files} .tbd files in {root}")
PYEOF
    touch "$_patched_sdk/.zg_tbd_patched"
  fi
  export SDKROOT="$_patched_sdk"
  _extra_gn_sdk="mac_sdk_path = \"$_patched_sdk\""
  echo "使用兼容 SDK: $_patched_sdk" | tee -a "$_log_file"
fi

# Xcode 27+ SDK math.h 会带 __need_infinity_nan 预包含 <float.h>，
# 导致 Chromium 148 libc++/src/include/float.h 提前锁死 _LIBCPP_FLOAT_H 宏。
_libcpp_float="$_src_dir/third_party/libc++/src/include/float.h"
if [[ -f "$_libcpp_float" ]] && ! grep -q "__need_infinity_nan" "$_libcpp_float"; then
  python3 - "$_libcpp_float" <<'PYF'
import sys
fp = sys.argv[1]
s = open(fp).read()
t = "#ifndef _LIBCPP_FLOAT_H\n#define _LIBCPP_FLOAT_H"
r = "#if defined(__need_infinity_nan)\n#  include_next <float.h>\n#elif !defined(_LIBCPP_FLOAT_H)\n#define _LIBCPP_FLOAT_H"
if t in s:
    open(fp, "w").write(s.replace(t, r, 1))
    print("Patched Xcode 27+ libc++ float.h guard:", fp)
PYF
fi


# Xcode 27.2 sandbox.h 移除了已废弃的 kSBXProfilePureComputation 声明
_seatbelt_cc="$_src_dir/sandbox/mac/seatbelt.cc"
if [[ -f "$_seatbelt_cc" ]] && grep -q "kSBXProfilePureComputation" "$_seatbelt_cc"; then
  python3 - "$_seatbelt_cc" <<'PYS'
import sys
fp = sys.argv[1]
s = open(fp).read()
s2 = s.replace("= kSBXProfilePureComputation;", '= "pure-computation";')
if s2 != s:
    open(fp, "w").write(s2)
    print("Patched Xcode 27+ sandbox/mac/seatbelt.cc:", fp)
PYS
fi

cd "$_src_dir"
if [[ ! -f "out/Default/build.ninja" ]]; then
  mkdir -p out/Default
  {
    cat "$_main_repo/flags.gn"
    sed 's/^symbol_level=1$/symbol_level=0/' "$_root_dir/flags.macos.gn"
    echo 'target_cpu = "arm64"'
    echo 'use_thin_lto = false'
    if [[ -n "$_extra_gn_sdk" ]]; then
      echo "$_extra_gn_sdk"
    fi
  } > out/Default/args.gn

  echo "--- args.gn ---" | tee -a "$_log_file"
  cat out/Default/args.gn | tee -a "$_log_file"

  if [[ ! -x "out/Default/gn" ]]; then
    ./tools/gn/bootstrap/bootstrap.py -o out/Default/gn --skip-generate-buildfiles 2>&1 | tee -a "$_log_file"
  fi
  _bindgen_args=(--skip-test)
  if [[ -d "third_party/rust-toolchain-intermediate/bindgen-src/.git" ]]; then
    _bg_head="$(git -C third_party/rust-toolchain-intermediate/bindgen-src rev-parse HEAD 2>/dev/null || true)"
    if [[ "$_bg_head" == "d874de8d646d9b8a3e7ba2db2bcd52f2fba8f1f5" ]]; then
      _bindgen_args+=(--skip-checkout)
    fi
  fi
  ./tools/rust/build_bindgen.py "${_bindgen_args[@]}" 2>&1 | tee -a "$_log_file"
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

# macOS 27 dyld 要求 Mach-O LC_SYMTAB.stroff 必须 8 字节对齐，对齐后再逐级重签所有 dylib 与主包
python3 - out/Default/Chromium.app <<'PYM'
import os, struct, subprocess, sys
app = sys.argv[1]
MH_MAGIC_64, LC_SEGMENT_64, LC_SYMTAB = 0xfeedfacf, 0x19, 0x2
for dp, _, fns in os.walk(app):
    for fn in fns:
        p = os.path.join(dp, fn)
        if os.path.islink(p) or not os.path.isfile(p):
            continue
        with open(p, "rb") as f:
            m = f.read(4)
        if len(m) < 4 or struct.unpack("<I", m)[0] != MH_MAGIC_64:
            continue
        subprocess.run(["codesign", "--remove-signature", p], check=False, stderr=subprocess.DEVNULL)
        data = bytearray(open(p, "rb").read())
        _, _, _, _, ncmds, _, _, _ = struct.unpack_from("<IIIIIIII", data, 0)
        off, symtab_pos, linkedit_pos = 32, None, None
        for _ in range(ncmds):
            cmd, cmdsize = struct.unpack_from("<II", data, off)
            if cmd == LC_SYMTAB:
                symtab_pos = off
            elif cmd == LC_SEGMENT_64 and data[off+8:off+24].split(b"\x00", 1)[0] == b"__LINKEDIT":
                linkedit_pos = off
            off += cmdsize
        if symtab_pos is None or linkedit_pos is None:
            continue
        _, _, _, _, stroff, strsize = struct.unpack_from("<IIIIII", data, symtab_pos)
        if stroff % 8 == 0:
            continue
        pad = 8 - (stroff % 8)
        strbytes = bytes(data[stroff:stroff+strsize])
        new_stroff = stroff + pad
        if new_stroff + strsize > len(data):
            data.extend(b"\x00" * (new_stroff + strsize - len(data)))
        data[stroff:new_stroff] = b"\x00" * pad
        data[new_stroff:new_stroff+strsize] = strbytes
        struct.pack_into("<I", data, symtab_pos + 16, new_stroff)
        _, le_vmsize, le_fileoff, le_filesize = struct.unpack_from("<QQQQ", data, linkedit_pos + 24)
        needed = (new_stroff + strsize) - le_fileoff
        if needed > le_filesize:
            struct.pack_into("<Q", data, linkedit_pos + 48, needed)
            needed_vm = ((needed + 16383) // 16384) * 16384
            if needed_vm > le_vmsize:
                struct.pack_into("<Q", data, linkedit_pos + 32, needed_vm)
        open(p, "wb").write(data)
PYM
xattr -cs out/Default/Chromium.app
find out/Default/Chromium.app -type f \( -name "*.dylib" -o -name "app_mode_loader" \) -exec codesign --force --sign - {} \;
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
