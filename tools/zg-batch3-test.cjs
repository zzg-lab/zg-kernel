#!/usr/bin/env node
'use strict';

// End-to-end live verification for Batch 3 patches (WP5, WP6, WP8, WP10, WP12)
// via zg-control UDS (zero CDP).
// Usage: node tools/zg-batch3-test.cjs --bin "/path/to/Chromium.app/Contents/MacOS/Chromium"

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
          try { msg = JSON.parse(line); } catch { continue; }
          if (msg.id !== undefined && msg.id !== null) {
            const p = this.pending.get(msg.id);
            if (p) {
              this.pending.delete(msg.id);
              if (msg.error) p.reject(Object.assign(new Error(msg.error.message), { code: msg.error.code }));
              else p.resolve(msg.result);
            }
          }
        }
      });
      this.sock.on('close', () => {
        for (const [, p] of this.pending) p.reject(new Error('Socket closed'));
        this.pending.clear();
      });
    });
  }
  call(method, params = {}, timeoutMs = 20000) {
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
  close() {
    if (this.sock) { try { this.sock.destroy(); } catch {} }
  }
}

async function waitForSocket(sockPath, proc, timeoutMs = 20000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (proc.exitCode !== null) throw new Error(`Chromium exited early with code ${proc.exitCode}`);
    if (fs.existsSync(sockPath)) return;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`Timed out waiting for socket: ${sockPath}`);
}

const PROBE_HTML = `<!doctype html>
<html>
<head><meta charset="utf-8"><title>ZG Batch 3 Probe</title></head>
<body style="margin:0;padding:0;">
<div id="rect-box" style="margin-left:123px;margin-top:45px;width:210px;height:64px;font-size:16px;">Hello ZG</div>
<div id="rect-abs" style="position:absolute;left:123px;top:45px;width:210px;height:64px;">Abs Canary</div>
<pre id="out">pending</pre>
<script>
(async () => {
  const res = { ok: true, errors: [] };
  const params = new URLSearchParams(location.search);
  const doGeo = params.get('geo') === '1';

  // WP5: Font whitelist measurement
  try {
    const c = document.createElement('canvas');
    c.width = 400; c.height = 80;
    const ctx = c.getContext('2d');
    const sample = 'mmmmmmmmmmlliWWii1234567890';
    const measure = (family) => {
      ctx.font = '32px "' + family + '", monospace';
      return ctx.measureText(sample).width;
    };
    res.fonts = {
      arial: measure('Arial'),
      georgia: measure('Georgia'),
      impact: measure('Impact'),
      helveticaNeue: measure('Helvetica Neue'),
      fallback: measure('NonExistentFontXYZ999'),
    };
  } catch (e) {
    res.errors.push('fonts: ' + e.message);
  }

  // WP12 Canvas pixel + measureText
  try {
    const c = document.createElement('canvas');
    c.width = 128; c.height = 64;
    const ctx = c.getContext('2d');
    ctx.fillStyle = '#336699';
    ctx.fillRect(0, 0, 128, 64);
    ctx.fillStyle = '#ffcc00';
    ctx.font = '20px Arial';
    ctx.fillText('ZG-Noise-Test-123', 6, 40);
    const data = ctx.getImageData(0, 0, 128, 64).data;
    let sum = 0;
    let nonBaseDiff = [];
    for (let i = 0; i < data.length; i += 17) {
      sum += data[i];
      if (nonBaseDiff.length < 32) nonBaseDiff.push(data[i]);
    }
    res.canvas = {
      dataUrlLen: c.toDataURL().length,
      dataUrlTail: c.toDataURL().slice(-40),
      sum,
      sample: nonBaseDiff,
      measureWidth: ctx.measureText('ZG-Noise-Test-123').width,
    };
  } catch (e) {
    res.errors.push('canvas: ' + e.message);
  }

  // WP12 WebGL readPixels
  try {
    const c = document.createElement('canvas');
    c.width = 64; c.height = 64;
    const gl = c.getContext('webgl');
    if (gl) {
      gl.clearColor(0.25, 0.5, 0.75, 1.0);
      gl.clear(gl.COLOR_BUFFER_BIT);
      const px = new Uint8Array(64 * 64 * 4);
      gl.readPixels(0, 0, 64, 64, gl.RGBA, gl.UNSIGNED_BYTE, px);
      let sum = 0;
      const sample = [];
      for (let i = 0; i < px.length; i += 31) {
        sum += px[i];
        if (sample.length < 32) sample.push(px[i]);
      }
      res.webgl = { sum, sample };
    } else {
      res.webgl = null;
    }
  } catch (e) {
    res.errors.push('webgl: ' + e.message);
  }

  // WP12 Audio OfflineAudioContext
  try {
    const oac = new OfflineAudioContext(1, 2048, 44100);
    const osc = oac.createOscillator();
    osc.type = 'triangle';
    osc.frequency.value = 1000;
    osc.connect(oac.destination);
    osc.start(0);
    const buf = await oac.startRendering();
    const ch = buf.getChannelData(0);
    const sample = [];
    let absSum = 0;
    for (let i = 100; i < 600; i += 20) {
      sample.push(ch[i]);
      absSum += Math.abs(ch[i]);
    }
    res.audio = { absSum, sample: sample.slice(0, 12) };
  } catch (e) {
    res.errors.push('audio: ' + e.message);
  }

  // WP12 ClientRects (normal flow gets noise; absolute fixed canary stays clean)
  try {
    const el = document.getElementById('rect-box');
    const r = el.getBoundingClientRect();
    const abs = document.getElementById('rect-abs').getBoundingClientRect();
    res.rect = { x: r.x, y: r.y, width: r.width, height: r.height };
    res.rectAbs = { x: abs.x, y: abs.y };
  } catch (e) {
    res.errors.push('rect: ' + e.message);
  }

  // WP10 Battery
  try {
    const b = await navigator.getBattery();
    res.battery = {
      charging: b.charging,
      level: b.level,
      chargingTime: Number.isFinite(b.chargingTime) ? b.chargingTime : 'Infinity',
      dischargingTime: Number.isFinite(b.dischargingTime) ? b.dischargingTime : 'Infinity',
    };
  } catch (e) {
    res.errors.push('battery: ' + e.message);
  }

  // WP8 Speech voices
  try {
    const getVoices = () => new Promise((resolve) => {
      let v = speechSynthesis.getVoices();
      if (v && v.length) return resolve(v);
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        resolve(speechSynthesis.getVoices() || []);
      };
      speechSynthesis.onvoiceschanged = finish;
      setTimeout(finish, 1500);
    });
    const voices = await getVoices();
    res.voices = {
      count: voices.length,
      names: voices.slice(0, 10).map((v) => v.name),
      defaults: voices.filter((v) => v.default).map((v) => v.name),
    };
  } catch (e) {
    res.errors.push('voices: ' + e.message);
  }

  // WP6 Geolocation permission + position
  try {
    const perm = await navigator.permissions.query({ name: 'geolocation' });
    res.geoPermission = perm.state;
    if (doGeo) {
      res.geoPosition = await new Promise((resolve) => {
        navigator.geolocation.getCurrentPosition(
          (pos) => resolve({
            ok: true,
            lat: pos.coords.latitude,
            lng: pos.coords.longitude,
            accuracy: pos.coords.accuracy,
            timestamp: pos.timestamp,
          }),
          (err) => resolve({ ok: false, code: err.code, message: err.message }),
          { timeout: 5000, maximumAge: 0 }
        );
      });
    }
  } catch (e) {
    res.errors.push('geo: ' + e.message);
  }

  document.getElementById('out').textContent = JSON.stringify(res);
})();
</script>
</body>
</html>`;

