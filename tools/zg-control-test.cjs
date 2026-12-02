#!/usr/bin/env node
'use strict';

// Zero-dependency end-to-end test client for zg-control M1 (UDS JSON-RPC 2.0).
// Usage:
//   Launch mode: node tools/zg-control-test.cjs --bin "/path/to/Chromium.app/Contents/MacOS/Chromium"
//   Attach mode: ZG_CONTROL_TOKEN=... node tools/zg-control-test.cjs --socket /tmp/zg.sock

const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const net = require('net');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

function parseArgs(argv) {
  const out = {};
  for (let i = 2; i < argv.length; i++) {
    if (argv[i] === '--bin' && argv[i + 1]) out.bin = argv[++i];
    else if (argv[i] === '--socket' && argv[i + 1]) out.socket = argv[++i];
    else if (argv[i] === '--keep-open') out.keepOpen = true;
  }
  return out;
}

class ZgRpcClient {
  constructor(socketPath) {
    this.socketPath = socketPath;
    this.sock = null;
    this.buf = '';
    this.nextId = 1;
    this.pending = new Map();
    this.notifications = [];
    this.notifWaiters = [];
  }

  connect() {
    return new Promise((resolve, reject) => {
      this.sock = net.createConnection(this.socketPath, () => resolve());
      this.sock.on('error', reject);
      this.sock.on('data', (chunk) => {
        this.buf += chunk.toString('utf8');
        let idx;
        while ((idx = this.buf.indexOf('\n')) !== -1) {
          const line = this.buf.slice(0, idx).trim();
          this.buf = this.buf.slice(idx + 1);
          if (!line) continue;
          let msg;
          try {
            msg = JSON.parse(line);
          } catch (e) {
            continue;
          }
          if (msg.id !== undefined && msg.id !== null) {
            const p = this.pending.get(msg.id);
            if (p) {
              this.pending.delete(msg.id);
              if (msg.error) p.reject(Object.assign(new Error(msg.error.message), { code: msg.error.code }));
              else p.resolve(msg.result);
            }
          } else if (msg.method) {
            this.notifications.push(msg);
            for (let i = this.notifWaiters.length - 1; i >= 0; i--) {
              const w = this.notifWaiters[i];
              if (w.method === msg.method) {
                this.notifWaiters.splice(i, 1);
                w.resolve(msg.params);
              }
            }
          }
        }
      });
      this.sock.on('close', () => {
        for (const [, p] of this.pending) {
          p.reject(new Error('Socket closed'));
        }
        this.pending.clear();
      });
    });
  }

  call(method, params = {}, timeoutMs = 15000) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`RPC timeout: ${method}`));
      }, timeoutMs);
      this.pending.set(id, {
        resolve: (v) => { clearTimeout(t); resolve(v); },
        reject: (e) => { clearTimeout(t); reject(e); },
      });
      this.sock.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    });
  }

  waitNotification(method, timeoutMs = 10000) {
    const existing = this.notifications.findIndex((n) => n.method === method);
    if (existing !== -1) {
      const [n] = this.notifications.splice(existing, 1);
      return Promise.resolve(n.params);
    }
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error(`Notification timeout: ${method}`)), timeoutMs);
      this.notifWaiters.push({
        method,
        resolve: (p) => { clearTimeout(t); resolve(p); },
      });
    });
  }

  close() {
    if (this.sock) this.sock.destroy();
  }
}

