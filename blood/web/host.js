import { loadGlb } from './glb.js';

const glCanvas = document.getElementById('game');
const hudCanvas = document.getElementById('hud');
const statusEl = document.getElementById('status');
const ASSET_BASE = location.pathname.includes('/blood/') ? '../assets/' : './assets/';
const gl = glCanvas.getContext('webgl2', { antialias: false, alpha: false, depth: true });
if (!gl) {
  statusEl.textContent = 'WebGL2 wird nicht unterstützt.';
  throw new Error('no webgl2');
}
const hud = hudCanvas.getContext('2d');
hudCanvas.width = 960;
hudCanvas.height = 540;
hud.imageSmoothingEnabled = false;

// ---------------------------------------------------------------------------
// Small matrix helpers (column-major like WebGL)
// ---------------------------------------------------------------------------
function mat4Perspective(fovy, aspect, near, far) {
  const f = 1 / Math.tan(fovy / 2);
  const nf = 1 / (near - far);
  return new Float32Array([
    f / aspect, 0, 0, 0,
    0, f, 0, 0,
    0, 0, (far + near) * nf, -1,
    0, 0, 2 * far * near * nf, 0,
  ]);
}
function mat4LookAt(eye, target, up) {
  const z = norm3(sub3(eye, target));
  const x = norm3(cross3(up, z));
  const y = cross3(z, x);
  return new Float32Array([
    x[0], y[0], z[0], 0,
    x[1], y[1], z[1], 0,
    x[2], y[2], z[2], 0,
    -dot3(x, eye), -dot3(y, eye), -dot3(z, eye), 1,
  ]);
}
function mat4Mul(a, b) {
  const o = new Float32Array(16);
  for (let c = 0; c < 4; c++) for (let r = 0; r < 4; r++) {
    o[c * 4 + r] = a[r] * b[c * 4] + a[4 + r] * b[c * 4 + 1] + a[8 + r] * b[c * 4 + 2] + a[12 + r] * b[c * 4 + 3];
  }
  return o;
}
function mat4TRS(pos, scale, yaw, pitch, roll) {
  const cy = Math.cos(yaw), sy = Math.sin(yaw);
  const cx = Math.cos(pitch), sx = Math.sin(pitch);
  const cz = Math.cos(roll), sz = Math.sin(roll);
  // R = Ry * Rx * Rz
  const r00 = cy * cz + sy * sx * sz;
  const r01 = -cy * sz + sy * sx * cz;
  const r02 = sy * cx;
  const r10 = cx * sz;
  const r11 = cx * cz;
  const r12 = -sx;
  const r20 = -sy * cz + cy * sx * sz;
  const r21 = sy * sz + cy * sx * cz;
  const r22 = cy * cx;
  return new Float32Array([
    r00 * scale[0], r10 * scale[0], r20 * scale[0], 0,
    r01 * scale[1], r11 * scale[1], r21 * scale[1], 0,
    r02 * scale[2], r12 * scale[2], r22 * scale[2], 0,
    pos[0], pos[1], pos[2], 1,
  ]);
}
const sub3 = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const dot3 = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const cross3 = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const norm3 = (a) => { const l = Math.hypot(a[0], a[1], a[2]) || 1; return [a[0] / l, a[1] / l, a[2] / l]; };

// ---------------------------------------------------------------------------
// Shaders
// ---------------------------------------------------------------------------
function compile(type, src) {
  const s = gl.createShader(type);
  gl.shaderSource(s, src);
  gl.compileShader(s);
  if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) {
    throw new Error('shader: ' + gl.getShaderInfoLog(s) + '\n' + src);
  }
  return s;
}
function makeProgram(vs, fs, attribs = []) {
  const p = gl.createProgram();
  gl.attachShader(p, compile(gl.VERTEX_SHADER, vs));
  gl.attachShader(p, compile(gl.FRAGMENT_SHADER, fs));
  for (let i = 0; i < attribs.length; i++) gl.bindAttribLocation(p, i, attribs[i]);
  gl.linkProgram(p);
  if (!gl.getProgramParameter(p, gl.LINK_STATUS)) throw new Error('link: ' + gl.getProgramInfoLog(p));
  const u = {};
  const n = gl.getProgramParameter(p, gl.ACTIVE_UNIFORMS);
  for (let i = 0; i < n; i++) {
    const info = gl.getActiveUniform(p, i);
    u[info.name.replace(/\[0\]$/, '')] = gl.getUniformLocation(p, info.name);
  }
  return { p, u };
}

const meshVS = `#version 300 es
layout(location=0) in vec3 aPos;
layout(location=1) in vec3 aNormal;
layout(location=2) in vec2 aUv;
uniform mat4 uViewProj;
uniform mat4 uModel;
out vec3 vNormal;
out vec2 vUv;
out vec3 vWorld;
void main() {
  vec4 wp = uModel * vec4(aPos, 1.0);
  vWorld = wp.xyz;
  vNormal = normalize(mat3(uModel) * aNormal);
  vUv = aUv;
  gl_Position = uViewProj * wp;
}`;
const meshFS = `#version 300 es
precision highp float;
in vec3 vNormal;
in vec2 vUv;
in vec3 vWorld;
uniform sampler2D uTex;
uniform vec4 uColor;
uniform float uEmissive;
uniform vec3 uFogColor;
uniform float uFogDensity;
uniform vec3 uSunDir;
uniform float uBrightness;
uniform vec3 uCamPos;
out vec4 fragColor;
void main() {
  vec4 tex = texture(uTex, vUv);
  vec3 base = tex.rgb * uColor.rgb;
  vec3 n = normalize(vNormal);
  vec3 lightDir = normalize(uSunDir);
  float ndl = max(dot(n, lightDir), 0.0);
  float band = floor(ndl * 4.0) / 4.0;
  float fill = max(dot(n, normalize(vec3(-0.55, -0.15, -0.6))), 0.0);
  float fband = floor(fill * 3.0) / 3.0;
  float light = 0.78 + band * 0.62 + fband * 0.15;
  vec3 col = base * light * uBrightness;
  col = mix(col, base * (1.0 + uEmissive), clamp(uEmissive, 0.0, 1.0));
  float dist = length(uCamPos - vWorld);
  float fog = 1.0 - exp(-uFogDensity * uFogDensity * dist * dist);
  col = mix(col, uFogColor, clamp(fog, 0.0, 1.0));
  float alpha = uColor.a * tex.a;
  fragColor = vec4(col, alpha);
}`;

const voxelVS = `#version 300 es
layout(location=0) in vec3 aPos;
layout(location=1) in vec3 aNormal;
layout(location=2) in vec4 aColor;
layout(location=3) in vec2 aUv;
layout(location=4) in float aMat;
uniform mat4 uViewProj;
uniform mat4 uModel;
out vec3 vNormal;
out vec4 vColor;
out vec2 vUv;
out float vMat;
out vec3 vWorld;
void main() {
  vec4 wp = uModel * vec4(aPos, 1.0);
  vWorld = wp.xyz;
  vNormal = normalize(mat3(uModel) * aNormal);
  vColor = aColor;
  vUv = aUv;
  vMat = aMat;
  gl_Position = uViewProj * wp;
}`;
const voxelFS = `#version 300 es
precision highp float;
precision highp sampler2DArray;
in vec3 vNormal;
in vec4 vColor;
in vec2 vUv;
in float vMat;
in vec3 vWorld;
uniform sampler2DArray uTexArray;
uniform vec3 uFogColor;
uniform float uFogDensity;
uniform vec3 uSunDir;
uniform float uBrightness;
uniform vec3 uCamPos;
out vec4 fragColor;
void main() {
  vec3 n = normalize(vNormal);
  vec3 lightDir = normalize(uSunDir);
  float ndl = max(dot(n, lightDir), 0.0);
  float band = floor(ndl * 4.0 + 0.001) / 4.0;
  float fill = max(dot(n, normalize(vec3(-0.55, -0.15, -0.6))), 0.0);
  float fband = floor(fill * 3.0 + 0.001) / 3.0;
  float light = 0.84 + 0.50 * band + 0.16 * fband;
  vec3 tex = texture(uTexArray, vec3(vUv, floor(vMat + 0.5))).rgb;
  vec3 tint = clamp(vColor.rgb * 2.0, 0.05, 1.45);
  vec3 base = mix(vec3(0.90), tint, 0.32);
  vec3 col = tex * base * mix(0.62, 1.0, vColor.a) * light * uBrightness;
  float dist = length(uCamPos - vWorld);
  float fog = 1.0 - exp(-uFogDensity * uFogDensity * dist * dist);
  col = mix(col, uFogColor, clamp(fog, 0.0, 1.0));
  fragColor = vec4(col, 1.0);
}`;

