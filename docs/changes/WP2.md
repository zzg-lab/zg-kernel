# WP2 改动点清单：屏幕分辨率与缩放

> 对应方案：`~/Documents/cc/zg-browser/docs/指纹内核开发方案.md`（v1.4，WP2）
> 源码基准：Chromium `148.0.7778.215` + `fingerprint-chromium` 上游全部补丁链
> 状态：规划方审核通过，补丁 `patches/zg/screen-spoof.patch` 已编写并干跑通过

---

## 一、设计思路

不在 `screen.width()` / `screen.height()` 等单个 Blink 接口零散打补丁，而是在浏览器进程向渲染进程下发 `display::ScreenInfo` / `display::ScreenInfos` 的统一源头（`RenderWidgetHostImpl::GetScreenInfo()` 与 `GetScreenInfos()`）覆盖屏幕参数。

原因：
- `window.screen.*`、CSS 媒体查询（如 `matchMedia('(device-width: ...)')`）、主 frame 与跨源 iframe（OOPIF）均从 `VisualProperties.screen_infos` 读取，在源头覆盖一次即可保证全局自洽；
- 缩放比例直接使用已实测生效的 Chromium 原生开关 `--force-device-scale-factor`，能真实改变渲染比例与 `devicePixelRatio` / `matchMedia('(resolution: ...dppx)')`，不另行篡改 `device_scale_factor`。

---

## 二、改动文件与函数清单

### 1. 开关声明与跨进程传递（遵守开发规范 §5.1）

上游 `000-add-fingerprint-switches.patch` 已声明并传递 `kFingerprintScreenWidth`（`--fingerprint-screen-width`）与 `kFingerprintScreenHeight`（`--fingerprint-screen-height`），本包直接复用，仅新增 2 个开关：

| 文件 | 改动位置 | 改动内容 | 原因 |
| :--- | :--- | :--- | :--- |
| `components/ungoogled/ungoogled_switches.h` | `namespace switches` 末尾 | 声明 `kFingerprintMenubarHeight`、`kFingerprintDockHeight` | 暴露新开关符号 |
| `components/ungoogled/ungoogled_switches.cc` | `namespace switches` 末尾 | 定义 `"fingerprint-menubar-height"`、`"fingerprint-dock-height"` | 定义开关名 |
| `content/browser/renderer_host/render_process_host_impl.cc` | `PropagateBrowserCommandLineToRenderer()`（L3787 附近） | 传递清单加入 `switches::kFingerprintMenubarHeight`、`switches::kFingerprintDockHeight` | 遵守 §5.1 规范，保持所有开关在浏览器与渲染进程可见性一致 |

> 依赖检查：`content/browser/BUILD.gn` 已由上游 `fingerprinting-flags-client-rects-and-measuretext.patch` 添加 `"//components/ungoogled:ungoogled_switches"`，无需改 `BUILD.gn`。

### 2. 屏幕信息统一覆盖

| 文件 | 改动函数与行号（148 源码核实） | 改动内容 | 原因 |
| :--- | :--- | :--- | :--- |
| `content/browser/renderer_host/render_widget_host_impl.cc` | 头部 `#include` | 引入 `components/ungoogled/ungoogled_switches.h`（`base/command_line.h` 与 `base/strings/string_number_conversions.h` 按需补齐） | 读取命令行开关并解析整数 |
| `content/browser/renderer_host/render_widget_host_impl.cc` | 匿名命名空间新增 `ApplyFingerprintScreenInfo(display::ScreenInfo& info)` 与 `ApplyFingerprintScreenInfos(display::ScreenInfos& infos)` | 统一实现屏幕宽高、可用区域、单屏收敛逻辑（详见第三节） | 避免 `GetScreenInfo` 与 `GetScreenInfos` 逻辑重复与不一致 |
| `content/browser/renderer_host/render_widget_host_impl.cc` | `RenderWidgetHostImpl::GetScreenInfo()`（L1910–1922） | 取出 `screen_info` 后调用 `ApplyFingerprintScreenInfo(screen_info)` 再返回 | 覆盖单屏查询入口 |
| `content/browser/renderer_host/render_widget_host_impl.cc` | `RenderWidgetHostImpl::GetScreenInfos()`（L1924–1929） | 取出 `screen_infos` 后调用 `ApplyFingerprintScreenInfos(screen_infos)` 再返回 | `GetVisualProperties()`（L1021）通过此函数下发屏幕信息到主 frame 与 OOPIF |

