#!/bin/bash -eux

# Simple partitioned (2 of 3) build script for building Ungoogled-Chromium macOS binaries on GitHub Actions
# Resuming build script for macOS

_target_cpu="${1:-x86_64}"

_root_dir="$(dirname "$(greadlink -f "$0")")"
_src_dir="$_root_dir/build/src"
if [[ -f "$_root_dir/epoch_job_start.txt" ]]; then
  epoch_job_start=$(cat "$_root_dir/epoch_job_start.txt")
  # GitHub's hard time limit is 6 h per job, we want to spare 1 h for steps before and after the build,
  # To get the remaining time for building we subtract 360*60s - 60*60s - (epoch_now - epoch_job_start)
  _remaining_time=$(( 360*60 - 60*60 - $(date +%s) + epoch_job_start ))
fi

cd "$_src_dir"

echo $(date +%s) | tee -a "$_root_dir/build_times_$_target_cpu.log"
echo "status=running" >> $GITHUB_OUTPUT

_ninja_jobs="${NINJA_JOBS:-}"
_ninja_args=()
if [[ -n "$_ninja_jobs" ]]; then
  _ninja_args+=(-j "$_ninja_jobs")
fi
_seg_log="$(mktemp "${TMPDIR:-/tmp}/ninja_seg.XXXXXX")"
_mem_mon_pid=""

_cleanup_build() {
  if [[ -n "$_mem_mon_pid" ]]; then
    kill "$_mem_mon_pid" 2>/dev/null || true
    wait "$_mem_mon_pid" 2>/dev/null || true
    _mem_mon_pid=""
  fi
  rm -f "$_seg_log"
}
trap _cleanup_build EXIT

# 每 10 分钟记录宿主机内存与 swap 压力，写进编译日志作为性能依据
(
  set +x
  _sp=""
  trap '[[ -n "$_sp" ]] && kill "$_sp" 2>/dev/null || true; exit 0' TERM INT
  while true; do
    echo "=== [mem-monitor] $(date -u +%Y-%m-%dT%H:%M:%SZ) ==="
    sysctl vm.swapusage || true
    memory_pressure -Q || true
    sleep 600 </dev/null >/dev/null 2>&1 &
    _sp=$!
    wait "$_sp" || true
    _sp=""
  done
) &
_mem_mon_pid=$!

set +e

timeout -k 7m -s SIGTERM ${_remaining_time:-19680}s ninja ${_ninja_args[@]+"${_ninja_args[@]}"} -C out/Default chrome chromedriver 2>&1 | tee "$_seg_log"

_error_code="${PIPESTATUS[0]}"

# 统计本段实际完成的 ninja 步数（匹配行首或 \r 后的 [done/total]）
_steps_completed="$(python3 -c '
import re, sys
m = 0
with open(sys.argv[1], "r", errors="replace") as f:
    for line in f:
        for g in re.findall(r"(?:^|\r)\[(\d+)/\d+\]\s", line):
            v = int(g)
            if v > m:
                m = v
print(m)
' "$_seg_log" 2>/dev/null || echo 0)"
echo "=== [ninja-segment] jobs=${_ninja_jobs:-default} steps_completed=${_steps_completed} exit_code=${_error_code} ==="
echo "steps_completed=${_steps_completed}" >> $GITHUB_OUTPUT

if [[ "$_error_code" -eq 124 ]]; then
    exit 0
fi

if [[ "$_error_code" -ne 0 ]]; then
    exit "$_error_code"
fi

set -e

echo $(date +%s) | tee "$_root_dir/build_finished_$_target_cpu.log"
echo "status=finished" >> $GITHUB_OUTPUT