const waterVS = `#version 300 es
layout(location=0) in vec3 aPos;
uniform mat4 uViewProj;
uniform mat4 uModel;
uniform float uTime;
out vec3 vWorld;
float waveHeight(vec2 p, float t) {
  float h = 0.0;
  h += 0.13 * sin(dot(vec2(1.0, 0.25), p) * 0.32 + t * 1.1);
  h += 0.08 * sin(dot(vec2(-0.4, 0.9), p) * 0.5 + t * 1.6);
  h += 0.045 * sin(dot(vec2(0.7, -0.7), p) * 0.9 + t * 2.3);
  h += 0.02 * sin(dot(vec2(0.2, 1.0), p) * 1.7 + t * 3.1);
  return floor(h * 6.0) / 6.0;
}
void main() {
  vec4 wp = uModel * vec4(aPos, 1.0);
  wp.y += waveHeight(wp.xz, uTime);
  vWorld = wp.xyz;
  gl_Position = uViewProj * wp;
}`;
const waterFS = `#version 300 es
precision highp float;
precision highp sampler2DArray;
in vec3 vWorld;
uniform vec3 uFogColor;
uniform float uFogDensity;
uniform vec3 uSunDir;
uniform vec3 uCamPos;
uniform float uTime;
uniform vec2 uSeeMitte;
uniform float uSeeRadius;
uniform float uBrightness;
uniform sampler2DArray uTexArray;
out vec4 fragColor;
float hash(vec2 p) { return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453); }
void main() {
  vec3 n = normalize(cross(dFdx(vWorld), dFdy(vWorld)));
  if (!gl_FrontFacing) n = -n;
  float ndl = max(dot(n, normalize(uSunDir)), 0.0);
  float light = floor(ndl * 4.0 + 0.001) / 4.0;
  vec2 cellId = floor(vWorld.xz / 20.0);
  float h = hash(cellId);
  vec3 c0 = vec3(0.040, 0.135, 0.140);
  vec3 c1 = vec3(0.075, 0.225, 0.220);
  vec3 c2 = vec3(0.145, 0.340, 0.300);
  vec3 base = h < 0.55 ? mix(c0, c1, h / 0.55) : mix(c1, c2, (h - 0.55) / 0.45);
  vec3 wt = texture(uTexArray, vec3(vWorld.xz * 0.045 + vec2(uTime * 0.006, -uTime * 0.004), 7.0)).rgb;
  base = mix(base, wt * 1.15, 0.55);
  base *= 0.82 + 0.36 * hash(cellId + 7.3);
  float glint = hash(cellId * 1.37 + 11.0);
  if (glint > 0.92) base = mix(base, vec3(0.46, 0.58, 0.52), 0.45);
  vec3 viewDir = normalize(uCamPos - vWorld);
  float fres = floor(pow(1.0 - abs(dot(viewDir, n)), 2.0) * 3.0) / 3.0;
  vec3 col = base * (0.52 + 0.56 * light) + base * fres * 0.22;
  float distC = length(vWorld.xz - uSeeMitte);
  float shore = smoothstep(uSeeRadius - 40.0, uSeeRadius - 2.0, distC);
  float foamCell = hash(floor(vWorld.xz / 7.0) + 3.7);
  float foam = shore * step(0.84, foamCell);
  col = mix(col, vec3(0.60, 0.72, 0.66), foam * 0.55);
  float dist = length(uCamPos - vWorld);
  float fog = 1.0 - exp(-uFogDensity * uFogDensity * dist * dist);
  col = mix(col, uFogColor, clamp(fog, 0.0, 1.0));
  col *= mix(1.0, uBrightness, 0.5);
  float alpha = 0.86;
  if (!gl_FrontFacing) {
    col = mix(col, vec3(0.20, 0.36, 0.38), 0.25);
    alpha = 0.4;
  } else {
    float depthMix = clamp((distC - (uSeeRadius - 150.0)) / 150.0, 0.0, 1.0);
    alpha = mix(0.45, 0.97, depthMix);
    col = mix(col, vec3(0.45, 0.58, 0.56), shore * 0.32 * (1.0 - foam));
  }
  fragColor = vec4(col, alpha);
}`;

const postVS = `#version 300 es
layout(location=0) in vec2 aPos;
out vec2 vUv;
void main() { vUv = aPos * 0.5 + 0.5; gl_Position = vec4(aPos, 0.0, 1.0); }`;
const postFS = `#version 300 es
precision highp float;
in vec2 vUv;
uniform sampler2D tDiffuse;
uniform vec2 uScale;
uniform float uLevels;
uniform float uDither;
uniform float uStoerung;
uniform float uZeit;
uniform vec2 uPixel;
uniform float uVersatz;
uniform float uBandhoehe;
uniform float uFarbversatz;
uniform float uRauschen;
uniform float uFlimmern;
uniform float uTakt;
uniform float uBalkenTempo;
uniform float uBalkenHoehe;
uniform float uVignette;
out vec4 fragColor;
float hash(vec2 p) { return fract(sin(dot(p, vec2(41.3, 289.1))) * 43758.5453); }
float bayer4(vec2 p) {
  int x = int(mod(p.x, 4.0));
  int y = int(mod(p.y, 4.0));
  int idx = y * 4 + x;
  int m[16];
  m[0]=0; m[1]=8; m[2]=2; m[3]=10;
  m[4]=12; m[5]=4; m[6]=14; m[7]=6;
  m[8]=3; m[9]=11; m[10]=1; m[11]=9;
  m[12]=15; m[13]=7; m[14]=13; m[15]=5;
  for (int i = 0; i < 16; i++) { if (i == idx) return float(m[i]) / 16.0; }
  return 0.0;
}
void main() {
  vec2 centered = (vUv - 0.5) / uScale + 0.5;
  if (centered.x < 0.0 || centered.x > 1.0 || centered.y < 0.0 || centered.y > 1.0) {
    fragColor = vec4(0.0, 0.0, 0.0, 1.0);
    return;
  }
  vec3 color;
  if (uStoerung > 0.001) {
    float s = uStoerung;
    float takt = floor(uZeit * uTakt);
    vec2 uv = centered;
    float band = floor(uv.y / (uPixel.y * uBandhoehe));
    float treffer = step(0.78 - 0.5 * s, hash(vec2(band, takt)));
    float versatz = (hash(vec2(band, takt + 7.0)) - 0.5) * 2.0 * uVersatz * s * treffer;
    float balken = fract(uv.y + uZeit * uBalkenTempo);
    float imBalken = smoothstep(uBalkenHoehe, 0.0, balken);
    versatz += imBalken * uVersatz * s * (hash(vec2(takt, 3.0)) - 0.2);
    uv.x = clamp(uv.x + floor(versatz) * uPixel.x, 0.0, 1.0);
    float cv = floor(uFarbversatz * s) * uPixel.x;
    color.r = texture(tDiffuse, vec2(clamp(uv.x + cv, 0.0, 1.0), uv.y)).r;
    color.g = texture(tDiffuse, uv).g;
    color.b = texture(tDiffuse, vec2(clamp(uv.x - cv, 0.0, 1.0), uv.y)).b;
    float n = hash(floor(uv / uPixel) + vec2(takt, takt * 1.7));
    color = mix(color, vec3(n), uRauschen * s * (0.55 + 0.45 * imBalken));
    float flimmer = 1.0 + (hash(vec2(takt + 11.0, 5.0)) - 0.5) * uFlimmern * s;
    color *= flimmer * (1.0 - 0.3 * s * imBalken);
  } else {
    color = texture(tDiffuse, centered).rgb;
  }
  color = mix(color, color * vec3(0.92, 1.03, 0.98) + vec3(0.0, 0.006, 0.006), 0.35);
  if (uLevels > 0.5) {
    float d = 0.0;
    if (uDither > 0.5) d = (bayer4(gl_FragCoord.xy) - 0.5) / uLevels;
    color = floor((color + d) * uLevels + 0.5) / uLevels;
  }
  vec2 vc = centered - 0.5;
  float vig = 1.0 - uVignette * dot(vc, vc) * 1.4;
  color *= clamp(vig, 0.0, 1.0);
  fragColor = vec4(color, 1.0);
}`;

