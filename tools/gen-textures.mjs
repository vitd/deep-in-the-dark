#!/usr/bin/env node
// ---------------------------------------------------------------------------
// Erzeugt alle Spiel-Texturen lokal und deterministisch als PNG.
// Keine externen Abhängigkeiten: eigener PNG-Encoder (zlib + CRC32).
//
//   node tools/gen-textures.mjs
//
// Die Motive folgen der Art-Bible (docs/art-bible.md): begrenzte Palette,
// klare Motive, harte Kanten, kein Weichzeichnen. Alle Flächen sind nahtlos
// kachelbar (periodisches Rauschen, ganzzahlige Wellen, umgebrochene
// Zeichenoperationen), damit sie sowohl gekachelt als auch als Texturatlas
// auf Voxel-Blöcken funktionieren. Die Texturen werden nearest-gefiltert
// geladen und bleiben daher Pixel-Look-konform.
// ---------------------------------------------------------------------------

import { deflateSync } from 'node:zlib';
import { writeFileSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const HIER = dirname(fileURLToPath(import.meta.url));
const ZIEL = join(HIER, '..', 'public', 'assets', 'textures');
const TAU = Math.PI * 2;

// ---- PNG-Encoder (RGBA8, Filter 0) ---------------------------------------

const CRC_TABELLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABELLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(typ, daten) {
  const kopf = Buffer.alloc(8);
  kopf.writeUInt32BE(daten.length, 0);
  kopf.write(typ, 4, 'ascii');
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([kopf.subarray(4), daten])), 0);
  return Buffer.concat([kopf, daten, crc]);
}

function png(w, h, rgba) {
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8; // Bittiefe
  ihdr[9] = 6; // RGBA
  const raw = Buffer.alloc((w * 4 + 1) * h);
  for (let y = 0; y < h; y++) {
    raw[y * (w * 4 + 1)] = 0;
    rgba.copy(raw, y * (w * 4 + 1) + 1, y * w * 4, (y + 1) * w * 4);
  }
  return Buffer.concat([sig, chunk('IHDR', ihdr), chunk('IDAT', deflateSync(raw, { level: 9 })), chunk('IEND', Buffer.alloc(0))]);
}

// ---- Zeichenfläche --------------------------------------------------------

class Flaeche {
  constructor(w, h) {
    this.w = w;
    this.h = h;
    this.px = Buffer.alloc(w * h * 4);
  }
  setz(x, y, c) {
    if (x < 0 || y < 0 || x >= this.w || y >= this.h) return;
    const i = (y * this.w + x) * 4;
    this.px[i] = c[0];
    this.px[i + 1] = c[1];
    this.px[i + 2] = c[2];
    this.px[i + 3] = 255;
  }
  // umgebrochen, damit Muster über die Kachelränder laufen
  setzW(x, y, c) {
    const wx = ((x % this.w) + this.w) % this.w;
    const wy = ((y % this.h) + this.h) % this.h;
    this.setz(wx, wy, c);
  }
  hol(x, y) {
    const wx = ((x % this.w) + this.w) % this.w;
    const wy = ((y % this.h) + this.h) % this.h;
    const i = (wy * this.w + wx) * 4;
    return [this.px[i], this.px[i + 1], this.px[i + 2]];
  }
}

// ---- Farb-, Rausch- und Zeichenhilfen ------------------------------------

function hex(s) {
  return [parseInt(s.slice(1, 3), 16), parseInt(s.slice(3, 5), 16), parseInt(s.slice(5, 7), 16)];
}
function pal(texte) {
  return texte.map(hex);
}
function misch(a, b, t) {
  return [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t];
}
function runde(c) {
  return [Math.round(c[0]), Math.round(c[1]), Math.round(c[2])];
}