---

## 三、关键边界规则（已按规划方要求定稿）

1. **触发条件**：仅当 `--fingerprint-screen-width` 与 `--fingerprint-screen-height` **同时存在且均为正整数（`> 0`）** 时触发覆盖；否则保持原值透传，确保不设开关时与真机完全一致。
2. **上下边距兜底（不写死任何常量）**：
   - 在覆盖 `rect` 之前，先从宿主真实的 `info.rect` 与 `info.available_rect` 计算真实边距：
     - `host_top_inset = std::max(0, info.available_rect.y() - info.rect.y())`
     - `host_bottom_inset = std::max(0, info.rect.bottom() - info.available_rect.bottom())`
   - 若传入 `--fingerprint-menubar-height`（有效非负整数），`top_inset` 取开关值，否则沿用 `host_top_inset`。
   - 若传入 `--fingerprint-dock-height`（有效非负整数），`bottom_inset` 取开关值，否则沿用 `host_bottom_inset`。
   - 保护截断：若 `top_inset + bottom_inset >= height`，将 `top_inset = 0`、`bottom_inset = 0`，防止产生 0 或负高度的无效 `available_rect`。
3. **矩形赋值**：
   - `info.rect = gfx::Rect(0, 0, width, height)`
   - `info.available_rect = gfx::Rect(0, top_inset, width, height - top_inset - bottom_inset)`
   - `info.is_extended = false`
   - `info.is_primary = true`
4. **多显示器收敛**：
   - 在 `ApplyFingerprintScreenInfos(display::ScreenInfos& infos)` 中，当触发覆盖时，取出 `current = infos.current()`，调用 `ApplyFingerprintScreenInfo(current)`，并将 `infos = display::ScreenInfos(current)`（收敛为仅含 1 块主屏的 `ScreenInfos`），确保多屏宿主下 `screen.isExtended` 恒为 `false`。
5. **缩放比例**：不改 `info.device_scale_factor`。管理器通过原生 `--force-device-scale-factor=<factor>` 控制缩放；不传时保持真机缩放。
6. **窗口尺寸**：由管理器约束不超过伪装屏幕尺寸，内核不做截断。

---

## 四、对应探针期望输出（对照 `tests/probe/probe.js` 的 `screen` 与 `checks` 字段）

以参数 `--fingerprint-screen-width=2560 --fingerprint-screen-height=1440 --fingerprint-menubar-height=33 --fingerprint-dock-height=61 --force-device-scale-factor=2` 启动探针：

- 主页面 `r.screen`：
  - `width === 2560`、`height === 1440`
  - `availTop === 33`、`availLeft === 0`
  - `availWidth === 2560`、`availHeight === 1346`（`1440 - 33 - 61`）
  - `isExtended === false`
  - `devicePixelRatio === 2`
  - `mediaDeviceWidthMatches === true`（`matchMedia('(device-width: 2560px)')`）
- 探针 `r.checks`（覆盖规划方追加的 3 条验收场景）：
  - `checks.screenIframe === true`（跨源 iframe `http://localhost:<port>/sub` 与主页面 `SCREEN_KEYS` 一致，忽略原生权限受限的 `isExtended`）
  - `checks.screenPopup === true`（`window.open` 弹窗初始屏幕值与主页面完全一致）
  - `checks.popupActuallyResizedOrMoved === true`（确认弹窗确实完成了 `resizeTo` / `moveBy`）
  - `checks.screenPopupAfterResizeMove === true`（弹窗缩放与移动之后，屏幕值仍与主页面完全一致）
- 不传宽高开关时，主页面与系统 Chrome 一致。（窗口位置与尺寸不超出伪装屏幕由管理器负责，内核不处理。）
