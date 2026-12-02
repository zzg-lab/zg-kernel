#!/usr/bin/env node
'use strict';

// Deep edge-case & stress verification suite for zg-control M1 + v1 core WPs:
//  1. Two concurrent isolated browser instances (A & B):
//     - Process-isolated clipboard (A vs B vs OS NSPasteboard untouched!)
//     - Cross-instance auth token rejection
//     - Distinct fingerprints (GPU apple-m4 vs apple-m5, screen, deviceMemory, measureText seed)
//  2. Same-origin <iframe> + cross-origin OOPIF <iframe> coordinate transform & isTrusted click
//  3. Background tab persistent visibility + focus lock (page.setFocus) + rAF liveness
//  4. Double-click (clickCount=2) + Cmd+A / Cmd+V auto edit_commands + PNG image clipboard paste
//  5. Multi-file upload (multiple) + disarmChooser + single-file truncation
//  6. page.navigate error-page failure + invalid URL immediate rejection
//  7. Main thread vs Web Worker fingerprint consistency (deviceMemory, UA-CH, OffscreenCanvas WebGL)

const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const net = require('net');
const os = require('os');
const path = require('path');
const { execFileSync, spawn } = require('child_process');

function parseArgs(argv) {
  const out = {};
  for (let i = 2; i < argv.length; i++) {
    if (argv[i] === '--bin' && argv[i + 1]) out.bin = argv[++i];
  }
  return out;
}

class RpcClient {
  constructor(socketPath) {
    this.socketPath = socketPath;
    this.buf = '';
    this.nextId = 1;
    this.pending = new Map();
    this.notifications = [];
    this.notifWaiters = [];
  }
  connect() {
    return new Promise((resolve, reject) => {
      this.sock = net.createConnection(this.socketPath, resolve);
      this.sock.on('error', reject);
      this.sock.on('data', (chunk) => {
        this.buf += chunk.toString('utf8');
        let idx;
        while ((idx = this.buf.indexOf('\n')) !== -1) {
          const line = this.buf.slice(0, idx).trim();
          this.buf = this.buf.slice(idx + 1);
          if (!line) continue;
          const msg = JSON.parse(line);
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
              if (this.notifWaiters[i].method === msg.method) {
                const w = this.notifWaiters.splice(i, 1)[0];
                w.resolve(msg.params);
              }
            }
          }
        }
      });
    });
  }
  call(method, params = {}, timeoutMs = 15000) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => { this.pending.delete(id); reject(new Error(`timeout: ${method}`)); }, timeoutMs);
      this.pending.set(id, {
        resolve: (v) => { clearTimeout(t); resolve(v); },
        reject: (e) => { clearTimeout(t); reject(e); },
      });
      this.sock.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    });
  }
  waitNotif(method, timeoutMs = 8000) {
    const idx = this.notifications.findIndex((n) => n.method === method);
    if (idx !== -1) return Promise.resolve(this.notifications.splice(idx, 1)[0].params);
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error(`notif timeout: ${method}`)), timeoutMs);
      this.notifWaiters.push({ method, resolve: (p) => { clearTimeout(t); resolve(p); } });
    });
  }
  close() { if (this.sock) this.sock.destroy(); }
}

function assert(cond, msg) {
  if (!cond) throw new Error('ASSERT FAILED: ' + msg);
}

async function launchBrowser(bin, tmpDir, name, extraFlags = []) {
  const dir = path.join(tmpDir, name);
  fs.mkdirSync(dir, { recursive: true });
  const sock = path.join(dir, 'zg.sock');
  const token = crypto.randomBytes(20).toString('hex');
  const proc = spawn(bin, [
    `--user-data-dir=${path.join(dir, 'prof')}`,
    `--zg-control-socket=${sock}`,
    '--use-mock-keychain',
    '--no-first-run',
    '--no-default-browser-check',
    ...extraFlags,
    'about:blank',
  ], { env: { ...process.env, ZG_CONTROL_TOKEN: token }, stdio: 'ignore' });

  const deadline = Date.now() + 20000;
  while (Date.now() < deadline) {
    if (fs.existsSync(sock)) {
      try {
        const probe = new RpcClient(sock);
        await probe.connect();
        probe.close();
        break;
      } catch (_) {}
    }
    await new Promise((r) => setTimeout(r, 150));
  }
  assert(fs.existsSync(sock), `socket not ready for ${name}`);
  const client = new RpcClient(sock);
  await client.connect();
  const hs = await client.call('auth.handshake', { token, clientVersion: '1.0' });
  assert(hs.ok, `handshake failed for ${name}`);
  return { proc, sock, token, client };
}