const meshProg = makeProgram(meshVS, meshFS, ['aPos', 'aNormal', 'aUv']);
const voxelProg = makeProgram(voxelVS, voxelFS, ['aPos', 'aNormal', 'aColor', 'aUv', 'aMat']);
const waterProg = makeProgram(waterVS, waterFS, ['aPos']);
const postProg = makeProgram(postVS, postFS, ['aPos']);

// ---------------------------------------------------------------------------
// Geometry
// ---------------------------------------------------------------------------
function makeCube() {
  const faces = [
    // +x
    [[1, -1, -1], [1, 1, -1], [1, 1, 1], [1, -1, 1], [1, 0, 0]],
    // -x
    [[-1, -1, -1], [-1, -1, 1], [-1, 1, 1], [-1, 1, -1], [-1, 0, 0]],
    // +y
    [[-1, 1, -1], [-1, 1, 1], [1, 1, 1], [1, 1, -1], [0, 1, 0]],
    // -y
    [[-1, -1, -1], [1, -1, -1], [1, -1, 1], [-1, -1, 1], [0, -1, 0]],
    // +z
    [[-1, -1, 1], [1, -1, 1], [1, 1, 1], [-1, 1, 1], [0, 0, 1]],
    // -z
    [[-1, -1, -1], [-1, 1, -1], [1, 1, -1], [1, -1, -1], [0, 0, -1]],
  ];
  const verts = [];
  const idx = [];
  let base = 0;
  for (const [a, b, c, d, n] of faces) {
    for (const p of [a, b, c, d]) verts.push(p[0] * 0.5, p[1] * 0.5, p[2] * 0.5, n[0], n[1], n[2], 0, 0);
    idx.push(base, base + 1, base + 2, base, base + 2, base + 3);
    base += 4;
  }
  return uploadInterleaved(new Float32Array(verts), new Uint32Array(idx));
}
function uploadInterleaved(verts, indices) {
  const vao = gl.createVertexArray();
  gl.bindVertexArray(vao);
  const vbo = gl.createBuffer();
  gl.bindBuffer(gl.ARRAY_BUFFER, vbo);
  gl.bufferData(gl.ARRAY_BUFFER, verts, gl.STATIC_DRAW);
  gl.enableVertexAttribArray(0);
  gl.vertexAttribPointer(0, 3, gl.FLOAT, false, 32, 0);
  gl.enableVertexAttribArray(1);
  gl.vertexAttribPointer(1, 3, gl.FLOAT, false, 32, 12);
  gl.enableVertexAttribArray(2);
  gl.vertexAttribPointer(2, 2, gl.FLOAT, false, 32, 24);
  const ibo = gl.createBuffer();
  gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, ibo);
  gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, indices, gl.STATIC_DRAW);
  gl.bindVertexArray(null);
  return { vao, count: indices.length };
}
function makePlaneGrid(n) {
  const verts = [];
  const idx = [];
  for (let z = 0; z <= n; z++) {
    for (let x = 0; x <= n; x++) {
      const px = x / n - 0.5;
      const pz = z / n - 0.5;
      verts.push(px, 0, pz);
    }
  }
  for (let z = 0; z < n; z++) {
    for (let x = 0; x < n; x++) {
      const a = z * (n + 1) + x;
      const b = a + 1;
      const c = a + (n + 1);
      const d = c + 1;
      idx.push(a, c, b, b, c, d);
    }
  }
  const vao = gl.createVertexArray();
  gl.bindVertexArray(vao);
  const vbo = gl.createBuffer();
  gl.bindBuffer(gl.ARRAY_BUFFER, vbo);
  gl.bufferData(gl.ARRAY_BUFFER, new Float32Array(verts), gl.STATIC_DRAW);
  gl.enableVertexAttribArray(0);
  gl.vertexAttribPointer(0, 3, gl.FLOAT, false, 12, 0);
  const ibo = gl.createBuffer();
  gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, ibo);
  gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, new Uint32Array(idx), gl.STATIC_DRAW);
  gl.bindVertexArray(null);
  return { vao, count: idx.length };
}
function uploadVoxelMesh(verts) {
  const vao = gl.createVertexArray();
  gl.bindVertexArray(vao);
  const vbo = gl.createBuffer();
  gl.bindBuffer(gl.ARRAY_BUFFER, vbo);
  gl.bufferData(gl.ARRAY_BUFFER, verts, gl.STATIC_DRAW);
  // pos3, normal3, color4(rgb + AO), uv2, mat1 -> 13 floats = 52 bytes
  gl.enableVertexAttribArray(0);
  gl.vertexAttribPointer(0, 3, gl.FLOAT, false, 52, 0);
  gl.enableVertexAttribArray(1);
  gl.vertexAttribPointer(1, 3, gl.FLOAT, false, 52, 12);
  gl.enableVertexAttribArray(2);
  gl.vertexAttribPointer(2, 4, gl.FLOAT, false, 52, 24);
  gl.enableVertexAttribArray(3);
  gl.vertexAttribPointer(3, 2, gl.FLOAT, false, 52, 40);
  gl.enableVertexAttribArray(4);
  gl.vertexAttribPointer(4, 1, gl.FLOAT, false, 52, 48);
  gl.bindVertexArray(null);
  return { vao, vbo, count: verts.length / 13 };
}
const chunkMeshes = new Map();
function storeChunkMesh(id, mesh) {
  const old = chunkMeshes.get(id);
  if (old) {
    gl.deleteVertexArray(old.vao);
    gl.deleteBuffer(old.vbo);
  }
  chunkMeshes.set(id, mesh);
}
const cubeMesh = makeCube();
const waterMesh = makePlaneGrid(128);

// fullscreen quad for post
const postVao = gl.createVertexArray();
gl.bindVertexArray(postVao);
const postVbo = gl.createBuffer();
gl.bindBuffer(gl.ARRAY_BUFFER, postVbo);
gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);
gl.enableVertexAttribArray(0);
gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 8, 0);
gl.bindVertexArray(null);

// Render target 480x270
const RT_W = 480, RT_H = 270;
const rtTex = gl.createTexture();
gl.bindTexture(gl.TEXTURE_2D, rtTex);
gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, RT_W, RT_H, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
const rtDepth = gl.createRenderbuffer();
gl.bindRenderbuffer(gl.RENDERBUFFER, rtDepth);
gl.renderbufferStorage(gl.RENDERBUFFER, gl.DEPTH_COMPONENT16, RT_W, RT_H);
const fbo = gl.createFramebuffer();
gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, rtTex, 0);
gl.framebufferRenderbuffer(gl.FRAMEBUFFER, gl.DEPTH_ATTACHMENT, gl.RENDERBUFFER, rtDepth);
gl.bindFramebuffer(gl.FRAMEBUFFER, null);

// white fallback texture
const whiteTex = gl.createTexture();
gl.bindTexture(gl.TEXTURE_2D, whiteTex);
gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 1, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array([255, 255, 255, 255]));
gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);

async function loadTexture(url) {
  try {
    const img = new Image();
    img.src = url;
    await img.decode();
    const tex = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, img);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.REPEAT);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.REPEAT);
    return tex;
  } catch (e) {
    console.warn('texture failed', url, e);
    return whiteTex;
  }
}

