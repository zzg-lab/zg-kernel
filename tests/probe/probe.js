// 验收探针：在 http 页面上读取全部指纹参数，POST 回本地服务。
// 不依赖任何第三方库；每一项单独 try，某项失败不影响其他项。

function hash(str) {
  let h = 2166136261 >>> 0;
  for (let i = 0; i < str.length; i++) { h ^= str.charCodeAt(i); h = Math.imul(h, 16777619) >>> 0; }
  return h.toString(16);
}

async function safe(fn) {
  try { return await fn(); } catch (e) { return { error: String(e && e.message || e) }; }
}

const FONTS = [
  'Arial', 'Helvetica', 'Helvetica Neue', 'Times New Roman', 'Courier New', 'Georgia', 'Verdana', 'Tahoma',
  'Trebuchet MS', 'Impact', 'Comic Sans MS', 'Palatino', 'Menlo', 'Monaco', 'Avenir', 'Avenir Next', 'Futura',
  'Gill Sans', 'Optima', 'Baskerville', 'Didot', 'Hoefler Text', 'American Typewriter', 'Chalkboard',
  'PingFang SC', 'PingFang TC', 'Hiragino Sans GB', 'Heiti SC', 'Songti SC', 'Kaiti SC', 'STHeiti', 'STSong',
  'Microsoft YaHei', 'SimSun', 'SimHei', 'Segoe UI', 'Calibri', 'Cambria', 'Consolas', 'Candara',
  'Franklin Gothic Medium', 'Lucida Console', 'Lucida Grande', 'MS Gothic', 'Meiryo', 'Malgun Gothic',
  'Noto Sans', 'Roboto', 'Ubuntu', 'Apple Color Emoji',
];

function detectFonts() {
  const c = document.createElement('canvas').getContext('2d');
  const text = 'mmmmmmmmmmlli 字体检测 WwQq';
  const base = ['monospace', 'sans-serif', 'serif'].map(f => { c.font = `72px ${f}`; return c.measureText(text).width; });
  return FONTS.filter(font => ['monospace', 'sans-serif', 'serif'].some((f, i) => {
    c.font = `72px "${font}", ${f}`;
    return c.measureText(text).width !== base[i];
  }));
}

function canvasProbe() {
  const cv = document.createElement('canvas'); cv.width = 240; cv.height = 60;
  const x = cv.getContext('2d');
  x.fillStyle = '#f60'; x.fillRect(10, 5, 120, 30);
  x.fillStyle = '#069'; x.font = '18px Arial'; x.fillText('zg 指纹 Probe 😀', 4, 40);
  x.strokeStyle = 'rgba(30,160,80,0.7)'; x.beginPath(); x.arc(180, 30, 22, 0, Math.PI * 2); x.stroke();
  const d = x.getImageData(0, 0, 240, 60).data;
  let sum = 0; for (let i = 0; i < d.length; i++) sum = (sum + d[i] * ((i % 251) + 1)) % 1000000007;
  return { toDataURL: hash(cv.toDataURL()), getImageData: sum, measureTextHello: x.measureText('Hello').width };
}

const GL_PARAMS = [
  'MAX_TEXTURE_SIZE', 'MAX_VIEWPORT_DIMS', 'MAX_RENDERBUFFER_SIZE', 'MAX_VERTEX_ATTRIBS', 'MAX_VERTEX_UNIFORM_VECTORS',
  'MAX_FRAGMENT_UNIFORM_VECTORS', 'MAX_VARYING_VECTORS', 'MAX_COMBINED_TEXTURE_IMAGE_UNITS', 'MAX_TEXTURE_IMAGE_UNITS',
  'MAX_VERTEX_TEXTURE_IMAGE_UNITS', 'MAX_CUBE_MAP_TEXTURE_SIZE', 'ALIASED_LINE_WIDTH_RANGE', 'ALIASED_POINT_SIZE_RANGE',
  'RED_BITS', 'GREEN_BITS', 'BLUE_BITS', 'ALPHA_BITS', 'DEPTH_BITS', 'STENCIL_BITS', 'SHADING_LANGUAGE_VERSION', 'VERSION',
];

