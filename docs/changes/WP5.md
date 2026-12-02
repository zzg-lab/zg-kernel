# WP5 改动点清单：字体自定义列表（修订版 v4）

> 对应方案：`~/Documents/cc/zg-browser/docs/指纹内核开发方案.md`（WP5）
> 源码基准：Chromium `148.0.7778.215` + `fingerprint-chromium` 上游全部补丁链（核心位于 `006-font-fingerprint.patch`）+ `chrome/app/resources/locale_settings_mac.grd`
> 状态：已按规划方审核意见完成 2 处返工（补全 `locale_settings_mac.grd` 全量必保留字体 + 本机实测中文本地化字体名后将**全部**按名称查找统一改为「先查到字体再比对实际家族名」）并重新生成 `patches/zg/font-whitelist.patch` 通过干跑，待规划方复审补丁

---

## 一、设计思路与缺字回退核实

1. **为什么只影响「按字体名查找」、不影响「缺字回退」**【148 源码核实】：
   - CSS `font-family`、Canvas `ctx.font` 以及字体宽度探测脚本（含 `tests/probe/probe.js` 的 `detectFonts()`）均走 `FontCache::GetFontData()`（`font_cache.cc:152`）→ `FontCache::GetFontPlatformData()`（`font_cache.cc:126`，打完 `006` 补丁后约 L246），且 `creation_params.CreationType() == kCreateFontByFamily`、`alternate_font_name != AlternateFontName::kLastResort`。
   - macOS 非 Emoji 缺字（含中日韩汉字）走 `FontCache::PlatformFallbackFontForCharacter()`（`font_cache_mac.mm:318-378`）→ `GetAlternateFontPlatformData()` → `GetSubstituteFont()` → CoreText `CTFontCreateForString()` → `FontPlatformDataFromCTFont()`，**完全不经过** `FontCache::GetFontPlatformData()`，不会导致中文方块字。
   - macOS Emoji 缺字走 `font_cache_mac.mm:323-328`，调用 `GetFontData(font_description, AtomicString(kColorEmojiFontMac))`（`"Apple Color Emoji"`，L292）；`GetLastResortFallbackFont()`（`font_cache_mac.mm:380-397`）调用 `GetFontData(..., kTimes / kLucidaGrande, AlternateFontName::kAllowAlternate)`（注意传入的是 `kAllowAlternate` 而非 `kLastResort`）。将 `"Apple Color Emoji"`、`"Times"`、`"Lucida Grande"` 纳入白名单模式的系统必选字体集即可保证 Emoji 与最后兜底完全不受影响。
   - `FontCache::SystemFontPlatformData()`（`font_cache.cc:110-124`）在 macOS 上被 `#if !BUILDFLAG(IS_MAC)` 排除不编译；macOS 的 `system-ui` 在 `font_cache_mac.mm:414-417` 经 `CreateFontPlatformData()` → `MatchSystemUIFont()`（会先过 `GetFontPlatformData`，故 `system-ui` 必须放行）。
2. **与 `--fingerprint` 解耦且不污染 `006` 原有种子池**：
   - 独立于 `HasSwitch(switches::kFingerprint)` 优先判断 `--fingerprint-fonts`（只受 `--disable-spoofing=font` 约束）；
   - **绝不修改** `006-font-fingerprint.patch` 原有的 `IsBasicFont()`（其中含 `Arial`、`Helvetica Neue`、`Times New Roman`、`Courier New` 等 25 项），避免污染现有种子 2% 隐藏逻辑或导致常见字体无法被白名单隐藏。

---

## 二、改动文件与函数清单

### 1. 开关声明与跨进程传递（遵守开发规范 §5.1）

| 文件 | 改动位置 | 改动内容 | 原因 |
| :--- | :--- | :--- | :--- |
| `components/ungoogled/ungoogled_switches.h` | `namespace switches` 末尾 | 声明 `COMPONENT_EXPORT(UNGOOGLED) extern const char kFingerprintFonts[];` | 暴露开关符号 |
| `components/ungoogled/ungoogled_switches.cc` | `namespace switches` 末尾 | 定义 `const char kFingerprintFonts[] = "fingerprint-fonts";` | 定义逗号分隔字体白名单开关 |
| `content/browser/renderer_host/render_process_host_impl.cc` | `PropagateBrowserCommandLineToRenderer()` | 传递清单加入 `switches::kFingerprintFonts` | `FontCache` 运行在渲染进程，必须传递 |

### 2. 白名单过滤实现