// ---------------------------------------------------------------------------
// Audio
// ---------------------------------------------------------------------------
const audio = {
  ctx: null,
  master: 0.8,
  motorStarted: false,
  init() {
    if (this.ctx) return;
    try { this.ctx = new (window.AudioContext || window.webkitAudioContext)(); } catch {}
    if (this.ctx && this.ctx.state === 'suspended') this.ctx.resume();
  },
  tone(freq, dur, type = 'sine', vol = 0.2, slide = 0) {
    this.init();
    if (!this.ctx) return;
    const t = this.ctx.currentTime;
    const o = this.ctx.createOscillator();
    const g = this.ctx.createGain();
    o.type = type;
    o.frequency.setValueAtTime(freq, t);
    if (slide) o.frequency.exponentialRampToValueAtTime(Math.max(20, freq + slide), t + dur);
    g.gain.setValueAtTime(vol * this.master, t);
    g.gain.exponentialRampToValueAtTime(0.001, t + dur);
    o.connect(g).connect(this.ctx.destination);
    o.start(t); o.stop(t + dur + 0.02);
  },
  noise(dur, vol = 0.25, low = 800) {
    this.init();
    if (!this.ctx) return;
    const len = Math.floor(this.ctx.sampleRate * dur);
    const buf = this.ctx.createBuffer(1, len, this.ctx.sampleRate);
    const d = buf.getChannelData(0);
    for (let i = 0; i < len; i++) d[i] = (Math.random() * 2 - 1) * (1 - i / len);
    const src = this.ctx.createBufferSource();
    src.buffer = buf;
    const f = this.ctx.createBiquadFilter();
    f.type = 'lowpass'; f.frequency.value = low;
    const g = this.ctx.createGain();
    g.gain.value = vol * this.master;
    src.connect(f).connect(g).connect(this.ctx.destination);
    src.start();
  },
  playFile(url, vol = 1) {
    try {
      const el = new Audio(url);
      el.volume = Math.min(1, vol * this.master);
      el.play().catch(() => {});
    } catch {}
  },
  startMotor() {
    if (this.motorStarted) return;
    this.init();
    if (!this.ctx) return;
    this.motorStarted = true;
    const o = this.ctx.createOscillator();
    const o2 = this.ctx.createOscillator();
    const g = this.ctx.createGain();
    o.type = 'sawtooth'; o.frequency.value = 55;
    o2.type = 'triangle'; o2.frequency.value = 110;
    g.gain.value = 0.035 * this.master;
    o.connect(g); o2.connect(g); g.connect(this.ctx.destination);
    o.start(); o2.start();
  },
  play(id, vol) {
    if (id === 0) { this.tone(660, 0.09, 'square', 0.12 * vol); this.tone(880, 0.08, 'square', 0.09 * vol); }
    else if (id === 1) { this.noise(0.12, 0.16 * vol, 1200); this.tone(240, 0.1, 'triangle', 0.12 * vol); }
    else if (id === 2) { this.tone(520, 0.1, 'square', 0.1 * vol); setTimeout(() => this.tone(780, 0.14, 'square', 0.1 * vol), 90); }
    else if (id === 3 || id === 11) { this.noise(0.25, 0.3 * vol, 500); this.tone(110, 0.2, 'sawtooth', 0.16 * vol, -60); }
    else if (id === 4) { this.noise(0.12, 0.2 * vol, 900); }
    else if (id === 5) { this.playFile(ASSET_BASE + 'audio/stalker-scream.mp3', 0.9 * vol); this.noise(0.4, 0.25 * vol, 1400); }
    else if (id === 6) { this.playFile(ASSET_BASE + 'audio/sunkey-lachen.mp3', 0.85 * vol); }
    else if (id === 8) { this.startMotor(); }
    else if (id === 10) { this.noise(1.2, 0.35 * vol, 160); this.tone(48, 1.4, 'sawtooth', 0.2 * vol, -20); }
    else { this.tone(440, 0.1, 'sine', 0.1 * vol); }
  },
};

// ---------------------------------------------------------------------------
// Input
// ---------------------------------------------------------------------------
const KEYMAP = {
  KeyW: 1 << 0, KeyA: 1 << 1, KeyS: 1 << 2, KeyD: 1 << 3, KeyC: 1 << 4, Space: 1 << 5,
  KeyE: 1 << 6, Tab: 1 << 7, Escape: 1 << 8, ShiftLeft: 1 << 9, ShiftRight: 1 << 9,
  KeyL: 1 << 10, Digit1: 1 << 11, Digit2: 1 << 12, Digit3: 1 << 13, Digit4: 1 << 14,
  Digit5: 1 << 15, Digit6: 1 << 16, Enter: 1 << 17, KeyF: 1 << 18, KeyQ: 1 << 19,
  KeyI: 1 << 20, KeyM: 1 << 21,
};
let downBits = 0;
let pressedFrame = 0;
let pdownBits = 0;
let ppressedFrame = 0;
let mdx = 0, mdy = 0, wheel = 0;
let pointerX = 0, pointerY = 0;
let lastState = 0, lastUi = 0;
let expectUnlock = false;
let wasmFrame = null;

function canvasPoint(e) {
  pointerX = (e.clientX / window.innerWidth) * 960;
  pointerY = (e.clientY / window.innerHeight) * 540;
}
function isLocked() { return document.pointerLockElement === glCanvas; }
function lockPointer() {
  if (isLocked()) return;
  try {
    const p = glCanvas.requestPointerLock();
    if (p && p.catch) p.catch(() => {});
  } catch {}
}

window.addEventListener('keydown', (e) => {
  audio.init();
  if (e.code in KEYMAP) {
    const bit = KEYMAP[e.code];
    if (!e.repeat) pressedFrame |= bit;
    downBits |= bit;
    e.preventDefault();
  }
});
window.addEventListener('keyup', (e) => {
  if (e.code in KEYMAP) { downBits &= ~KEYMAP[e.code]; e.preventDefault(); }
});
window.addEventListener('mousemove', (e) => {
  if (isLocked()) { mdx += e.movementX || 0; mdy += e.movementY || 0; }
});
window.addEventListener('mousedown', (e) => {
  audio.init();
  canvasPoint(e);
  if (e.button !== 0) return;
  if (lastState === 1 && lastUi === 0 && !isLocked()) {
    lockPointer();
    return; // Klick gilt nur dem Pointer-Lock
  }
  pdownBits |= 1;
  ppressedFrame |= 1;
});
window.addEventListener('mouseup', (e) => { if (e.button === 0) pdownBits &= ~1; });
window.addEventListener('wheel', (e) => {
  if (lastState === 1 && lastUi === 0) wheel += e.deltaY;
  e.preventDefault();
}, { passive: false });
window.addEventListener('contextmenu', (e) => e.preventDefault());
document.addEventListener('pointerlockchange', () => {
  if (isLocked()) { expectUnlock = false; return; }
  if (expectUnlock) { expectUnlock = false; return; }
  if (lastState === 1 && lastUi === 0) pressedFrame |= (1 << 8);
});
window.addEventListener('blur', () => { downBits = 0; pdownBits = 0; });

// ---------------------------------------------------------------------------
// WASM + asset loading + main loop
// ---------------------------------------------------------------------------
const MODEL_FILES = {
  1: 'fish.glb', 2: 'fish-big.glb', 3: 'shark.glb', 4: 'barrel.glb', 5: 'barrel-fuel.glb',
  6: 'iron.glb', 7: 'gold.glb', 8: 'motor.glb', 9: 'motor-running.glb', 10: 'telephone.glb',
  11: 'telephone-mount.glb', 12: 'battery.glb', 13: 'seamonster.glb', 14: 'seamonster-boss.glb',
  15: 'giant.glb', 16: 'stalker.glb', 17: 'sunkey.glb', 19: 'glyzerine.glb', 20: 'nyzerine.glb',
};

const models = {};
let waterTex = whiteTex;
let sandTex = whiteTex;
let rockTex = whiteTex;

async function boot() {
  const wasmRes = await fetch('./game.wasm?v=1', { cache: 'no-store' });
  const wasmBytes = await wasmRes.arrayBuffer();
  // game.wasm is a WASM cdylib with no imports
  const { instance } = await WebAssembly.instantiate(wasmBytes, {});
  const e = instance.exports;
  if (e.__wasm_call_ctors) e.__wasm_call_ctors();
  const state = e.ditd_new();
  const OUT_SIZE = 2 * 1024 * 1024;
  const outPtr = e.blood_alloc(OUT_SIZE, 16) >>> 0;
  if (!outPtr) throw new Error('blood_alloc failed');
  wasmFrame = (dt, down, pressed, dx, dy, px, py, pdown, ppressed, w) => {
    const n = e.ditd_frame(state, dt, down >>> 0, pressed >>> 0, dx, dy, px, py, pdown >>> 0, ppressed >>> 0, w, outPtr, OUT_SIZE);
    if (n === 0xFFFFFFFF || n < 0) return null;
    return new Uint8Array(e.memory.buffer, outPtr, n);
  };
  wasmFrame.state = () => e.ditd_state(state);
  wasmFrame.ui = () => e.ditd_ui(state);

  // Assets parallel laden
  const texPromises = loadVoxelTextures().then((t) => { voxelTexArray = t; });
  const modelPromises = Object.entries(MODEL_FILES).map(async ([id, file]) => {
    try {
      models[id] = await loadGlb(gl, ASSET_BASE + 'models/' + file);
    } catch (err) {
      console.warn('model failed', file, err);
      models[id] = null;
    }
  });
  await Promise.all([texPromises, ...modelPromises]);

  statusEl.classList.add('hidden');
  last = performance.now();
  requestAnimationFrame(loop);
}

