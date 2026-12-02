# WP9 核实方案：端口扫描保护（修订版 v2 — 预计不写补丁）

> 对应方案：`~/Documents/cc/zg-browser/docs/指纹内核开发方案.md`（WP9 — 核实为主，预计不写补丁）
> 源码基准：Chromium `148.0.7778.215`（`services/network/public/cpp/features.cc`、`content_settings_registry.cc`、`peer_connection_dependency_factory.cc`）
> 状态：已按独立审核意见重写定稿（补齐 `SplitPermissions` 拆分后的真实 `Preferences` 键名、消除上游 `disable_non_proxied_udp` 对 WebRTC 测试的假阳性污染、完善含 UDP 监听/CORS/三组对照的完整验证方法及可量化断言、修正行号，并已通过独立复审），待规划方复审

---

## 一、Chromium `148.0.7778.215` 源码核实结论

1. **`services/network/public/cpp/features.cc`（原始 148 精确行号）**：

| Feature 名称 | 148 行号 | 默认状态 | 覆盖范围 |
| :--- | :---: | :---: | :--- |
| `kLocalNetworkAccessChecks`（`LocalNetworkAccessChecks`） | L237 | **默认启用** | 公网页面访问回环/内网地址的 `fetch` / XHR / 子资源 |
| `kLocalNetworkAccessChecksWarn`（参数） | L240–244 | `false` | `false` 表示真实拦截而非仅警告 |
| `kLocalNetworkAccessChecksWebRTC`（`LocalNetworkAccessChecksWebRTC`） | L251–252 | **默认关闭** | 公网页面经 WebRTC 探测回环/内网地址 |
| `kLocalNetworkAccessChecksWebSockets`（`LocalNetworkAccessChecksWebSockets`） | L273–274 | **默认启用** | 公网页面对回环/内网的 `WebSocket` 连接 |
| `kLocalNetworkAccessChecksWebTransport`（`LocalNetworkAccessChecksWebTransport`） | L281–282 | **默认启用** | 公网页面对回环/内网的 `WebTransport` 连接 |
| **`kLocalNetworkAccessChecksSplitPermissions`** | **L286–287** | **默认启用** | **将本地网络访问权限拆分为 `loopback-network` 与 `local-network` 两项独立权限** |

2. **WebRTC 接入路径【源码核实】**：
   - `content/child/runtime_features.cc:524-528` 与 `third_party/blink/renderer/modules/peerconnection/peer_connection_dependency_factory.cc:251-304, 1016-1017, 1120-1122` 确认：传入 `--enable-features=LocalNetworkAccessChecksWebRTC` 后，会开启 `RuntimeEnabledFeatures::LocalNetworkAccessWebRTCEnabled()` 并向 `PeerConnectionDependencies` 与 `P2PPortAllocator` 注入 `LocalNetworkAccessPermissionFactory`，按地址类型分别校验 `loopback-network`（`127.0.0.1` / `::1`）或 `local-network`（RFC1918 内网 IP）。
3. **白名单对应的 `Preferences` 真实键名【源码核实】**：
   - 核实 `components/content_settings/core/common/content_settings_types.mojom:456-462` 与 `components/content_settings/core/browser/content_settings_registry.cc:803-834`：因 `kLocalNetworkAccessChecksSplitPermissions` 在 148 默认启用，仅写旧键 `local-network-access` **不会生效**！
   - 管理器对某公网站点授予本地网络白名单时，必须在环境 `Default/Preferences` 中写入拆分后的真实键：
     - `profile.content_settings.exceptions.loopback-network["<公网origin>,*"] = { "setting": 1 }`（放行 `127.0.0.1` / `::1`）
     - `profile.content_settings.exceptions.local-network["<公网origin>,*"] = { "setting": 1 }`（放行内网如 `192.168.x.x` / `10.x.x.x`）

---

## 二、启用的命令行开关（无需内核补丁）

由管理器（`zg-browser/src/service/kernel.cjs`）开启端口扫描保护时追加：

```text
--enable-features=LocalNetworkAccessChecksWebRTC
```

---

## 三、严格可复现的三组对照验证方案（消除假阳性与 CORS 干扰）