function mulberry(seed) {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// Deterministischer 2D-Hash (für Zellwerte, Körner, Details)
function zahl(x, y, seed) {
  let h = Math.imul(x | 0, 374761393) ^ Math.imul(y | 0, 668265263) ^ Math.imul(seed | 0, 2246822519);
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  return ((h ^ (h >>> 16)) >>> 0) / 4294967296;
}

// Kachelbares Wert-Rauschen mit bilinearer Interpolation und fbm.
// fx/fy = ganzzahlige Zyklen pro Kachel; das Gitter wird je Oktave mit
// genau dieser Periode umgebrochen, dadurch schließt sich das Muster an den
// Rändern exakt. fx != fy erzeugt gestreckte (anisotrope) Muster.
function kachelRauschen(seed) {
  const rnd = mulberry(seed);
  const N = 64;
  const gitter = new Float32Array(N * N);
  for (let i = 0; i < N * N; i++) gitter[i] = rnd();
  const glatt = (t) => t * t * (3 - 2 * t);
  const wert = (x, y, px, py) => {
    const xi = Math.floor(x);
    const yi = Math.floor(y);
    const xf = glatt(x - xi);
    const yf = glatt(y - yi);
    const gi = (a, b) => {
      const wx = ((a % px) + px) % px;
      const wy = ((b % py) + py) % py;
      return gitter[wy * N + wx];
    };
    const a = gi(xi, yi);
    const b = gi(xi + 1, yi);
    const c = gi(xi, yi + 1);
    const d = gi(xi + 1, yi + 1);
    return (a * (1 - xf) + b * xf) * (1 - yf) + (c * (1 - xf) + d * xf) * yf;
  };
  return (x, y, S, fx, fy = fx, octaven = 3) => {
    let sum = 0;
    let amp = 1;
    let norm = 0;
    let p1 = Math.max(1, Math.round(fx));
    let p2 = Math.max(1, Math.round(fy));
    for (let o = 0; o < octaven; o++) {
      // Perioden auf die Gittergröße begrenzen (bei sehr feinen Oktaven)
      const q1 = Math.min(N, p1);
      const q2 = Math.min(N, p2);
      sum += wert((x / S) * q1, (y / S) * q2, q1, q2) * amp;
      norm += amp;
      p1 *= 2;
      p2 *= 2;
      amp *= 0.5;
    }
    return sum / norm;
  };
}

// Bayer-4x4-Dithering: hält Farbverläufe im Pixel-Look körnig statt glatt.
const BAYER = [
  [0, 8, 2, 10],
  [12, 4, 14, 6],
  [3, 11, 1, 9],
  [15, 7, 13, 5],
].map((r) => r.map((v) => v / 16));

function dither(x, y, t) {
  return t + (BAYER[y & 3][x & 3] - 0.5) * 0.12;
}

// Palettierte Farbwahl mit Dithering: quantisiert eine Intensität 0..1
// in Bänder und wählt daraus die Palettenfarbe (dunkel -> hell).
function stufe(x, y, t, palette) {
  const v = Math.max(0, Math.min(1, dither(x, y, t)));
  const i = Math.min(palette.length - 1, Math.floor(v * palette.length));
  return palette[i];
}

// Kleine, umgebrochene Pixel-Linie (Bresenham).
function linie(f, x0, y0, x1, y1, c, dick = 1) {
  let x = Math.round(x0);
  let y = Math.round(y0);
  const ex = Math.round(x1);
  const ey = Math.round(y1);
  const dx = Math.abs(ex - x);
  const dy = -Math.abs(ey - y);
  const sx = x < ex ? 1 : -1;
  const sy = y < ey ? 1 : -1;
  let err = dx + dy;
  for (;;) {
    for (let oy = 0; oy < dick; oy++) for (let ox = 0; ox < dick; ox++) f.setzW(x + ox, y + oy, c);
    if (x === ex && y === ey) break;
    const e2 = 2 * err;
    if (e2 >= dy) {
      err += dy;
      x += sx;
    }
    if (e2 <= dx) {
      err += dx;
      y += sy;
    }
  }
}

// Kleiner umgebrochener Kreisring / gefüllter Punkt.
function ring(f, cx, cy, r, c, dick = 1) {
  const r0 = Math.max(0, r - dick + 1);
  for (let dy = -r; dy <= r; dy++) {
    for (let dx = -r; dx <= r; dx++) {
      const d = Math.sqrt(dx * dx + dy * dy);
      if (d <= r && d >= r0) f.setzW(Math.round(cx + dx), Math.round(cy + dy), c);
    }
  }
}

// 3x3-Nietkopf mit Licht oben links und Schatten unten rechts.
function niete(f, x, y, palNiete) {
  const [dunkel, mittel, hell, glanz] = palNiete;
  f.setzW(x - 1, y - 1, dunkel);
  f.setzW(x, y - 1, mittel);
  f.setzW(x + 1, y - 1, dunkel);
  f.setzW(x - 1, y, mittel);
  f.setzW(x, y, glanz || hell);
  f.setzW(x + 1, y, mittel);
  f.setzW(x - 1, y + 1, dunkel);
  f.setzW(x, y + 1, mittel);
  f.setzW(x + 1, y + 1, dunkel);
}

// 4x4-Nietkopf (Licht oben links, harte Schattenkante unten rechts).
// palNiete = [dunkel, schatten, mittel, hell, glanz]
function nieteGroß(f, x, y, palNiete) {
  const [d, s, m, h, g] = palNiete;
  const muster = [
    [h, g, m, d],
    [h, h, m, s],
    [m, m, s, d],
    [d, s, d, d],
  ];
  for (let py = 0; py < 4; py++) {
    for (let px = 0; px < 4; px++) {
      f.setzW(x - 1 + px, y - 1 + py, muster[py][px]);
    }
  }
}

// ---- Texturen -------------------------------------------------------------

// 1) Stein: geschichtete Felsbänke, Klüfte, Mineraladern (Kupfer/Türkis), Moos
function stein(seed) {
  const S = 256;
  const f = new Flaeche(S, S);
  const n1 = kachelRauschen(seed);
  const n2 = kachelRauschen(seed + 31);
  const rnd = mulberry(seed + 7);
  const steinPal = pal(['#0c171e', '#182831', '#263c45', '#37535c', '#4c6c73', '#678a8c', '#8aa8a4']);
  const moosPal = pal(['#1b321c', '#294923', '#3d6a2c', '#598733', '#7da341']);
  const kupfer = pal(['#5c2c12', '#9a4f21', '#cf7f2f', '#f4b452', '#ffe09a']);
  const tuerkis = pal(['#0b454b', '#147877', '#2bb5a2', '#75dfc6', '#c9fff0']);
  const kluft = hex('#080f14');
  const kluftLicht = hex('#8eadae');

  // Moosmaske vorbereiten (kachelbar, klare Flecken mit dunklem Rand)
  const moosFeld = new Float32Array(S * S);
  for (let y = 0; y < S; y++) {
    for (let x = 0; x < S; x++) {
      moosFeld[y * S + x] = n2(x, y, S, 6, 5, 3) * 0.5 + n1(x, y, S, 13, 10, 2) * 0.5;
    }
  }
  const moosAn = (x, y) => moosFeld[(((y % S) + S) % S) * S + (((x % S) + S) % S)] > 0.60;

  // Felsbänke mit welligem Verlauf, feiner Schieferung und klaren Fugen
  for (let y = 0; y < S; y++) {
    for (let x = 0; x < S; x++) {
      const u = x / S;
      const v = y / S;
      const warp =
        Math.sin(TAU * (2 * u + 0.1)) * 0.013 +
        Math.sin(TAU * 3 * u + 0.7) * 0.008 +
        (n1(x, y, S, 3, 2, 2) - 0.5) * 0.044;
      const b = (v + warp) * 8;
      const bandId = ((Math.floor(b) % 8) + 8) % 8;
      const bp = b - Math.floor(b);
      const bandTon = zahl(bandId, 3, seed);
      let t =
        0.24 +
        bandTon * 0.28 +
        Math.sin(TAU * bp * 3 + bandId * 1.7) * 0.045 +
        (n1(x, y, S, 5, 4, 2) - 0.5) * 0.13 +
        (n2(x, y, S, 16, 2) - 0.5) * 0.07;
      // feine Schieferlamellen innerhalb der Bank
      const lam = (bp * 3) % 1;
      if (lam < 0.055) t -= 0.15;
      else if (lam < 0.105) t += 0.05;
      // dunkle Bankfuge + helle Lichtkante darunter
      if (bp < 0.055 || bp > 0.965) t -= 0.44;
      else if (bp < 0.090) t += 0.16;
      else if (bp > 0.935) t -= 0.10;
      // versetzte senkrechte Klüfte je Bank
      const sx = u * 6 + bandId * 0.37 + (n1(x, y, S, 5, 2) - 0.5) * 0.12;
      const sf = sx - Math.floor(sx);
      if (sf < 0.016) t -= 0.40;
      else if (sf < 0.032) t += 0.08;

      // Moos in kachelbaren Flecken
      const m = moosFeld[y * S + x];
      if (m > 0.60) {
        const rand = !moosAn(x - 1, y) || !moosAn(x + 1, y) || !moosAn(x, y - 1) || !moosAn(x, y + 1);
        const mt = Math.min(1, (m - 0.60) * 3.4 + 0.18) + (n1(x, y, S, 16, 12, 2) - 0.5) * 0.24;
        f.setz(x, y, rand ? hex('#122016') : stufe(x, y, mt, moosPal));
      } else {
        f.setz(x, y, stufe(x, y, Math.max(0, Math.min(1, t)), steinPal));
      }
    }
  }

  // Klüfte / Risse mit heller Gesteinslippe
  for (let k = 0; k < 20; k++) {
    let x = rnd() * S;
    let y = rnd() * S;
    const basis = rnd();
    let winkel = basis < 0.62 ? Math.PI / 2 : basis < 0.8 ? 0 : Math.PI / 4;
    winkel += (rnd() - 0.5) * 0.55;
    const len = 28 + rnd() * 82;
    for (let s = 0; s < len; s++) {
      const ix = Math.round(x);
      const iy = Math.round(y);
      f.setzW(ix, iy, kluft);
      if (rnd() < 0.42) f.setzW(ix + 1, iy, kluft);
      if (rnd() < 0.55) f.setzW(ix + 1, iy + 1, kluftLicht);
      x += Math.cos(winkel) + (rnd() - 0.5) * 0.8;
      y += Math.sin(winkel) + (rnd() - 0.5) * 0.8;
      if (rnd() < 0.09) winkel += (rnd() - 0.5) * 1.0;
    }
  }

  // Mineraladern: Kupfer/Bernstein und Türkis mit Erzknoten
  const adern = [
    { anzahl: 5, palette: kupfer, min: 55, max: 120 },
    { anzahl: 5, palette: tuerkis, min: 45, max: 105 },
  ];
  for (const a of adern) {
    for (let k = 0; k < a.anzahl; k++) {
      let x = rnd() * S;
      let y = rnd() * S;
      let winkel = rnd() * TAU;
      const len = a.min + rnd() * (a.max - a.min);
      for (let s = 0; s < len; s++) {
        const ix = Math.round(x);
        const iy = Math.round(y);
        const fortschritt = s / len;
        let idx = 2;
        if (fortschritt < 0.16 || fortschritt > 0.84) idx = 1;
        if ((s + Math.floor(rnd() * 3)) % 7 === 0 && fortschritt > 0.1 && fortschritt < 0.9) idx = 3;
        if ((s % 23) === 0) idx = 4;
        f.setzW(ix, iy, a.palette[Math.min(4, idx)]);
        // dunkle Fassung und unregelmäßige Breite
        if (s % 2 === 0) f.setzW(ix + 1, iy + 1, a.palette[0]);
        if (rnd() < 0.28) f.setzW(ix + 1, iy, a.palette[idx]);
        if (rnd() < 0.12) f.setzW(ix, iy - 1, a.palette[Math.min(4, idx + 1)]);
        x += Math.cos(winkel) * 0.8;
        y += Math.sin(winkel) * 0.8;
        winkel += (rnd() - 0.5) * 0.42;
        if (rnd() < 0.035) winkel += (rnd() - 0.5) * 1.6;
      }
      // Erzknoten am Aderende
      const nx = Math.round(x);
      const ny = Math.round(y);
      for (let dy = -2; dy <= 2; dy++) {
        for (let dx = -2; dx <= 2; dx++) {
          const d = dx * dx + dy * dy;
          if (d <= 5 && rnd() < 0.8) {
            const idx = d <= 1 ? 4 : d <= 3 ? 3 : 1;
            f.setzW(nx + dx, ny + dy, a.palette[idx]);
          }
        }
      }
    }
  }
  return f;
}

// 2) Fels: facettierte Brocken (kachelbares Voronoi), Risse, Quarzadern, Flechten
function fels(seed) {
  const S = 256;
  const K = 6;
  const f = new Flaeche(S, S);
  const n1 = kachelRauschen(seed + 5);
  const rnd = mulberry(seed + 13);
  const felsPal = pal(['#10151f', '#1d1b29', '#2a2a3a', '#383b4b', '#47525d', '#5b6b73', '#74888b', '#96a7a4']);
  const felsWarmPal = pal(['#18141f', '#261f2c', '#362b38', '#463a40', '#584a48', '#6d5d53', '#87766a', '#a59482']);
  const flechtenPal = pal(['#4a5320', '#6d6e26', '#95872b', '#bda43a', '#d6bb52', '#d88234']);
  const quarz = pal(['#315a64', '#5e969d', '#9ed2cf', '#d8f5ee', '#ffffff']);
  const riss = hex('#080d14');
  const rissLicht = hex('#7e9399');

  // Voronoi-Punkte (kachelbar über KxK-Zellen)
  const px = new Float32Array(K * K);
  const py = new Float32Array(K * K);
  const ton = new Float32Array(K * K);
  const winkel = new Float32Array(K * K);
  for (let cy = 0; cy < K; cy++) {
    for (let cx = 0; cx < K; cx++) {
      const i = cy * K + cx;
      px[i] = 0.16 + 0.68 * zahl(cx, cy, seed + 17);
      py[i] = 0.16 + 0.68 * zahl(cx, cy, seed + 29);
      ton[i] = zahl(cx, cy, seed + 41);
      winkel[i] = zahl(cx, cy, seed + 53) * TAU;
    }
  }

  // Flechtenmaske vorbereiten (für klare Umrisse)
  const fleck = new Float32Array(S * S);
  for (let y = 0; y < S; y++) {
    for (let x = 0; x < S; x++) {
      fleck[y * S + x] = n1(x, y, S, 6, 5, 3) * 0.5 + n1(x, y, S, 13, 10, 2) * 0.5;
    }
  }
  const fleckeAn = (x, y) => fleck[(((y % S) + S) % S) * S + (((x % S) + S) % S)] > 0.60;

  for (let y = 0; y < S; y++) {
    for (let x = 0; x < S; x++) {
      const u = x / S;
      const v = y / S;
      const cu = Math.floor(u * K);
      const cv = Math.floor(v * K);
      let d1 = 1e9;
      let d2 = 1e9;
      let bx = 0;
      let by = 0;
      let tonN = 0;
      let winkN = 0;
      for (let oy = -1; oy <= 1; oy++) {
        for (let ox = -1; ox <= 1; ox++) {
          const cx = cu + ox;
          const cy = cv + oy;
          const wx = ((cx % K) + K) % K;
          const wy = ((cy % K) + K) % K;
          const i = wy * K + wx;
          const qx = (cx + px[i]) / K;
          const qy = (cy + py[i]) / K;
          const ddx = u - qx;
          const ddy = v - qy;
          const d = ddx * ddx + ddy * ddy;
          if (d < d1) {
            d2 = d1;
            d1 = d;
            bx = ddx;
            by = ddy;
            tonN = ton[i];
            winkN = winkel[i];
          } else if (d < d2) {
            d2 = d;
          }
        }
      }
      // planare Facette: Lichtrichtung pro Brocken
      const licht = Math.max(0, Math.min(1, 0.5 + (-bx * Math.cos(winkN) - by * Math.sin(winkN)) * K * 1.15));
      let t = 0.08 + tonN * 0.18 + licht * 0.42 + (n1(x, y, S, 10, 2) - 0.5) * 0.18;
      // harte Grate: dunkle Fuge mit heller Bruchkante
      const kante = Math.sqrt(d2) - Math.sqrt(d1);
      if (kante < 0.012) t = 0.02;
      else if (kante < 0.030) t -= 0.10;
      else if (kante < 0.042) t += 0.10;

      // Flechten von der Maske überstimmen (mit dunklem Rand)
      const fw = fleck[y * S + x];
      if (fw > 0.60) {
        const rand = !fleckeAn(x - 1, y) || !fleckeAn(x + 1, y) || !fleckeAn(x, y - 1) || !fleckeAn(x, y + 1);
        const ft = Math.min(1, (fw - 0.60) * 3.2 + 0.16) + (n1(x, y, S, 16, 12, 2) - 0.5) * 0.24;
        f.setz(x, y, rand ? hex('#1e2418') : stufe(x, y, ft, flechtenPal));
      } else {
        // ein Teil der Brocken bekommt eine warme Violett-/Erdtönung
        const palette = tonN > 0.7 ? felsWarmPal : felsPal;
        f.setz(x, y, stufe(x, y, Math.max(0, Math.min(1, t)), palette));
      }
    }
  }

  // kurze, krumme Risse
  for (let k = 0; k < 20; k++) {
    let x = rnd() * S;
    let y = rnd() * S;
    const len = 16 + rnd() * 54;
    let winkel = rnd() * TAU;
    for (let s = 0; s < len; s++) {
      const ix = Math.round(x);
      const iy = Math.round(y);
      f.setzW(ix, iy, riss);
      if (rnd() < 0.35) f.setzW(ix + 1, iy, riss);
      if (rnd() < 0.45) f.setzW(ix + 1, iy + 1, rissLicht);
      x += Math.cos(winkel) + (rnd() - 0.5) * 1.0;
      y += Math.sin(winkel) + (rnd() - 0.5) * 1.0;
      winkel += (rnd() - 0.5) * 0.35;
    }
  }

  // Quarzadern mit Verzweigungen
  for (let k = 0; k < 7; k++) {
    let x = rnd() * S;
    let y = rnd() * S;
    let winkel = rnd() * TAU;
    const len = 50 + rnd() * 100;
    for (let s = 0; s < len; s++) {
      const ix = Math.round(x);
      const iy = Math.round(y);
      const fortschritt = s / len;
      const idx = fortschritt < 0.15 || fortschritt > 0.85 ? 2 : (s % 9 === 0 ? 4 : 3);
      f.setzW(ix, iy, quarz[Math.min(4, idx)]);
      f.setzW(ix, iy + 1, quarz[0]);
      if (rnd() < 0.25) f.setzW(ix + 1, iy, quarz[Math.min(4, idx + 1)]);
      if (rnd() < 0.05 && s > 8 && s < len - 10) {
        // kleine Abzweigung
        const ab = 4 + Math.floor(rnd() * 7);
        const aw = winkel + (rnd() < 0.5 ? 0.9 : -0.9);
        for (let a = 0; a < ab; a++) {
          f.setzW(Math.round(x + Math.cos(aw) * a), Math.round(y + Math.sin(aw) * a), quarz[a < 2 ? 1 : 2]);
        }
      }
      x += Math.cos(winkel) * 0.85;
      y += Math.sin(winkel) * 0.85;
      winkel += (rnd() - 0.5) * 0.5;
      if (rnd() < 0.04) winkel += (rnd() - 0.5) * 1.2;
    }
  }
  return f;
}

// 3) Tempel: 7x7-Glyphen als Pixelmuster
const GLYPHEN = [
  ['..###..', '.#...#.', '#..#..#', '#.###.#', '#..#..#', '.#...#.', '..###..'], // Auge
  ['...#...', '..#.#..', '.#...#.', '#..#..#', '.#...#.', '..#.#..', '...#...'], // Raute
  ['..###..', '.#...#.', '.#...#.', '..###..', '#######', '...#...', '...#...'], // Ankh
  ['#.....#', '##...##', '#.#.#.#', '#..#..#', '#.#.#.#', '##...##', '#.....#'], // Runen-X
  ['.#####.', '.#...#.', '.#.#.#.', '.#.#.#.', '.#...#.', '#####.#', '....#..'], // Spirale
  ['#.#.#.#', '.#.#.#.', '#.#.#.#', '.......', '.#####.', '#.....#', '.#####.'], // Wellen
];

// 3) Tempel: behauene Blöcke, Fugen, Kantenlicht, Gold/Türkis-Glyphen, Moos
function tempel(seed) {
  const S = 256;
  const block = 64;
  const f = new Flaeche(S, S);
  const n1 = kachelRauschen(seed);
  const n2 = kachelRauschen(seed + 43);
  const rnd = mulberry(seed + 21);
  const steinPal = pal(['#1b2a32', '#273a43', '#344c55', '#42606a', '#55747b', '#6e8e92', '#8fadaf']);
  const moosPal = pal(['#223d22', '#365c29', '#538033', '#7ba340', '#aec459']);
  const goldPal = pal(['#5a3510', '#84541a', '#b67d27', '#e0ab3f', '#ffdc7a', '#fff3bd']);
  const tuerkisPal = pal(['#0d4f55', '#147876', '#23a79b', '#4acbb5', '#9bf3db', '#dcfff4']);
  const fuge = hex('#0d171d');
  const kanteHell = hex('#b4cfcb');
  const kanteDunkel = hex('#16242b');

  // Moosmaske vorbereiten (kachelbar, klare Flecken)
  const moosFeld = new Float32Array(S * S);
  for (let y = 0; y < S; y++) {
    for (let x = 0; x < S; x++) {
      moosFeld[y * S + x] = n2(x, y, S, 5, 4, 3) * 0.55 + n1(x, y, S, 11, 9, 2) * 0.45;
    }
  }
  const moosAn = (x, y) => {
    const yy = ((y % S) + S) % S;
    const xx = ((x % S) + S) % S;
    const lx = (((x - ((Math.floor(yy / block) % 2) * (block / 2))) % S) + S) % S % block;
    const ly = yy % block;
    const naheFuge = lx < 9 || ly < 9 || lx > 55 || ly > 55;
    return moosFeld[yy * S + xx] > (naheFuge ? 0.57 : 0.615);
  };

  // Grundfläche: Blöcke im Läuferverband (Reihen 64 px, versetzt 32 px)
  for (let y = 0; y < S; y++) {
    const row = Math.floor(y / block);
    const ly = y % block;
    const offset = (row % 2) * (block / 2);
    for (let x = 0; x < S; x++) {
      const rel = (((x - offset) % S) + S) % S;
      const lx = rel % block;
      const blockId = Math.floor(rel / block);
      const ton = zahl(blockId, row, seed + 3);
      let t =
        0.16 +
        ton * 0.36 +
        (n1(x, y, S, 6, 3) - 0.5) * 0.20 +
        (n2(x, y, S, 18, 2) - 0.5) * 0.12;
      // Meißelspuren
      t += Math.sin((x * 0.55 + y * 0.3) * 0.8 + ton * 9) * 0.035;

      let c;
      if (lx < 3 || ly < 3) {
        c = lx === 0 || ly === 0 ? fuge : hex('#18272e');
      } else if (lx === 3 || ly === 3) {
        c = kanteHell;
      } else if (lx >= 61 || ly >= 61) {
        c = kanteDunkel;
      } else {
        // Moos bevorzugt an Fugen und Kanten (klare Flecken mit Rand)
        const naiveM = moosFeld[y * S + x];
        const naheFuge = lx < 9 || ly < 9 || lx > 55 || ly > 55;
        if (naiveM > (naheFuge ? 0.57 : 0.615)) {
          const rand = !moosAn(x - 1, y) || !moosAn(x + 1, y) || !moosAn(x, y - 1) || !moosAn(x, y + 1);
          const mt = Math.min(1, (naiveM - 0.57) * 2.8 + 0.16) + (n1(x, y, S, 16, 12, 2) - 0.5) * 0.24;
          c = rand ? hex('#15261a') : stufe(x, y, mt, moosPal);
        } else {
          c = stufe(x, y, Math.max(0, Math.min(1, t)), steinPal);
        }
      }
      f.setz(x, y, c);
    }
  }

  // Eingemeißelte Glyphen mit Gold-/Bernstein- oder Türkis-Inlay
  for (let row = 0; row < S / block; row++) {
    const offset = (row % 2) * (block / 2);
    for (let k = 0; k < S / block; k++) {
      const bx = offset + k * block;
      const by = row * block;
      const blockId = ((k % (S / block)) + S / block) % (S / block);
      const art = Math.floor(zahl(blockId, row, seed + 71) * 3);
      const g = GLYPHEN[Math.floor(zahl(blockId, row, seed + 97) * GLYPHEN.length)];
      const skala = 4;
      const startX = bx + block / 2 - 13;
      const startY = by + block / 2 - 13;
      const inlay = art === 0 ? goldPal : art === 1 ? tuerkisPal : null;
      for (let gy = 0; gy < 7; gy++) {
        for (let gx = 0; gx < 7; gx++) {
          if (g[gy][gx] !== '#') continue;
          const px0 = startX + gx * skala;
          const py0 = startY + gy * skala;
          // Schatten/Relief um 1 px versetzt
          for (let oy = 0; oy < skala; oy++) {
            for (let ox = 0; ox < skala; ox++) {
              f.setzW(px0 + ox + 1, py0 + oy + 1, kanteDunkel);
            }
          }
          // eigentliche Glyphe mit harter Bevelkante
          for (let oy = 0; oy < skala; oy++) {
            for (let ox = 0; ox < skala; ox++) {
              let c;
              if (inlay) {
                const hell = ox === 0 || oy === 0;
                const dunkelK = ox === skala - 1 || oy === skala - 1;
                const idx = hell ? 4 : dunkelK ? 2 : 3;
                c = inlay[Math.min(inlay.length - 1, idx)];
              } else {
                c = ox === 0 || oy === 0 ? hex('#88a4a2') : hex('#132129');
              }
              f.setzW(px0 + ox, py0 + oy, c);
            }
          }
        }
      }
    }
  }

  // zufällige Verwitterungsspuren (kleine Ausbrüche, dunkle Poren)
  for (let i = 0; i < 180; i++) {
    const x = Math.floor(rnd() * S);
    const y = Math.floor(rnd() * S);
    f.setz(x, y, rnd() < 0.6 ? hex('#1a2930') : hex('#a0bab8'));
  }
  return f;
}

// 4) Sand: Wellenrippel, Kiesel, Muscheln, feuchte dunkle Flecken
function sand(seed) {
  const S = 256;
  const f = new Flaeche(S, S);
  const n1 = kachelRauschen(seed);
  const n2 = kachelRauschen(seed + 53);
  const rnd = mulberry(seed + 3);
  const sandPal = pal(['#4a3324', '#6b4a2d', '#8f6938', '#b58848', '#d2a65e', '#eccb86', '#fbf0c9']);
  const nassPal = pal(['#112529', '#1c3b40', '#2b5759', '#427a76', '#69a39a']);
  const kiesel = [
    { koerper: hex('#46565e'), hell: hex('#8ea3a6'), dunkel: hex('#26343a') },
    { koerper: hex('#a35638'), hell: hex('#dd8c5c'), dunkel: hex('#5e2c21') },
    { koerper: hex('#2c7673'), hell: hex('#6ec7b5'), dunkel: hex('#174042') },
    { koerper: hex('#d9c9a4'), hell: hex('#fff7dd'), dunkel: hex('#8b7757') },
    { koerper: hex('#6b4a72'), hell: hex('#a781b0'), dunkel: hex('#3c2942') },
  ];
  const kieselWahl = () => {
    const w = rnd();
    return kiesel[w < 0.34 ? 0 : w < 0.58 ? 1 : w < 0.78 ? 3 : w < 0.92 ? 2 : 4];
  };

  // Feuchtigkeitsmaske vorbereiten (kachelbar, klare Flecken)
  const nass = new Float32Array(S * S);
  for (let y = 0; y < S; y++) {
    for (let x = 0; x < S; x++) {
      nass[y * S + x] = n2(x, y, S, 6, 5, 3) * 0.55 + n1(x, y, S, 12, 9, 2) * 0.45;
    }
  }

  for (let y = 0; y < S; y++) {
    for (let x = 0; x < S; x++) {
      const u = x / S;
      const v = y / S;
      // große, klare Wellenrippel mit ganzzahligen Frequenzen (kachelbar)
      const w1 = Math.sin(
        TAU * (2 * u + 4 * v) +
          1.05 * Math.sin(TAU * (u - 2 * v) + 0.5) +
          (n1(x, y, S, 2, 2) - 0.5) * 1.6
      );
      const w2 = Math.sin(TAU * (4 * u - 7 * v) + 1.25 * Math.sin(TAU * (2 * u + v)) + (n1(x, y, S, 4, 2) - 0.5) * 1.0);
      const rippel = Math.max(0, Math.min(1.05, 0.55 + 0.38 * w1 + 0.09 * w2));
      let t = 0.10 + Math.pow(rippel, 1.2) * 0.72 + (n1(x, y, S, 5, 2) - 0.5) * 0.13 + (n2(x, y, S, 18, 1) - 0.5) * 0.05;
      // helle Grate betonen
      if (w1 > 0.75) t += 0.07;

      const nw = nass[y * S + x];
      if (nw > 0.60) {
        const rand = !(nass[y * S + ((x + 1) % S)] > 0.60) || !(nass[((y + 1) % S) * S + x] > 0.60);
        const nt = Math.min(1, (nw - 0.60) * 2.2 + 0.16) + rippel * 0.50 + (n1(x, y, S, 14, 11, 2) - 0.5) * 0.10;
        f.setz(x, y, rand ? hex('#132226') : stufe(x, y, nt, nassPal));
      } else {
        f.setz(x, y, stufe(x, y, Math.max(0, Math.min(1, t)), sandPal));
      }
    }
  }

  // Kieselsteine: größere mit Umriss, kleinere als Körner
  for (let k = 0; k < 20; k++) {
    const cx = Math.floor(rnd() * S);
    const cy = Math.floor(rnd() * S);
    const r = 3 + Math.floor(rnd() * 2.4);
    const art = kieselWahl();
    for (let dy = -r - 1; dy <= r + 1; dy++) {
      for (let dx = -r - 1; dx <= r + 1; dx++) {
        const d2 = (dx * dx) / (r * r * 1.25) + (dy * dy) / (r * r * 0.9);
        if (d2 <= 1) {
          let c = art.koerper;
          if (dx + dy <= -r * 0.55) c = art.hell;
          else if (dx + dy >= r * 0.65) c = art.dunkel;
          f.setzW(cx + dx, cy + dy, c);
        } else if (d2 <= 1.4) {
          f.setzW(cx + dx, cy + dy, hex('#3b2c1e'));
        }
      }
    }
  }
  for (let k = 0; k < 70; k++) {
    const cx = Math.floor(rnd() * S);
    const cy = Math.floor(rnd() * S);
    const art = kieselWahl();
    const gross = rnd() < 0.35;
    f.setzW(cx, cy, art.koerper);
    f.setzW(cx + 1, cy, art.dunkel);
    f.setzW(cx, cy + 1, art.dunkel);
    if (gross) {
      f.setzW(cx + 1, cy + 1, art.koerper);
      f.setzW(cx + 2, cy + 1, art.dunkel);
      f.setzW(cx + 1, cy + 2, art.dunkel);
      f.setzW(cx, cy - 1, art.hell);
    } else if (rnd() < 0.6) {
      f.setzW(cx, cy - 1, art.hell);
    }
  }

  // Muscheln (Fächer mit Rippen) und kleine Schnecken
  const muschelFarben = [
    { basis: hex('#f3e2c2'), rippe: hex('#d9b18a'), rand: hex('#7b553c'), glanz: hex('#fffbe8') },
    { basis: hex('#eab99d'), rippe: hex('#c97a5e'), rand: hex('#6e3a2c'), glanz: hex('#ffe3cf') },
    { basis: hex('#b9d9d2'), rippe: hex('#6fa8a1'), rand: hex('#2e5554'), glanz: hex('#e8fffa') },
  ];
  for (let k = 0; k < 7; k++) {
    const cx = Math.floor(rnd() * S);
    const cy = Math.floor(rnd() * S);
    const r = 7 + Math.floor(rnd() * 4);
    const farbe = muschelFarben[Math.floor(rnd() * muschelFarben.length)];
    const dreh = (rnd() - 0.5) * 1.4;
    const cos = Math.cos(dreh);
    const sin = Math.sin(dreh);
    for (let dy = -r - 2; dy <= r + 2; dy++) {
      for (let dx = -r - 2; dx <= r + 2; dx++) {
        const lx = dx * cos - dy * sin;
        const ly = dx * sin + dy * cos;
        const vx = lx;
        const vy = ly - r * 0.55;
        const dist = Math.sqrt(vx * vx + vy * vy);
        const winkel = Math.atan2(vx, -vy);
        if (dist <= r * 1.22 && Math.abs(winkel) <= 1.28) {
          const innen = dist <= r * 1.11 && Math.abs(winkel) <= 1.16;
          let c;
          if (!innen) c = farbe.rand;
          else {
            const rippe = Math.sin(winkel * 9) > 0.1;
            c = rippe ? farbe.basis : farbe.rippe;
            if (Math.abs(winkel) < 0.12 && dist > r * 0.5) c = farbe.glanz;
            if (dist < r * 0.18) c = farbe.rand;
          }
          f.setzW(cx + dx, cy + dy, c);
        }
      }
    }
  }
  for (let k = 0; k < 7; k++) {
    const cx = Math.floor(rnd() * S);
    const cy = Math.floor(rnd() * S);
    const basis = hex('#e8d3ae');
    const dunkel = hex('#8c6448');
    const hell = hex('#fff6de');
    for (const [dx, dy, c] of [
      [-1, -1, dunkel], [0, -1, dunkel], [1, -1, dunkel],
      [-1, 0, dunkel], [0, 0, hell], [1, 0, basis], [2, 0, dunkel],
      [-1, 1, dunkel], [0, 1, basis], [1, 1, dunkel],
      [0, 2, dunkel],
    ]) {
      f.setzW(cx + dx, cy + dy, c);
    }
  }

  // feine Körnung
  for (let k = 0; k < 140; k++) {
    const x = Math.floor(rnd() * S);
    const y = Math.floor(rnd() * S);
    f.setz(x, y, rnd() < 0.55 ? hex('#6a4d31') : hex('#f6e3ad'));
  }
  return f;
}

// 5) Planken: 4 senkrechte Planken mit Maserung, Ästen, Fugen, Nägeln,
//    abblätternder Türkis- und Rostrotfarbe
function plank(seed) {
  const S = 128;
  const f = new Flaeche(S, S);
  const n1 = kachelRauschen(seed);
  const n2 = kachelRauschen(seed + 17);
  const rnd = mulberry(seed + 11);
  const plankB = S / 4;
  const holzPal = pal(['#2b1a0f', '#462b18', '#654022', '#83562e', '#9f6c3d', '#bd8a54', '#d9ad76']);
  const tealPal = pal(['#0f3538', '#184f52', '#236d6d', '#348d88', '#50ada2', '#7bcabd', '#b4e6d8']);
  const rotPal = pal(['#3c1715', '#5c231c', '#803326', '#a44732', '#c86143', '#e58a66', '#f5bb98']);
  const fugePal = pal(['#140d08', '#1e140d', '#2b1d12']);
  const nagelPal = pal(['#181410', '#34352c', '#6d756b', '#b5c2b2', '#eef7e9']);
  const rost = pal(['#5e2a18', '#8f3d1e', '#c45a24', '#e07b2e']);

  const planken = [];
  for (let p = 0; p < 4; p++) {
    const lackArt = p === 1 ? 'teal' : p === 3 ? 'rot' : null;
    const basisTon = (rnd() - 0.5) * 0.16;
    const aeste = [];
    const anzahlAeste = 1 + Math.floor(rnd() * 2);
    for (let a = 0; a < anzahlAeste; a++) {
      aeste.push({
        x: 7 + rnd() * 18,
        y: Math.floor(rnd() * S),
        r: 3.2 + rnd() * 2.6,
      });
    }
    // Abblätter-Maske pro Planke: weiche, große Flecken -> harte Abrisskanten
    const maske = new Float32Array(S * S);
    for (let y = 0; y < S; y++) {
      for (let x = 0; x < plankB; x++) {
        const wx = p * plankB + x;
        const roh = n1(wx, y, S, 4, 4, 2) * 0.68 + n2(wx, y, S, 9, 7, 2) * 0.32;
        let m = 0.5 + (roh - 0.5) * 3.4;
        // an den Fugenrändern und um Äste blättert die Farbe zuerst ab
        if (x < 4 || x > plankB - 5) m -= 0.16;
        for (const ast of aeste) {
          const dx = x - ast.x;
          let dy = y - ast.y;
          if (dy > S / 2) dy -= S;
          if (dy < -S / 2) dy += S;
          const d = Math.sqrt(dx * dx + dy * dy * 0.4);
          if (d < ast.r + 3.5) m -= 0.18;
        }
        maske[y * S + x] = m;
      }
    }
    planken.push({ p, lackArt, basisTon, aeste, maske });
  }

  for (const pl of planken) {
    const { p, lackArt, basisTon, aeste, maske } = pl;
    const farbPal = lackArt === 'teal' ? tealPal : lackArt === 'rot' ? rotPal : null;
    const farbeAn = (lx, y) => {
      if (!farbPal) return false;
      const xx = ((lx % plankB) + plankB) % plankB;
      const yy = ((y % S) + S) % S;
      return maske[yy * S + xx] > 0.5;
    };
    for (let y = 0; y < S; y++) {
      for (let lx = 0; lx < plankB; lx++) {
        const x = p * plankB + lx;
        if (lx < 2 || lx === plankB - 1) {
          f.setz(x, y, lx === 0 ? fugePal[0] : lx === plankB - 1 ? fugePal[2] : fugePal[1]);
          continue;
        }
        // klare, lange Maserung in y-Richtung mit welligem Verlauf
        const welle = Math.sin(TAU * (y / S) * 2 + p * 1.7) * 1.8 + (n1(x, y, S, 2, 3, 2) - 0.5) * 2.6;
        const maser = Math.sin(lx * 0.70 + welle);
        const fein = n2(x, y, S, 5, 3, 2);
        let t = 0.44 + basisTon + maser * 0.25 + (fein - 0.5) * 0.18;
        // dunkle Jahresringlinien
        if (maser < -0.86) t -= 0.20;
        else if (maser > 0.92) t += 0.06;
        if (lx === 2) t += 0.10;

        // Astlöcher mit konzentrischen Ringen
        for (const ast of aeste) {
          const dx = lx - ast.x;
          let dy = y - ast.y;
          if (dy > S / 2) dy -= S;
          if (dy < -S / 2) dy += S;
          const d = Math.sqrt(dx * dx * 1.6 + dy * dy * 0.55);
          if (d < ast.r + 2.5) {
            if (d < ast.r * 0.38) t = 0.02;
            else if (d < ast.r * 0.64) t = 0.14 + Math.sin(d * 2.4) * 0.09;
            else t = 0.34 + Math.sin(d * 2.4) * 0.17;
          }
        }

        // Lackschicht mit abgeplatzten Kanten
        if (farbPal && farbeAn(lx, y)) {
          const nachbarWeg =
            !farbeAn(lx - 1, y) || !farbeAn(lx + 1, y) || !farbeAn(lx, y - 1) || !farbeAn(lx, y + 1);
          if (nachbarWeg) {
            // dunkle abgeplatzte Lackkante
            f.setz(x, y, fugePal[1]);
            continue;
          }
          let pt = 0.42 + basisTon * 0.6 + maser * 0.18 + (fein - 0.5) * 0.12;
          if (lx === 2 || lx === plankB - 2) pt += 0.14;
          f.setz(x, y, stufe(x, y, Math.max(0, Math.min(1, pt)), farbPal));
          continue;
        }
        // freiliegendes Holz mit heller Kante an Lackabrissen
        if (farbPal && (farbeAn(lx - 1, y) || farbeAn(lx + 1, y) || farbeAn(lx, y - 1) || farbeAn(lx, y + 1))) {
          t += 0.14;
        }
        f.setz(x, y, stufe(x, y, Math.max(0, Math.min(1, t)), holzPal));
      }
    }

    // Nägel oben und unten (je zwei pro Planke) mit Schatten und Rost
    for (const ny of [10, S - 11]) {
      for (const nx of [8, 23]) {
        const x = p * plankB + nx;
        f.setzW(x + 2, ny + 2, hex('#1b130c'));
        f.setzW(x + 2, ny + 1, hex('#1b130c'));
        f.setzW(x + 1, ny + 2, hex('#1b130c'));
        nieteGroß(f, x, ny, nagelPal);
        if ((p + nx + ny) % 3 !== 0) {
          f.setzW(x, ny + 2, rost[1]);
          f.setzW(x + 1, ny + 3, rost[2]);
          f.setzW(x, ny + 4, rost[1]);
        }
      }
    }
  }
  return f;
}

// 6) Bootswand: genietete Metallplatten, starke Fugen, Rostläufer,
//    Grünspan/Patina, Kratzer
function bootWand(seed) {
  const S = 128;
  const f = new Flaeche(S, S);
  const n1 = kachelRauschen(seed);
  const n2 = kachelRauschen(seed + 23);
  const rnd = mulberry(seed + 5);
  const metallPal = pal(['#142426', '#203536', '#2f4a4a', '#405e5c', '#557572', '#6d8f87', '#8fb0a2', '#b3cfc0']);
  const patinaPal = pal(['#0d3f3a', '#155a50', '#207a6a', '#339b82', '#5cc0a3', '#9ae6c8']);
  const rostPal = pal(['#35160f', '#542514', '#7c351a', '#a64820', '#cf6127', '#ea8a3a', '#f6b45c']);
  const stahlPal = pal(['#2c4442', '#8fafa4', '#d9efe4']);
  const fuge = hex('#0a1314');
  const kanteHell = hex('#9fc2b4');
  const nietPal = pal(['#142022', '#50625e', '#91a89f', '#d4e6dc', '#f4fff8']);

  // Patina-Maske (kachelbar, klare Flecken)
  const patina = new Float32Array(S * S);
  for (let y = 0; y < S; y++) {
    for (let x = 0; x < S; x++) {
      patina[y * S + x] = n2(x, y, S, 5, 4, 3) * 0.55 + n1(x, y, S, 11, 9, 2) * 0.45;
    }
  }
  const patinaAn = (x, y) => {
    const xx = ((x % S) + S) % S;
    const yy = ((y % S) + S) % S;
    return patina[yy * S + xx] > 0.585;
  };

  // Metallplatten 64x64 mit Fugen, Kantenlicht und Patina
  for (let y = 0; y < S; y++) {
    const ly = y % 64;
    const py = Math.floor(y / 64);
    for (let x = 0; x < S; x++) {
      const lx = x % 64;
      const pxI = Math.floor(x / 64);
      const plattenTon = zahl(pxI, py, seed + 5);
      if (lx < 2 || ly < 2) {
        f.setz(x, y, lx === 0 || ly === 0 ? fuge : hex('#1a292a'));
        continue;
      }
      if (lx === 2 || ly === 2) {
        f.setz(x, y, kanteHell);
        continue;
      }
      if (lx >= 61 || ly >= 61) {
        f.setz(x, y, hex('#1a292a'));
        continue;
      }
      let t =
        0.28 +
        plattenTon * 0.24 +
        // jede Platte bekommt eine leichte Lichtkante oben links
        (0.5 - (lx + ly) / 126) * 0.12 +
        (n1(x, y, S, 5, 3, 2) - 0.5) * 0.16 +
        (n2(x, y, S, 12, 2) - 0.5) * 0.08;
      // gehämmertes Metall: einzelne helle/dunkle Schläge
      const h = zahl(x, y, seed + 61);
      if (h > 0.9) t += 0.09;
      else if (h < 0.08) t -= 0.06;

      const pw = patina[y * S + x];
      if (pw > 0.585) {
        const amRand =
          !patinaAn(x - 1, y) || !patinaAn(x + 1, y) || !patinaAn(x, y - 1) || !patinaAn(x, y + 1);
        const pt = Math.min(1, (pw - 0.585) * 2.8 + 0.16) + (n1(x, y, S, 14, 11, 2) - 0.5) * 0.24;
        f.setz(x, y, amRand ? hex('#082724') : stufe(x, y, pt, patinaPal));
      } else {
        f.setz(x, y, stufe(x, y, Math.max(0, Math.min(1, t)), metallPal));
      }
    }
  }

  // Kratzer (kurze helle Linien mit dunkler Schattenkante)
  for (let k = 0; k < 22; k++) {
    const x0 = rnd() * S;
    const y0 = rnd() * S;
    const len = 7 + rnd() * 22;
    const wink = (rnd() - 0.5) * 1.8 + (rnd() < 0.5 ? 0.6 : -0.6);
    const x1 = x0 + Math.cos(wink) * len;
    const y1 = y0 + Math.sin(wink) * len;
    linie(f, x0 + 1, y0 + 1, x1 + 1, y1 + 1, stahlPal[0], 1);
    linie(f, x0, y0, x1, y1, rnd() < 0.25 ? stahlPal[2] : stahlPal[1], 1);
  }

  // Nieten entlang der Plattenränder
  const nieten = [];
  for (let py = 0; py < 2; py++) {
    for (let pxI = 0; pxI < 2; pxI++) {
      const ox = pxI * 64;
      const oy = py * 64;
      const pos = [
        [9, 9], [31, 9], [54, 9],
        [9, 31], [54, 31],
        [9, 54], [31, 54], [54, 54],
      ];
      for (const [nx, ny] of pos) {
        const x = ox + nx;
        const y = oy + ny;
        nieten.push([x, y]);
        // Rostsaum um einige Nieten
        if (rnd() < 0.45) {
          for (let d = -2; d <= 3; d++) {
            if (rnd() < 0.55) f.setzW(x + d, y + 2, rostPal[Math.floor(rnd() * 3) + 1]);
            if (rnd() < 0.4) f.setzW(x + 2, y + d, rostPal[Math.floor(rnd() * 3) + 1]);
          }
        }
        nieteGroß(f, x, y, nietPal);
      }
    }
  }

  // Rostläufer: von Fugen und Nieten nach unten (kachelbar umgebrochen)
  const rostQuellen = [];
  for (let i = 0; i < 8; i++) rostQuellen.push([Math.floor(rnd() * S), Math.floor(rnd() * S), 12 + rnd() * 30, 1 + Math.floor(rnd() * 3)]);
  for (let i = 0; i < 9; i++) {
    const n = nieten[Math.floor(rnd() * nieten.length)];
    rostQuellen.push([n[0], n[1] + 2, 10 + rnd() * 26, 1 + Math.floor(rnd() * 2)]);
  }
  for (const [sx, sy, len, breite] of rostQuellen) {
    for (let s = 0; s < len; s++) {
      const fw = Math.max(1, Math.round(breite * (1 - s / len) + rnd() * 0.9));
      const cx = sx + Math.round(Math.sin(s * 0.25) * 1.2);
      const idx = s < len * 0.18 ? 4 : s < len * 0.42 ? 3 : s < len * 0.72 ? 2 : 1;
      for (let w = 0; w < fw; w++) {
        if (rnd() < 0.84) f.setzW(cx + w, sy + s, rostPal[(idx + (rnd() < 0.18 ? 1 : 0)) % rostPal.length]);
      }
      if (rnd() < 0.18) f.setzW(cx + fw + 1, sy + s, rostPal[1]);
    }
  }

  // einzelne frische Patina-Spritzer
  for (let k = 0; k < 35; k++) {
    const x = Math.floor(rnd() * S);
    const y = Math.floor(rnd() * S);
    f.setz(x, y, patinaPal[Math.floor(rnd() * 3) + 2]);
  }
  return f;
}

// 7) Tür: Metallrahmen, Holzplanken, diagonale Streben, Nieten,
//    goldener Ring, Rost- und Patinaflecken
function tuer(seed) {
  const S = 128;
  const f = new Flaeche(S, S);
  const n1 = kachelRauschen(seed);
  const n2 = kachelRauschen(seed + 33);
  const rnd = mulberry(seed + 9);
  const holzPal = pal(['#241711', '#352218', '#4a3021', '#5f3f2b', '#7a5337', '#956b49', '#b0835c']);
  const rahmenPal = pal(['#142526', '#203738', '#2e4d4c', '#3e6360', '#527c76', '#6d958b', '#92b3a5']);
  const strebenPal = pal(['#162628', '#243b3c', '#355250', '#496b66', '#61857d', '#84a89c']);
  const patinaPal = pal(['#0d3d38', '#155a50', '#207c6b', '#349c83', '#5bc0a2', '#99e6c8']);
  const rostPal = pal(['#3a1810', '#5b2715', '#83371a', '#ae4b21', '#d4662a', '#ef903d']);
  const goldPal = pal(['#3e2609', '#5f3a0e', '#875417', '#b37823', '#dca33a', '#f7d065', '#fff3ae']);
  const nietPal = pal(['#101a1b', '#4c605c', '#8ba298', '#cfe2d8', '#f2fff8']);
  const fuge = hex('#0a1214');
  const kanteHell = hex('#9dbcb0');
  const holzFuge = hex('#1a110c');

  const FR = 10; // Rahmenbreite

  // Grundfläche: Rahmen, Holzfüllung, diagonale Streben
  for (let y = 0; y < S; y++) {
    for (let x = 0; x < S; x++) {
      const rand = Math.min(x, y, S - 1 - x, S - 1 - y);
      if (rand < FR) {
        // Metallrahmen mit Licht/Schatten-Kanten
        if (rand === 0) {
          f.setz(x, y, fuge);
          continue;
        }
        if (rand === 1) {
          f.setz(x, y, hex('#263d3c'));
          continue;
        }
        if (rand === 2) {
          f.setz(x, y, kanteHell);
          continue;
        }
        if (rand === FR - 1) {
          f.setz(x, y, fuge);
          continue;
        }
        let t = 0.28 + (n1(x, y, S, 6, 3) - 0.5) * 0.34 + (n2(x, y, S, 18, 2) - 0.5) * 0.16;
        if (rand === 3) t += 0.12;
        if (rand === FR - 2) t -= 0.10;
        const pw = n2(x, y, S, 4, 3);
        const rw = n1(x, y, S, 4, 3);
        if (pw > 0.62) {
          const pt = Math.min(1, (pw - 0.62) * 3.0) * 0.6 + 0.2;
          f.setz(x, y, stufe(x, y, pt, patinaPal));
        } else if (rw > 0.65) {
          const rt = Math.min(1, (rw - 0.65) * 3.0) * 0.6 + 0.2;
          f.setz(x, y, stufe(x, y, rt, rostPal));
        } else {
          f.setz(x, y, stufe(x, y, Math.max(0, Math.min(1, t)), rahmenPal));
        }
        continue;
      }

      // Diagonalstreben (X) in den Innenbereich einklemmen
      const d1 = x - y;
      const d2 = x + y - (S - 1);
      const inBrace1 = Math.abs(d1) <= 3;
      const inBrace2 = Math.abs(d2) <= 3;
      if (inBrace1 || inBrace2) {
        const welcher = inBrace1 && (!inBrace2 || Math.abs(d1) <= Math.abs(d2)) ? d1 : d2;
        let idx;
        // Licht von oben links: obere/left Kante hell, untere/rechte dunkel
        if (welcher <= -3) idx = 5;
        else if (welcher === -2) idx = 4;
        else if (welcher <= 0) idx = 3;
        else if (welcher === 1) idx = 3;
        else if (welcher === 2) idx = 2;
        else idx = 1;
        const rauschen = (n1(x, y, S, 8, 2) - 0.5) * 1.2;
        const i2 = Math.max(0, Math.min(strebenPal.length - 1, idx + (rauschen > 0.25 ? 1 : rauschen < -0.25 ? -1 : 0)));
        let c = strebenPal[i2];
        // Patina auf den Streben
        if (n2(x, y, S, 5, 2) > 0.60 && welcher > -3 && welcher < 3) {
          c = stufe(x, y, 0.35 + (n1(x, y, S, 12, 2) - 0.5) * 0.4, patinaPal);
        }
        f.setz(x, y, c);
        continue;
      }

      // Holzfüllung: 3 senkrechte Planken (36 px) mit Maserung und Fugen
      const ix = x - FR;
      const lx = ix % 36;
      const plankId = Math.floor(ix / 36);
      if (lx < 2) {
        f.setz(x, y, lx === 0 ? holzFuge : hex('#24170f'));
        continue;
      }
      const welle = Math.sin(TAU * (y / S) * 2 + plankId * 1.9) * 1.2 + (n1(x, y, S, 3, 4) - 0.5) * 3.0;
      const maser = Math.sin(lx * 0.68 + welle);
      let t = 0.34 + plankId * 0.05 + maser * 0.20 + (n2(x, y, S, 14, 2) - 0.5) * 0.24;
      if (maser < -0.85) t -= 0.18;
      if (lx === 2) t += 0.10;
      if (lx === 34 || lx === 35) t -= 0.12;
      // vereinzelte helle Holzsplitter
      if (zahl(x, y, seed + 77) > 0.985) t += 0.18;
      f.setz(x, y, stufe(x, y, Math.max(0, Math.min(1, t)), holzPal));
    }
  }

  // Positionen der Nieten sammeln (für spätere Rostläufer)
  const nieten = [];

  // Nieten auf den Diagonalstreben
  for (const t of [21, 35, 49, 78, 92, 106]) {
    const punkte = [[t, t], [S - 1 - t, t]];
    for (const [nx, ny] of punkte) {
      if (nx > FR + 2 && nx < S - FR - 3 && ny > FR + 2 && ny < S - FR - 3) {
        nieten.push([nx, ny]);
        niete(f, nx, ny, [nietPal[0], nietPal[2], nietPal[1], nietPal[3]]);
      }
    }
  }

  // Nieten auf dem Rahmen
  const rahmenPos = [22, 46, 64, 82, 106];
  for (const p of rahmenPos) {
    for (const [nx, ny] of [[p, 5], [p, S - 6], [5, p], [S - 6, p]]) {
      nieten.push([nx, ny]);
      niete(f, nx, ny, [nietPal[0], nietPal[2], nietPal[1], nietPal[3]]);
    }
  }
  for (const [nx, ny] of [[5, 5], [S - 6, 5], [5, S - 6], [S - 6, S - 6]]) {
    nieten.push([nx, ny]);
    niete(f, nx, ny, [nietPal[0], nietPal[2], nietPal[1], nietPal[3]]);
  }

  // Rostläufer von einigen Nieten und vom oberen Rahmen nach unten
  const rostStart = [];
  for (let i = 0; i < 12; i++) {
    const n = nieten[Math.floor(rnd() * nieten.length)];
    rostStart.push([n[0], n[1] + 2, 8 + rnd() * 20, 1 + Math.floor(rnd() * 2)]);
  }
  for (let i = 0; i < 7; i++) {
    rostStart.push([FR + Math.floor(rnd() * (S - 2 * FR)), Math.floor(rnd() * S), 12 + rnd() * 24, 1 + Math.floor(rnd() * 2)]);
  }
  for (const [sx, sy, len, breite] of rostStart) {
    for (let s = 0; s < len; s++) {
      const fw = Math.max(1, Math.round(breite * (1 - s / len) + rnd() * 0.7));
      const cx = sx + Math.round(Math.sin(s * 0.3) * 1.0);
      const idx = s < len * 0.2 ? 4 : s < len * 0.55 ? 3 : 2;
      for (let w = 0; w < fw; w++) {
        if (rnd() < 0.8) f.setzW(cx + w, sy + s, rostPal[idx]);
      }
    }
  }

  // Goldener Ring mit runder Schildplatte in der Mitte
  const cx = S / 2;
  const cy = S / 2;
  // Schildplatte (dunkles Eisen mit hellem Rand)
  for (let dy = -8; dy <= 8; dy++) {
    for (let dx = -8; dx <= 8; dx++) {
      const d = Math.sqrt(dx * dx + dy * dy);
      if (d <= 7.5) {
        let c;
        if (d > 6.2) c = (dx + dy < 0) ? hex('#87a69a') : hex('#101c1e');
        else if (d > 5.2) c = hex('#2c4443');
        else c = (dx + dy < -2) ? hex('#3f5d5a') : hex('#1b2e30');
        f.setzW(Math.round(cx + dx), Math.round(cy + dy), c);
      }
    }
  }
  // Ring selbst (Radius 10.5, Dicke ~3 px)
  for (let dy = -13; dy <= 13; dy++) {
    for (let dx = -13; dx <= 13; dx++) {
      const d = Math.sqrt(dx * dx + dy * dy);
      if (d < 8.0 || d > 13.0) continue;
      let c;
      if (d < 8.9 || d > 12.2) {
        c = goldPal[0];
      } else {
        // Licht von oben links
        const licht = (-dx - dy) / (d * 1.414);
        let idx;
        if (licht < -0.55) idx = 1;
        else if (licht < -0.15) idx = 2;
        else if (licht < 0.25) idx = 3;
        else if (licht < 0.65) idx = 4;
        else idx = 5;
        // Bayer-Dithering für harten Goldglanz
        if ((BAYER[(dy + 16) & 3][(dx + 16) & 3] - 0.5) * 1.5 > 0.25) idx += 1;
        idx = Math.max(1, Math.min(6, idx));
        c = goldPal[idx];
      }
      f.setzW(Math.round(cx + dx), Math.round(cy + dy), c);
    }
  }
  // Glanzlicht und goldener Dorn in der Mitte
  for (const [gx, gy] of [[-7, -8], [-8, -6], [-6, -9], [-9, -4]]) {
    f.setzW(Math.round(cx + gx), Math.round(cy + gy), goldPal[6]);
  }
  for (let dy = -2; dy <= 2; dy++) {
    for (let dx = -2; dx <= 2; dx++) {
      if (dx * dx + dy * dy <= 4) {
        f.setzW(Math.round(cx + dx), Math.round(cy + dy), dx + dy < 0 ? goldPal[5] : dx + dy > 1 ? goldPal[2] : goldPal[4]);
      }
    }
  }

  // einzelne verwitterte Pixel am Rand
  for (let k = 0; k < 30; k++) {
    const x = Math.floor(rnd() * S);
    const y = Math.floor(rnd() * S);
    f.setz(x, y, rnd() < 0.5 ? rostPal[2] : patinaPal[3]);
  }
  return f;
}

// 8) Wasser: ausgeprägte Wellenbänder, tiefes Blau bis Türkis, helle Gischt
function wasser(seed) {
  const S = 256;
  const f = new Flaeche(S, S);
  const n1 = kachelRauschen(seed);
  const n2 = kachelRauschen(seed + 67);
  const wellenPal = pal(['#03172f', '#062846', '#0a3d5e', '#0d5777', '#11798f', '#20a3a5', '#47d0c1', '#9cf2df', '#e8fff6']);

  for (let y = 0; y < S; y++) {
    for (let x = 0; x < S; x++) {
      const u = x / S;
      const v = y / S;
      // Hauptwellen: schräge, kräftige Bänder mit ganzzahligen Frequenzen
      const warp =
        1.55 * Math.sin(TAU * (2 * u + v) + 0.6) +
        0.85 * Math.sin(TAU * (3 * u - 2 * v) + 1.2);
      const ph = TAU * (7 * v + 2 * u) + warp;
      const w = Math.sin(ph); // Kamm bei +1
      const ph2 = TAU * (3 * v + 4 * u) - 1.1 * Math.sin(TAU * (2 * u - v));
      const w2 = Math.sin(ph2);
      // gestrecktes Rauschen für Schaumstreifen entlang der Wellen
      const streifen = n1(x, y, S, 2, 10, 3);
      const fein = n2(x, y, S, 14, 3);

      let t = 0.14 + 0.44 * (0.5 + 0.5 * w) + 0.10 * (0.5 + 0.5 * w2) + (streifen - 0.5) * 0.20 + (fein - 0.5) * 0.08;
      // tiefe Täler abdunkeln, Kämme anheben
      if (w < -0.62) t -= 0.07;
      if (w > 0.55) t += 0.08;

      // Gischt auf den Kämmen: gebrochene, klare weiße Streifen
      let c;
      const schaum = (w - 0.56) / 0.44 + (n2(x, y, S, 6, 9, 3) - 0.5) * 1.45 + (streifen - 0.5) * 0.45;
      if (schaum > 0.46) {
        c = wellenPal[8];
        // türkise Schaumkante an den Rändern
        if (schaum < 0.58 || ((x + y) % 5 === 0 && schaum < 0.78)) c = wellenPal[7];
      } else if (schaum > 0.33) {
        c = wellenPal[7];
      } else {
        c = stufe(x, y, Math.max(0, Math.min(1, t)), wellenPal);
      }
      f.setz(x, y, c);
    }
  }

  // vereinzelte helle Gischtspritzer und dunkle Wellenschatten
  const rnd = mulberry(seed + 2);
  for (let k = 0; k < 110; k++) {
    const x = Math.floor(rnd() * S);
    const y = Math.floor(rnd() * S);
    if (rnd() < 0.65) {
      f.setzW(x, y, wellenPal[8]);
      if (rnd() < 0.5) f.setzW(x + 1, y, wellenPal[7]);
    } else {
      f.setzW(x, y, wellenPal[0]);
    }
  }
  return f;
}

// 9) Kaustik: klares helles Netz (Rotkanal trägt das Netz), kachelbar
function kaustik(seed) {
  const S = 256;
  const f = new Flaeche(S, S);
  const n1 = kachelRauschen(seed + 107);
  // von dunklem Blau zu hellem Netz; Rot steigt monoton mit der Helligkeit
  const kaustikPal = pal(['#02131e', '#04222f', '#07333e', '#0b4a53', '#13686c', '#2f8f90', '#b4f2df', '#fff6dc']);

  for (let y = 0; y < S; y++) {
    for (let x = 0; x < S; x++) {
      const u = x / S;
      const v = y / S;
      // periodische Verzerrung (nur ganzzahlige Frequenzen)
      const wx = 0.045 * Math.sin(TAU * (2 * v) + 0.3) + 0.028 * Math.sin(TAU * (3 * v) + 1.1);
      const wy = 0.045 * Math.sin(TAU * (2 * u) + 1.7) + 0.028 * Math.sin(TAU * (3 * u) + 0.4);
      const U = u + wx;
      const V = v + wy;

      // grobes Netz: zwei gekreuzte Wellensysteme
      const a1 = Math.abs(Math.sin(TAU * (3 * U + 0.22 * Math.sin(TAU * 2 * V))));
      const b1 = Math.abs(Math.sin(TAU * (3 * V + 0.22 * Math.sin(TAU * 2 * U))));
      const l1 = Math.pow(1 - a1 * b1, 13);

      // feines Netz, schräg gekreuzt
      const a2 = Math.abs(Math.sin(TAU * (5 * U + 2 * V + 0.16 * Math.sin(TAU * 3 * V))));
      const b2 = Math.abs(Math.sin(TAU * (4 * V - 3 * U + 0.16 * Math.sin(TAU * 2 * U))));
      const l2 = Math.pow(1 - a2 * b2, 22);

      // zweites grobes Netz für mehr Struktur und helle Knoten
      const a3 = Math.abs(Math.sin(TAU * (2 * U - 3 * V) + 0.8 * Math.sin(TAU * V)));
      const b3 = Math.abs(Math.sin(TAU * (2 * V + 3 * U) + 0.8 * Math.sin(TAU * U)));
      const l3 = Math.pow(1 - a3 * b3, 17);

      let val = Math.max(l1 * 0.98, l2 * 0.88, l3 * 0.78);
      val += l1 * (l2 + l3) * 0.35; // Kreuzungsknoten aufhellen
      // minimale Körnung, die das Netz lebendig hält
      val += (n1(x, y, S, 20, 2) - 0.5) * 0.045;
      val = Math.max(0, Math.min(1, val));
      f.setz(x, y, stufe(x, y, val, kaustikPal));
    }
  }
  return f;
}

// ---- Erzeugen -------------------------------------------------------------

const TEXTUREN = {
  'stone.png': stein(101),
  'rock.png': fels(151),
  'temple.png': tempel(171),
  'caustic.png': kaustik(181),
  'sand.png': sand(202),
  'plank.png': plank(303),
  'boat-wall.png': bootWand(404),
  'door.png': tuer(505),
  'water.png': wasser(606),
};

mkdirSync(ZIEL, { recursive: true });
for (const [name, flaeche] of Object.entries(TEXTUREN)) {
  const datei = join(ZIEL, name);
  writeFileSync(datei, png(flaeche.w, flaeche.h, flaeche.px));
  console.log(`  ✓ ${name} (${flaeche.w}×${flaeche.h})`);
}
console.log('Texturen erzeugt in', ZIEL);