function startFixtureServer() {
  const html = `<!doctype html>
<html>
<head>
<meta charset="utf-8" />
<title>zg-control M1 Test Fixture</title>
<style>
  body { margin: 0; padding: 24px; font-family: sans-serif; height: 2400px; }
  #btn-box { position: relative; width: 200px; height: 48px; margin-bottom: 16px; }
  #occluded-btn { position: absolute; left: 0; top: 0; width: 160px; height: 40px; }
  #blocker { position: absolute; left: 0; top: 0; width: 160px; height: 40px; background: rgba(255,0,0,0.3); z-index: 10; }
  #text-input { width: 300px; height: 32px; font-size: 16px; display: block; margin: 12px 0; }
  #editor { width: 320px; height: 80px; border: 1px solid #333; padding: 8px; margin: 12px 0; }
  #file-input { display: block; margin: 12px 0; }
</style>
</head>
<body>
  <h1 id="heading">zg-control M1 Fixture</h1>
  <div id="shadow-host"></div>
  <div id="btn-box">
    <button id="occluded-btn">Hidden Button</button>
    <div id="blocker">Overlay</div>
  </div>
  <input id="text-input" type="text" placeholder="type here" />
  <div id="editor" contenteditable="true"></div>
  <input id="file-input" type="file" />
  <div id="status" data-clicks="0" data-trusted="false" data-files="">ready</div>
  <script>
    const host = document.getElementById('shadow-host');
    const sr = host.attachShadow({ mode: 'open' });
    sr.innerHTML = '<button id="shadow-btn" style="width:160px;height:40px;">Shadow Click</button>';
    const status = document.getElementById('status');
    sr.getElementById('shadow-btn').addEventListener('click', (e) => {
      const c = Number(status.dataset.clicks || '0') + 1;
      status.dataset.clicks = String(c);
      status.dataset.trusted = String(e.isTrusted);
      status.textContent = 'clicked:' + c + ':trusted=' + e.isTrusted;
    });
    document.getElementById('file-input').addEventListener('change', (e) => {
      const names = Array.from(e.target.files || []).map(f => f.name).join(',');
      status.dataset.files = names;
    });
  </script>
</body>
</html>`;

  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(html);
    });
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      resolve({ server, url: `http://127.0.0.1:${port}/` });
    });
  });
}

