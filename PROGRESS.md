# zg-kernel 开发进度（PROGRESS）

> 对应方案：`~/Documents/cc/zg-browser/docs/指纹内核开发方案.md`（v1.4）
> 基线：`fingerprint-chromium 148.0.7778.215`（macOS arm64）
> 最后更新：2026-12-02

## 工作包进度总览

| 工作包 | 内容 | 批次 | 状态 | 补丁 / 工具 / 清单文件 | 干跑结果 | 验收结果 |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| WP0 | 前置（干跑工具、增量编译、验收探针、上游检查、核实项） | 前置 | **全部完成**（增量编译审核通过，待首编完核实产物大小后试点） | `tools/verify-patches.sh`, `tools/filter_patch_for_file.py`, `.github/workflows/incremental-build.yml`, `.github/scripts/github_apply_zg_delta.sh`, `tests/probe/*` | 本地全通 | 探针自测通过；WebRTC & 内存上限核实完成 |
| WP1 | measureText 噪声修复 | 第一批 | Run `46352700759` 第 9 段（`build_job_08`）因 GitHub 未分配到 macOS arm64 编译机（`not acquired by Runner`）中止；前 7 段完成 28,710/55,906，3,887 MB 产物完好；续编脚本改动就绪待规划方过目后触发 | `patches/zg/fix-measuretext-noise.patch` | PASS clean | 待续编完成后验收 |
| WP4 | 内存可指定 + 请求头一致（单源重构至 `approximated_device_memory.cc`） | 第二批（增量试点） | **返工完成，调用方核实完成**（未登记 series） | `patches/zg/device-memory-switch.patch`（同步 `kernel.cjs`） | PASS clean（含 domain_substitution 后验证） | 待试点编译后验收：对照探针 `checks.deviceMemory`（`jsMain`/`jsWorker`/`headerNav`/`headerSub` 四值相等且 `allEqual === true`） |
| WP11 | UA-CH 完整版本一致性（macOS 下 `.217` → `.216`） | 第二批（增量试点） | **审核通过**（未登记 series） | `patches/zg/uach-macos-version-fix.patch` | PASS clean（含 domain_substitution 后验证） | 待试点编译后验收（仅 macOS 替换，Windows 不变） |
| WP2 | 屏幕分辨率与缩放（宿主上下边距兜底 & 单屏收敛） | 第二批（试点后合入） | **补丁已完成，待审**（未登记 series） | `patches/zg/screen-spoof.patch`, `docs/changes/WP2.md`（同步 `kernel.cjs`） | PASS clean（叠在 WP4 后） | 待编译后验收：对照探针 `checks.screenIframe` / `checks.screenPopup` / `checks.screenPopupAfterResizeMove` / `checks.popupActuallyResizedOrMoved` 均为 `true` |
| WP3 | 显卡可指定 + 独立命名表扩充 Apple M5（148 真机采集） | 第二批（试点后合入） | **补丁已完成，M2/M4 证据核实关闭，待审**（未登记 series） | `patches/zg/gpu-select-and-m5.patch`, `docs/changes/WP3.md`, `tools/webgl-data/apple-m5-148.json`（同步 `kernel.cjs`） | PASS clean（叠在 WP4+WP2 后） | 待编译后验收（旧种子池 `[M4, M2]` 不变 + `--fingerprint-gpu` 解耦） |
| WP5 | 字体自定义列表 | 第三批 | **补丁已完成，待审**（`local()` 用实际查到的字体家族名比对白名单；未登记 series） | `patches/zg/font-whitelist.patch`, `docs/changes/WP5.md`（同步 `kernel.cjs`） | PASS clean（9 补丁联调 + domain_substitution 后全通） | — |
| WP6 | 地理位置 | 第三批 | **补丁已完成，待审**（方案 A + 禁真实定位 + `ClearOverride` 恢复 + 修 `watchPosition` 死循环；未登记 series） | `patches/zg/geolocation-override.patch`, `docs/changes/WP6.md`（同步 `kernel.cjs`） | PASS clean（9 补丁联调 + domain_substitution 后全通） | — |
| WP7 | 媒体设备（仅处理授权后） | 第三批 | **清单已按审核意见与定案重写，待规划方复审**（含屏蔽 `devicechange`，未写补丁） | `docs/changes/WP7.md` | — | — |
| WP8 | 语音列表（180 vs 19 原因已查清） | 第三批 | **补丁已完成，待审**（UTF-8 白名单 + `is_default` 不变式；未登记 series） | `patches/zg/speech-voices-filter.patch`, `docs/changes/WP8.md`（同步 `kernel.cjs`） | PASS clean（9 补丁联调 + domain_substitution 后全通） | — |
| WP9 | 端口扫描保护（预计不写补丁） | 第三批 | **核实方案已按审核意见重写，待规划方复审**（未写补丁） | `docs/changes/WP9.md` | — | — |
| WP10 | 电池状态 | 第三批 | **补丁已完成，待审**（单点覆写 `battery_status_` + 严格 `[0,1]` 校验 + 60s 粒度；未登记 series） | `patches/zg/battery-spoof.patch`, `docs/changes/WP10.md`（同步 `kernel.cjs`） | PASS clean（9 补丁联调 + domain_substitution 后全通） | — |
| WP12 | 噪声强度可调 | 第三批 | **清单已按审核意见与定案重写，待规划方复审**（对齐 128×128 新探针 + 注明 Worker `measureText` 影响 + 保留 `013`，未写补丁） | `docs/changes/WP12.md` | — | — |