let last = performance.now();
const WAVE = { versatz: 14, bandhoehe: 4, farbversatz: 3, rauschen: 0.34, flimmern: 0.3, takt: 12, balkenTempo: 0.35, balkenHoehe: 0.09 };
const SUN = norm3([0.42, 0.64, 0.64]);

function decodeColor(c) {
  return [((c >>> 24) & 255) / 255, ((c >>> 16) & 255) / 255, ((c >>> 8) & 255) / 255, (c & 255) / 255];
}
function cssColor(c) {
  const [r, g, b, a] = decodeColor(c);
  return `rgba(${Math.round(r * 255)},${Math.round(g * 255)},${Math.round(b * 255)},${a})`;
}

const VOXEL_FACES = [
  { n: [1, 0, 0], a: [0, 1, 0], b: [0, 0, 1] },
  { n: [-1, 0, 0], a: [0, 1, 0], b: [0, 0, 1] },
  { n: [0, 1, 0], a: [1, 0, 0], b: [0, 0, 1] },
  { n: [0, -1, 0], a: [1, 0, 0], b: [0, 0, 1] },
  { n: [0, 0, 1], a: [1, 0, 0], b: [0, 1, 0] },
  { n: [0, 0, -1], a: [1, 0, 0], b: [0, 1, 0] },
];
const VOXEL_AO = [0.55, 0.72, 0.86, 1.0];
const QUAD_SIGNS = [[-1, -1], [1, -1], [1, 1], [-1, 1]];
const QUAD_TRI = [0, 1, 2, 0, 2, 3];
const CLIFF_BAND = 7.0;

function paletteRGB(palette) {
  const n = palette.length;
  const pr = new Float32Array(n), pg = new Float32Array(n), pb = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const [r, g, b] = decodeColor(palette[i]);
    pr[i] = r; pg[i] = g; pb[i] = b;
  }
  return { pr, pg, pb };
}

// Texturschichten der 2D-Array-Textur (Reihenfolge = TEX_NAMES beim Laden)
const TEX = { stone: 0, rock: 1, temple: 2, sand: 3, plank: 4, boatWall: 5, door: 6, water: 7, caustic: 8 };
const TEX_NAMES = ['stone.png', 'rock.png', 'temple.png', 'sand.png', 'plank.png', 'boat-wall.png', 'door.png', 'water.png', 'caustic.png'];
const PAL_LAYER = new Uint8Array([
  1, // 0 leer
  1, // 1 abyss -> rock
  1, // 2 dark rock -> rock
  0, // 3 stone
  3, // 4 sand
  1, // 5 cliff dark -> rock
  0, // 6 cliff mid -> stone
  0, // 7 cliff light -> stone
  0, // 8 moss -> stone
  2, // 9 temple dark
  2, // 10 temple mid
  2, // 11 temple light
  2, // 12 temple moss
  5, // 13 rust/barnacle -> boat-wall
  2, // 14 glow stone -> temple
  0, // 15
  5, // 16 hull pale -> boat-wall
  5, // 17 hull dark -> boat-wall
  4, // 18 wood mid -> plank
  4, // 19 wood dark -> plank
  4, // 20 wood light -> plank
  5, // 21 metal -> boat-wall
  5, // 22 metal rust -> boat-wall
  5, // 23 copper -> boat-wall
  7, // 24 glass -> water
  6, // 25 lamp -> door
  4, // 26 canvas -> plank
  2, // 27 pagoda stone -> temple
  2, // 28 pagoda moss -> temple
  1, // 29 dust -> rock
  1, // 30 deep shadow -> rock
  0, // 31 pale -> stone
]);
let voxelTexArray = null;

async function loadVoxelTextures() {
  const SIZE = 256;
  const dataLayers = [];
  for (const name of TEX_NAMES) {
    const c = document.createElement('canvas');
    c.width = SIZE; c.height = SIZE;
    const ctx = c.getContext('2d', { willReadFrequently: true });
    ctx.imageSmoothingEnabled = false;
    let ok = false;
    try {
      const img = new Image();
      img.src = ASSET_BASE + 'textures/' + name;
      await img.decode();
      ctx.drawImage(img, 0, 0, SIZE, SIZE);
      ok = true;
    } catch (e) {
      console.warn('texture failed', name, e);
    }
    if (!ok) {
      ctx.fillStyle = '#6a6a5a'; ctx.fillRect(0, 0, SIZE, SIZE);
      ctx.fillStyle = '#4a4a40';
      for (let y = 0; y < SIZE; y += 16) for (let x = 0; x < SIZE; x += 16) if (((x + y) >> 4) & 1) ctx.fillRect(x, y, 16, 16);
    }
    dataLayers.push(new Uint8Array(ctx.getImageData(0, 0, SIZE, SIZE).data.buffer));
  }
  const tex = gl.createTexture();
  gl.bindTexture(gl.TEXTURE_2D_ARRAY, tex);
  gl.texStorage3D(gl.TEXTURE_2D_ARRAY, 1, gl.RGBA8, SIZE, SIZE, dataLayers.length);
  gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
  for (let i = 0; i < dataLayers.length; i++) {
    gl.texSubImage3D(gl.TEXTURE_2D_ARRAY, 0, 0, 0, i, SIZE, SIZE, 1, gl.RGBA, gl.UNSIGNED_BYTE, dataLayers[i]);
  }
  gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
  gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
  gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_WRAP_S, gl.REPEAT);
  gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_WRAP_T, gl.REPEAT);
  gl.bindTexture(gl.TEXTURE_2D_ARRAY, null);
  return tex;
}

function buildVoxelMesh(origin, cell, dimsX, dimsY, dimsZ, palette, voxels, tileMeters) {
  const { pr, pg, pb } = paletteRGB(palette);
  const solid = (x, y, z) => {
    if (x < 0 || y < 0 || z < 0 || x >= dimsX || y >= dimsY || z >= dimsZ) return 0;
    return voxels[x + dimsX * (y + dimsY * z)] !== 0 ? 1 : 0;
  };
  const v = [];
  const pushVertex = (corners, ci, nx, ny, nz, mat) => {
    const c = ci * 9;
    v.push(corners[c], corners[c + 1], corners[c + 2],
      nx, ny, nz,
      corners[c + 3], corners[c + 4], corners[c + 5], corners[c + 6],
      corners[c + 7], corners[c + 8], mat);
  };
  for (let z = 0; z < dimsZ; z++) {
    for (let y = 0; y < dimsY; y++) {
      for (let x = 0; x < dimsX; x++) {
        const vi = voxels[x + dimsX * (y + dimsY * z)];
        if (!vi) continue;
        const r0 = pr[vi] || 0, g0 = pg[vi] || 0, b0 = pb[vi] || 0;
        const mat = PAL_LAYER[vi] || 0;
        const tile = Math.max(0.25, tileMeters || 2.0);
        const cx = origin[0] + (x + 0.5) * cell;
        const cy = origin[1] + (y + 0.5) * cell;
        const cz = origin[2] + (z + 0.5) * cell;
        for (const f of VOXEL_FACES) {
          const nx = f.n[0], ny = f.n[1], nz = f.n[2];
          const bx = x + nx, by = y + ny, bz = z + nz;
          if (solid(bx, by, bz)) continue;
          const ax = f.a[0], ay = f.a[1], az = f.a[2];
          const bxv = f.b[0], byv = f.b[1], bzv = f.b[2];
          const corners = [];
          for (const [sa, sb] of QUAD_SIGNS) {
            const s1 = solid(bx + ax * sa, by + ay * sa, bz + az * sa);
            const s2 = solid(bx + bxv * sb, by + byv * sb, bz + bzv * sb);
            const cn = solid(bx + ax * sa + bxv * sb, by + ay * sa + byv * sb, bz + az * sa + bzv * sb);
            const aoIdx = (s1 && s2) ? 0 : 3 - (s1 + s2 + cn);
            const fac = VOXEL_AO[aoIdx];
            const px = cx + (nx + ax * sa + bxv * sb) * 0.5 * cell;
            const py = cy + (ny + ay * sa + byv * sb) * 0.5 * cell;
            const pz = cz + (nz + az * sa + bzv * sb) * 0.5 * cell;
            // Welt-/Chunk-basierte UVs: Texturen laufen über die Fläche
            // hinweg statt auf jedem 0,5-m-Voxel neu zu starten.
            let u, vv;
            if (nx !== 0) { u = pz / tile; vv = py / tile; }
            else if (ny !== 0) { u = px / tile; vv = pz / tile; }
            else { u = px / tile; vv = py / tile; }
            corners.push(px, py, pz, r0, g0, b0, fac, u, vv);
          }
          for (const ci of QUAD_TRI) pushVertex(corners, ci, nx, ny, nz, mat);
        }
      }
    }
  }
  return uploadVoxelMesh(new Float32Array(v));
}

