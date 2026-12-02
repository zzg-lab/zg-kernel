#!/usr/bin/env node
'use strict';
// WP3 真机 WebGL1 / WebGL2 全参数采集脚本。
// 必须在系统 Chrome 上运行（禁止在指纹内核上运行），使用临时 profile，采集完自动关闭。
// 用法: node tools/collect-webgl.cjs [--out tools/webgl-data/apple-m5.json] [--chrome <path>]

const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');

const args = process.argv.slice(2);
function getArg(flag, fallback) {
  const idx = args.indexOf(flag);
  return idx >= 0 && idx + 1 < args.length ? args[idx + 1] : fallback;
}

const CHROME_BIN = getArg('--chrome', '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome');
const OUT_FILE = getArg('--out', path.join(__dirname, 'webgl-data', 'apple-m5.json'));

if (!fs.existsSync(CHROME_BIN)) {
  console.error(`System Chrome not found: ${CHROME_BIN}`);
  process.exit(1);
}

const COLLECT_HTML = `<!doctype html>
<html><head><meta charset="utf-8"><title>WebGL Collector</title></head>
<body>Collecting WebGL1 &amp; WebGL2 parameters...
<script>
const GL1_I32 = [
  [0x8B4D, 'MAX_COMBINED_TEXTURE_IMAGE_UNITS'],
  [0x851C, 'MAX_CUBE_MAP_TEXTURE_SIZE'],
  [0x8DFD, 'MAX_FRAGMENT_UNIFORM_VECTORS'],
  [0x84E8, 'MAX_RENDERBUFFER_SIZE'],
  [0x8872, 'MAX_TEXTURE_IMAGE_UNITS'],
  [0x0D33, 'MAX_TEXTURE_SIZE'],
  [0x8DFC, 'MAX_VARYING_VECTORS'],
  [0x8869, 'MAX_VERTEX_ATTRIBS'],
  [0x8B4C, 'MAX_VERTEX_TEXTURE_IMAGE_UNITS'],
  [0x8DFB, 'MAX_VERTEX_UNIFORM_VECTORS'],
  [0x0D50, 'SUBPIXEL_BITS'],
  [0x8824, 'MAX_DRAW_BUFFERS_WEBGL'],
];
const GL1_U32 = [
  [0x8CA4, 'STENCIL_BACK_VALUE_MASK'],
  [0x8CA5, 'STENCIL_BACK_WRITEMASK'],
  [0x0B93, 'STENCIL_VALUE_MASK'],
  [0x0B98, 'STENCIL_WRITEMASK'],
];
const GL1_F32 = [
  [0x84FF, 'MAX_TEXTURE_MAX_ANISOTROPY_EXT'],
];
const GL1_FARRAY = [
  [0x846E, 'ALIASED_LINE_WIDTH_RANGE'],
  [0x846D, 'ALIASED_POINT_SIZE_RANGE'],
];
const GL1_IARRAY = [
  [0x0D3A, 'MAX_VIEWPORT_DIMS'],
];
const GL_STR = [
  [0x1F01, 'RENDERER'],
  [0x8B8C, 'SHADING_LANGUAGE_VERSION'],
  [0x1F00, 'VENDOR'],
  [0x1F02, 'VERSION'],
  [0x9245, 'UNMASKED_VENDOR_WEBGL'],
  [0x9246, 'UNMASKED_RENDERER_WEBGL'],
];
const GL_PREC = [
  [0x8B31, 0x8DF0, 'VERTEX_SHADER.LOW_FLOAT'],
  [0x8B31, 0x8DF1, 'VERTEX_SHADER.MEDIUM_FLOAT'],
  [0x8B31, 0x8DF2, 'VERTEX_SHADER.HIGH_FLOAT'],
  [0x8B31, 0x8DF5, 'VERTEX_SHADER.HIGH_INT'],
  [0x8B30, 0x8DF0, 'FRAGMENT_SHADER.LOW_FLOAT'],
  [0x8B30, 0x8DF1, 'FRAGMENT_SHADER.MEDIUM_FLOAT'],
  [0x8B30, 0x8DF2, 'FRAGMENT_SHADER.HIGH_FLOAT'],
  [0x8B30, 0x8DF5, 'FRAGMENT_SHADER.HIGH_INT'],
];

const GL2_I32 = [
  [0x8073, 'MAX_3D_TEXTURE_SIZE'],
  [0x88FF, 'MAX_ARRAY_TEXTURE_LAYERS'],
  [0x8CDF, 'MAX_COLOR_ATTACHMENTS'],
  [0x8B4D, 'MAX_COMBINED_TEXTURE_IMAGE_UNITS'],
  [0x8A2E, 'MAX_COMBINED_UNIFORM_BLOCKS'],
  [0x851C, 'MAX_CUBE_MAP_TEXTURE_SIZE'],
  [0x8824, 'MAX_DRAW_BUFFERS'],
  [0x80E9, 'MAX_ELEMENTS_INDICES'],
  [0x80E8, 'MAX_ELEMENTS_VERTICES'],
  [0x9125, 'MAX_FRAGMENT_INPUT_COMPONENTS'],
  [0x8A2D, 'MAX_FRAGMENT_UNIFORM_BLOCKS'],
  [0x8B49, 'MAX_FRAGMENT_UNIFORM_COMPONENTS'],
  [0x8DFD, 'MAX_FRAGMENT_UNIFORM_VECTORS'],
  [0x8905, 'MAX_PROGRAM_TEXEL_OFFSET'],
  [0x84E8, 'MAX_RENDERBUFFER_SIZE'],
  [0x8D57, 'MAX_SAMPLES'],
  [0x8872, 'MAX_TEXTURE_IMAGE_UNITS'],
  [0x0D33, 'MAX_TEXTURE_SIZE'],
  [0x8C8A, 'MAX_TRANSFORM_FEEDBACK_INTERLEAVED_COMPONENTS'],
  [0x8C8B, 'MAX_TRANSFORM_FEEDBACK_SEPARATE_ATTRIBS'],
  [0x8C80, 'MAX_TRANSFORM_FEEDBACK_SEPARATE_COMPONENTS'],
  [0x8A2F, 'MAX_UNIFORM_BUFFER_BINDINGS'],
  [0x8B4B, 'MAX_VARYING_COMPONENTS'],
  [0x8DFC, 'MAX_VARYING_VECTORS'],
  [0x8869, 'MAX_VERTEX_ATTRIBS'],
  [0x9122, 'MAX_VERTEX_OUTPUT_COMPONENTS'],
  [0x8B4C, 'MAX_VERTEX_TEXTURE_IMAGE_UNITS'],
  [0x8A2B, 'MAX_VERTEX_UNIFORM_BLOCKS'],
  [0x8B4A, 'MAX_VERTEX_UNIFORM_COMPONENTS'],
  [0x8DFB, 'MAX_VERTEX_UNIFORM_VECTORS'],
  [0x0D50, 'SUBPIXEL_BITS'],
];
const GL2_U32 = [
  [0x8B8B, 'FRAGMENT_SHADER_DERIVATIVE_HINT'],
  [0x8CA4, 'STENCIL_BACK_VALUE_MASK'],
  [0x8CA5, 'STENCIL_BACK_WRITEMASK'],
  [0x0B93, 'STENCIL_VALUE_MASK'],
  [0x0B98, 'STENCIL_WRITEMASK'],
];
const GL2_I64 = [
  [0x9247, 'MAX_CLIENT_WAIT_TIMEOUT_WEBGL'],
  [0x8A33, 'MAX_COMBINED_FRAGMENT_UNIFORM_COMPONENTS'],
  [0x8A31, 'MAX_COMBINED_VERTEX_UNIFORM_COMPONENTS'],
  [0x8D6B, 'MAX_ELEMENT_INDEX'],
  [0x9111, 'MAX_SERVER_WAIT_TIMEOUT'],
  [0x8A30, 'MAX_UNIFORM_BLOCK_SIZE'],
];
const GL2_F32 = [
  [0x84FD, 'MAX_TEXTURE_LOD_BIAS'],
  [0x84FF, 'MAX_TEXTURE_MAX_ANISOTROPY_EXT'],
];

function collectContext(type) {
  const cv = document.createElement('canvas');
  const gl = cv.getContext(type);
  if (!gl) return null;
  // Enable extensions required for extension-gated enums
  gl.getExtension('WEBGL_debug_renderer_info');
  gl.getExtension('EXT_texture_filter_anisotropic');
  if (type === 'webgl') gl.getExtension('WEBGL_draw_buffers');

  const is2 = type === 'webgl2';
  const readList = (list) => list.map(([pname, name]) => ({
    pname,
    hex: '0x' + pname.toString(16).toUpperCase().padStart(4, '0'),
    name,
    value: gl.getParameter(pname),
  }));
  const readVec2 = (list) => list.map(([pname, name]) => {
    const v = gl.getParameter(pname);
    return {
      pname,
      hex: '0x' + pname.toString(16).toUpperCase().padStart(4, '0'),
      name,
      value: v ? [Number(v[0]), Number(v[1])] : null,
    };
  });
  const prec = GL_PREC.map(([shader_type, precision_type, name]) => {
    const f = gl.getShaderPrecisionFormat(shader_type, precision_type);
    return {
      shader_type,
      precision_type,
      name,
      range_min: f ? f.rangeMin : null,
      range_max: f ? f.rangeMax : null,
      precision: f ? f.precision : null,
    };
  });
  return {
    i32: readList(is2 ? GL2_I32 : GL1_I32),
    u32: readList(is2 ? GL2_U32 : GL1_U32),
    i64: is2 ? readList(GL2_I64) : [],
    f32: readList(is2 ? GL2_F32 : GL1_F32),
    farray: readVec2(GL1_FARRAY),
    iarray: readVec2(GL1_IARRAY),
    str: readList(GL_STR),
    prec,
    antialias: Boolean(gl.getContextAttributes() && gl.getContextAttributes().antialias),
    extensions: gl.getSupportedExtensions() || [],
  };
}

(async () => {
  const payload = {
    collectedAt: new Date().toISOString(),
    userAgent: navigator.userAgent,
    platform: navigator.platform,
    gl1: collectContext('webgl'),
    gl2: collectContext('webgl2'),
  };
  await fetch('/result', { method: 'POST', body: JSON.stringify(payload) });
  document.title = 'done';
})();
</script></body></html>`;