async function runProfile(bin, baseUrl, extraArgs, { grantGeoOrigin = null, query = '' } = {}) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zg-b3-'));
  const userDataDir = path.join(tmpDir, 'profile');
  const defaultDir = path.join(userDataDir, 'Default');
  fs.mkdirSync(defaultDir, { recursive: true });

  if (grantGeoOrigin) {
    const prefs = {
      profile: {
        content_settings: {
          exceptions: {
            geolocation: {
              [`${grantGeoOrigin},*`]: {
                last_modified: '13370000000000000',
                setting: 1,
              },
            },
          },
        },
      },
    };
    fs.writeFileSync(path.join(defaultDir, 'Preferences'), JSON.stringify(prefs));
  }

  const sockPath = path.join(tmpDir, 'ctl.sock');
  const token = crypto.randomBytes(16).toString('hex');
  const args = [
    `--user-data-dir=${userDataDir}`,
    `--zg-control-socket=${sockPath}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--use-mock-keychain',
    '--window-size=900,700',
    ...extraArgs,
    'about:blank',
  ];

  const proc = spawn(bin, args, {
    env: { ...process.env, ZG_CONTROL_TOKEN: token },
    stdio: 'ignore',
  });

  let client = null;
  try {
    await waitForSocket(sockPath, proc, 20000);
    client = new ZgRpcClient(sockPath);
    await client.connect();
    await client.call('auth.handshake', { token, protocolVersion: '1.1' });

    const list = await client.call('tab.list');
    const tabId = list.tabs.length ? list.tabs[0].tabId : (await client.call('tab.create', { url: 'about:blank' })).tabId;
    await client.call('page.setFocus', { tabId, focused: true });

    const targetUrl = `${baseUrl}/${query}`;
    await client.call('page.navigate', { tabId, url: targetUrl, waitUntil: 'load', timeoutMs: 15000 });

    const deadline = Date.now() + 10000;
    let text = 'pending';
    while (Date.now() < deadline) {
      const r = await client.call('dom.getText', { tabId, selector: '#out' });
      text = (r && r.value || '').trim();
      if (text && text !== 'pending') break;
      await new Promise((r2) => setTimeout(r2, 150));
    }
    if (text === 'pending') throw new Error('Probe did not complete within 10s');
    try {
      return JSON.parse(text);
    } catch (e) {
      throw new Error(`Invalid JSON (len=${text.length}): ${text.slice(0, 300)} ... ${text.slice(-120)}`);
    }
  } finally {
    if (client) {
      try { await client.call('system.shutdown', {}, 2000); } catch {}
      client.close();
    }
    await new Promise((r) => setTimeout(r, 400));
    if (proc.exitCode === null) {
      try { proc.kill('SIGKILL'); } catch {}
    }
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
  }
}

function assert(cond, msg) {
  if (!cond) throw new Error(`FAIL: ${msg}`);
  console.log(`  [PASS] ${msg}`);
}

async function main() {
  const { bin } = parseArgs(process.argv);
  if (!bin) {
    console.error('Usage: node tools/zg-batch3-test.cjs --bin /path/to/Chromium');
    process.exit(1);
  }

  const server = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(PROBE_HTML);
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  const origin = `http://127.0.0.1:${port}`;
  console.log(`Local probe server: ${origin}`);

  try {
    console.log('\n[1/3] Running Baseline (seed=424242, no Batch 3 flags)...');
    const base = await runProfile(bin, origin, [
      '--fingerprint=424242',
      '--fingerprint-platform=macos',
      '--fingerprint-brand=Chrome',
    ]);
    console.log('  Baseline fonts:', JSON.stringify(base.fonts));
    console.log('  Baseline voices count:', base.voices.count);
    console.log('  Baseline battery:', JSON.stringify(base.battery));
    console.log('  Baseline rect:', JSON.stringify(base.rect));

    console.log('\n[2/3] Running Profile A (WP5/WP6-granted/WP8/WP10-laptop/WP12-level1)...');
    const profA = await runProfile(bin, origin, [
      '--fingerprint=424242',
      '--fingerprint-platform=macos',
      '--fingerprint-brand=Chrome',
      '--fingerprint-fonts=Arial',
      '--fingerprint-location=31.2304,121.4737,50',
      '--fingerprint-voices=Tingting,Samantha',
      '--fingerprint-battery=laptop:0.73,0',
      '--fingerprint-noise=canvas:1,webgl:1,audio:1,rects:1',
    ], { grantGeoOrigin: origin, query: '?geo=1' });
    console.log('  Profile A fonts:', JSON.stringify(profA.fonts));
    console.log('  Profile A geoPermission:', profA.geoPermission, 'geoPosition:', JSON.stringify(profA.geoPosition));
    console.log('  Profile A voices:', JSON.stringify(profA.voices));
    console.log('  Profile A battery:', JSON.stringify(profA.battery));
    console.log('  Profile A rect:', JSON.stringify(profA.rect));

    console.log('\n[3/3] Running Profile B (WP6-prompt/WP10-desktop/WP12-level3, same seed=424242)...');
    const profB = await runProfile(bin, origin, [
      '--fingerprint=424242',
      '--fingerprint-platform=macos',
      '--fingerprint-brand=Chrome',
      '--fingerprint-location=31.2304,121.4737,50',
      '--fingerprint-battery=desktop',
      '--fingerprint-noise=canvas:3,webgl:3,audio:3,rects:3',
    ]);
    console.log('  Profile B geoPermission:', profB.geoPermission);
    console.log('  Profile B battery:', JSON.stringify(profB.battery));
    console.log('  Profile B rect:', JSON.stringify(profB.rect));

    console.log('\n=== Assertions ===');
    assert(base.errors.length === 0 && profA.errors.length === 0 && profB.errors.length === 0,
      `Zero probe JS errors (base=${base.errors.length}, A=${profA.errors.length}, B=${profB.errors.length})`);

    // WP5 assertions
    assert(Math.abs(base.fonts.georgia - base.fonts.fallback) > 5,
      `WP5 sanity: in baseline, Georgia (${base.fonts.georgia.toFixed(2)}) != fallback (${base.fonts.fallback.toFixed(2)})`);
    assert(Math.abs(profA.fonts.arial - profA.fonts.fallback) > 5,
      `WP5 allowlist: Arial (${profA.fonts.arial.toFixed(2)}) remains distinct from fallback (${profA.fonts.fallback.toFixed(2)})`);
    assert(Math.abs(profA.fonts.georgia - profA.fonts.fallback) < 0.01,
      `WP5 block: Georgia (${profA.fonts.georgia.toFixed(2)}) falls back to monospace (${profA.fonts.fallback.toFixed(2)})`);
    assert(Math.abs(profA.fonts.impact - profA.fonts.fallback) < 0.01,
      `WP5 block: Impact (${profA.fonts.impact.toFixed(2)}) falls back to monospace (${profA.fonts.fallback.toFixed(2)})`);

    // WP6 assertions
    assert(profB.geoPermission === 'prompt',
      `WP6 anti-TCC-downgrade: ungranted origin permission state is 'prompt' (got '${profB.geoPermission}')`);
    assert(profA.geoPermission === 'granted',
      `WP6 site grant respected: pre-granted origin permission state is 'granted' (got '${profA.geoPermission}')`);
    assert(profA.geoPosition && profA.geoPosition.ok === true,
      `WP6 getCurrentPosition resolved without macOS CoreLocation (${JSON.stringify(profA.geoPosition)})`);
    assert(Math.abs(profA.geoPosition.lat - 31.2304) < 1e-6 &&
           Math.abs(profA.geoPosition.lng - 121.4737) < 1e-6 &&
           Math.abs(profA.geoPosition.accuracy - 50) < 1e-6,
      `WP6 exact spoofed coords: (${profA.geoPosition.lat}, ${profA.geoPosition.lng}, acc=${profA.geoPosition.accuracy})`);

    // WP8 assertions
    assert(base.voices.count > 10,
      `WP8 sanity: unfiltered macOS voices count=${base.voices.count} > 10`);
    assert(profA.voices.count >= 1 && profA.voices.count <= 2,
      `WP8 filtered voices count=${profA.voices.count} (names=${JSON.stringify(profA.voices.names)})`);
    assert(profA.voices.names.every((n) => n === 'Tingting' || n === 'Samantha'),
      `WP8 all returned voices in whitelist (${JSON.stringify(profA.voices.names)})`);

    // WP10 assertions
    assert(profA.battery.charging === false && Math.abs(profA.battery.level - 0.73) < 1e-6,
      `WP10 laptop mode: charging=${profA.battery.charging}, level=${profA.battery.level}`);
    assert(profB.battery.charging === true && profB.battery.level === 1 &&
           profB.battery.chargingTime === 0 && profB.battery.dischargingTime === 'Infinity',
      `WP10 desktop mode: ${JSON.stringify(profB.battery)}`);

    // WP12 assertions (same seed=424242, level 1 vs level 3)
    const canvasDiff = profA.canvas.dataUrlTail !== profB.canvas.dataUrlTail || profA.canvas.sum !== profB.canvas.sum;
    assert(canvasDiff,
      `WP12 canvas noise level 1 vs 3 differs (sum ${profA.canvas.sum} vs ${profB.canvas.sum}, measureText ${profA.canvas.measureWidth} vs ${profB.canvas.measureWidth})`);
    const webglDiff = profA.webgl && profB.webgl && (profA.webgl.sum !== profB.webgl.sum || JSON.stringify(profA.webgl.sample) !== JSON.stringify(profB.webgl.sample));
    assert(webglDiff,
      `WP12 webgl noise level 1 vs 3 differs (sum ${profA.webgl && profA.webgl.sum} vs ${profB.webgl && profB.webgl.sum})`);
    const audioMaxDiff = Math.max(...profA.audio.sample.map((v, i) => Math.abs(v - profB.audio.sample[i])));
    assert(audioMaxDiff > 1e-6,
      `WP12 audio noise level 1 vs 3 differs (maxSampleDiff=${audioMaxDiff.toExponential(3)})`);
    const rectDxA = profA.rect.x - 123;
    const rectDxB = profB.rect.x - 123;
    const rectRatio = Math.abs(rectDxA) > 1e-9 ? rectDxB / rectDxA : 0;
    assert(Math.abs(rectDxB) > Math.abs(rectDxA) && Math.abs(rectRatio - 4.0) < 0.05,
      `WP12 rects noise level 3 / level 1 ratio = ${rectRatio.toFixed(3)}x (dx1=${rectDxA.toFixed(6)}, dx3=${rectDxB.toFixed(6)})`);

    console.log('\nALL BATCH 3 LIVE TESTS PASSED!');
  } finally {
    server.close();
  }
}

main().catch((err) => {
  console.error('\nTEST FAILED:', err.stack || err.message);
  process.exit(1);
});