function buildHeightmapMesh(origin, cell, heightStep, dimsX, dimsZ, palette, data, tileMeters) {
  const { pr, pg, pb } = paletteRGB(palette);
  const n = dimsX * dimsZ;
  const levels = new Uint8Array(n);
  const mats = new Uint8Array(n);
  for (let i = 0; i < n; i++) {
    levels[i] = data[i * 2];
    mats[i] = data[i * 2 + 1];
  }
  const heightAt = (x, z) => {
    if (x < 0 || z < 0 || x >= dimsX || z >= dimsZ) return 0;
    return levels[x + dimsX * z] * heightStep;
  };
  const v = [];
  const pushVertex = (corners, ci, nx, ny, nz, mat) => {
    const c = ci * 9;
    v.push(corners[c], corners[c + 1], corners[c + 2],
      nx, ny, nz,
      corners[c + 3], corners[c + 4], corners[c + 5], corners[c + 6],
      corners[c + 7], corners[c + 8], mat);
  };
  for (let z = 0; z < dimsZ; z++) {
    for (let x = 0; x < dimsX; x++) {
      const i = x + dimsX * z;
      const hl = levels[i];
      if (!hl) continue;
      const mat = mats[i];
      const r0 = pr[mat] || 0, g0 = pg[mat] || 0, b0 = pb[mat] || 0;
      const tile = Math.max(0.5, tileMeters || 8.0);
      const vh = (((x * 73856093) ^ (z * 19349663)) >>> 0) / 4294967296;
      const topFac = 0.88 + 0.18 * vh;
      const myH = hl * heightStep;
      const yTop = origin[1] + myH;
      const x0 = origin[0] + x * cell, x1 = x0 + cell;
      const z0 = origin[2] + z * cell, z1 = z0 + cell;
      // Top quad with corner AO from higher neighbours
      const top = [];
      for (const [sx, sz] of QUAD_SIGNS) {
        const dx = sx < 0 ? -1 : 1;
        const dz = sz < 0 ? -1 : 1;
        const s1 = heightAt(x + dx, z) > myH + 1e-4 ? 1 : 0;
        const s2 = heightAt(x, z + dz) > myH + 1e-4 ? 1 : 0;
        const cn = heightAt(x + dx, z + dz) > myH + 1e-4 ? 1 : 0;
        const aoIdx = (s1 && s2) ? 0 : 3 - (s1 + s2 + cn);
        const fac = VOXEL_AO[aoIdx];
        const px = sx < 0 ? x0 : x1;
        const pz = sz < 0 ? z0 : z1;
        const u = px / tile;
        const vv = pz / tile;
        top.push(px, yTop, pz, r0 * topFac, g0 * topFac, b0 * topFac, fac, u, vv);
      }
      const matLayer = PAL_LAYER[mat] || 0;
      for (const ci of QUAD_TRI) pushVertex(top, ci, 0, 1, 0, matLayer);
      // Side quads against lower neighbours, split into vertical bands
      const dirs = [[1, 0], [-1, 0], [0, 1], [0, -1]];
      for (const [dx, dz] of dirs) {
        const nh = heightAt(x + dx, z + dz);
        if (nh >= myH - 1e-4) continue;
        const y0 = origin[1] + nh;
        let p0, p1;
        if (dx !== 0) {
          const ex = origin[0] + (x + (dx > 0 ? 1 : 0)) * cell;
          p0 = [ex, z0];
          p1 = [ex, z1];
        } else {
          const ez = origin[2] + (z + (dz > 0 ? 1 : 0)) * cell;
          p0 = [x0, ez];
          p1 = [x1, ez];
        }
        const nx = dx, ny = 0, nz = dz;
        let sideMat = mat;
        if (mat === 1) sideMat = 30;
        else if (mat === 2) sideMat = 2;
        else if (mat === 3) sideMat = 2;
        else if (mat === 4) sideMat = 3;
        else if (mat === 5) sideMat = 5;
        else if (mat === 6) sideMat = 5;
        else if (mat === 7) sideMat = 6;
        else if (mat === 8) sideMat = 6;
        else if (mat === 30) sideMat = 30;
        const sideLayer = PAL_LAYER[sideMat] || 0;
        const vf = 0.88 + 0.26 * vh;
        const sr0 = (pr[sideMat] || 0) * vf;
        const sg0 = (pg[sideMat] || 0) * vf;
        const sb0 = (pb[sideMat] || 0) * vf;
        for (let ya = y0; ya < yTop - 1e-5; ya += CLIFF_BAND) {
          const yb = Math.min(ya + CLIFF_BAND, yTop);
          const bandIdx = Math.floor((ya - origin[1]) / CLIFF_BAND + 1e-4);
          const alt = (bandIdx & 1) ? 0.70 : 1.0;
          const horiz0 = dx !== 0 ? p0[1] : p0[0];
          const horiz1 = dx !== 0 ? p1[1] : p1[0];
          const u0 = horiz0 / tile, u1 = horiz1 / tile;
          const quad = [
            p0[0], ya, p0[1], sr0, sg0, sb0, alt, u0, ya / tile,
            p1[0], ya, p1[1], sr0, sg0, sb0, alt, u1, ya / tile,
            p1[0], yb, p1[1], sr0, sg0, sb0, alt, u1, yb / tile,
            p0[0], yb, p0[1], sr0, sg0, sb0, alt, u0, yb / tile,
          ];
          for (const ci of QUAD_TRI) pushVertex(quad, ci, nx, ny, nz, sideLayer);
        }
      }
    }
  }
  return uploadVoxelMesh(new Float32Array(v));
}

function mat4TranslateRotY(pos, yaw) {
  const cy = Math.cos(yaw), sy = Math.sin(yaw);
  return new Float32Array([
    cy, 0, -sy, 0,
    0, 1, 0, 0,
    sy, 0, cy, 0,
    pos[0], pos[1], pos[2], 1,
  ]);
}