function webglProbe(gl) {
  if (!gl) return null;
  const dbg = gl.getExtension('WEBGL_debug_renderer_info');
  const params = {};
  for (const p of GL_PARAMS) { const v = gl.getParameter(gl[p]); params[p] = v && v.length !== undefined && typeof v !== 'string' ? Array.from(v) : v; }
  const prec = ['VERTEX_SHADER', 'FRAGMENT_SHADER'].map(s => ['HIGH_FLOAT', 'MEDIUM_FLOAT', 'HIGH_INT'].map(t => {
    const f = gl.getShaderPrecisionFormat(gl[s], gl[t]); return [f.rangeMin, f.rangeMax, f.precision];
  }));
  // 上游 012/016 只扰动「边缘像素」（与右/下邻居不同、非纯黑白），纯色帧一个都不改。
  // 所以画两块不同颜色制造边缘；128×128 使扰动上限达到封顶值 10 个像素。
  const S = 128;
  gl.canvas.width = S; gl.canvas.height = S; gl.viewport(0, 0, S, S);
  gl.clearColor(0.2, 0.4, 0.6, 1); gl.clear(gl.COLOR_BUFFER_BIT);
  gl.enable(gl.SCISSOR_TEST); gl.scissor(32, 32, 64, 64);
  gl.clearColor(0.8, 0.5, 0.1, 1); gl.clear(gl.COLOR_BUFFER_BIT);
  gl.disable(gl.SCISSOR_TEST);
  const px = new Uint8Array(4 * S * S); gl.readPixels(0, 0, S, S, gl.RGBA, gl.UNSIGNED_BYTE, px);
  return {
    vendor: dbg ? gl.getParameter(dbg.UNMASKED_VENDOR_WEBGL) : null,
    renderer: dbg ? gl.getParameter(dbg.UNMASKED_RENDERER_WEBGL) : null,
    paramsHash: hash(JSON.stringify(params) + JSON.stringify(prec)),
    extensionsHash: hash((gl.getSupportedExtensions() || []).join(',')),
    readPixelsHash: hash(Array.from(px).join(',')),
    maxTextureSize: params.MAX_TEXTURE_SIZE,
  };
}

async function audioProbe() {
  const ctx = new OfflineAudioContext(1, 44100, 44100);
  const osc = ctx.createOscillator(); osc.type = 'triangle'; osc.frequency.value = 10000;
  const comp = ctx.createDynamicsCompressor();
  osc.connect(comp); comp.connect(ctx.destination); osc.start(0);
  const buf = await ctx.startRendering();
  const data = buf.getChannelData(0);
  let s = 0; for (let i = 4500; i < 5000; i++) s += Math.abs(data[i]);
  return { sum: s.toString() };
}

function rectsProbe() {
  const r = document.getElementById('rect').getBoundingClientRect();
  const rs = Array.from(document.getElementById('rect').getClientRects()).map(x => [x.x, x.y, x.width, x.height]);
  return { bounding: [r.x, r.y, r.width, r.height], hash: hash(JSON.stringify(rs)) };
}

function workerProbe() {
  return new Promise(resolve => {
    const src = `onmessage = () => {
      let gl = null; try { gl = new OffscreenCanvas(1,1).getContext('webgl'); } catch (e) {}
      const d = gl && gl.getExtension('WEBGL_debug_renderer_info');
      postMessage({ hardwareConcurrency: navigator.hardwareConcurrency, deviceMemory: navigator.deviceMemory,
        userAgent: navigator.userAgent, platform: navigator.platform, language: navigator.language,
        timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
        webglRenderer: d ? gl.getParameter(d.UNMASKED_RENDERER_WEBGL) : null });
    };`;
    const w = new Worker(URL.createObjectURL(new Blob([src], { type: 'text/javascript' })));
    const t = setTimeout(() => resolve({ error: 'worker timeout' }), 3000);
    w.onmessage = e => { clearTimeout(t); resolve(e.data); w.terminate(); };
    w.postMessage(1);
  });
}

