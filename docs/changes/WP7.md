# WP7 改动点清单：媒体设备（已移出 v1 — 留档暂不开发）

> 对应方案：`~/Documents/cc/zg-browser/docs/指纹内核开发方案.md`（WP7）
> 源码基准：Chromium `148.0.7778.215` + `fingerprint-chromium` 上游全部补丁链
> 状态：**规划方决定移出 v1，清单留档，不写补丁**（原因：① 仅伪装 `enumerateDevices()` 不够，已授权后的 `MediaStreamTrack.label` 与 `getSettings().deviceId` 仍为真实值，且用伪装 `deviceId` 调 `getUserMedia` 会失败，需在浏览器/渲染进程间做双向 ID 映射，改动面远超原估计；② 实测显示设备名随系统语言本地化如「默认 - MacBook Air麦克风」，英文名池对不上；③ 获客流程从不授予网站音视频权限，未授权态下 MacBook 宿主与 MacBook 画像设备列表本就一致）

---

## 一、真机授权态结构实测（系统 Chrome on Mac，临时 profile）

使用 `--use-fake-ui-for-media-stream`（不伪造设备，仅自动确认权限弹窗）在本机 MacBook 系统 Chrome 158 上对 `http://127.0.0.1` 授予音视频权限后，实测 `navigator.mediaDevices.enumerateDevices()` 真实结构如下：

| 物理硬件 | 返回条目数 | 结构细节（实测） |
| :--- | :---: | :--- |
| 物理麦克风（本机 2 个） | **3 条 `audioinput`** | 第 1 条为**额外附带**的 `deviceId: "default"` 别名（`label: "默认 - MacBook Air麦克风 (Built-in)"`，与内置麦克风共用同一 `groupId`）+ 2 条物理麦克风（均为 64 位小写 hex `deviceId`）；**全部为 `InputDeviceInfo` 实例** |
| 物理摄像头（本机 1 个） | **1 条 `videoinput`** | **无 `default` 别名**，仅物理设备条目（64 位小写 hex `deviceId`）；为 **`InputDeviceInfo` 实例**，`getCapabilities()` 返回 `{ aspectRatio, deviceId, facingMode: [], frameRate: {min:1, max:30}, groupId, height: {min:1, max:1920}, resizeMode: ["none", "crop-and-scale"], width: {min:1, max:1920} }` |
| 物理扬声器（本机 1 个） | **2 条 `audiooutput`** | 第 1 条为**额外附带**的 `deviceId: "default"` 别名（`label: "默认 - MacBook Air扬声器 (Built-in)"`）+ 1 条物理扬声器（64 位小写 hex `deviceId`）；**均为普通 `MediaDeviceInfo`（非 `InputDeviceInfo`，无 `getCapabilities`）** |
| **共享 `groupId`** | — | 内置物理麦克风 + `default` 麦克风 + 内置物理扬声器 + `default` 扬声器 **四条共用同一个 64 位 hex `groupId`**（实测均为 `5803bf23...`） |

**定稿计数规则**：开关 `--fingerprint-media-devices=<mic>,<cam>,<spk>` 中的三个数字代表**物理设备数**（与真实硬件模型一致）：
- `audioinput` 返回条目数：`mic == 0 ? 0 : (mic + 1)`（含 1 条 `default` 别名）
- `videoinput` 返回条目数：`cam`（无 `default` 别名）
- `audiooutput` 返回条目数：`spk == 0 ? 0 : (spk + 1)`（含 1 条 `default` 别名）

---

## 二、改动文件与函数清单

### 1. 开关声明与跨进程传递（遵守开发规范 §5.1）

| 文件 | 改动位置 | 改动内容 | 原因 |
| :--- | :--- | :--- | :--- |
| `components/ungoogled/ungoogled_switches.h` | `namespace switches` 末尾 | 声明 `COMPONENT_EXPORT(UNGOOGLED) extern const char kFingerprintMediaDevices[];` | 暴露开关符号 |
| `components/ungoogled/ungoogled_switches.cc` | `namespace switches` 末尾 | 定义 `const char kFingerprintMediaDevices[] = "fingerprint-media-devices";` | 格式 `<mic>,<cam>,<spk>`（物理设备数） |
| `content/browser/renderer_host/render_process_host_impl.cc` | `PropagateBrowserCommandLineToRenderer()` | 传递清单加入 `switches::kFingerprintMediaDevices` | `media_devices.cc` 运行在渲染进程，必须传递 |

