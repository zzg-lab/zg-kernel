# WP8 改动点清单：语音列表（修订版 v2）

> 对应方案：`~/Documents/cc/zg-browser/docs/指纹内核开发方案.md`（WP8）
> 源码基准：Chromium `148.0.7778.215` + `fingerprint-chromium` 上游全部补丁链
> 状态：已按独立审核意见完成全部修订并完成补丁 `patches/zg/speech-voices-filter.patch` 及干跑验证，待规划方审补丁

---

## 一、疑点核查结论：为什么探针报内核 180 个、系统 Chrome 只报 19 个？

已在本机（临时 profile）实测系统 Chrome 158 与上游 148 内核的 `speechSynthesis.getVoices()` 完整条目，并核对 Chromium 148 源码：

| 浏览器 | 实际语音总数 | 本地 macOS 语音（`localService=true`） | 云端 Google 语音（`localService=false`） | 与 148 交集 |
| :--- | :---: | :---: | :---: | :---: |
| 系统 Chrome 158 | **199** | **180**（`婷婷`、`Albert`、`Eddy (...)` 等） | **19**（`Google Deutsch`、`Google US English` … `Google 國語（臺灣）`） | **180（本地语音 100% 相同）** |
| 上游 148 内核 | **180** | **180** | **0**（ungoogled-chromium 移除内置 Google Network TTS 扩展） | 180 |

**源码与实测归因**：
- 【148 源码核实】`content/browser/speech/tts_controller_impl.cc:391-418` 合并 `tts_platform->GetVoices()`（本地系统语音）与 `engine_delegate_->GetVoices()`（Chrome 内置 Google Network TTS 扩展提供的 19 个云端语音）；`tests/probe/probe.js:106-113` 的 `voicesProbe()` 在 `getVoices().length > 0` 或**首次** `onvoiceschanged` 时立即返回，不会等待后续列表更新。
- 【系统 Chrome 158 实测现象说明（勘误）】在系统 Chrome 158 中，19 个云端 Google 语音早于 180 个本地语音到达，因此 `probe.js` 首次回调只截获了 19 个云端语音；而在 Chromium 148 源码中，`content/browser/speech/tts_mac.mm:110-188, 221-223, 358-360` 显示 148 端 `TtsPlatformImplMac::GetVoices()` 是同步调用 `AVSpeechSynthesisVoice.speechVoices` 的（上述 19 先于 180 的时序差异是系统 Chrome 158 端的实测现象）。
- **结论**：148 内核返回的 180 个本地语音与真实 Chrome 的本地语音完全一致，不设开关时无需额外筛选；WP8 仅按 `--fingerprint-voices` 做真机子集过滤，绝不凭空造假。

---

## 二、改动文件与函数清单

### 1. 开关声明与跨进程传递（遵守开发规范 §5.1）

| 文件 | 改动位置 | 改动内容 | 原因 |
| :--- | :--- | :--- | :--- |
| `components/ungoogled/ungoogled_switches.h` | `namespace switches` 末尾 | 声明 `COMPONENT_EXPORT(UNGOOGLED) extern const char kFingerprintVoices[];` | 暴露开关符号 |
| `components/ungoogled/ungoogled_switches.cc` | `namespace switches` 末尾 | 定义 `const char kFingerprintVoices[] = "fingerprint-voices";` | 定义逗号分隔语音白名单开关 |
| `content/browser/renderer_host/render_process_host_impl.cc` | `PropagateBrowserCommandLineToRenderer()` | 传递清单加入 `switches::kFingerprintVoices` | `speech_synthesis.cc` 运行在渲染进程，必须传递 |

### 2. 语音列表过滤实现

