#!/usr/bin/env node
'use strict';
// 验收探针运行脚本。不使用 CDP：直接用命令行打开探针页，页面把结果 POST 回来。
//
// 用法：
//   node run.cjs once    --kernel <可执行文件> [-- 内核参数...]
//   node run.cjs compare --kernel <可执行文件> --seeds 11,12 [-- 公共内核参数...]
//   --kernel chrome 表示系统 Chrome（作对照基准，不加任何指纹参数）
// 每次启动都用全新的临时 profile 目录，结束后删除；不接触任何真实账号。

const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

const SYSTEM_CHROME = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const ACCEPT_CH = 'Sec-CH-Device-Memory, Device-Memory, Sec-CH-UA-Full-Version-List, Sec-CH-UA-Platform-Version, Sec-CH-UA-Arch, Sec-CH-UA-Model';
// Critical-CH：首次导航没带这些头时浏览器会带上重发一次，这样导航请求头也能拿来比对。
const CRITICAL_CH = 'Sec-CH-Device-Memory, Sec-CH-UA-Full-Version-List';

function pickHeaders(h) {
  return Object.fromEntries(Object.entries(h).filter(([k]) => k.startsWith('sec-ch-') || k === 'device-memory' || k === 'user-agent' || k === 'accept-language'));
}

function startServer() {
  let pending = null;
  let navHeaders = null;
  const server = http.createServer((req, res) => {
    // /sub：同一页面的子页面模式（弹窗 / 跨源 iframe），不记录导航请求头。
    const file = { '/': 'probe.html', '/sub': 'probe.html', '/probe.js': 'probe.js' }[req.url];
    if (file) {
      if (req.url === '/') navHeaders = pickHeaders(req.headers);
      res.writeHead(200, {
        'content-type': file.endsWith('.js') ? 'text/javascript' : 'text/html; charset=utf-8',
        'accept-ch': ACCEPT_CH, 'critical-ch': CRITICAL_CH, 'cache-control': 'no-store',
      });
      return res.end(fs.readFileSync(path.join(__dirname, file)));
    }
    if (req.url === '/echo') {
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify(pickHeaders(req.headers)));
    }
    if (req.url === '/nav') {
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify(navHeaders || {}));
    }
    if (req.url === '/result' && req.method === 'POST') {
      let body = '';
      req.on('data', c => { body += c; });
      req.on('end', () => { res.end('ok'); if (pending) pending(JSON.parse(body)); });
      return;
    }
    res.writeHead(404); res.end();
  });
  return new Promise(r => server.listen(0, '127.0.0.1', () => r({
    server,
    url: `http://127.0.0.1:${server.address().port}/`,
    waitResult: () => new Promise(resolve => { pending = resolve; }),
  })));
}

async function probeOnce(srv, exe, args, timeoutMs = 40000) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zg-probe-'));
  const proc = spawn(exe, [
    `--user-data-dir=${dir}`, '--no-first-run', '--no-default-browser-check', '--disable-popup-blocking',
    '--window-position=-3000,-3000', '--window-size=1280,800', ...args, srv.url,
  ], { stdio: 'ignore' });
  try {
    return await Promise.race([
      srv.waitResult(),
      new Promise((_, rej) => setTimeout(() => rej(new Error('探针超时')), timeoutMs)),
      new Promise((_, rej) => proc.on('exit', c => rej(new Error(`内核提前退出 code=${c}`)))),
    ]);
  } finally {
    proc.kill('SIGTERM');
    await new Promise(r => setTimeout(r, 800));
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

const KEYS = [
  ['canvas.toDataURL', r => r.canvas.toDataURL],
  ['canvas.getImageData', r => r.canvas.getImageData],
  ['canvas.measureTextHello', r => r.canvas.measureTextHello],
  ['webgl.renderer', r => r.webgl && r.webgl.renderer],
  ['webgl.paramsHash', r => r.webgl && r.webgl.paramsHash],
  ['webgl.readPixelsHash', r => r.webgl && r.webgl.readPixelsHash],
  ['audio.sum', r => r.audio.sum],
  ['rects.hash', r => r.rects.hash],
  ['fonts', r => Array.isArray(r.fonts) ? r.fonts.length + ':' + r.fonts.join('|').slice(0, 40) : JSON.stringify(r.fonts)],
  ['mediaDevices.idsHash', r => r.mediaDevices.idsHash],
  ['voices.hash', r => r.voices.hash],
  ['hardwareConcurrency', r => r.navigator.hardwareConcurrency],
  ['deviceMemory', r => r.navigator.deviceMemory],
  ['worker.deviceMemory', r => r.worker.deviceMemory],
  ['header.device-memory', r => r.serverSeenHeaders['sec-ch-device-memory'] || r.serverSeenHeaders['device-memory']],
  ['header.nav.device-memory', r => r.serverNavHeaders['sec-ch-device-memory']],
  ['checks.deviceMemory.allEqual', r => r.checks.deviceMemory.allEqual],
  ['checks.screenIframe', r => r.checks.screenIframe],
  ['checks.screenPopup', r => r.checks.screenPopup],
  ['checks.screenPopupAfterResizeMove', r => r.checks.screenPopupAfterResizeMove],
  ['checks.popupActuallyResizedOrMoved', r => r.checks.popupActuallyResizedOrMoved],
  ['uaFullVersion', r => r.uaData.uaFullVersion],
  ['screen', r => `${r.screen.width}x${r.screen.height}@${r.screen.devicePixelRatio}`],
];

function pickArg(name, def) {
  const i = process.argv.indexOf(name);
  return i > 0 ? process.argv[i + 1] : def;
}

async function main() {
  const mode = process.argv[2];
  const kernelArg = pickArg('--kernel');
  const exe = kernelArg === 'chrome' ? SYSTEM_CHROME : kernelArg;
  const dd = process.argv.indexOf('--');
  const extra = dd > 0 ? process.argv.slice(dd + 1) : [];
  if (!mode || !exe) {
    console.error('用法见文件头注释');
    process.exit(2);
  }
  const srv = await startServer();
  try {
    if (mode === 'once') {
      console.log(JSON.stringify(await probeOnce(srv, exe, extra), null, 2));
    } else if (mode === 'compare') {
      const [a, b] = pickArg('--seeds', '11,12').split(',');
      const runs = [];
      for (const [label, seed] of [['A1', a], ['A2', a], ['B', b]]) {
        runs.push({ label, r: await probeOnce(srv, exe, [`--fingerprint=${seed}`, ...extra]) });
      }
      const rows = KEYS.map(([k, f]) => {
        const [v1, v2, v3] = runs.map(x => { try { return f(x.r); } catch { return 'ERR'; } });
        return { key: k, A1: v1, A2: v2, B: v3, 'A稳定': v1 === v2 ? '✔' : '✘', 'A≠B': v1 !== v3 ? '✔' : '—' };
      });
      console.table(rows);
      const out = path.join(__dirname, 'out');
      fs.mkdirSync(out, { recursive: true });
      const file = path.join(out, `compare-${Date.now()}.json`);
      fs.writeFileSync(file, JSON.stringify(runs, null, 2));
      console.log('完整结果：', file);
    }
  } finally {
    srv.server.close();
  }
}

main().catch(e => { console.error(e.message); process.exit(1); });