function voicesProbe() {
  return new Promise(resolve => {
    const done = () => resolve(speechSynthesis.getVoices().map(v => v.name));
    if (speechSynthesis.getVoices().length) return done();
    speechSynthesis.onvoiceschanged = done;
    setTimeout(done, 2000);
  });
}

// WP2 一致性检查用：弹窗、跨源 iframe 与主页面比对的屏幕字段（不含随窗口变化的 outerWidth 等）。
const SCREEN_KEYS = ['width', 'height', 'availWidth', 'availHeight', 'availTop', 'availLeft', 'colorDepth',
  'isExtended', 'devicePixelRatio', 'mediaDeviceWidthMatches'];

function readScreen() {
  return {
    width: screen.width, height: screen.height, availWidth: screen.availWidth, availHeight: screen.availHeight,
    availTop: screen.availTop, availLeft: screen.availLeft, colorDepth: screen.colorDepth, isExtended: screen.isExtended,
    devicePixelRatio: devicePixelRatio, mediaDeviceWidthMatches: matchMedia(`(device-width: ${screen.width}px)`).matches,
  };
}

const sleep = ms => new Promise(r => setTimeout(r, ms));

// 子页面模式（/sub）：作为弹窗或跨源 iframe 打开，只读屏幕参数回传给主页面。
async function subMode() {
  if (window.opener) {
    const initial = readScreen();
    const before = [outerWidth, outerHeight, screenX, screenY];
    resizeTo(560, 460); await sleep(800);
    moveBy(40, 40); await sleep(800);
    const after = [outerWidth, outerHeight, screenX, screenY];
    window.opener.postMessage({ zgSub: 'popup', initial, afterResizeMove: readScreen(), before, after,
      changed: before.join() !== after.join() }, '*');
  } else if (parent !== window) {
    parent.postMessage({ zgSub: 'iframe', initial: readScreen() }, '*');
  }
}

function waitSub(kind, ms = 8000) {
  return new Promise(resolve => {
    const t = setTimeout(() => { removeEventListener('message', h); resolve({ error: `${kind} timeout` }); }, ms);
    function h(e) {
      if (e.data && e.data.zgSub === kind) { clearTimeout(t); removeEventListener('message', h); resolve(e.data); }
    }
    addEventListener('message', h);
  });
}

function sameScreen(a, b, ignore = []) {
  return !!(a && b && !a.error && !b.error && SCREEN_KEYS.every(k => ignore.includes(k) || a[k] === b[k]));
}