### 1. 测试基础设施准备
- **本地监听靶机（三协议全监听）**：
  1. **HTTP 服务**（`127.0.0.1:<http_port>`，以及可选宿主机局域网 IP `<lan_ip>:<http_port>`）：响应头必须带 `Access-Control-Allow-Origin: *` 与 `Access-Control-Allow-Private-Network: true`（避免授权放行后因 CORS 报错误判失败），并计数 `httpHits`；
  2. **WebSocket 服务**（`ws://127.0.0.1:<ws_port>/`）：接受握手后立即回复 `"ok"`，并计数 `wsHits`；
  3. **UDP 监听服务**（`dgram.createSocket('udp4')` 监听 `127.0.0.1:<udp_port>`）：记录任何收到的 STUN Binding Request UDP 包，计数 `udpHits`。
- **公网 HTTPS 测试页面**：必须从公网 HTTPS 源（例如自控测试域或公共 HTTPS 页面）发起以下 3 项探测，避免与 `127.0.0.1` 同属本地地址空间绕过 LNA 检查：
  1. `fetch('http://127.0.0.1:<http_port>/ping')`
  2. `new WebSocket('ws://127.0.0.1:<ws_port>/')`（等待 `open` 或 `error`/`close`）
  3. **WebRTC STUN 探测**：创建 `pc = new RTCPeerConnection({ iceServers: [{ urls: 'stun:127.0.0.1:<udp_port>' }] })` → `pc.createDataChannel('probe')` → `offer = await pc.createOffer()` → `await pc.setLocalDescription(offer)`（真实触发 ICE 代理向 `127.0.0.1:<udp_port>` 发送 STUN UDP 包）。

### 2. 消除上游 `disable_non_proxied_udp` 污染的关键前提
上游 `default-webrtc-ip-handling-policy.patch` 默认把 WebRTC 设为 `disable_non_proxied_udp`，若不传 `--webrtc-ip-handling-policy=default`，WebRTC 本就禁止发非代理 UDP，会导致「未授权失败是假阳性、授权后放行必败」。因此以下三组对照**全部显式携带 `--webrtc-ip-handling-policy=default`**，且每次使用全新临时 `--user-data-dir`：

| 对照组 | 启动参数与 `Preferences` 预设 | 期望客户端结果 | 期望靶机计数断言 |
| :--- | :--- | :--- | :--- |
| **A. 无保护基线（证明靶机可达）** | `--webrtc-ip-handling-policy=default --disable-features=LocalNetworkAccessChecks,LocalNetworkAccessChecksWebSockets,LocalNetworkAccessChecksWebRTC` | `fetch` 成功、`WebSocket` `open`、WebRTC 发出 STUN 包 | `httpHits >= 1 && wsHits >= 1 && udpHits >= 1` |
| **B. 开启保护、未授权（拦截验证）** | `--webrtc-ip-handling-policy=default --enable-features=LocalNetworkAccessChecksWebRTC`（无白名单，不点击允许） | `fetch` reject、`WebSocket` error/close、WebRTC 不发往 `127.0.0.1` | **`httpHits === 0 && wsHits === 0 && udpHits === 0`** |
| **C. 开启保护 + 写入白名单（放行验证）** | 同 B，但在启动前向临时 profile 的 `Default/Preferences` 写入 `loopback-network`（测 `127.0.0.1`）与 `local-network`（测局域网 `<lan_ip>`）为 `{ "setting": 1 }` | `fetch` 成功（HTTP 200）、`WebSocket` `open`、WebRTC 发出 STUN 包 | **`httpHits >= 1 && wsHits >= 1 && udpHits >= 1`** |

- **内网 IP 补充用例**：对局域网 `<lan_ip>:<http_port>` 执行与 B/C 相同的对比，验证 `local-network` 拆分权限独立生效（仅授 `loopback-network` 时 `<lan_ip>` 仍 `hits === 0`，追加 `local-network` 后 `hits >= 1`）。

### 3. 失败兜底
若三组对照中任意一项未满足上述量化断言（尤其是 WebRTC 在组 B 出现 `udpHits > 0` 或组 C 仍 `udpHits === 0`），再转入内核补丁方案并重新提交改动点清单。
