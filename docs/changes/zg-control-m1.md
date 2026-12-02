# zg-control M1：Browser Process 私有控制通道（设计修正与实现清单）

> 对应架构文档：`/Users/zz/.gemini/antigravity/brain/28ee5520-9148-490a-8429-d7eb1b41c771/zhigeng-browser-control-design.md`
> 源码基准：Chromium `148.0.7778.215` + v1 核心栈（`WP1 + WP4 + WP11 + WP2 + WP3`）
> 补丁文件：`patches/zg/zg-control-m1.patch`

---

## 一、相对原设计文档的 4 处内核级修正（全部已落地）

1. **`dom.queryRect / queryAll / getText / getAttr`（§4.3）**：
   - Browser Process 无 DOM 布局树；统一通过 `RenderFrameHost::ExecuteJavaScriptInIsolatedWorld(..., ISOLATED_WORLD_ID_CHROME_INTERNAL, ...)` 在隔离世界执行只读查询（不启动 DevTools `Runtime.enable`，绕过页面 CSP，不污染 Main World），遍历 `WebContents::ForEachRenderFrameHost` 穿透同源/跨域 OOPIF 与 Shadow DOM，在 Browser 侧经 `RenderWidgetHostView::TransformPointToRootCoordSpaceF()` 将子帧 CSS/DIP 坐标换算为顶层主视图根坐标，并在隔离世界用 `elementsFromPoint()` 计算 `occluded`。
2. **`input.mouseMove / mouseClick / mouseWheel`（§4.4）**：
   - 原文档表格写 `ForwardMouseEvent`（不走 OOPIF 路由），修正为经 `WebContentsImpl::GetInputEventRouter()->RouteMouseEvent / RouteMouseWheelEvent` 派发，走完整 OOPIF hit-test 路由，并补齐单调递增的 `base::TimeTicks::Now()` 时间戳与按住/修饰键状态。
3. **`clipboard.set` + macOS 粘贴（§4.4）**：
   - 启用 `--zg-control-socket` 时，通过 `ui::Clipboard::SetClipboardForCurrentThread(ui::ClipboardNonBacked::CreateForZgControl())` 复用 Chromium 148 原生 `ui::ClipboardNonBacked`（macOS 默认已编译，零 `BUILD.gn` 变更），彻底隔离 OS 剪贴板；
   - 解决 macOS `Cmd+V` 走 AppKit 菜单快捷键的问题：提供 `clipboard.paste`（直接调 `WebContents::Paste()`），同时 `input.keyEvent` 收到 `Meta+v / Control+v`（或 `a/c/x`）时自动通过 `ForwardKeyboardEventWithCommands` 附带 `paste` / `selectAll` / `copy` / `cut` 编辑命令。
4. **`page.setFocus` 持久焦点与可见性锁（§4.2）**：
   - 仅调一次 `Focus()` 会被 macOS 窗口失焦触发 `Blur()` 打回、或被后台可见性降级。修正为 `WebContents::IncrementCapturerCount(gfx::Size(), /*stay_hidden=*/false, /*stay_awake=*/true, /*is_activity=*/true)` 强制锁定 `Visibility::VISIBLE`，叠加 `RenderWidgetHostImpl::SetZgFocusLocked(true)` 在 `Blur()` / `SetActive(false)` 中忽略 OS 失焦事件。

---

## 二、启动方式与安全边界

- **命令行开关**：`--zg-control-socket=/tmp/zg-acc01.sock`（仅指定 UDS 路径；不传该开关时内核零开销、行为与普通浏览器完全一致）。
- **鉴权 Token**：**严禁放命令行**，由调度器通过环境变量 **`ZG_CONTROL_TOKEN`** 传入（32 字节随机串）；若环境变量为空则拒绝启动服务。
- **权限与协议**：Unix Domain Socket 文件权限强制 `chmod 0600`；NDJSON（每行一条 JSON-RPC 2.0）；连接建立后首条请求必须为 `auth.handshake`，失败返回 `-32001` 并立即断开。

---

## 三、改动文件清单

### 1. 极薄挂钩点（仅改动现有 Chromium 文件 ~60 行）
- `components/ungoogled/ungoogled_switches.h/.cc`：新增 `kZgControlSocket`（`zg-control-socket`，仅浏览器进程使用，不传给渲染进程）。
- `ui/base/clipboard/clipboard_non_backed.h`：新增 `static std::unique_ptr<ClipboardNonBacked> CreateForZgControl()` 公开工厂。
- `content/public/browser/web_contents.h`、`content/browser/web_contents/web_contents_impl.h/.cc`：新增 5 个薄封装方法 `ZgRouteMouseEvent`、`ZgRouteMouseWheelEvent`、`ZgForwardKeyboardEventWithCommands`、`ZgImeCommitText`、`ZgSetFocusLocked`。
- `content/browser/renderer_host/render_widget_host_impl.h/.cc`：新增 `zg_focus_locked_` 成员与 `SetZgFocusLocked(bool)`，锁定时忽略 `Blur()` 与 `SetActive(false)`。
- `chrome/browser/ui/browser.cc`：`Browser::RunFileChooser()` 开头调用 `zg_control::TryConsumeArmedFileChooser(...)`，命中 one-shot 预置则直接回填 `FileSelected()` 并推送 `file.onChooserConsumed`，不弹系统框。
- `chrome/browser/chrome_browser_main.cc`：`PostBrowserStart()` 启动 `ZgControlServer` 并切换 `ClipboardNonBacked`；`PostMainMessageLoopRun()` 停止服务并清理 UDS 文件。
- `chrome/browser/BUILD.gn`：将 `chrome/browser/zg_control/` 4 个新文件加入非 Android 构建列表。

### 2. 独立新模块（全部集中在 `chrome/browser/zg_control/`）
- `chrome/browser/zg_control/zg_control_server.{h,cc}`：POSIX UDS 服务 + `base::Thread("ZgControlIO")` + NDJSON 帧编解码 + Token 握手鉴权 + 服务端主动通知推送。
- `chrome/browser/zg_control/zg_control_dispatcher.{h,cc}`：全部 M1 接口分发实现（`auth.handshake`、`profile.flush`、`system.shutdown`、`tab.list/create/activate/close`、`page.navigate/getState/setFocus/captureFrame`、`dom.queryRect/queryAll/getText/getAttr`、`input.mouseMove/mouseClick/mouseWheel/keyEvent/insertText`、`clipboard.set/clear/paste`、`file.armChooser/disarmChooser` + `file.onChooserConsumed`、`cookie.getAll/set`）。

---

## 四、配套测试客户端

- `tools/zg-control-test.cjs`：零依赖 Node.js 测试客户端，启动带 `--zg-control-socket` + `ZG_CONTROL_TOKEN` 的内核，依次验证鉴权、标签页、导航、持久焦点、隔离世界 DOM 定位与遮挡检测、OOPIF 路由鼠标点击/滚轮、IME 输入、内存剪贴板富文本粘贴、one-shot 文件上传无弹窗、截图和 Cookie 读写。