---

## 核实记录与关键依据

### 一、WP4 核实：`GetApproximatedDeviceMemory()` 在 Chromium 148 中的全部调用方
> 检索方式：尝试访问 `source.chromium.org` 被重定向至登录页（`accounts.google.com`），改通过 Debian Chromium Code Search、GitHub 全量 Chromium 镜像索引及直接拉取 Chromium `148.0.7778.215` 官方 `chromium.googlesource.com` 源文件逐一核验。

| 文件与行号（148 源码） | 调用函数 | 分类 | 说明 |
| :--- | :--- | :---: | :--- |
| `third_party/blink/renderer/core/frame/navigator_device_memory.cc:15` | `NavigatorDeviceMemory::deviceMemory()` | **指纹出口** | 暴露主线程与 Worker 的 `navigator.deviceMemory` |
| `content/browser/client_hints/client_hints.cc:243` | `AddDeviceMemoryHeader()` | **指纹出口** | 导航请求附加 `Sec-CH-Device-Memory` / `Device-Memory` 请求头 |
| `third_party/blink/renderer/core/loader/frame_fetch_context.cc:670, 679` | `FrameFetchContext::AddClientHintsIfNecessary()` | **指纹出口** | 子资源 / `fetch()` / XHR 附加 `Sec-CH-Device-Memory` / `Device-Memory` 请求头 |
| `third_party/blink/common/device_memory/approximated_device_memory_unittest.cc` | 单元测试 | 测试 | 非生产路径 |

- **内部策略核查**：**0 处调用 `GetApproximatedDeviceMemory()`**。
  - `third_party/blink/renderer/platform/instrumentation/memory_pressure_listener.cc:63` 仅调用 `ApproximatedDeviceMemory::Initialize()` 做初始化，不读其返回值；其内部低内存策略使用 `base::SysInfo::IsLowEndDevice()` 与 `base::SysInfo::AmountOfPhysicalMemory()`。
  - `content/browser/back_forward_cache_browsertest.cc:1267` 仅在浏览器测试中调用 `SetPhysicalMemoryMBForTesting(10)`，BFCache 生产代码 `back_forward_cache_impl.cc` 不调用 `GetApproximatedDeviceMemory()`。
- **结论**：全部 3 处生产调用方均为 Web 指纹出口，**无任何内部内存策略依赖它**，在 `ApproximatedDeviceMemory::GetApproximatedDeviceMemory()` 统一实现单源逻辑完全安全，无副作用。
- **探针期望输出（对照 `checks.deviceMemory`）**：设 `--fingerprint-device-memory=8` 时，`checks.deviceMemory` 应为 `{ jsMain: "8", jsWorker: "8", headerNav: "8", headerSub: "8", allEqual: true }`；不设内存开关只设 `--fingerprint=<seed>` 时四值均等于 `{8, 16, 32}[seed % 3]` 且 `allEqual === true`。

### 二、WP3 核实：Apple M2 / M4 / M5 在 Chrome 148 上的 WebGL2 `MAX_SAMPLES`（2026-12-01 一手核实，规划方确认关闭）
> **勘误**：上一版记录误引了搜索引擎二手摘要称「Apple9（M4）最大 MSAA 采样数为 8」。本次直接下载 Apple 官方 `Metal-Feature-Set-Tables.pdf` 原文并与 Chromium 148 精确 ANGLE 源码逐行对照后确认：**Apple9（M4）实际最大 MSAA 采样数为 `4`，从 Apple10（M5）起才提升至 `8`。上游 M4 配置表报 `4` 是正确值。**

