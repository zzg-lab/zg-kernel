# WP3 改动点清单：显卡可指定并扩充 Mac 配置（M2 / M4 / M5）

> 对应方案：`~/Documents/cc/zg-browser/docs/指纹内核开发方案.md`（v1.4，WP3）
> 源码基准：Chromium `148.0.7778.215` + `fingerprint-chromium` 上游全部补丁链（核心位于 `011-gpu-info.patch` 与 `020-webgl-getparameter-timing.patch`）
> 状态：已按规划方审核意见修订两处（M5 独立命名表不进种子池 + 用 148 内核重采 M5 并对比 158），补丁 `patches/zg/gpu-select-and-m5.patch` 已编写并干跑通过

---

## 一、设计思路

1. **种子池保持 `[M4, M2]` 不变**：不向 `kMacOSWebGLConfigs`（长度 2）追加 M5，确保已有环境在不传 `--fingerprint-gpu` 时按 `seed % 2` 选出的显卡完全不变，不会发生「换设备」回归。
2. **新增独立命名查找表**：把 Apple M5 放入仅可按名称查找的常量 `kMacOSAppleM5WebGLConfig`，并用 `kMacOSNamedWebGLConfigs[]` 统一索引 `apple-m4`（指向 `kMacOSWebGLConfigs[0]`）、`apple-m2`（指向 `kMacOSWebGLConfigs[1]`）与 `apple-m5`（指向 `kMacOSAppleM5WebGLConfig`）。传入 `--fingerprint-gpu=<名称>` 时查找此表，未传或未命中时回退至 `configs[seed % configs.size()]`；且不修改 `struct WebGLConfig` 或 `kWindowsWebGLConfigs`。
3. **148 同源真机采集**：使用上游 `148.0.7778.215` 内核（不带 `--fingerprint`、临时 profile）采集本机 Apple M5 真实 WebGL1/WebGL2 参数，并与系统 Chrome 158 采集数据逐项比对，入表以 148 采集值为准。

---

## 二、改动文件与函数清单

### 1. 开关声明与跨进程传递（遵守开发规范 §5.1）

| 文件 | 改动位置 | 改动内容 | 原因 |
| :--- | :--- | :--- | :--- |
| `components/ungoogled/ungoogled_switches.h` | `namespace switches` 末尾（WP2 之后） | 声明 `kFingerprintGpu` | 暴露开关符号 |
| `components/ungoogled/ungoogled_switches.cc` | `namespace switches` 末尾（WP2 之后） | 定义 `"fingerprint-gpu"` | 定义命令行开关名 |
| `content/browser/renderer_host/render_process_host_impl.cc` | `PropagateBrowserCommandLineToRenderer()` | 传递清单加入 `switches::kFingerprintGpu` | `webgl_fingerprint.cc` 运行在渲染进程，必须传递此开关 |

### 2. WebGL 配置表与独立命名索引

| 文件 | 改动位置 | 改动内容 | 原因 |
| :--- | :--- | :--- | :--- |
| `components/ungoogled/webgl_config_data.h` | `kMacOSWebGLConfigs` 附近 | 追加由 `tools/webgl-data/apple-m5-148.json` 生成的 `kMac2_gl1_*` / `kMac2_gl2_*` 常量数组与 `kMacOSAppleM5WebGLConfig`；保持 `kMacOSWebGLConfigs` 仅含 `[M4, M2]`；新增 `struct NamedWebGLConfig` 与 `kMacOSNamedWebGLConfigs[]`（含 `apple-m4`、`apple-m2`、`apple-m5`） | 保证旧种子分布不变，同时支持按名称查全量配置（含 M5）且不改 Windows 表 |

### 3. 按名称选取显卡（与种子解耦）

| 文件 | 改动函数 | 改动内容 | 原因 |
| :--- | :--- | :--- | :--- |
| `third_party/blink/renderer/modules/webgl/webgl_fingerprint.cc` | `GetActiveWebGLConfig()`（L30–62） | 当 `platform == "macos"` 且存在 `switches::kFingerprintGpu` 时，转小写遍历 `kMacOSNamedWebGLConfigs`，命中则返回 `entry.config`；未传或未命中则继续走原 `configs[seed % configs.size()]` | 允许独立指定芯片且不影响种子派生的其他指纹；Worker `OffscreenCanvas` 共用该函数，天然主线程/Worker 一致 |

---

## 三、Apple M5 采集比对（Chromium 148 vs 系统 Chrome 158）

- 148 采集文件（入表依据）：`tools/webgl-data/apple-m5-148.json`（上游 148 内核无 `--fingerprint` 启动、临时 profile）
- 158 对照文件：`tools/webgl-data/apple-m5.json`（本机系统 Chrome 158、临时 profile）
- 逐项比对结论：
  - WebGL1 全量 34 项参数 + `antialias=true`：**完全一致**；
  - WebGL2 全量 61 项参数 + `antialias=true`：**完全一致**（包括真机 M5 的 `MAX_SAMPLES = 8`，而 M2/M4 为 `4`）；
  - 唯一差异在扩展列表（不入 `webgl_config_data.h`）：Chrome 158 比 Chromium 148 多 1 个 WebGL2 扩展 `WEBGL_shader_pixel_local_storage`（148 共 36 个，158 共 37 个）。

---

## 四、对应探针期望输出

- 固定同一 `--fingerprint=<seed>`，分别传入 `--fingerprint-gpu=apple-m2` / `apple-m4` / `apple-m5`：
  - `webgl.renderer`、`webgl2.renderer` 与 `worker.webglRenderer` 均等于对应芯片字符串，且全部 WebGL1/WebGL2 参数与采集值逐项相等（M5 的 WebGL2 `MAX_SAMPLES === 8`）；
  - 同一 seed 下切换 `--fingerprint-gpu` 时，`canvas.toDataURL`、`audio.sum`、`rects.hash` 保持不变；
- 不传 `--fingerprint-gpu` 时，偶数 seed 仍为 M4、奇数 seed 仍为 M2（种子池行为 100% 不变）。