function parseAndRender(buf) {
  const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  let o = 0;
  hud.clearRect(0, 0, 960, 540);
  const env = {
    time: 0, underwater: false, stoerung: 0,
    fog: [0.624, 0.722, 0.784], fogD: 0.011, sky: [0.624, 0.722, 0.784],
    cx: 945, cz: 0, radius: 1000, shelf: 150, depth: 100, sea: 0,
  };
  let cam = { eye: [0, 0, 0], yaw: 0, pitch: 0, fov: 70 };
  const boxes = [];
  const draws = [];
  const drawModels = [];
  const drawChunks = [];
  while (o < buf.length) {
    const op = buf[o++];
    if (op === 1) {
      env.time = dv.getFloat32(o, true); o += 4;
      env.underwater = buf[o++] !== 0;
      env.stoerung = dv.getFloat32(o, true); o += 4;
      env.fog = [dv.getFloat32(o, true), dv.getFloat32(o + 4, true), dv.getFloat32(o + 8, true)]; o += 12;
      env.fogD = dv.getFloat32(o, true); o += 4;
      env.sky = [dv.getFloat32(o, true), dv.getFloat32(o + 4, true), dv.getFloat32(o + 8, true)]; o += 12;
      env.cx = dv.getFloat32(o, true); env.cz = dv.getFloat32(o + 4, true);
      env.radius = dv.getFloat32(o + 8, true); env.shelf = dv.getFloat32(o + 12, true);
      env.depth = dv.getFloat32(o + 16, true); env.sea = dv.getFloat32(o + 20, true);
      o += 24;
    } else if (op === 2) {
      cam.eye = [dv.getFloat32(o, true), dv.getFloat32(o + 4, true), dv.getFloat32(o + 8, true)];
      cam.yaw = dv.getFloat32(o + 12, true);
      cam.pitch = dv.getFloat32(o + 16, true);
      cam.fov = dv.getFloat32(o + 20, true);
      o += 24;
    } else if (op === 9) {
      const id = dv.getUint32(o, true); o += 4;
      const palCount = dv.getUint16(o, true); o += 2;
      const origin = [dv.getFloat32(o, true), dv.getFloat32(o + 4, true), dv.getFloat32(o + 8, true)]; o += 12;
      const cell = dv.getFloat32(o, true); o += 4;
      const dimsX = dv.getUint16(o, true), dimsY = dv.getUint16(o + 2, true), dimsZ = dv.getUint16(o + 4, true); o += 6;
      const palette = [];
      for (let i = 0; i < palCount; i++) { palette.push(dv.getUint32(o, true)); o += 4; }
      const count = dimsX * dimsY * dimsZ;
      const voxels = new Uint8Array(buf.buffer, buf.byteOffset + o, count);
      o += count;
      const tile = id === 4 ? 6.0 : 2.0;
      storeChunkMesh(id, buildVoxelMesh(origin, cell, dimsX, dimsY, dimsZ, palette, voxels, tile));
    } else if (op === 10) {
      const id = dv.getUint32(o, true);
      const pos = [dv.getFloat32(o + 4, true), dv.getFloat32(o + 8, true), dv.getFloat32(o + 12, true)];
      const yaw = dv.getFloat32(o + 16, true);
      o += 20;
      drawChunks.push({ id, pos, yaw });
    } else if (op === 11) {
      const id = dv.getUint32(o, true); o += 4;
      const palCount = dv.getUint16(o, true); o += 2;
      const origin = [dv.getFloat32(o, true), dv.getFloat32(o + 4, true), dv.getFloat32(o + 8, true)]; o += 12;
      const cell = dv.getFloat32(o, true); o += 4;
      const heightStep = dv.getFloat32(o, true); o += 4;
      const dimsX = dv.getUint16(o, true), dimsZ = dv.getUint16(o + 2, true); o += 4;
      const palette = [];
      for (let i = 0; i < palCount; i++) { palette.push(dv.getUint32(o, true)); o += 4; }
      const count = dimsX * dimsZ * 2;
      const data = new Uint8Array(buf.buffer, buf.byteOffset + o, count);
      o += count;
      const tile = id === 1 ? 48.0 : 8.0;
      storeChunkMesh(id, buildHeightmapMesh(origin, cell, heightStep, dimsX, dimsZ, palette, data, tile));
    } else if (op === 3) {
      const color = dv.getUint32(o, true); o += 4;
      const pos = [dv.getFloat32(o, true), dv.getFloat32(o + 4, true), dv.getFloat32(o + 8, true)];
      const size = [dv.getFloat32(o + 12, true), dv.getFloat32(o + 16, true), dv.getFloat32(o + 20, true)];
      const yaw = dv.getFloat32(o + 24, true);
      const emissive = dv.getFloat32(o + 28, true);
      o += 32;
      boxes.push({ color, pos, size, yaw, emissive });
    } else if (op === 4) {
      const id = dv.getUint16(o, true); o += 2;
      const tint = dv.getUint32(o, true); o += 4;
      const pos = [dv.getFloat32(o, true), dv.getFloat32(o + 4, true), dv.getFloat32(o + 8, true)];
      const scale = [dv.getFloat32(o + 12, true), dv.getFloat32(o + 16, true), dv.getFloat32(o + 20, true)];
      const yaw = dv.getFloat32(o + 24, true);
      const pitch = dv.getFloat32(o + 28, true);
      const roll = dv.getFloat32(o + 32, true);
      const emissive = dv.getFloat32(o + 36, true);
      o += 40;
      drawModels.push({ id, tint, pos, scale, yaw, pitch, roll, emissive });
    } else if (op === 5) {
      const x = dv.getFloat32(o, true), y = dv.getFloat32(o + 4, true), w = dv.getFloat32(o + 8, true), h = dv.getFloat32(o + 12, true);
      const color = dv.getUint32(o + 16, true);
      o += 20;
      hud.fillStyle = cssColor(color);
      hud.fillRect(x, y, w, h);
    } else if (op === 6) {
      const x = dv.getFloat32(o, true), y = dv.getFloat32(o + 4, true), size = dv.getFloat32(o + 8, true);
      const color = dv.getUint32(o + 12, true);
      const align = buf[o + 16];
      const len = dv.getUint16(o + 17, true);
      const text = new TextDecoder().decode(buf.subarray(o + 19, o + 19 + len));
      o += 19 + len;
      hud.font = `bold ${size}px "Courier New", monospace`;
      hud.textBaseline = 'top';
      hud.textAlign = align === 1 ? 'center' : align === 2 ? 'right' : 'left';
      hud.fillStyle = cssColor(color);
      hud.fillText(text, x, y);
    } else if (op === 7) {
      const x1 = dv.getFloat32(o, true), y1 = dv.getFloat32(o + 4, true), x2 = dv.getFloat32(o + 8, true), y2 = dv.getFloat32(o + 12, true), w = dv.getFloat32(o + 16, true);
      const color = dv.getUint32(o + 20, true);
      o += 24;
      hud.strokeStyle = cssColor(color);
      hud.lineWidth = w;
      hud.beginPath(); hud.moveTo(x1, y1); hud.lineTo(x2, y2); hud.stroke();
    } else if (op === 8) {
      const id = buf[o++];
      const vol = dv.getFloat32(o, true); o += 4;
      audio.play(id, vol);
    } else {
      throw new Error('unknown command ' + op + ' at ' + o);
    }
  }

  render3D(env, cam, boxes, drawModels, drawChunks);
}