### 2. 按类别独立判权的设备列表替换与事件抑制

| 文件 | 改动函数与行号（148 源码核实） | 改动内容 | 原因 |
| :--- | :--- | :--- | :--- |
| `third_party/blink/renderer/modules/mediastream/media_devices.cc` | 头部 `#include` | 引入 `"base/command_line.h"`、`"base/strings/string_number_conversions.h"`、`"base/strings/string_split.h"`、`"base/strings/string_util.h"`、`"components/ungoogled/ungoogled_switches.h"`、`"third_party/blink/renderer/platform/crypto.h"`（**不使用 `crypto/sha2.h`**，因 `mediastream/BUILD.gn` 无 `//crypto` 依赖；直接复用 Blink 内置 `blink::ComputeDigest(blink::kHashAlgorithmSha256, ...)`） | 零 `BUILD.gn` 变更即可安全计算 64 位小写 hex SHA-256 |
| `third_party/blink/renderer/modules/mediastream/media_devices.cc` | `MediaDevices::DevicesEnumerated()`（L1394–1483） | 仅当 `--fingerprint-media-devices` 解析合法时生效；**按类别分别判定授权状态**：<br>① `audio_authorized`：`enumeration[kMediaAudioInput]` 中存在任意非空 `device_id` 或 `label`；<br>② `video_authorized`：`enumeration[kMediaVideoInput]` 中存在任意非空 `device_id` 或 `label`；<br>③ 若 `!audio_authorized && !video_authorized`：原样透传（保持原生 3 条空记录）；<br>④ 若 `audio_authorized`：仅替换 `audioinput`（构造 `InputDeviceInfo`，`mic == 0 ? 0 : mic + 1` 条）与 `audiooutput`（构造 `MediaDeviceInfo`，`spk == 0 ? 0 : spk + 1` 条）；未授权的 `videoinput` 保留原空条目透传；<br>⑤ 若 `video_authorized`：仅替换 `videoinput`（构造 `InputDeviceInfo` 并通过 `SetVideoInputCapabilities()` 挂载真实 Mac 摄像头能力，`caps->device_id` 必须严格等于该条目的伪装 `deviceId` 以满足 `input_device_info.cc:37` 的 `DCHECK_EQ`，`formats` 包含 `1920x1080@30fps`、`1280x720@30fps`，`facing_mode = kNone`，`cam` 条）；未授权的 `audioinput`/`audiooutput` 保留原空条目透传 | 严格对齐真实 Chrome 单权限授权行为，且保证 `instanceof InputDeviceInfo` 与 `getCapabilities()` 与真机一致 |
| `third_party/blink/renderer/modules/mediastream/media_devices.cc` | `MediaDevices::OnDevicesChanged()`（L1233–1251） | 若存在合法的 `--fingerprint-media-devices` 开关，直接 `return;` 抑制向页面派发 `devicechange` 事件 | 防止宿主插拔物理耳机/外设时触发 `devicechange` 却导致伪装列表不变的异常信号 |

> 依赖检查：`third_party/blink/renderer/modules/mediastream/BUILD.gn` 经 `blink/renderer/platform` 已链接 `//components/ungoogled:ungoogled_switches` 与 `platform/crypto.h`，无需修改 `BUILD.gn`。

---

## 三、关键边界规则

