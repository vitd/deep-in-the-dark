// Minimal GLB (glTF 2.0 binary) loader for Deep in the Dark.
// Extracts static geometry + baseColor material/texture per primitive,
// bakes node transforms, normalizes the model to a centered unit box
// (max dimension = 1) and uploads it to WebGL2.

function mat4Identity() {
  return new Float32Array([1,0,0,0, 0,1,0,0, 0,0,1,0, 0,0,0,1]);
}

function mat4Mul(a, b) {
  const o = new Float32Array(16);
  for (let c = 0; c < 4; c++) {
    for (let r = 0; r < 4; r++) {
      o[c * 4 + r] =
        a[0 * 4 + r] * b[c * 4 + 0] +
        a[1 * 4 + r] * b[c * 4 + 1] +
        a[2 * 4 + r] * b[c * 4 + 2] +
        a[3 * 4 + r] * b[c * 4 + 3];
    }
  }
  return o;
}

function mat4FromTRS(t, q, s) {
  const [x, y, z, w] = q;
  const x2 = x + x, y2 = y + y, z2 = z + z;
  const xx = x * x2, xy = x * y2, xz = x * z2;
  const yy = y * y2, yz = y * z2, zz = z * z2;
  const wx = w * x2, wy = w * y2, wz = w * z2;
  const [sx, sy, sz] = s;
  const [tx, ty, tz] = t;
  return new Float32Array([
    (1 - (yy + zz)) * sx, (xy + wz) * sx, (xz - wy) * sx, 0,
    (xy - wz) * sy, (1 - (xx + zz)) * sy, (yz + wx) * sy, 0,
    (xz + wy) * sz, (yz - wx) * sz, (1 - (xx + yy)) * sz, 0,
    tx, ty, tz, 1,
  ]);
}

function nodeMatrix(node) {
  if (node.matrix) return new Float32Array(node.matrix);
  return mat4FromTRS(
    node.translation || [0, 0, 0],
    node.rotation || [0, 0, 0, 1],
    node.scale || [1, 1, 1],
  );
}

function transformPoint(m, x, y, z) {
  const w = m[3] * x + m[7] * y + m[11] * z + m[15];
  return [
    (m[0] * x + m[4] * y + m[8] * z + m[12]) / w,
    (m[1] * x + m[5] * y + m[9] * z + m[13]) / w,
    (m[2] * x + m[6] * y + m[10] * z + m[14]) / w,
  ];
}

function transformDir(m, x, y, z) {
  const nx = m[0] * x + m[4] * y + m[8] * z;
  const ny = m[1] * x + m[5] * y + m[9] * z;
  const nz = m[2] * x + m[6] * y + m[10] * z;
  const l = Math.hypot(nx, ny, nz) || 1;
  return [nx / l, ny / l, nz / l];
}

const COMPONENTS = { SCALAR: 1, VEC2: 2, VEC3: 3, VEC4: 4, MAT4: 16 };
const COMPONENT_SIZE = { 5120: 1, 5121: 1, 5122: 2, 5123: 2, 5125: 4, 5126: 4 };

function readAccessor(json, bin, index) {
  const acc = json.accessors[index];
  const bv = json.bufferViews[acc.bufferView];
  const ncomp = COMPONENTS[acc.type];
  const csize = COMPONENT_SIZE[acc.componentType];
  const stride = bv.byteStride || ncomp * csize;
  const base = (bv.byteOffset || 0) + (acc.byteOffset || 0);
  const count = acc.count;
  const out = new Float32Array(count * ncomp);
  const dv = new DataView(bin.buffer, bin.byteOffset, bin.byteLength);
  const get = (off) => {
    switch (acc.componentType) {
      case 5126: return dv.getFloat32(off, true);
      case 5125: return dv.getUint32(off, true);
      case 5123: return dv.getUint16(off, true);
      case 5121: return dv.getUint8(off);
      case 5122: return dv.getInt16(off, true);
      case 5120: return dv.getInt8(off);
    }
    return 0;
  };
  for (let i = 0; i < count; i++) {
    const off = base + i * stride;
    for (let c = 0; c < ncomp; c++) out[i * ncomp + c] = get(off + c * csize);
  }
  return { data: out, ncomp, count };
}

async function makeTexture(gl, bytes, mime) {
  try {
    const blob = new Blob([bytes], { type: mime || 'image/png' });
    const bmp = await createImageBitmap(blob);
    const tex = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, bmp);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.REPEAT);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.REPEAT);
    return tex;
  } catch (e) {
    console.warn('texture decode failed', e);
    return null;
  }
}