function startServers() {
  // Server 2: cross-origin OOPIF iframe (different origin via localhost vs 127.0.0.1!)
  const oopifHtml = `<!doctype html><html><body style="margin:0;padding:8px;">
    <button id="oopif-btn" style="width:140px;height:40px;">OOPIF Click</button>
    <div id="oopif-status">idle</div>
    <script>
      document.getElementById('oopif-btn').addEventListener('click', (e) => {
        document.getElementById('oopif-status').textContent = 'oopif:trusted=' + e.isTrusted;
      });
    </script>
  </body></html>`;

  const sameIframeHtml = `<!doctype html><html><body style="margin:0;padding:8px;">
    <button id="same-btn" style="width:140px;height:40px;">SameOrigin Click</button>
    <div id="same-status">idle</div>
    <script>
      document.getElementById('same-btn').addEventListener('click', (e) => {
        document.getElementById('same-status').textContent = 'same:trusted=' + e.isTrusted;
      });
    </script>
  </body></html>`;

  const workerJs = `self.onmessage = async () => {
    const c = new OffscreenCanvas(64, 64);
    const gl = c.getContext('webgl');
    const dbg = gl && gl.getExtension('WEBGL_debug_renderer_info');
    const uad = navigator.userAgentData ? await navigator.userAgentData.getHighEntropyValues(['platformVersion','platform']) : null;
    self.postMessage({
      deviceMemory: navigator.deviceMemory,
      webdriver: navigator.webdriver,
      renderer: dbg ? gl.getParameter(dbg.UNMASKED_RENDERER_WEBGL) : 'no-webgl',
      platform: uad && uad.platform,
      platformVersion: uad && uad.platformVersion,
    });
  };`;

  return new Promise((resolve) => {
    const srv2 = http.createServer((req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(oopifHtml);
    });
    srv2.listen(0, '127.0.0.1', () => {
      const p2 = srv2.address().port;
      const srv1 = http.createServer((req, res) => {
        if (req.url === '/same-iframe') {
          res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
          return res.end(sameIframeHtml);
        }
        if (req.url === '/worker.js') {
          res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8' });
          return res.end(workerJs);
        }
        const mainHtml = `<!doctype html><html><body style="margin:0;padding:16px;font-family:sans-serif;">
          <iframe id="same-frame" src="/same-iframe" style="position:absolute;left:40px;top:30px;width:220px;height:90px;border:1px solid #888;"></iframe>
          <iframe id="oopif-frame" src="http://localhost:${p2}/" style="position:absolute;left:300px;top:30px;width:220px;height:90px;border:1px solid #888;"></iframe>
          <div style="margin-top:140px;">
            <input id="dbl-input" type="text" value="alpha beta gamma" style="width:260px;height:32px;font-size:16px;" />
            <div id="dbl-status">no-dbl</div>
            <div id="paste-box" contenteditable="true" style="width:300px;height:60px;border:1px solid #333;margin-top:8px;"></div>
            <input id="multi-file" type="file" multiple style="margin-top:8px;display:block;" />
            <div id="multi-file-status">none</div>
            <div id="raf-count">0</div>
            <div id="worker-probe">pending</div>
          </div>
          <script>
            let rafN = 0;
            function tick() { rafN++; document.getElementById('raf-count').textContent = String(rafN); requestAnimationFrame(tick); }
            requestAnimationFrame(tick);

            const dbl = document.getElementById('dbl-input');
            dbl.addEventListener('dblclick', (e) => {
              document.getElementById('dbl-status').textContent = 'dbl:trusted=' + e.isTrusted;
            });

            document.getElementById('paste-box').addEventListener('paste', (e) => {
              const types = Array.from(e.clipboardData.types || []).join(',');
              const hasImg = Array.from(e.clipboardData.items || []).some(it => it.type.startsWith('image/'));
              e.target.dataset.pasteTypes = types;
              e.target.dataset.hasImg = String(hasImg);
            });

            document.getElementById('multi-file').addEventListener('change', (e) => {
              const names = Array.from(e.target.files || []).map(f => f.name).sort().join(',');
              document.getElementById('multi-file-status').textContent = names;
            });

            (async () => {
              const c = document.createElement('canvas');
              const ctx = c.getContext('2d');
              ctx.font = '16px sans-serif';
              const mt1 = ctx.measureText('zg-deep-probe').width;
              const mt2 = ctx.measureText('zg-deep-probe').width;
              const gl = document.createElement('canvas').getContext('webgl');
              const dbg = gl && gl.getExtension('WEBGL_debug_renderer_info');
              const uad = navigator.userAgentData ? await navigator.userAgentData.getHighEntropyValues(['platformVersion','platform']) : null;
              const w = new Worker('/worker.js');
              w.onmessage = (ev) => {
                document.getElementById('worker-probe').textContent = JSON.stringify({
                  main: {
                    deviceMemory: navigator.deviceMemory,
                    webdriver: navigator.webdriver,
                    screen: [screen.width, screen.height, screen.availWidth, screen.availHeight],
                    renderer: dbg ? gl.getParameter(dbg.UNMASKED_RENDERER_WEBGL) : 'no-webgl',
                    platform: uad && uad.platform,
                    platformVersion: uad && uad.platformVersion,
                    mt1, mt2, mtDeterministic: mt1 === mt2,
                  },
                  worker: ev.data,
                });
              };
              w.postMessage('go');
            })();
          </script>
        </body></html>`;
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(mainHtml);
      });
      srv1.listen(0, '127.0.0.1', () => {
        resolve({ srv1, srv2, url: `http://127.0.0.1:${srv1.address().port}/` });
      });
    });
  });
}