async function main() {
  let resultPromiseResolve;
  const resultPromise = new Promise((r) => { resultPromiseResolve = r; });

  const server = http.createServer((req, res) => {
    if (req.method === 'POST' && req.url === '/result') {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        res.writeHead(200);
        res.end('ok');
        resultPromiseResolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      });
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(COLLECT_HTML);
  });

  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address();
  const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zg-webgl-collect-'));

  const proc = spawn(CHROME_BIN, [
    `--user-data-dir=${profileDir}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-background-networking',
    `http://127.0.0.1:${port}/`,
  ], { stdio: 'ignore' });

  const timeout = setTimeout(() => {
    try { proc.kill('SIGKILL'); } catch {}
    console.error('Timed out waiting for WebGL collector');
    process.exit(1);
  }, 20000);

  try {
    const data = await resultPromise;
    clearTimeout(timeout);
    fs.mkdirSync(path.dirname(OUT_FILE), { recursive: true });
    fs.writeFileSync(OUT_FILE, JSON.stringify(data, null, 2) + '\n', 'utf8');
    console.log(`Saved WebGL config to: ${OUT_FILE}`);
    const gl1Renderer = data.gl1.str.find((x) => x.name === 'UNMASKED_RENDERER_WEBGL')?.value;
    const gl2Renderer = data.gl2.str.find((x) => x.name === 'UNMASKED_RENDERER_WEBGL')?.value;
    console.log(`  gl1 renderer: ${gl1Renderer}`);
    console.log(`  gl2 renderer: ${gl2Renderer}`);
    console.log(`  gl1 params: i32=${data.gl1.i32.length}, u32=${data.gl1.u32.length}, f32=${data.gl1.f32.length}, farray=${data.gl1.farray.length}, iarray=${data.gl1.iarray.length}, str=${data.gl1.str.length}, prec=${data.gl1.prec.length}, antialias=${data.gl1.antialias}, ext=${data.gl1.extensions.length}`);
    console.log(`  gl2 params: i32=${data.gl2.i32.length}, u32=${data.gl2.u32.length}, i64=${data.gl2.i64.length}, f32=${data.gl2.f32.length}, farray=${data.gl2.farray.length}, iarray=${data.gl2.iarray.length}, str=${data.gl2.str.length}, prec=${data.gl2.prec.length}, antialias=${data.gl2.antialias}, ext=${data.gl2.extensions.length}`);
  } finally {
    try { proc.kill('SIGTERM'); } catch {}
    await new Promise((r) => setTimeout(r, 400));
    try { proc.kill('SIGKILL'); } catch {}
    fs.rmSync(profileDir, { recursive: true, force: true });
    server.close();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