1. **格式与校验**：`--fingerprint-media-devices=<mic>,<cam>,<spk>`，三段均为 `[0, 8]` 整数；格式非法或未传开关时保持原列表不变。
2. **与 `--fingerprint` 解耦（§5.8）**：若传了 `--fingerprint-media-devices` 但未传 `--fingerprint`，哈希与名称选择使用的 `seed` 默认回退为 `"0"`，开关独立生效、不崩溃。
3. **SHA-256 哈希与 `groupId` 共享**：
   - 站点隔离键：`origin = execution_context->GetSecurityOrigin()->ToString().Utf8()`；
   - 使用 `blink::ComputeDigest(blink::kHashAlgorithmSha256, ...)` 生成 64 位小写十六进制字符串；
   - `builtin_audio_group = SHA256(seed + "|" + origin + "|grp|builtin_audio")`：内置物理麦克风（第 1 个）、`default` 麦克风、内置物理扬声器（第 1 个）、`default` 扬声器 **共用此 `groupId`**；其余外设各自独立 `groupId`；
   - `default` 条目的 `deviceId` 固定为 `"default"`，其余物理设备 `deviceId = SHA256(seed + "|" + origin + "|dev|" + kind + "|" + idx)`；
   - 同一站点重开完全稳定，换站点（不同 origin）或换种子哈希不同。
4. **真实 Mac 设备名池**：
   - `audioinput`：第 1 个按种子从 `MacBook Pro Microphone (Built-in)` / `MacBook Air Microphone (Built-in)` 选取（对应 `default` 条目标签为 `"Default - " + name`）；第 2+ 个用 `External Microphone` / `Studio Display Microphone`；
   - `videoinput`：第 1 个用 `FaceTime HD Camera (Built-in)`，第 2+ 个用 `Studio Display Camera`；
   - `audiooutput`：第 1 个与内置麦克风同机型（如 `MacBook Pro Speakers (Built-in)`，对应 `default` 条目标签为 `"Default - " + name`）；第 2+ 个用 `External Headphones` / `Studio Display Speakers`。
5. **`0` 设备边界**：若某类配为 `0`（如 `0,1,1`），该类在授权后返回 0 条（不生成 `default` 条目）。

---

## 四、对应探针期望输出（含具体数量与断言）

1. **未授权默认场景（`tests/probe/probe.js` 直接运行，带 `--fingerprint=11 --fingerprint-media-devices=1,1,1`）**：
   - `r.mediaDevices.count === 3`；
   - `r.mediaDevices.kinds` 为 `["audioinput", "videoinput", "audiooutput"]`；
   - `r.mediaDevices.labels` 全为 `""`（与系统 Chrome 100% 一致）。
2. **音视频全授权场景（临时 profile 预置权限或 `--use-fake-ui-for-media-stream`，参数 `--fingerprint=11 --fingerprint-media-devices=1,1,1`）**：
   - `r.mediaDevices.count === 5`（`audioinput` 2 条 + `videoinput` 1 条 + `audiooutput` 2 条）；
   - `r.mediaDevices.kinds` 为 `["audioinput", "audioinput", "videoinput", "audiooutput", "audiooutput"]`；
   - `audioinput[0].deviceId === "default"`、`audiooutput[0].deviceId === "default"`；
   - `audioinput[0].groupId === audioinput[1].groupId === audiooutput[0].groupId === audiooutput[1].groupId`（均为 64 位小写 hex）；
   - 非 `default` 的 3 条物理设备 `deviceId` 均为 64 位小写 hex，全部 5 条 `label` 非空；
   - `audioinput` 与 `videoinput` 条目满足 `d instanceof InputDeviceInfo === true`，且 `videoinput[0].getCapabilities().width.max === 1920 && videoinput[0].getCapabilities().height.max === 1080`；`audiooutput` 条目满足 `d instanceof InputDeviceInfo === false`；
   - 同种子同站点重开 `r.mediaDevices.idsHash` 一致；换站点（`127.0.0.1` vs `localhost`）或换种子（`11` vs `12`）`idsHash` 不同。
3. **单授权场景（仅授麦克风、未授摄像头，参数 `--fingerprint=11 --fingerprint-media-devices=1,2,1`）**：
   - `audioinput` 2 条与 `audiooutput` 2 条为伪装值（非空 ID/label）；
   - `videoinput` 仍保持 1 条空条目（`deviceId === ""`、`label === ""`），绝不泄露伪装摄像头。