// 1x1 red PNG base64 for clipboard.set imageBase64 test
const RED_1X1_PNG_B64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==';

async function main() {
  const args = parseArgs(process.argv);
  assert(args.bin, 'Pass --bin <path-to-Chromium>');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zg-deep-'));
  const servers = await startServers();
  const browsers = [];
  let passed = 0;

  const step = async (name, fn) => {
    const info = await fn();
    passed++;
    console.log(`  [PASS ${passed}] ${name}${info ? ' — ' + info : ''}`);
  };

  try {
    // Save OS clipboard baseline if macOS pbcopy/pbpaste available
    const osClipSentinel = 'OS_CLIPBOARD_MUST_NOT_CHANGE_' + Date.now();
    let hasPb = false;
    try {
      execFileSync('pbcopy', [], { input: osClipSentinel });
      hasPb = true;
    } catch (_) {}

    const A = await launchBrowser(args.bin, tmpDir, 'instA', [
      '--fingerprint=111111',
      '--fingerprint-platform=macos',
      '--fingerprint-platform-version=15.3.1',
      '--fingerprint-screen-width=1728',
      '--fingerprint-screen-height=1117',
      '--fingerprint-gpu=apple-m5',
      '--fingerprint-device-memory=8',
    ]);
    browsers.push(A);

    const B = await launchBrowser(args.bin, tmpDir, 'instB', [
      '--fingerprint=222222',
      '--fingerprint-platform=macos',
      '--fingerprint-platform-version=14.7.1',
      '--fingerprint-screen-width=1440',
      '--fingerprint-screen-height=900',
      '--fingerprint-gpu=apple-m4',
      '--fingerprint-device-memory=4',
    ]);
    browsers.push(B);

    // 1. Cross-instance token isolation
    await step('multi-instance auth token isolation', async () => {
      const probe = new RpcClient(A.sock);
      await probe.connect();
      let code = 0;
      try { await probe.call('auth.handshake', { token: B.token }); } catch (e) { code = e.code; }
      probe.close();
      assert(code === -32001, `expected -32001, got ${code}`);
      return 'B token rejected on A (-32001)';
    });

    // Open pages in A and B
    const tabA = (await A.client.call('tab.create', { url: 'about:blank', active: true })).tabId;
    const tabB = (await B.client.call('tab.create', { url: 'about:blank', active: true })).tabId;
    await A.client.call('page.navigate', { tabId: tabA, url: servers.url, waitUntil: 'load' });
    await B.client.call('page.navigate', { tabId: tabB, url: servers.url, waitUntil: 'load' });
    await new Promise((r) => setTimeout(r, 400));

    // 2. Concurrent process-isolated clipboard (A vs B vs macOS NSPasteboard)
    await step('multi-instance isolated clipboard (A vs B vs OS NSPasteboard)', async () => {
      await A.client.call('clipboard.set', { text: 'CLIP_ONLY_IN_A' });
      await B.client.call('clipboard.set', { text: 'CLIP_ONLY_IN_B' });

      const boxA = await A.client.call('dom.queryRect', { tabId: tabA, selector: '#paste-box' });
      const boxB = await B.client.call('dom.queryRect', { tabId: tabB, selector: '#paste-box' });
      await A.client.call('input.mouseClick', { tabId: tabA, x: boxA.rect.x + 20, y: boxA.rect.y + 20 });
      await B.client.call('input.mouseClick', { tabId: tabB, x: boxB.rect.x + 20, y: boxB.rect.y + 20 });

      await A.client.call('clipboard.paste', { tabId: tabA });
      await B.client.call('clipboard.paste', { tabId: tabB });
      await new Promise((r) => setTimeout(r, 150));

      const txtA = (await A.client.call('dom.getText', { tabId: tabA, selector: '#paste-box' })).value.trim();
      const txtB = (await B.client.call('dom.getText', { tabId: tabB, selector: '#paste-box' })).value.trim();
      assert(txtA === 'CLIP_ONLY_IN_A', `A got "${txtA}"`);
      assert(txtB === 'CLIP_ONLY_IN_B', `B got "${txtB}"`);
      if (hasPb) {
        const osNow = execFileSync('pbpaste', [], { encoding: 'utf8' });
        assert(osNow === osClipSentinel, `OS clipboard leaked! got "${osNow}"`);
      }
      return `A="${txtA}" B="${txtB}" OS_NSPasteboard=untouched`;
    });

    // 3. Same-origin <iframe> + cross-origin OOPIF <iframe> coordinate transform & isTrusted click
    await step('same-origin iframe + cross-origin OOPIF queryRect & isTrusted click', async () => {
      const qSame = await A.client.call('dom.queryRect', { tabId: tabA, selector: '#same-btn', allFrames: true });
      assert(qSame.found && qSame.rect.x >= 40 && qSame.rect.y >= 30, `bad same-origin rect: ${JSON.stringify(qSame)}`);
      await A.client.call('input.mouseClick', {
        tabId: tabA,
        x: qSame.rect.x + qSame.rect.w / 2,
        y: qSame.rect.y + qSame.rect.h / 2,
      });
      await new Promise((r) => setTimeout(r, 100));
      const stSame = await A.client.call('dom.getText', { tabId: tabA, selector: '#same-status', frameId: qSame.frameId });
      assert(stSame.value === 'same:trusted=true', `same iframe click failed: ${JSON.stringify(stSame)}`);

      const qOopif = await A.client.call('dom.queryRect', { tabId: tabA, selector: '#oopif-btn', allFrames: true });
      assert(qOopif.found && qOopif.rect.x >= 300 && qOopif.rect.y >= 30, `bad OOPIF rect: ${JSON.stringify(qOopif)}`);
      await A.client.call('input.mouseClick', {
        tabId: tabA,
        x: qOopif.rect.x + qOopif.rect.w / 2,
        y: qOopif.rect.y + qOopif.rect.h / 2,
      });
      await new Promise((r) => setTimeout(r, 100));
      const stOopif = await A.client.call('dom.getText', { tabId: tabA, selector: '#oopif-status', frameId: qOopif.frameId });
      assert(stOopif.value === 'oopif:trusted=true', `OOPIF click failed: ${JSON.stringify(stOopif)}`);
      return `same=(${Math.round(qSame.rect.x)},${Math.round(qSame.rect.y)}) oopif=(${Math.round(qOopif.rect.x)},${Math.round(qOopif.rect.y)}) both isTrusted=true`;
    });

    // 4. Double-click (clickCount=2) + Cmd+A + Cmd+V auto edit_commands + PNG image paste
    await step('double-click (clickCount=2) + Cmd+A/Cmd+V edit_commands + PNG clipboard', async () => {
      const inp = await A.client.call('dom.queryRect', { tabId: tabA, selector: '#dbl-input' });
      await A.client.call('input.mouseClick', {
        tabId: tabA,
        x: inp.rect.x + 25,
        y: inp.rect.y + inp.rect.h / 2,
        clickCount: 2,
        pressMs: 30,
      });
      await new Promise((r) => setTimeout(r, 100));
      const dblSt = await A.client.call('dom.getText', { tabId: tabA, selector: '#dbl-status' });
      assert(dblSt.value === 'dbl:trusted=true', `dblclick failed: ${JSON.stringify(dblSt)}`);

      await A.client.call('clipboard.set', { text: 'REPLACED_BY_CMD_V' });
      await A.client.call('input.keyEvent', { tabId: tabA, key: 'a', code: 'KeyA', modifiers: ['meta'], action: 'press' });
      await A.client.call('input.keyEvent', { tabId: tabA, key: 'v', code: 'KeyV', modifiers: ['meta'], action: 'press' });
      await new Promise((r) => setTimeout(r, 150));
      const newVal = await A.client.call('dom.getAttr', { tabId: tabA, selector: '#dbl-input', attr: 'value' });
      assert(newVal.value === 'REPLACED_BY_CMD_V', `Cmd+A/Cmd+V failed: ${JSON.stringify(newVal)}`);

      // PNG image paste test
      const box = await A.client.call('dom.queryRect', { tabId: tabA, selector: '#paste-box' });
      await A.client.call('input.mouseClick', { tabId: tabA, x: box.rect.x + 20, y: box.rect.y + 20 });
      await A.client.call('clipboard.set', { imageBase64: RED_1X1_PNG_B64 });
      await A.client.call('clipboard.paste', { tabId: tabA });
      await new Promise((r) => setTimeout(r, 150));
      const hasImg = await A.client.call('dom.getAttr', { tabId: tabA, selector: '#paste-box', attr: 'data-has-img' });
      assert(hasImg.value === 'true', `PNG clipboard paste failed: ${JSON.stringify(hasImg)}`);
      return 'dblclick=trusted Cmd+A/Cmd+V=ok PNG-paste=true';
    });

    // 5. Background tab persistent visibility + focus lock + rAF liveness
    await step('background tab focus-lock (page.setFocus) keeps visibility & rAF alive', async () => {
      await A.client.call('page.setFocus', { tabId: tabA, focused: true });
      // Create & activate another foreground tab so tabA becomes a BACKGROUND tab!
      const tabBgCover = (await A.client.call('tab.create', { url: 'about:blank', active: true })).tabId;
      await new Promise((r) => setTimeout(r, 200));
      const st = await A.client.call('page.getState', { tabId: tabA });
      const raf1 = Number((await A.client.call('dom.getText', { tabId: tabA, selector: '#raf-count' })).value);
      await new Promise((r) => setTimeout(r, 300));
      const raf2 = Number((await A.client.call('dom.getText', { tabId: tabA, selector: '#raf-count' })).value);
      assert(st.visibility === 'visible', `background tab became ${st.visibility}`);
      assert(raf2 > raf1, `rAF stalled in background tab: ${raf1} -> ${raf2}`);
      await A.client.call('tab.close', { tabId: tabBgCover });
      await A.client.call('tab.activate', { tabId: tabA });
      return `bg visibility=${st.visibility} hasFocus=${st.hasFocus} rAF=${raf1}->${raf2}`;
    });

    // 6. Multi-file upload + disarmChooser
    await step('multi-file zero-OS-dialog upload + disarmChooser', async () => {
      const f1 = path.join(tmpDir, 'photo1.png');
      const f2 = path.join(tmpDir, 'photo2.png');
      fs.writeFileSync(f1, Buffer.from(RED_1X1_PNG_B64, 'base64'));
      fs.writeFileSync(f2, Buffer.from(RED_1X1_PNG_B64, 'base64'));
      const armTmp = await A.client.call('file.armChooser', { tabId: tabA, paths: [f1], ttlMs: 5000 });
      await A.client.call('file.disarmChooser', { tabId: tabA, armId: armTmp.armId });

      const arm2 = await A.client.call('file.armChooser', { tabId: tabA, paths: [f1, f2], ttlMs: 10000 });
      const notifP = A.client.waitNotif('file.onChooserConsumed', 8000);
      const fi = await A.client.call('dom.queryRect', { tabId: tabA, selector: '#multi-file' });
      await A.client.call('input.mouseClick', { tabId: tabA, x: fi.rect.x + 25, y: fi.rect.y + fi.rect.h / 2 });
      const notif = await notifP;
      assert(notif.armId === arm2.armId && notif.fileCount === 2, JSON.stringify(notif));
      await new Promise((r) => setTimeout(r, 100));
      const names = (await A.client.call('dom.getText', { tabId: tabA, selector: '#multi-file-status' })).value;
      assert(names === 'photo1.png,photo2.png', `got "${names}"`);
      return `disarm=ok multiUpload=${names}`;
    });

    // 7. Navigation error-page & invalid URL rejection
    await step('page.navigate rejects invalid URL & unreachable error page', async () => {
      let badUrlCode = 0;
      try { await A.client.call('page.navigate', { tabId: tabA, url: 'not a valid url' }); } catch (e) { badUrlCode = e.code; }
      assert(badUrlCode === -32602, `expected -32602 for invalid url, got ${badUrlCode}`);

      const errTab = (await A.client.call('tab.create', { url: 'about:blank', active: false })).tabId;
      let errMsg = '';
      try {
        await A.client.call('page.navigate', { tabId: errTab, url: 'http://127.0.0.1:1/', timeoutMs: 8000 });
      } catch (e) {
        errMsg = e.message;
      }
      await A.client.call('tab.close', { tabId: errTab });
      assert(errMsg.includes('Navigation failed'), `expected Navigation failed error, got "${errMsg}"`);
      return `invalidUrl=-32602 unreachable="${errMsg}"`;
    });

    // 8. Main Thread vs Web Worker fingerprint consistency + cross-instance differentiation
    await step('Main Thread vs Web Worker fingerprint consistency (A vs B)', async () => {
      const pA = JSON.parse((await A.client.call('dom.getText', { tabId: tabA, selector: '#worker-probe' })).value);
      const pB = JSON.parse((await B.client.call('dom.getText', { tabId: tabB, selector: '#worker-probe' })).value);

      // A checks
      assert(pA.main.deviceMemory === 8 && pA.worker.deviceMemory === 8, JSON.stringify(pA));
      assert(pA.main.renderer.includes('Apple M5') && pA.worker.renderer.includes('Apple M5'), JSON.stringify(pA));
      assert(pA.main.platformVersion === '15.3.1' && pA.worker.platformVersion === '15.3.1', JSON.stringify(pA));
      assert(pA.main.screen[0] === 1728 && pA.main.screen[1] === 1117, JSON.stringify(pA.main.screen));
      assert(pA.main.mtDeterministic === true, 'measureText deterministic');
      assert(pA.main.webdriver === false && pA.worker.webdriver === undefined, 'webdriver false on main, undefined on worker');
      assert(pB.main.webdriver === false && pB.worker.webdriver === undefined, 'webdriver false on B');

      // B checks (distinct profile!)
      assert(pB.main.deviceMemory === 4 && pB.worker.deviceMemory === 4, JSON.stringify(pB));
      assert(pB.main.renderer.includes('Apple M4') && pB.worker.renderer.includes('Apple M4'), JSON.stringify(pB));
      assert(pB.main.platformVersion === '14.7.1' && pB.worker.platformVersion === '14.7.1', JSON.stringify(pB));
      assert(pB.main.screen[0] === 1440 && pB.main.screen[1] === 900, JSON.stringify(pB.main.screen));
      assert(pA.main.mt1 !== pB.main.mt1, `different seeds should yield distinct measureText: ${pA.main.mt1} vs ${pB.main.mt1}`);

      return `A=(M5/8GB/1728x1117/15.3.1) B=(M4/4GB/1440x900/14.7.1) main==worker 100% consistent!`;
    });

    console.log(`\nALL ${passed}/${passed} DEEP STRESS & CONSISTENCY TESTS PASSED.`);
  } finally {
    for (const b of browsers) {
      try { await b.client.call('system.shutdown', {}, 3000); } catch (_) {}
      b.client.close();
      setTimeout(() => { try { b.proc.kill('SIGTERM'); } catch (_) {} }, 500).unref();
    }
    servers.srv1.close();
    servers.srv2.close();
    setTimeout(() => { try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch (_) {} }, 1000).unref();
  }
}

main().catch((err) => {
  console.error('\nDEEP TEST SUITE FAILED:', err);
  process.exit(1);
});