1. **一手出处（Apple 官方文档原文）**
   - 链接：https://developer.apple.com/metal/Metal-Feature-Set-Tables.pdf （版本日期：`October 23, 2026`，共 18 页，Copyright © 2014-2026 Apple Inc.）
   - **Page 2 of 18（`Metal GPUs` 表原文摘录）**：
     ```text
     GPU            Metal version   Apple family
     M1-series      Metal 3 & 4     Apple7
     M2-series      Metal 3 & 4     Apple8
     M3-series      Metal 3 & 4     Apple9
     M4-series      Metal 3 & 4     Apple9
     M5-series      Metal 3 & 4     Apple10
     M6-series      Metal 3 & 4     Apple11
     ```
   - **Page 9 of 18（GPU family 限制表原文摘录）**：
     ```text
     GPU family 1                                     Apple2          Apple3          Apple4          Apple5          Apple6          Apple7          Apple8          Apple9         Apple10       Apple11
     Maximum sample count in render passes with MSAA    4               4               4               4               4               4               4               4              8             8
     Maximum tile size in render passes with 4x MSAA  32 x 16         32 x 16         32 x 16         32 x 16         32 x 16         32 x 16         32 x 16         32 x 16        32 x 16       32 x 16
     Maximum tile size in render passes with 8x MSAA  Not available   Not available   Not available   Not available   Not available   Not available   Not available   Not available    16 x 16       16 x 16
     ```
   - 各代对应结果：
     - **Apple8（M2 系列）**：最大 MSAA 采样数 = **`4`**（8x MSAA 为 `Not available`）
     - **Apple9（M3 / M4 系列）**：最大 MSAA 采样数 = **`4`**（8x MSAA 为 `Not available`）
     - **Apple10（M5 系列）**：最大 MSAA 采样数 = **`8`**（首次支持 8x MSAA，tile size `16 x 16`）

2. **对上 Chromium `148.0.7778.215` 精确 ANGLE 取值逻辑【源码】**
   - Chromium `148.0.7778.215` `DEPS`（L326）锁定 ANGLE 版本：`a101e2d1db6da927325273566fe8f5404fa3a9bd`。
   - `src/libANGLE/renderer/metal/mtl_format_utils.mm:103-114`（`GenerateTextureCapsMap`）：对所有 `formatCaps.multisample == true` 的像素格式，遍历 `sampleCounts[] = {2, 4, 8}` 调用 **设备级** Metal API `[display->getMetalDevice() supportsTextureSampleCount:sampleCount]`（该 API 为 `MTLDevice` 设备级查询，不区分格式），把通过的采样数写入每个支持 MSAA 格式的 `textureCaps.sampleCounts`，并取最大值赋给 `*maxSamplesOut`。
   - `src/libANGLE/renderer/metal/DisplayMtl.mm:802`：`mNativeCaps.maxSamples = mFormatTable.getMaxSamples();`。
   - `src/libANGLE/Context.cpp:4679-4683`（`Context::initCaps`）：按 GLES 3.0.5 §4.4.2.2 对所有非整型必需 renderbuffer 格式再取 `std::min(caps->maxSamples, formatMaxSamples)`，最终通过 `GL_MAX_SAMPLES`（`0x8D57`）返回给 WebGL2。
   - **对照结论**：
     - 因 Apple8（M2）与 Apple9（M4）不支持 8x MSAA，`supportsTextureSampleCount:8` 返回 `NO`、`4` 返回 `YES`，所有支持 MSAA 的格式均填入 `{2, 4}`，ANGLE 最终对 M2 与 M4 均必然报 **`4`**；
     - 在 Apple10（M5）上，`supportsTextureSampleCount:8` 返回 `YES`，所有支持 MSAA 的必需非整型 renderbuffer 格式均填入 `{2, 4, 8}`，ANGLE 最终报 **`8`**——与本机 M5 在 Chromium 148 及 Chrome 158 实测 `8` 完全吻合。

3. **改动影响评估与建议（不改表、不写补丁）**
   - **建议：保持上游表不动**。上游 `kMac0`（M4）= `4`、`kMac1`（M2）= `4` 与新增 `kMac2`（M5）= `8` 三者与 Apple 官方硬件表、ANGLE 148 源码及 M5 真机实测全部一致，不存在错误值。
   - **若假设需改 M4 为 8 的影响评估（仅作参考，实际不应改）**：改动面仅 `components/ungoogled/webgl_config_data.h` 中 `kMac0_gl2_i32` 的 `{0x8D57, 4}` 一处；但一旦修改，所有现有 M4 环境在下次启动时 `MAX_SAMPLES` 会从 `4` 变为 `8`（导致 WebGL2 参数指纹变化），且会与真实 M4 硬件（Apple9 不支持 8x MSAA）矛盾。故不建议改动。