async function run() {
  const r = {};
  r.navigator = await safe(() => ({
    userAgent: navigator.userAgent, platform: navigator.platform, language: navigator.language,
    languages: navigator.languages, hardwareConcurrency: navigator.hardwareConcurrency,
    deviceMemory: navigator.deviceMemory, webdriver: navigator.webdriver, maxTouchPoints: navigator.maxTouchPoints,
    doNotTrack: navigator.doNotTrack, pdfViewerEnabled: navigator.pdfViewerEnabled,
  }));
  r.uaData = await safe(() => navigator.userAgentData.getHighEntropyValues(
    ['platform', 'platformVersion', 'architecture', 'bitness', 'model', 'uaFullVersion', 'fullVersionList']));
  r.screen = await safe(() => ({
    width: screen.width, height: screen.height, availWidth: screen.availWidth, availHeight: screen.availHeight,
    availTop: screen.availTop, availLeft: screen.availLeft, colorDepth: screen.colorDepth, isExtended: screen.isExtended,
    devicePixelRatio: devicePixelRatio, outerWidth: outerWidth, outerHeight: outerHeight,
    mediaDeviceWidthMatches: matchMedia(`(device-width: ${screen.width}px)`).matches,
  }));
  r.time = await safe(() => ({ timezone: Intl.DateTimeFormat().resolvedOptions().timeZone, offsetMinutes: new Date().getTimezoneOffset() }));
  r.canvas = await safe(canvasProbe);
  r.webgl = await safe(() => webglProbe(document.createElement('canvas').getContext('webgl')));
  r.webgl2 = await safe(() => webglProbe(document.createElement('canvas').getContext('webgl2')));
  r.webgpu = await safe(async () => {
    const a = await navigator.gpu.requestAdapter();
    return a ? { vendor: a.info.vendor, architecture: a.info.architecture, device: a.info.device, description: a.info.description } : null;
  });
  r.audio = await safe(audioProbe);
  r.rects = await safe(rectsProbe);
  r.fonts = await safe(detectFonts);
  r.mediaDevices = await safe(async () => {
    const ds = await navigator.mediaDevices.enumerateDevices();
    return { count: ds.length, kinds: ds.map(d => d.kind), idsHash: hash(ds.map(d => d.deviceId + '|' + d.groupId).join(',')), labels: ds.map(d => d.label) };
  });
  r.voices = await safe(async () => { const v = await voicesProbe(); return { count: v.length, hash: hash(v.join(',')), sample: v.slice(0, 5) }; });
  r.battery = await safe(async () => {
    const b = await navigator.getBattery();
    return { charging: b.charging, level: b.level, chargingTime: b.chargingTime, dischargingTime: String(b.dischargingTime) };
  });
  r.geolocationPermission = await safe(async () => (await navigator.permissions.query({ name: 'geolocation' })).state);
  r.worker = await safe(workerProbe);
  r.serverSeenHeaders = await safe(async () => (await fetch('/echo')).json());
  r.serverNavHeaders = await safe(async () => (await fetch('/nav')).json());
  // WP2 追加场景：跨源 iframe（localhost 与 127.0.0.1 不同站点，走独立进程）、window.open 弹窗及其缩放/移动之后。
  r.iframe = await safe(async () => {
    const p = waitSub('iframe');
    const f = document.createElement('iframe');
    f.src = `http://localhost:${location.port}/sub`;
    document.body.appendChild(f);
    const d = await p; f.remove(); return d;
  });
  r.popup = await safe(async () => {
    const p = waitSub('popup');
    const w = window.open('/sub', 'zgprobe', 'popup,width=500,height=400,left=0,top=0');
    if (!w) return { error: 'popup blocked' };
    const d = await p; w.close(); return d;
  });
  const main = readScreen();
  const memValues = [r.navigator.deviceMemory, r.worker.deviceMemory,
    r.serverNavHeaders['sec-ch-device-memory'], r.serverSeenHeaders['sec-ch-device-memory']].map(v => v == null ? null : String(v));
  r.checks = {
    // 跨源 iframe 未获 window-management 授权时 isExtended 恒为 false，属原生行为（上游内核自测实测），不参与比对。
    screenIframe: sameScreen(main, r.iframe.initial, ['isExtended']),
    screenPopup: sameScreen(main, r.popup.initial),
    screenPopupAfterResizeMove: sameScreen(main, r.popup.afterResizeMove),
    popupActuallyResizedOrMoved: !!r.popup.changed,
    deviceMemory: { jsMain: memValues[0], jsWorker: memValues[1], headerNav: memValues[2], headerSub: memValues[3],
      allEqual: memValues.every(v => v !== null && v === memValues[0]) },
  };
  await fetch('/result', { method: 'POST', body: JSON.stringify(r) });
  document.title = 'zg probe done';
}

if (location.pathname === '/sub') subMode(); else run();