async function waitForSocket(socketPath, timeoutMs = 20000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (fs.existsSync(socketPath)) {
      try {
        const c = new ZgRpcClient(socketPath);
        await c.connect();
        c.close();
        return;
      } catch (_) {}
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error(`Timed out waiting for socket ${socketPath}`);
}

function assert(cond, msg) {
  if (!cond) throw new Error(`ASSERTION FAILED: ${msg}`);
}

async function main() {
  const args = parseArgs(process.argv);
  const results = [];
  const step = async (name, fn) => {
    try {
      const info = await fn();
      console.log(`  [PASS] ${name}${info ? ' — ' + info : ''}`);
      results.push({ name, ok: true });
    } catch (e) {
      console.error(`  [FAIL] ${name} — ${e.message}`);
      results.push({ name, ok: false, error: e.message });
      throw e;
    }
  };

  let proc = null;
  let tmpDir = null;
  let fixture = null;
  let socketPath = args.socket;
  let token = process.env.ZG_CONTROL_TOKEN || '';

  try {
    if (args.bin) {
      tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zg-ctrl-'));
      socketPath = path.join(tmpDir, 'zg.sock');
      token = crypto.randomBytes(24).toString('hex');
      const profileDir = path.join(tmpDir, 'profile');
      fixture = await startFixtureServer();

      console.log(`Launching kernel: ${args.bin}`);
      console.log(`  UDS: ${socketPath} (NO --remote-debugging-port)`);
      proc = spawn(
        args.bin,
        [
          `--user-data-dir=${profileDir}`,
          `--zg-control-socket=${socketPath}`,
          '--use-mock-keychain',
          '--no-first-run',
          '--no-default-browser-check',
          'about:blank',
        ],
        {
          env: { ...process.env, ZG_CONTROL_TOKEN: token },
          stdio: ['ignore', 'pipe', 'pipe'],
        }
      );
      await waitForSocket(socketPath);
    } else {
      assert(socketPath, 'Pass --bin <chromium> or --socket <uds-path>');
      assert(token, 'Set ZG_CONTROL_TOKEN env var for attach mode');
    }

    // 1. Security checks: unauthenticated call & wrong token MUST fail (-32001)
    await step('auth.reject_unauthenticated', async () => {
      const bad = new ZgRpcClient(socketPath);
      await bad.connect();
      let code = 0;
      try {
        await bad.call('tab.list', {});
      } catch (e) {
        code = e.code;
      }
      bad.close();
      assert(code === -32001, `expected -32001, got ${code}`);
      return 'code=-32001';
    });

    await step('auth.reject_wrong_token', async () => {
      const bad = new ZgRpcClient(socketPath);
      await bad.connect();
      let code = 0;
      try {
        await bad.call('auth.handshake', { token: 'wrong-token', clientVersion: '1.0' });
      } catch (e) {
        code = e.code;
      }
      bad.close();
      assert(code === -32001, `expected -32001, got ${code}`);
      return 'code=-32001';
    });

    const client = new ZgRpcClient(socketPath);
    await client.connect();

    await step('auth.handshake', async () => {
      const r = await client.call('auth.handshake', { token, clientVersion: '1.0' });
      assert(r.ok === true && r.chromiumVersion, JSON.stringify(r));
      return `chromium=${r.chromiumVersion} profile=${r.profileId}`;
    });

    if (!args.bin) {
      await step('tab.list (attach smoke)', async () => {
        const r = await client.call('tab.list', {});
        assert(Array.isArray(r.tabs), 'tabs array');
        return `count=${r.tabs.length}`;
      });
      client.close();
      return;
    }

    let tabId;
    await step('tab.create + tab.list + tab.activate', async () => {
      const c = await client.call('tab.create', { url: 'about:blank', active: true });
      tabId = c.tabId;
      assert(Number.isInteger(tabId) && tabId > 0, `bad tabId ${tabId}`);
      const list = await client.call('tab.list', {});
      assert(list.tabs.some((t) => t.tabId === tabId), 'created tab in tab.list');
      await client.call('tab.activate', { tabId });
      return `tabId=${tabId}`;
    });

    await step('page.navigate', async () => {
      const r = await client.call('page.navigate', {
        tabId,
        url: fixture.url,
        waitUntil: 'load',
        timeoutMs: 15000,
      });
      assert(r.ok === true && r.httpStatus === 200, JSON.stringify(r));
      return `status=${r.httpStatus} url=${r.finalUrl}`;
    });

    await step('page.setFocus + page.getState', async () => {
      await client.call('page.setFocus', { tabId, focused: true });
      const st = await client.call('page.getState', { tabId });
      assert(st.visibility === 'visible', `visibility=${st.visibility}`);
      assert(st.viewport && st.viewport.width > 0, JSON.stringify(st.viewport));
      return `visibility=${st.visibility} hasFocus=${st.hasFocus} vp=${st.viewport.width}x${st.viewport.height}`;
    });

    let shadowBtnRect;
    await step('dom.queryRect (Shadow DOM + occluded)', async () => {
      const qShadow = await client.call('dom.queryRect', {
        tabId,
        selector: '#shadow-btn',
        shadow: true,
      });
      assert(qShadow.found && qShadow.visible && !qShadow.occluded, JSON.stringify(qShadow));
      shadowBtnRect = qShadow.rect;

      const qOcc = await client.call('dom.queryRect', {
        tabId,
        selector: '#occluded-btn',
      });
      assert(qOcc.found && qOcc.occluded === true, `expected occluded=true, got ${JSON.stringify(qOcc)}`);
      return `shadow=(${Math.round(shadowBtnRect.x)},${Math.round(shadowBtnRect.y)}) occludedCheck=ok`;
    });

    await step('input.mouseMove + input.mouseClick (isTrusted)', async () => {
      const cx = shadowBtnRect.x + shadowBtnRect.w / 2;
      const cy = shadowBtnRect.y + shadowBtnRect.h / 2;
      await client.call('input.mouseMove', {
        tabId,
        points: [
          { x: cx - 40, y: cy - 20, delayMs: 15 },
          { x: cx - 15, y: cy - 5, delayMs: 15 },
          { x: cx, y: cy, delayMs: 10 },
        ],
      });
      await client.call('input.mouseClick', { tabId, x: cx, y: cy, button: 'left', pressMs: 45 });
      await new Promise((r) => setTimeout(r, 100));
      const txt = await client.call('dom.getText', { tabId, selector: '#status' });
      assert(txt.found && txt.value.includes('clicked:1:trusted=true'), JSON.stringify(txt));
      return txt.value;
    });

    await step('input.insertText (Chinese UTF-8 IME commit)', async () => {
      const inp = await client.call('dom.queryRect', { tabId, selector: '#text-input' });
      await client.call('input.mouseClick', {
        tabId,
        x: inp.rect.x + 20,
        y: inp.rect.y + inp.rect.h / 2,
      });
      await client.call('input.insertText', { tabId, text: '知更内核私有通道测试' });
      await new Promise((r) => setTimeout(r, 80));
      const val = await client.call('dom.getAttr', { tabId, selector: '#text-input', attr: 'value' });
      assert(val.found && val.value === '知更内核私有通道测试', JSON.stringify(val));
      return `value="${val.value}"`;
    });

    await step('clipboard.set (isolated HTML) + clipboard.paste + clear', async () => {
      const ed = await client.call('dom.queryRect', { tabId, selector: '#editor' });
      await client.call('input.mouseClick', {
        tabId,
        x: ed.rect.x + 20,
        y: ed.rect.y + 20,
      });
      await client.call('clipboard.set', {
        text: 'isolated-clip-text',
        html: '<b>isolated-rich-html</b>',
      });
      await client.call('clipboard.paste', { tabId });
      await new Promise((r) => setTimeout(r, 150));
      const edText = await client.call('dom.getText', { tabId, selector: '#editor' });
      assert(edText.value.includes('isolated-rich-html') || edText.value.includes('isolated-clip-text'), JSON.stringify(edText));
      await client.call('clipboard.clear', {});
      return `pasted="${edText.value.trim()}"`;
    });

    await step('file.armChooser + zero-OS-dialog upload + notification', async () => {
      const sampleFile = path.join(tmpDir, 'zg-upload-sample.txt');
      fs.writeFileSync(sampleFile, 'hello zg-control\n');
      const arm = await client.call('file.armChooser', {
        tabId,
        paths: [sampleFile],
        ttlMs: 10000,
      });
      assert(arm.armId, JSON.stringify(arm));
      const notifPromise = client.waitNotification('file.onChooserConsumed', 8000);
      const fi = await client.call('dom.queryRect', { tabId, selector: '#file-input' });
      await client.call('input.mouseClick', {
        tabId,
        x: fi.rect.x + 24,
        y: fi.rect.y + fi.rect.h / 2,
      });
      const notif = await notifPromise;
      assert(notif.armId === arm.armId && notif.fileCount === 1, JSON.stringify(notif));
      await new Promise((r) => setTimeout(r, 100));
      const filesAttr = await client.call('dom.getAttr', { tabId, selector: '#status', attr: 'data-files' });
      assert(filesAttr.value === 'zg-upload-sample.txt', JSON.stringify(filesAttr));
      return `armId=${notif.armId} file=${filesAttr.value}`;
    });

    await step('input.mouseWheel', async () => {
      await client.call('input.mouseWheel', {
        tabId,
        x: 200,
        y: 200,
        steps: [
          { dx: 0, dy: -120, delayMs: 20 },
          { dx: 0, dy: -180, delayMs: 20 },
        ],
      });
      await new Promise((r) => setTimeout(r, 200));
      const st = await client.call('page.getState', { tabId });
      assert(st.scroll && st.scroll.y > 0, `expected scroll.y > 0, got ${JSON.stringify(st.scroll)}`);
      return `scrollY=${Math.round(st.scroll.y)}`;
    });

    await step('page.captureFrame (jpeg)', async () => {
      const cap = await client.call('page.captureFrame', { tabId, format: 'jpeg', quality: 75 });
      const buf = Buffer.from(cap.base64, 'base64');
      assert(cap.width > 0 && cap.height > 0 && buf[0] === 0xff && buf[1] === 0xd8, 'valid jpeg');
      return `${cap.width}x${cap.height} (${buf.length} bytes)`;
    });

    await step('cookie.set + cookie.getAll', async () => {
      const setRes = await client.call('cookie.set', {
        cookies: [
          {
            name: 'zg_test_ck',
            value: 'ok_148',
            domain: '127.0.0.1',
            path: '/',
            secure: false,
            httpOnly: false,
          },
        ],
      });
      assert(setRes.ok && setRes.count === 1, JSON.stringify(setRes));
      const all = await client.call('cookie.getAll', { domain: '127.0.0.1' });
      assert(all.cookies.some((c) => c.name === 'zg_test_ck' && c.value === 'ok_148'), JSON.stringify(all));
      return `cookies=${all.cookies.length}`;
    });

    await step('profile.flush + system.shutdown', async () => {
      await client.call('profile.flush', {});
      if (!args.keepOpen) {
        await client.call('system.shutdown', {});
      }
      return 'clean exit requested';
    });

    client.close();
    console.log(`\nALL ${results.length}/${results.length} zg-control M1 TESTS PASSED.`);
  } finally {
    if (fixture) fixture.server.close();
    if (proc && !args.keepOpen) {
      setTimeout(() => {
        try { proc.kill('SIGTERM'); } catch (_) {}
      }, 2500).unref();
    }
    if (tmpDir && !args.keepOpen) {
      setTimeout(() => {
        try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch (_) {}
      }, 3000).unref();
    }
  }
}

main().catch((err) => {
  console.error('\nTEST SUITE FAILED:', err);
  process.exit(1);
});