| 文件 | 改动函数与行号（148 源码 + 006 补丁核实） | 改动内容 | 原因 |
| :--- | :--- | :--- | :--- |
| `third_party/blink/renderer/platform/fonts/font_cache.cc` | 头部 `#include` | 补齐 `"base/no_destructor.h"`、`"base/strings/string_split.h"`、`"base/strings/string_util.h"`、`"third_party/skia/include/core/SkString.h"`、`"third_party/skia/include/core/SkTypeface.h"`、`<unordered_set>` | 支撑 UTF-8 拆分、无析构静态缓存与 `SkTypeface` 实际家族名查询 |
| `third_party/blink/renderer/platform/fonts/font_cache.cc` | 新增匿名函数 `IsWhitelistMandatoryFont(const std::string& lower_family)` | 独立于 `006` 的 `IsBasicFont()`，仅在白名单模式使用（大小写不敏感），完整收录 `chrome/app/resources/locale_settings_mac.grd`（Chromium 148）全部默认字体 + macOS 兜底/Emoji 与 CSS 通用族：<br>• 系统/通用族：`-webkit-standard`、`system-ui`、`blinkmacsystemfont`、`-apple-system`、`serif`、`sans-serif`、`monospace`、`cursive`、`fantasy`、`math`<br>• 英文默认（`locale_settings_mac.grd`）：`times`、`menlo`、`roboto`、`helvetica`、`apple chancery`、`papyrus`、`stix two math`<br>• 日文默认：`hiragino kaku gothic pron`、`osaka`、`biz udgothic`、`hiragino mincho pron`<br>• 韩文默认：`apple sd gothic neo`、`applemyungjo`<br>• 简中默认：`pingfang sc`、`stheiti`、`songti sc`、`kaiti sc`<br>• 繁中默认：`pingfang tc`、`heiti tc`、`songti tc`、`kaiti tc`<br>• 天城文默认：`devanagari mt`、`kohinoor devanagari`<br>• macOS 兜底与 Emoji：`lucida grande`、`courier`、`apple color emoji`、`pingfang hk` | 保证 `monospace`（`Menlo`）、`cursive`、`fantasy`、`math` 及中日韩/天城文默认字体均不失效；同时不动 `006` 原有 25 项 `IsBasicFont()`，不改变旧种子行为，且 `Arial`、`Helvetica Neue`、`Times New Roman`、`Courier New` 等仍可自由隐藏 |
| `third_party/blink/renderer/platform/fonts/font_cache.cc` | 新增匿名函数 `GetFingerprintFontWhitelist()` | 使用 `base::NoDestructor<std::unordered_set<std::string>>` 缓存，通过 **`command_line->GetSwitchValueUTF8(switches::kFingerprintFonts)`**（**严禁 `GetSwitchValueASCII`**）读取并按 `,` 拆分、去首尾空白、`base::ToLowerASCII` 转小写（UTF-8 非 ASCII 字节保持原样） | 支持含中文的字体名，避免 `-Wexit-time-destructors` 编译报错，且对主线程与 Worker 并发初始化安全 |
| `third_party/blink/renderer/platform/fonts/font_cache.cc` | 新增匿名函数 `IsTypefaceAllowedByWhitelist(SkTypeface*, whitelist)` | 对实际查到的 `SkTypeface*`，同时读取 `typeface->getFamilyName(...)` 与 `typeface->createFamilyNameIterator()` 遍历全部本地化家族名（如 `"PingFang SC"` / `"苹方-简"`、`"Hiragino Sans GB"` / `"冬青黑体简体中文"`），任一实际所属家族名命中 `IsWhitelistMandatoryFont` 或白名单集合即返回 `true`，否则返回 `false` | 本机系统 Chrome 实测已证实中文本地化字体名（7/7 组如 `"冬青黑体简体中文"` ↔ `"Hiragino Sans GB"`）均可查到同一字体且宽度完全相等；统一用**实际查到的字体所属家族名**比对白名单，确保中英文名与 `local()` 行为 100% 一致 |
| `third_party/blink/renderer/platform/fonts/font_cache.cc` | `FontCache::GetFontPlatformData()`（006 补丁插入点之前） | 在 `006` 的 `if (command_line->HasSwitch(switches::kFingerprint) ...)` **之前**新增独立分支：当 `command_line->HasSwitch(switches::kFingerprintFonts)` 且白名单非空、未被 `--disable-spoofing=font` 禁用、`creation_params.CreationType() == kCreateFontByFamily` 且 `alternate_font_name != AlternateFontName::kLastResort` 时：① 非 `kLocalUniqueFace` 且请求名本身命中 `IsWhitelistMandatoryFont`（含 `system-ui`/`monospace` 等通用别名）时直接查并返回；② **其余全部按名称查找（含普通家族名、中文本地化名与 `kLocalUniqueFace` `local()`）**均先调 `font_platform_data_cache_.GetOrCreateFontPlatformData(...)` 查出实际字体，再调用 `IsTypefaceAllowedByWhitelist(result->Typeface(), whitelist)` 判定，命中返回 `result`（**跳过上游 006 的 2% 随机隐藏**），未命中返回 `nullptr`。未传 `--fingerprint-fonts` 或为空串时原样进入上游 `006` | 与 `--fingerprint` 解耦，英文名/本地化名/`local()` 完全一致；不传时与上游 100% 一致 |

