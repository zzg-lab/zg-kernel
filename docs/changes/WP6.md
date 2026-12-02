# WP6 改动点清单：地理位置（修订版 v3）

> 对应方案：`~/Documents/cc/zg-browser/docs/指纹内核开发方案.md`（WP6）
> 源码基准：Chromium `148.0.7778.215` + `fingerprint-chromium` 上游全部补丁链
> 状态：已按规划方定案（方案 A 跳过 macOS 系统定位检查、不启动宿主 CoreLocation、DevTools ClearOverride 恢复命令行位置）与独立复审意见（修复 `watchPosition()` 死循环与 `source_set("permissions")`）完成补丁 `patches/zg/geolocation-override.patch` 及干跑验证，待规划方审补丁

---

## 一、设计思路与关键机制核实

1. **进程归属【148 源码核实】**：
   - `content/browser/device/device_service.cc:126` 在 macOS 桌面端直接将 Device Service 运行在浏览器主进程内，`services/device/geolocation/geolocation_impl.cc` 可直接通过 `base::CommandLine::ForCurrentProcess()` 读取 `--fingerprint-location`。
   - `switches::kFingerprintLocation` 已由上游 `000-add-fingerprint-switches.patch` 完成三处同步，本包直接复用。
2. **macOS 系统级定位权限拦截问题【148 源码核实】**：
   - 核实 `chrome/browser/permissions/permission_manager_factory.cc:91-97` 与 `components/permissions/contexts/geolocation_permission_context_system.cc:37-75`：在 macOS 上，即使网站已获浏览器站点级授权（`CONTENT_SETTING_ALLOW` / `PermissionOption::kAllowed`），只要宿主 macOS TCC 对 `Chromium.app` 的系统定位服务状态为 `kNotDetermined` 或 `kDenied`（CI 临时签名的二进制每次重签都会触发此状态），`GeolocationPermissionContextSystem::GetPermissionStatusInternal()` 会将权限降级为 `ASK`/`BLOCK`，导致 `content/browser/geolocation/geolocation_service_impl.cc:166-175` 在调用 `BindGeolocation()` 前直接拒绝，**`GeolocationImpl` 根本不会被创建**。
   - **定稿方案（方案 A）**：当 `--fingerprint-location` 解析出合法坐标时，既然位置完全由内核静态覆盖提供、**绝不调用宿主 macOS CoreLocation**，在 `GeolocationPermissionContextSystem::GetPermissionStatusInternal()` 中跳过宿主 `system_permission_` 降级判断，直接返回站点级权限 `site_permission`。网站级权限弹窗（`ASK`）、拒绝（`BLOCK`）与允许（`ALLOW`）流程保持 100% 原生不变，内核绝不自动给网站授权。

---

## 二、改动文件与函数清单

### 1. 构建依赖（必改）

| 文件 | 改动位置（148 源码核实） | 改动内容 | 原因 |
| :--- | :--- | :--- | :--- |
| `services/device/geolocation/BUILD.gn` | `source_set("geolocation")` 的 `deps`（L52–62） | 添加 `"//components/ungoogled:ungoogled_switches"` | 源码核实当前无此依赖；`ungoogled_switches` 仅依赖 `//base`，无循环依赖（注意 L50 启用了 `wexit_time_destructors`，不可写全局非平凡静态对象） |
| `components/permissions/BUILD.gn` | `source_set("permissions")`（L26）的 `deps`（L176–181 `os_level_geolocation_permission_supported` 分支） | 添加 `"//components/ungoogled:ungoogled_switches"` | 供 `geolocation_permission_context_system.cc` 检查 `switches::kFingerprintLocation` |

### 2. macOS 系统级定位权限放行（保留站点级权限完整流程）

| 文件 | 改动函数与行号（148 源码核实） | 改动内容 | 原因 |
| :--- | :--- | :--- | :--- |
| `components/permissions/contexts/geolocation_permission_context_system.cc` | `GeolocationPermissionContextSystem::GetPermissionStatusInternal()`（L37–75） | 在检查完站点权限 `site_permission` 确认为允许后、进入 `switch (system_permission_)`（L61）之前：若命令行存在合法的 `--fingerprint-location`（经同一校验规则验证 `lat ∈ [-90,90]`、`lng ∈ [-180,180]`、`accuracy > 0`），直接 `return site_permission;`；未传或非法时维持原 `switch (system_permission_)` | 避免临时签名或未开系统定位的 Mac 宿主把已授权站点误降级为 `DENIED`，同时严格保持站点级授权弹窗与拒绝逻辑不变 |

### 3. 地理位置坐标覆盖（区分命令行覆盖与 DevTools 覆盖）

