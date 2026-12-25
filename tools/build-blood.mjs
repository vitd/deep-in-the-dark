#!/usr/bin/env node
// Baut das Blood/WASM-Spiel und legt es als Hauptversion in dist/ ab.
// Die bisherige TypeScript/Three.js-Version bleibt unter dist/classic/ erhalten.
import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const dist = join(root, 'dist');
const classic = join(dist, 'classic');
const webSrc = join(root, 'blood', 'web');

function findWasmLd() {
  if (process.env.BLOOD_WASM_LD && existsSync(process.env.BLOOD_WASM_LD)) return process.env.BLOOD_WASM_LD;
  // Neueste Version bevorzugen (LLVM-Bitcode ist nicht abwärtskompatibel).
  const versioned = [];
  const add = (p, v) => { if (existsSync(p)) versioned.push({ p, v }); };
  add('/usr/bin/wasm-ld', 0);
  add('/usr/local/bin/wasm-ld', 0);
  add(join(root, '.tools', 'wasm-ld'), 0);
  try {
    for (const f of readdirSync('/usr/bin')) {
      const m = /^wasm-ld-(\d+)$/.exec(f);
      if (m) add('/usr/bin/' + f, Number(m[1]));
    }
  } catch {}
  try {
    for (const d of readdirSync('/usr/lib')) {
      const m = /^llvm-(\d+)$/.exec(d);
      if (m) add(`/usr/lib/${d}/bin/wasm-ld`, Number(m[1]));
    }
  } catch {}
  if (!versioned.length) return null;
  versioned.sort((a, b) => b.v - a.v);
  return versioned[0].p;
}

const wasmLd = findWasmLd();
if (!wasmLd) {
  console.error('wasm-ld nicht gefunden. Installiere lld (sudo apt install lld) oder setze BLOOD_WASM_LD=/pfad/zu/wasm-ld');
  process.exit(1);
}

// Alte Three.js-Version nach dist/classic verschieben, Assets dort ebenfalls
// bereitstellen (die Blood-Version braucht dist/assets weiterhin).
const rootIndex = join(dist, 'index.html');
const isViteBuild = existsSync(rootIndex) && readFileSync(rootIndex, 'utf8').includes('assets/index-') && !readFileSync(rootIndex, 'utf8').includes('./host.js');
if (isViteBuild) {
  rmSync(classic, { recursive: true, force: true });
  mkdirSync(classic, { recursive: true });
  renameSync(rootIndex, join(classic, 'index.html'));
  if (existsSync(join(dist, 'assets'))) {
    cpSync(join(dist, 'assets'), join(classic, 'assets'), { recursive: true });
  }
}
rmSync(join(dist, 'blood'), { recursive: true, force: true });
mkdirSync(dist, { recursive: true });

const blood = process.env.BLOOD_BIN || 'blood';
const outWasm = join(dist, 'game.wasm');
const res = spawnSync(
  blood,
  ['build', 'ditd.main', '--release', '--target', 'wasm32-unknown-unknown', '--emit', 'cdylib', '-o', outWasm],
  { cwd: root, stdio: 'inherit', env: { ...process.env, BLOOD_WASM_LD: wasmLd } },
);
if (res.error) {
  console.error(`Blood konnte nicht gestartet werden (${blood}): ${res.error.message}`);
  console.error('wasm-ld=' + wasmLd);
  console.error('PATH=' + (process.env.PATH || ''));
  process.exit(1);
}
if (res.status !== 0) {
  console.error(`blood build fehlgeschlagen: status=${res.status} signal=${res.signal || 'none'}`);
  process.exit(res.status || 1);
}

for (const f of readdirSync(webSrc)) {
  cpSync(join(webSrc, f), join(dist, f), { recursive: true });
}
console.log('Blood/WASM gebaut -> dist/ (game.wasm + Web-Hülle), klassische Version unter dist/classic/');