function render3D(env, cam, boxes, drawModels, drawChunks) {
  const aspect = RT_W / RT_H;
  const fovy = cam.fov * Math.PI / 180;
  const proj = mat4Perspective(fovy, aspect, 0.1, 700);
  const cp = Math.cos(cam.pitch);
  const fwd = [-Math.sin(cam.yaw) * cp, Math.sin(cam.pitch), -Math.cos(cam.yaw) * cp];
  const target = [cam.eye[0] + fwd[0], cam.eye[1] + fwd[1], cam.eye[2] + fwd[2]];
  const view = mat4LookAt(cam.eye, target, [0, 1, 0]);
  const viewProj = mat4Mul(proj, view);
  const brightness = env.underwater ? 0.92 : 1.0;

  gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
  gl.viewport(0, 0, RT_W, RT_H);
  gl.disable(gl.BLEND);
  gl.enable(gl.DEPTH_TEST);
  gl.depthMask(true);
  gl.clearColor(env.sky[0], env.sky[1], env.sky[2], 1);
  gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);

  // ---- voxel chunks / heightmaps ----
  if (drawChunks.length) {
    gl.useProgram(voxelProg.p);
    gl.uniformMatrix4fv(voxelProg.u.uViewProj, false, viewProj);
    gl.uniform3fv(voxelProg.u.uFogColor, env.fog);
    gl.uniform1f(voxelProg.u.uFogDensity, env.fogD);
    gl.uniform3f(voxelProg.u.uSunDir, SUN[0], SUN[1], SUN[2]);
    gl.uniform1f(voxelProg.u.uBrightness, brightness);
    gl.uniform3f(voxelProg.u.uCamPos, cam.eye[0], cam.eye[1], cam.eye[2]);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D_ARRAY, voxelTexArray);
    gl.uniform1i(voxelProg.u.uTexArray, 0);
    gl.disable(gl.CULL_FACE);
    for (const dc of drawChunks) {
      const mesh = chunkMeshes.get(dc.id);
      if (!mesh || !mesh.count) continue;
      const m = mat4TranslateRotY(dc.pos, dc.yaw);
      gl.uniformMatrix4fv(voxelProg.u.uModel, false, m);
      gl.bindVertexArray(mesh.vao);
      gl.drawArrays(gl.TRIANGLES, 0, mesh.count);
    }
  }

  // ---- boxes & models ----
  gl.useProgram(meshProg.p);
  gl.uniformMatrix4fv(meshProg.u.uViewProj, false, viewProj);
  gl.uniform3fv(meshProg.u.uFogColor, env.fog);
  gl.uniform1f(meshProg.u.uFogDensity, env.fogD);
  gl.uniform3f(meshProg.u.uSunDir, SUN[0], SUN[1], SUN[2]);
  gl.uniform3f(meshProg.u.uCamPos, cam.eye[0], cam.eye[1], cam.eye[2]);
  gl.uniform1f(meshProg.u.uBrightness, brightness);
  gl.uniform1i(meshProg.u.uTex, 0);
  gl.activeTexture(gl.TEXTURE0);
  gl.enable(gl.CULL_FACE);
  gl.cullFace(gl.BACK);

  const transparent = [];
  // boxes
  for (const b of boxes) {
    const [r, g, bl, a] = decodeColor(b.color);
    const m = mat4TRS(b.pos, b.size, b.yaw, 0, 0);
    if (a < 0.999) { transparent.push({ kind: 'box', b, m, rgba: [r, g, bl, a] }); continue; }
    gl.uniformMatrix4fv(meshProg.u.uModel, false, m);
    gl.uniform4f(meshProg.u.uColor, r, g, bl, 1);
    gl.uniform1f(meshProg.u.uEmissive, b.emissive);
    gl.bindTexture(gl.TEXTURE_2D, whiteTex);
    gl.bindVertexArray(cubeMesh.vao);
    gl.drawElements(gl.TRIANGLES, cubeMesh.count, gl.UNSIGNED_INT, 0);
  }
  // models
  for (const dm of drawModels) {
    const [tr, tg, tb, ta] = decodeColor(dm.tint);
    const m = mat4TRS(dm.pos, dm.scale, dm.yaw, dm.pitch, dm.roll);
    const model = models[dm.id];
    if (!model) {
      gl.uniformMatrix4fv(meshProg.u.uModel, false, m);
      gl.uniform4f(meshProg.u.uColor, tr * 0.6, tg * 0.6, tb * 0.6, ta);
      gl.uniform1f(meshProg.u.uEmissive, dm.emissive);
      gl.bindTexture(gl.TEXTURE_2D, whiteTex);
      gl.bindVertexArray(cubeMesh.vao);
      gl.drawElements(gl.TRIANGLES, cubeMesh.count, gl.UNSIGNED_INT, 0);
      continue;
    }
    for (const prim of model.prims) {
      const col = [tr * prim.color[0], tg * prim.color[1], tb * prim.color[2], ta * prim.color[3]];
      if (col[3] < 0.999) { transparent.push({ kind: 'prim', prim, m, col, em: dm.emissive }); continue; }
      gl.uniformMatrix4fv(meshProg.u.uModel, false, m);
      gl.uniform4f(meshProg.u.uColor, col[0], col[1], col[2], col[3]);
      gl.uniform1f(meshProg.u.uEmissive, dm.emissive);
      gl.bindTexture(gl.TEXTURE_2D, prim.tex || whiteTex);
      gl.bindVertexArray(prim.vao);
      gl.drawElements(gl.TRIANGLES, prim.count, gl.UNSIGNED_INT, 0);
    }
  }
  if (transparent.length) {
    gl.enable(gl.BLEND);
    gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);
    gl.depthMask(false);
    for (const t of transparent) {
      if (t.kind === 'box') {
        gl.uniformMatrix4fv(meshProg.u.uModel, false, t.m);
        gl.uniform4f(meshProg.u.uColor, t.rgba[0], t.rgba[1], t.rgba[2], t.rgba[3]);
        gl.uniform1f(meshProg.u.uEmissive, t.b.emissive);
        gl.bindTexture(gl.TEXTURE_2D, whiteTex);
        gl.bindVertexArray(cubeMesh.vao);
        gl.drawElements(gl.TRIANGLES, cubeMesh.count, gl.UNSIGNED_INT, 0);
      } else {
        gl.uniformMatrix4fv(meshProg.u.uModel, false, t.m);
        gl.uniform4f(meshProg.u.uColor, t.col[0], t.col[1], t.col[2], t.col[3]);
        gl.uniform1f(meshProg.u.uEmissive, t.em);
        gl.bindTexture(gl.TEXTURE_2D, t.prim.tex || whiteTex);
        gl.bindVertexArray(t.prim.vao);
        gl.drawElements(gl.TRIANGLES, t.prim.count, gl.UNSIGNED_INT, 0);
      }
    }
    gl.depthMask(true);
    gl.disable(gl.BLEND);
  }

  // ---- water ----
  gl.useProgram(waterProg.p);
  const wsize = env.radius * 2 + 100;
  const wm = mat4TRS([env.cx, env.sea, env.cz], [wsize, 1, wsize], 0, 0, 0);
  gl.uniformMatrix4fv(waterProg.u.uViewProj, false, viewProj);
  gl.uniformMatrix4fv(waterProg.u.uModel, false, wm);
  gl.uniform1f(waterProg.u.uTime, env.time);
  gl.uniform3fv(waterProg.u.uFogColor, env.fog);
  gl.uniform1f(waterProg.u.uFogDensity, env.fogD);
  gl.uniform3f(waterProg.u.uSunDir, SUN[0], SUN[1], SUN[2]);
  gl.uniform3f(waterProg.u.uCamPos, cam.eye[0], cam.eye[1], cam.eye[2]);
  gl.uniform2f(waterProg.u.uSeeMitte, env.cx, env.cz);
  gl.uniform1f(waterProg.u.uSeeRadius, env.radius);
  gl.uniform1f(waterProg.u.uBrightness, brightness);
  gl.activeTexture(gl.TEXTURE0);
  gl.bindTexture(gl.TEXTURE_2D_ARRAY, voxelTexArray);
  gl.uniform1i(waterProg.u.uTexArray, 0);
  gl.enable(gl.BLEND);
  gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);
  gl.depthMask(false);
  gl.disable(gl.CULL_FACE);
  gl.bindVertexArray(waterMesh.vao);
  gl.drawElements(gl.TRIANGLES, waterMesh.count, gl.UNSIGNED_INT, 0);
  gl.depthMask(true);
  gl.disable(gl.BLEND);
  gl.enable(gl.CULL_FACE);

  // ---- post process to canvas ----
  gl.bindFramebuffer(gl.FRAMEBUFFER, null);
  gl.viewport(0, 0, glCanvas.width, glCanvas.height);
  gl.disable(gl.DEPTH_TEST);
  gl.useProgram(postProg.p);
  gl.activeTexture(gl.TEXTURE0);
  gl.bindTexture(gl.TEXTURE_2D, rtTex);
  gl.uniform1i(postProg.u.tDiffuse, 0);
  const canvasAspect = glCanvas.width / Math.max(1, glCanvas.height);
  const targetAspect = RT_W / RT_H;
  const sx = Math.min(1, targetAspect / canvasAspect);
  const sy = Math.min(1, canvasAspect / targetAspect);
  gl.uniform2f(postProg.u.uScale, sx, sy);
  gl.uniform1f(postProg.u.uLevels, 32);
  gl.uniform1f(postProg.u.uDither, 1);
  gl.uniform1f(postProg.u.uStoerung, env.stoerung);
  gl.uniform1f(postProg.u.uZeit, env.time);
  gl.uniform2f(postProg.u.uPixel, 1 / RT_W, 1 / RT_H);
  gl.uniform1f(postProg.u.uVersatz, WAVE.versatz);
  gl.uniform1f(postProg.u.uBandhoehe, WAVE.bandhoehe);
  gl.uniform1f(postProg.u.uFarbversatz, WAVE.farbversatz);
  gl.uniform1f(postProg.u.uRauschen, WAVE.rauschen);
  gl.uniform1f(postProg.u.uFlimmern, WAVE.flimmern);
  gl.uniform1f(postProg.u.uTakt, WAVE.takt);
  gl.uniform1f(postProg.u.uBalkenTempo, WAVE.balkenTempo);
  gl.uniform1f(postProg.u.uBalkenHoehe, WAVE.balkenHoehe);
  gl.uniform1f(postProg.u.uVignette, 0.38);
  gl.bindVertexArray(postVao);
  gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
  gl.bindVertexArray(null);
}

function resize() {
  const w = Math.max(1, Math.floor(window.innerWidth));
  const h = Math.max(1, Math.floor(window.innerHeight));
  if (glCanvas.width !== w || glCanvas.height !== h) {
    glCanvas.width = w;
    glCanvas.height = h;
  }
}
window.addEventListener('resize', resize);
resize();

function loop(now) {
  requestAnimationFrame(loop);
  const rawDt = (now - last) / 1000;
  last = now;
  const dt = Math.min(Math.max(rawDt, 0.0001), 0.05);
  const frame = wasmFrame(dt, downBits, pressedFrame, mdx, mdy, pointerX, pointerY, pdownBits, ppressedFrame, wheel);
  mdx = 0; mdy = 0; wheel = 0; pressedFrame = 0; ppressedFrame = 0;
  if (!frame) return;
  parseAndRender(frame);
  const st = wasmFrame.state();
  const ui = wasmFrame.ui();
  if ((ui !== 0 || st !== 1) && isLocked()) {
    expectUnlock = true;
    try { document.exitPointerLock(); } catch {}
  }
  lastState = st;
  lastUi = ui;
}

boot().catch((err) => {
  console.error(err);
  statusEl.classList.remove('hidden');
  statusEl.textContent = 'Fehler beim Laden: ' + (err && err.message ? err.message : String(err));
});