| 文件 | 改动函数与行号（148 源码核实） | 改动内容 | 原因 |
| :--- | :--- | :--- | :--- |
| `services/device/geolocation/geolocation_impl.h` | `GeolocationImpl` 成员变量 | 新增 `mojom::GeopositionResultPtr cli_position_override_;`（与 DevTools 专用的 `position_override_` 分离） | 避免刷新时间戳误改 DevTools 自定义时间戳，并清晰处理 `ClearOverride()` |
| `services/device/geolocation/geolocation_impl.cc` | 匿名辅助函数 `BuildCliLocationOverride()` | 解析 `--fingerprint-location=<纬度>,<经度>[,<精度米>]`：校验 `std::isfinite`、`lat ∈ [-90, 90]`、`lng ∈ [-180, 180]`、`accuracy > 0`（省略时默认 `20.0`），设置 `timestamp = base::Time::Now()`，通过 `ValidateGeoposition()` 校验后返回 `mojom::GeopositionResultPtr` | 单点解析与合法性校验 |
| `services/device/geolocation/geolocation_impl.cc` | `GeolocationImpl::GeolocationImpl()`（L25–39） | 构造时初始化 `cli_position_override_ = BuildCliLocationOverride();` | 实例创建即持有命令行覆盖坐标 |
| `services/device/geolocation/geolocation_impl.cc` | `GeolocationImpl::ResumeUpdates()`（L58–65）、`StartListeningForUpdates()`（L67–87）、`SetHighAccuracyHint()`（L89–98） | 优先级：`position_override_`（DevTools）> `cli_position_override_`（命令行）> 宿主 `GeolocationProvider`。若命中 `cli_position_override_`，克隆一份并刷新 `timestamp = base::Time::Now()` 后调用 `OnLocationUpdate(...)` 并直接 `return`（不向宿主 CoreLocation 订阅） | 覆盖 `BindGeolocation()` 与 `OnPermissionUpdated()`（L157 调 `StartListeningForUpdates()`）所有入口，绝不触发真实定位 |
| `services/device/geolocation/geolocation_impl.cc` | `GeolocationImpl::QueryNextPosition()`（L100–113） | **仅当 `current_result_` 非空（尚未消费）**且 `!position_override_ && cli_position_override_` 时，将 `current_result_->get_position()->timestamp` 刷新为 `base::Time::Now()` 再调用 `ReportCurrentPosition()`；若 `current_result_` 已消费（为空），则保持原生行为挂起 `position_callback_` 等待新更新（**严禁在 `current_result_` 为空时重发**） | 避免 `watchPosition()` 因 Blink `geolocation.cc:649-650` 立即续调 `QueryNextPosition()` 而触发 100% CPU 无限 Mojo IPC 死循环；`getCurrentPosition()` 每次新建连接仍会拿到最新时间戳，且完全不改 DevTools `SetOverride()` 的自定义时间戳 |
| `services/device/geolocation/geolocation_impl.cc` | `GeolocationImpl::ClearOverride()`（L137–140） | 清除 `position_override_`（DevTools 覆盖）后，若存在 `cli_position_override_` 则恢复上报命令行覆盖，否则走 `StartListeningForUpdates()` | 明确 DevTools 取消覆盖后的确定行为 |

> **单源提取说明**：为避免 `geolocation_permission_context_system.cc` 与 `geolocation_impl.cc` 各自重复解析 `--fingerprint-location`（遵守 §5.13），在 `components/ungoogled/ungoogled_switches.h/.cc` 中导出一个公共解析函数 `COMPONENT_EXPORT(UNGOOGLED) bool ParseFingerprintLocation(double* lat, double* lng, double* accuracy)`，两处统一调用。

---

## 三、关键边界规则

1. **格式**：`--fingerprint-location=<lat>,<lng>` 或 `--fingerprint-location=<lat>,<lng>,<accuracy>`（如 `31.2304,121.4737,25`），`accuracy` 省略默认 `20.0`。
2. **非法值容错**：参数缺失、非有限数（`NaN`/`Inf`）、`lat ∉ [-90, 90]`、`lng ∉ [-180, 180]`、`accuracy <= 0` 时，两处均静默回退原生行为。
3. **权限隔离**：内核绝不自动授予站点地理位置权限；未授权站点 `permissions.query({name:'geolocation'})` 仍为 `"prompt"`，被拒绝站点为 `"denied"`。
4. **DevTools 优先级**：DevTools `SetOverride()` 优先于命令行覆盖；`ClearOverride()` 恢复命令行覆盖。

---

## 四、对应探针期望输出与授权态验收方法

因现行 `tests/probe/probe.js:194` 仅读取 `r.geolocationPermission`、未调用 `getCurrentPosition()`，验收分两步：
1. **未授权基线（探针直接运行）**：
   - 启动参数带 `--fingerprint-location=31.2304,121.4737,25`（全新临时 profile，无预置授权）；
   - 期望：`r.geolocationPermission === "prompt"`（与系统 Chrome 一致）。
2. **已授权坐标验收（配套无 CDP 验证脚本，预置临时 profile 的 `Default/Preferences`）**：
   - 在临时 profile 的 `Default/Preferences` 写入 `profile.content_settings.exceptions.geolocation["http://127.0.0.1:<port>,*"] = { "setting": 1 }`（允许站点定位），打开本地 http 页面调用 `navigator.geolocation.getCurrentPosition(pos => ..., err => ..., { maximumAge: 5000, timeout: 5000 })`；
   - 期望：
     - 成功回调触发（无 `PERMISSION_DENIED` 或超时）；
     - `pos.coords.latitude === 31.2304`、`pos.coords.longitude === 121.4737`、`pos.coords.accuracy === 25`；
      - `Math.abs(Date.now() - pos.timestamp) < 5000`；
      - 同环境重开坐标一致；不传 `--fingerprint-location` 时行为与系统 Chrome 一致。
3. **新签名内核 + 系统定位未决定状态实测（规划方追加验收项）**：
   - 使用新 ad-hoc 签名的内核（macOS TCC 对该 `Chromium.app` 处于 `kNotDetermined` 状态），全新临时 profile 启动并传入 `--fingerprint-location=31.2304,121.4737,25`；
   - 页面调用 `navigator.geolocation.getCurrentPosition(...)`，用户在浏览器站点级授权弹窗点击「允许」；
   - 期望：**全程不弹出 macOS 系统级定位授权框**，且页面成功读到设定的 `31.2304 / 121.4737 / 25`。