export async function loadGlb(gl, url) {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`GLB ${url}: HTTP ${res.status}`);
  const buf = await res.arrayBuffer();
  const dv = new DataView(buf);
  if (dv.getUint32(0, true) !== 0x46546c67) throw new Error('not a GLB: ' + url);
  let off = 12;
  let json = null;
  let bin = null;
  while (off < dv.byteLength) {
    const clen = dv.getUint32(off, true);
    const ctype = dv.getUint32(off + 4, true);
    const data = new Uint8Array(buf, off + 8, clen);
    if (ctype === 0x4e4f534a) json = JSON.parse(new TextDecoder().decode(data));
    else if (ctype === 0x004e4942) bin = data;
    off += 8 + clen;
  }
  if (!json || !bin) throw new Error('incomplete GLB: ' + url);

  // Textures (per material baseColorTexture)
  const texCache = new Map();
  async function materialInfo(matIndex) {
    const mat = (json.materials && json.materials[matIndex]) || {};
    const pbr = mat.pbrMetallicRoughness || {};
    const color = pbr.baseColorFactor || [1, 1, 1, 1];
    let tex = null;
    if (pbr.baseColorTexture && json.images) {
      const texDef = json.textures[pbr.baseColorTexture.index];
      const img = json.images[texDef.source];
      if (img && img.bufferView !== undefined) {
        if (!texCache.has(texDef.source)) {
          const bv = json.bufferViews[img.bufferView];
          const bytes = bin.subarray(bv.byteOffset || 0, (bv.byteOffset || 0) + bv.byteLength);
          texCache.set(texDef.source, await makeTexture(gl, bytes, img.mimeType));
        }
        tex = texCache.get(texDef.source);
      }
    }
    return { color, tex };
  }

  const prims = [];
  const identity = mat4Identity();
  function visit(nodeIndex, parentMat) {
    const node = json.nodes[nodeIndex];
    const world = mat4Mul(parentMat, nodeMatrix(node));
    if (node.mesh !== undefined) {
      const mesh = json.meshes[node.mesh];
      for (const prim of mesh.primitives) {
        if (prim.attributes.POSITION === undefined) continue;
        const pos = readAccessor(json, bin, prim.attributes.POSITION);
        const nrm = prim.attributes.NORMAL !== undefined ? readAccessor(json, bin, prim.attributes.NORMAL) : null;
        const uv = prim.attributes.TEXCOORD_0 !== undefined ? readAccessor(json, bin, prim.attributes.TEXCOORD_0) : null;
        const idx = prim.indices !== undefined ? readAccessor(json, bin, prim.indices) : null;
        prims.push({ pos, nrm, uv, idx, world, matIndex: prim.material ?? -1 });
      }
    }
    for (const child of node.children || []) visit(child, world);
  }
  const scenes = json.scenes || [{ nodes: [] }];
  const scene = scenes[json.scene || 0] || scenes[0];
  for (const n of scene.nodes || []) visit(n, identity);

  // Normalize: center + uniform scale to max dimension 1
  let minx = Infinity, miny = Infinity, minz = Infinity;
  let maxx = -Infinity, maxy = -Infinity, maxz = -Infinity;
  const worldPositions = [];
  for (const p of prims) {
    const arr = new Float32Array(p.pos.count * 3);
    for (let i = 0; i < p.pos.count; i++) {
      const v = transformPoint(p.world, p.pos.data[i * 3], p.pos.data[i * 3 + 1], p.pos.data[i * 3 + 2]);
      arr[i * 3] = v[0];
      arr[i * 3 + 1] = v[1];
      arr[i * 3 + 2] = v[2];
      if (v[0] < minx) minx = v[0];
      if (v[1] < miny) miny = v[1];
      if (v[2] < minz) minz = v[2];
      if (v[0] > maxx) maxx = v[0];
      if (v[1] > maxy) maxy = v[1];
      if (v[2] > maxz) maxz = v[2];
    }
    worldPositions.push(arr);
  }
  const cx = (minx + maxx) / 2, cy = (miny + maxy) / 2, cz = (minz + maxz) / 2;
  const maxDim = Math.max(maxx - minx, maxy - miny, maxz - minz, 0.0001);
  const normScale = 1 / maxDim;

  const outPrims = [];
  for (let pi = 0; pi < prims.length; pi++) {
    const p = prims[pi];
    const wp = worldPositions[pi];
    const count = p.pos.count;
    const verts = new Float32Array(count * 8);
    for (let i = 0; i < count; i++) {
      const px = (wp[i * 3] - cx) * normScale;
      const py = (wp[i * 3 + 1] - cy) * normScale;
      const pz = (wp[i * 3 + 2] - cz) * normScale;
      let nx = 0, ny = 1, nz = 0;
      if (p.nrm) {
        const n = transformDir(p.world, p.nrm.data[i * 3], p.nrm.data[i * 3 + 1], p.nrm.data[i * 3 + 2]);
        nx = n[0]; ny = n[1]; nz = n[2];
      }
      const u = p.uv ? p.uv.data[i * 2] : 0;
      const v = p.uv ? p.uv.data[i * 2 + 1] : 0;
      const base = i * 8;
      verts[base] = px; verts[base + 1] = py; verts[base + 2] = pz;
      verts[base + 3] = nx; verts[base + 4] = ny; verts[base + 5] = nz;
      verts[base + 6] = u; verts[base + 7] = v;
    }
    let indices;
    if (p.idx) {
      indices = new Uint32Array(p.idx.count);
      for (let i = 0; i < p.idx.count; i++) indices[i] = p.idx.data[i];
    } else {
      indices = new Uint32Array(count);
      for (let i = 0; i < count; i++) indices[i] = i;
    }
    const vao = gl.createVertexArray();
    gl.bindVertexArray(vao);
    const vbo = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, vbo);
    gl.bufferData(gl.ARRAY_BUFFER, verts, gl.STATIC_DRAW);
    const stride = 8 * 4;
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 3, gl.FLOAT, false, stride, 0);
    gl.enableVertexAttribArray(1);
    gl.vertexAttribPointer(1, 3, gl.FLOAT, false, stride, 12);
    gl.enableVertexAttribArray(2);
    gl.vertexAttribPointer(2, 2, gl.FLOAT, false, stride, 24);
    const ibo = gl.createBuffer();
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, ibo);
    gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, indices, gl.STATIC_DRAW);
    gl.bindVertexArray(null);
    const mat = await materialInfo(p.matIndex);
    outPrims.push({ vao, count: indices.length, color: mat.color, tex: mat.tex });
  }
  return { prims: outPrims };
}