> 依赖检查：`third_party/blink/renderer/platform/BUILD.gn` 已依赖 `//components/ungoogled:ungoogled_switches`，无需改 `BUILD.gn`。
> Worker 一致性：Worker 中 `OffscreenCanvas` 走同一 `FontCache::GetFontPlatformData()`，主线程与 Worker 一致。

---

## 三、关键边界规则

1. **名称编码与匹配**：强制使用 `GetSwitchValueUTF8()`，支持中文字体名；按 `,` 拆分、去首尾空白、ASCII 部分大小写不敏感。
2. **`@font-face { src: local(...) }`（`kLocalUniqueFace`）**：`font_cache.cc:183-194` 会传入 `AlternateFontName::kLocalUniqueFace`，此时 `Family()` 为 PostScript/Full 名（如 `"Arial-BoldMT"`、`"Times New Roman Bold"`、`"PingFangSC-Regular"`）；白名单先查出实际 `FontPlatformData` 与 `SkTypeface`，再以**实际查到的字体所属家族名**（`getFamilyName()` 及 `createFamilyNameIterator()` 全部本地化家族名）精确比对白名单与必选字体集——既不误杀白名单内字体的字重变体，也绝不会因前缀猜测把 `Times New Roman Bold` 误放行为 `Times`。
3. **`window.queryLocalFonts()` 边界**：`third_party/blink/renderer/modules/font_access/font_access.cc:48-88` 经 Mojo 在浏览器进程枚举，需要用户显式授予 `local-fonts` 权限；v1 不处理该 API，管理器默认不给网站「本地字体」权限。
4. **基础必选字体**：仅保障系统 UI、通用族、`GetLastResortFallbackFont`（`Times`/`Lucida Grande`）、苹方与 `Apple Color Emoji`；不把 `Arial`/`Helvetica Neue`/`Times New Roman`/`Courier New` 锁死在必选集里。
5. **关闭与回退**：`--disable-spoofing=font` 时白名单失效；未传 `--fingerprint-fonts` 或为空串时完全走上游 `006` 逻辑。

---

## 四、对应探针期望输出

对照 `tests/probe/probe.js` 的 `r.fonts`（50 个常见字体宽度测量法）：
- 传入 `--fingerprint-fonts="Georgia,Monaco,Avenir,Futura,Optima"`（不传或传 `--fingerprint` 均可，故意排除宿主已安装的 `Arial`、`Helvetica Neue`、`Times New Roman`、`Courier New`、`Baskerville`、`Didot`、`Chalkboard`、`Gill Sans`、`Palatino`、`Verdana`、`Tahoma`、`Impact`、`Comic Sans MS`、`Trebuchet MS`、`Hiragino Sans GB`、`Heiti SC`、`STSong` 等 15+ 字体）：
  - `r.fonts` **必须包含** `Georgia`、`Monaco`、`Avenir`、`Futura`、`Optima` 以及必保留集里出现在 `FONTS` 的项（`Helvetica`、`Menlo`、`PingFang SC`、`PingFang TC`、`Songti SC`、`Kaiti SC`、`STHeiti`、`Apple Color Emoji` 等）；
  - `r.fonts` **必须不包含** 任何上述被排除的字体（含 `Arial`、`Helvetica Neue`、`Times New Roman`、`Courier New`、`Hiragino Sans GB`、`Heiti SC`、`STSong`、`Baskerville` 等）；
  - 中文本地化名一致性验证：当白名单包含 `"Hiragino Sans GB"` 时，用 `"冬青黑体简体中文"` 与 `"Hiragino Sans GB"` 均能命中；当白名单不含该字体时，中英文名均返回未命中；
  - `font-family: monospace` 保持等宽（`Menlo` 有效）；同配置重开 `r.fonts` 完全一致；
  - 打开中文 + Emoji 常用页面（如 Wikipedia 中文页、GitHub）显示正常、无方块字。