### 三、WP8 核实：语音列表 180 vs 19 差异原因（2026-12-01 实测查清）
- 本机（临时 profile）完整枚举结果：
  - 系统 Chrome 158 实际共 **199** 个语音 = **180** 个本地 macOS 语音（`localService=true`）+ **19** 个内置 Google Network TTS 扩展云端语音（`localService=false`，`Google Deutsch` … `Google 國語（臺灣）`）；
  - 上游 148 内核共 **180** 个语音 = **180** 个本地 macOS 语音 + **0** 个云端语音（ungoogled 移除了内置 Google TTS 扩展），与系统 Chrome 的 180 个本地语音 **100% 一致**。
- 首轮探针在系统 Chrome 只报 19 个，是因为 Google 云端扩展的 19 个语音加载快于 macOS 异步本地语音枚举，`voicesProbe()` 在首次 `onvoiceschanged` 就提前结束了。
- **结论**：148 内核本地语音无异常，不设开关时保持原状；设 `--fingerprint-voices` 时在 `SpeechSynthesis::OnSetVoiceList()` 做真机子集过滤。详见 `docs/changes/WP8.md`。

### 四、首次编译与续编状态（2026-12-02 更正与方案就绪）
- **失败原因更正**：Run `46352700759` 第 9 段（`build_job_08`）中止的真实原因是 **GitHub 没分到 macOS arm64 编译机（注解原文：`not acquired by Runner`）**，不是内存问题、不是编译错误，也不是 36h 超时。今后如再遇同类情况，直接用最新产物重新触发，无需修改任何配置。
- 第 7 段产物 `github_build_artifact_arm64` 完好：**3,887 MB**（`4,076,368,841 bytes`，< 10 GB 上限），保留至 **`2027-02-28`**。
- 编译进度：总目标 `55,906` 个，前 7 段累计完成 `28,710` 个（51.4%），剩 `27,196` 个（第 5～7 段每 5h 步数为 `307 / 533 / 343`）。
- **续编改动已就绪（待规划方过目后再推送/触发）**：
  1. `.github/scripts/github_build.sh`：默认 `ninja -j "${NINJA_JOBS:-2}"`；新增后台监控每 10 分钟输出 `sysctl vm.swapusage` 与 `memory_pressure -Q` 进编译日志；解析本段 `[done/total]` 统计完成步数并输出 `steps_completed`；
  2. `.github/workflows/incremental-build.yml`：新增 `ninja_jobs`（默认 `2`）与 `min_steps_first_segment`（默认 `0`，续编传 `700`）输入；续编第 1 段跑完后若仍为 `running` 且 `steps_completed < 700`，保留已上传的产物与日志并自动跳过后续分段停机上报。

### 五、既往已确认核实摘要
- **WP0.1 干跑**：试点序列 `[WP1, WP4, WP11]` 3/3 `PASS clean`，完整第二批 `[WP1, WP4, WP11, WP2, WP3]` 5/5 `PASS clean`，`domain_substitution.py` 后叠加验证全通。
- **WP0.4 上游 150**：`adryfish/fingerprint-chromium` 源码分支仍仅到 `148.0.7778.215`，继续基于 148 开发。
- **WP0.5 WebRTC**：`--webrtc-ip-handling-policy` 有效且 `kernel.cjs` 已改为始终显式传入。
- **WP3 M5 148 vs 158 采集对比**：`apple-m5-148.json` 与 `apple-m5.json`（Chrome 158）全部 34 项 WebGL1 与 61 项 WebGL2 参数及 `antialias` 完全一致；仅 WebGL2 扩展 Chrome 158 多 1 项 `WEBGL_shader_pixel_local_storage`（不入表）。入表采用 148 采集数据。
- **WP11 版本依据**：Chrome Releases 2026-05-27 公告（https://chromereleases.googleblog.com/2026/05/stable-channel-update-for-desktop.html）及 Google VersionHistory API（`mac_arm64` `.216` 100% 全量：https://versionhistory.googleapis.com/v1/chrome/platforms/mac_arm64/channels/stable/versions/148.0.7778.216/releases ；`.217` 仅 149 对照组最高 24.75%：https://versionhistory.googleapis.com/v1/chrome/platforms/mac_arm64/channels/stable/versions/148.0.7778.217/releases ）。