| 文件 | 改动函数与行号（148 源码核实） | 改动内容 | 原因 |
| :--- | :--- | :--- | :--- |
| `third_party/blink/renderer/modules/speech/speech_synthesis.cc` | 头部 `#include` | 引入 `"base/command_line.h"`、`"base/strings/string_split.h"`、`"base/strings/string_util.h"`、`"components/ungoogled/ungoogled_switches.h"`、`<unordered_set>` | 解析 UTF-8 语音名称白名单 |
| `third_party/blink/renderer/modules/speech/speech_synthesis.cc` | `SpeechSynthesis::OnSetVoiceList()`（L88–96） | 在把 `mojom_voices` 写入 `voice_list_` 之前：① 若 `command_line->HasSwitch(switches::kFingerprintVoices)`，**强制调用 `command_line->GetSwitchValueUTF8(switches::kFingerprintVoices)`**（**严禁 `GetSwitchValueASCII`**，否则含中文/重音符时返回空串）；② 若值非空，按英文逗号 `,` 拆分并去除每项首尾空白，构建 UTF-8 名称集合；③ 仅保留 `mojom_voice->name.Utf8()` 命中集合的条目（顺序沿用宿主顺序）；④ 若过滤后列表非空且没有任何保留条目满足 `mojom_voice->is_default == true`，则将保留列表首条的 `mojom_voice->is_default` 设为 `true`（对齐 `content/browser/speech/speech_synthesis_impl.cc:103` 的单默认语音不变式）；⑤ 即使交集为空，也以空 `voice_list_` 正常调用 `VoicesDidChange()`。未传开关或为空串时完全透传原列表 | 入口单点过滤，`getVoices()` 与 `onvoiceschanged` 天然一致，支持中文与重音符语音名，不造假 |

> 依赖检查：`third_party/blink/renderer/modules/speech/BUILD.gn` 经 `blink/renderer/platform` 已链接 `//components/ungoogled:ungoogled_switches`，无需改 `BUILD.gn`。
> Worker：`speechSynthesis` 仅存在于 `Window`，无 Worker 出口。

---

## 三、关键边界规则（已全部定稿）

1. **强制 UTF-8 读取**：使用 `GetSwitchValueUTF8()`，确保 `"婷婷"`、`"Amélie"`、`"Eddy (英语（美国）)"` 等非 ASCII 语音名正常匹配。
2. **分隔符锁定**：统一使用英文逗号 `,` 分隔（实测本机 180 个 macOS 语音名均不含英文逗号 `,`），自动去除每项首尾空白并忽略空段。
3. **空交集处理**：若 `--fingerprint-voices` 传入非空名称列表（如 `"NonExistentVoice"`），但宿主没有任何匹配语音，返回空列表 `[]` 并正常触发 `VoicesDidChange()`，**不回退**为 180 个。
4. **`is_default` 不变式**：过滤后列表非空时，确保恒有 1 条 `default === true`（若原默认语音被过滤掉，将保留列表的第 1 条设为 `is_default = true`）。
5. **与 `--fingerprint` 解耦**：不要求传入 `--fingerprint`，单独传 `--fingerprint-voices` 同样生效；未传或传空串时保持宿主真实 180 个语音不变。

---

## 四、对应探针期望输出

对照 `tests/probe/probe.js` 的 `r.voices` 字段：
- 传入 `--fingerprint-voices="婷婷,Daniel,Albert,NonExistentVoice"`（宿主含 `婷婷`、`Daniel`、`Albert`，不含 `NonExistentVoice`）：
  - `r.voices.count === 3`；
  - `r.voices.sample` 为 `["婷婷", "Albert", "Daniel"]`（按宿主原始顺序，仅包含「开关列表 ∩ 宿主真实语音」）；
  - `speechSynthesis.getVoices().filter(v => v.default).length === 1`；
  - 同配置重开 `r.voices.count` 与 `r.voices.hash` 完全一致。
- 传入 `--fingerprint-voices="NonExistentVoice"`：`r.voices.count === 0`。
- 不传开关时：`r.voices.count === 180`（与宿主本地真实语音数一致）。
