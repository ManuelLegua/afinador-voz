// Analiza una grabación de voz cantada: afinación, entrada en la nota, deriva,
// vibrato, aire (HNR), volumen y brillo. Genera junto al WAV:
//   <nombre>.txt   informe legible
//   <nombre>.json  datos completos
//   <nombre>.png   curva de tono + espectrograma
// Uso: node analizar-voz.js [grabaciones/voz-....wav]   (sin argumento: la grabación más reciente)
'use strict';
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

const NOTES_ES = ['Do', 'Do#', 'Re', 'Re#', 'Mi', 'Fa', 'Fa#', 'Sol', 'Sol#', 'La', 'La#', 'Si'];
const pc = m => ((m % 12) + 12) % 12;
const nameEs = m => NOTES_ES[pc(m)] + (Math.floor(m / 12) - 1);
const toMidi = f => 69 + 12 * Math.log2(f / 440);
const r1 = v => Math.round(v * 10) / 10;
const fmt = (v, d = 1) => v.toFixed(d).replace('.', ',');
const median = a => { if (!a.length) return NaN; const b = a.slice().sort((x, y) => x - y); const k = b.length >> 1; return b.length % 2 ? b[k] : (b[k - 1] + b[k]) / 2; };
const mean = a => a.length ? a.reduce((s, v) => s + v, 0) / a.length : NaN;
const std = a => { const m = mean(a); return Math.sqrt(mean(a.map(v => (v - m) ** 2))); };
const pct = (a, p) => { const b = a.slice().sort((x, y) => x - y); return b[Math.min(b.length - 1, Math.max(0, Math.floor(p * (b.length - 1))))]; };

/* ---------------- WAV ---------------- */
function readWav(file) {
  const b = fs.readFileSync(file);
  if (b.toString('ascii', 0, 4) !== 'RIFF' || b.toString('ascii', 8, 12) !== 'WAVE') throw new Error('No es un archivo WAV: ' + file);
  let off = 12, fmtc = null, data = null;
  while (off + 8 <= b.length) {
    const id = b.toString('ascii', off, off + 4), sz = b.readUInt32LE(off + 4), body = off + 8;
    if (id === 'fmt ') fmtc = { format: b.readUInt16LE(body), ch: b.readUInt16LE(body + 2), sr: b.readUInt32LE(body + 4), bits: b.readUInt16LE(body + 14) };
    else if (id === 'data') data = { off: body, len: Math.min(sz, b.length - body) };
    off = body + sz + (sz & 1);
  }
  if (!fmtc || !data) throw new Error('WAV sin bloque de formato o de datos');
  const { format, ch, sr, bits } = fmtc, bps = bits / 8;
  const n = Math.floor(data.len / (bps * ch)), x = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    let s = 0;
    for (let c = 0; c < ch; c++) {
      const p = data.off + (i * ch + c) * bps;
      if (format === 3 && bits === 32) s += b.readFloatLE(p);
      else if (bits === 16) s += b.readInt16LE(p) / 32768;
      else if (bits === 24) s += b.readIntLE(p, 3) / 8388608;
      else if (bits === 32) s += b.readInt32LE(p) / 2147483648;
      else if (bits === 8) s += (b[p] - 128) / 128;
      else throw new Error('Formato WAV no soportado (' + bits + ' bits)');
    }
    x[i] = s / ch;
  }
  return { x, sr };
}

/* ---------------- FFT (radix 2) ---------------- */
function fft(re, im) {
  const n = re.length;
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) { [re[i], re[j]] = [re[j], re[i]]; [im[i], im[j]] = [im[j], im[i]]; }
  }
  for (let len = 2; len <= n; len <<= 1) {
    const ang = -2 * Math.PI / len, wr = Math.cos(ang), wi = Math.sin(ang);
    for (let i = 0; i < n; i += len) {
      let cr = 1, ci = 0;
      for (let k = 0; k < len / 2; k++) {
        const a = i + k, b = a + len / 2;
        const tr = re[b] * cr - im[b] * ci, ti = re[b] * ci + im[b] * cr;
        re[b] = re[a] - tr; im[b] = im[a] - ti; re[a] += tr; im[a] += ti;
        const ncr = cr * wr - ci * wi; ci = cr * wi + ci * wr; cr = ncr;
      }
    }
  }
}

/* ---------------- Análisis por tramas (10 ms) ---------------- */
function analyzeFrames(x, sr) {
  const W = Math.round(sr * 0.023), minTau = Math.floor(sr / 1100), maxTau = Math.floor(sr / 65);
  const hop = Math.round(sr * 0.01);
  const N = 2048 * Math.max(1, Math.round(sr / 48000) || 1);
  const hann = new Float32Array(N).map((_, i) => 0.5 - 0.5 * Math.cos(2 * Math.PI * i / (N - 1)));
  const binHz = sr / N, FMAX = 5000, nb = Math.min(N / 2, Math.ceil(FMAX / binHz) + 1);
  const d = new Float64Array(maxTau + 1);
  const frames = [];
  for (let start = 0; start + W + maxTau <= x.length; start += hop) {
    let e = 0;
    for (let j = 0; j < W; j++) e += x[start + j] ** 2;
    const db = 10 * Math.log10(e / W + 1e-12);
    // YIN
    for (let tau = 1; tau <= maxTau; tau++) {
      let s = 0;
      for (let j = 0; j < W; j++) { const df = x[start + j] - x[start + j + tau]; s += df * df; }
      d[tau] = s;
    }
    let run = 0;
    for (let tau = 1; tau <= maxTau; tau++) { run += d[tau]; d[tau] = run > 0 ? d[tau] * tau / run : 1; }
    let tau = -1;
    for (let t = Math.max(2, minTau); t <= maxTau; t++) {
      if (d[t] < 0.15) { while (t + 1 <= maxTau && d[t + 1] < d[t]) t++; tau = t; break; }
    }
    if (tau < 0) {
      // Voz con aire: ningún valle claro. Se toma el primer valle casi tan profundo como el
      // mínimo global (el global suele caer en el doble del periodo: error de octava).
      let gmin = Infinity;
      for (let t = Math.max(2, minTau); t <= maxTau; t++) if (d[t] < gmin) gmin = d[t];
      const thr = gmin + 0.1;
      for (let t = Math.max(2, minTau); t <= maxTau; t++) {
        if (d[t] < thr) { // mínimo de todo el valle, no la primera onda del ruido
          tau = t;
          for (let k = t; k <= maxTau && d[k] < thr; k++) if (d[k] < d[tau]) tau = k;
          break;
        }
      }
    }
    let f = null, aper = 1, hnr = null;
    if (tau > 0) {
      let bt = tau;
      if (tau > 1 && tau < maxTau) { const a = d[tau - 1], b = d[tau], c = d[tau + 1], den = 2 * (2 * b - a - c); if (den) bt = tau + (c - a) / den; }
      f = sr / bt; aper = d[tau];
      // HNR por autocorrelación normalizada en el periodo
      const T = Math.round(bt);
      let xy = 0, xx = 0, yy = 0;
      for (let j = 0; j < W; j++) { const a = x[start + j], b = x[start + j + T]; xy += a * b; xx += a * a; yy += b * b; }
      const r = Math.min(0.9999, Math.max(0.001, xy / Math.sqrt(xx * yy + 1e-20)));
      hnr = 10 * Math.log10(r / (1 - r));
    }
    // Espectro
    const c0 = start + (W >> 1) - (N >> 1);
    const re = new Float64Array(N), im = new Float64Array(N);
    for (let i = 0; i < N; i++) { const k = c0 + i; re[i] = (k >= 0 && k < x.length ? x[k] : 0) * hann[i]; }
    fft(re, im);
    const spec = new Float32Array(nb);
    let eLow = 0, eHigh = 0;
    for (let k = 0; k < nb; k++) {
      const p = re[k] * re[k] + im[k] * im[k];
      spec[k] = 10 * Math.log10(p + 1e-12);
      const hz = k * binHz;
      if (hz >= 50 && hz < 1500) eLow += p; else if (hz >= 2000 && hz < 4000) eHigh += p;
    }
    frames.push({ t: (start + W / 2) / sr, db, f, aper, hnr, spec, bright: 10 * Math.log10((eHigh + 1e-12) / (eLow + 1e-12)) });
  }
  return { frames, binHz, nb };
}

/* ---------------- Notas ---------------- */
function segmentNotes(frames) {
  const dbs = frames.map(f => f.db);
  const floor = pct(dbs, 0.1), peak = pct(dbs, 0.99);
  for (const fr of frames) {
    // Umbral de nivel: 10 dB sobre el ruido de fondo, pero nunca más de 25 dB por debajo del pico.
    // Si cantas casi todo el tiempo, el «10 % más bajo» ya es tu voz y no el ruido.
    fr.voiced = fr.f != null && fr.aper < 0.45 && fr.f >= 65 && fr.f <= 1100 && fr.db > Math.min(floor + 10, peak - 25) && fr.db > peak - 40;
    fr.m = fr.voiced ? toMidi(fr.f) : null;
  }
  // Mediana de 5 tramas sonoras para quitar saltos de octava sueltos
  for (let i = 0; i < frames.length; i++) {
    if (!frames[i].voiced) { frames[i].pm = null; continue; }
    const w = [];
    for (let k = i - 2; k <= i + 2; k++) if (frames[k] && frames[k].voiced) w.push(frames[k].m);
    frames[i].pm = median(w);
  }
  // Etiqueta con histéresis: se mantiene la nota mientras no te alejes más de 0,75 semitonos.
  // Una nota nueva se decide mirando 0,2 s hacia delante, para que una entrada desde abajo
  // («scoop») cuente como parte de la nota y no como otra nota.
  const ahead = i => {
    const w = [];
    for (let k = i; k < Math.min(frames.length, i + 20) && frames[k].pm != null; k++) w.push(frames[k].pm);
    return Math.round(median(w));
  };
  let prev = null, gap = 0;
  for (let i = 0; i < frames.length; i++) {
    const fr = frames[i];
    if (fr.pm == null) { fr.label = null; gap++; if (gap > 3) prev = null; continue; }
    gap = 0;
    fr.label = (prev != null && Math.abs(fr.pm - prev) <= 0.75) ? prev : ahead(i);
    prev = fr.label;
    fr.cents = (fr.pm - fr.label) * 100;
  }
  // Tramos de la misma nota (huecos de hasta 3 tramas permitidos)
  const segs = [];
  let cur = null, lastIdx = -10;
  frames.forEach((fr, i) => {
    if (fr.label == null) return;
    if (cur && cur.label === fr.label && i - lastIdx <= 4) cur.idx.push(i);
    else { cur = { label: fr.label, idx: [i] }; segs.push(cur); }
    lastIdx = i;
  });
  return { segs: segs.filter(s => frames[s.idx[s.idx.length - 1]].t - frames[s.idx[0]].t >= 0.25), floor, peak };
}

function analyzeSegment(frames, seg) {
  const F = seg.idx.map(i => frames[i]);
  const c = F.map(f => f.cents), t0 = F[0].t, t1 = F[F.length - 1].t;
  const med = median(c);
  // Tiempo hasta asentarse: primera trama a partir de la cual 10 seguidas están a ±30 cents de la mediana
  let settle = 0;
  for (let i = 0; i < c.length; i++) {
    let ok = true;
    for (let k = i; k < Math.min(c.length, i + 10); k++) if (Math.abs(c[k] - med) > 30) { ok = false; break; }
    if (ok) { settle = F[i].t - t0; break; }
  }
  const settledIdx = F.findIndex(f => f.t - t0 >= settle);
  const sc = c.slice(Math.max(0, settledIdx));
  const onset = median(c.slice(0, Math.min(8, c.length))) - med;
  const third = Math.max(1, Math.floor(sc.length / 3));
  const drift = median(sc.slice(-third)) - median(sc.slice(0, third));
  // Vibrato: quitar la tendencia (media móvil de 350 ms) y buscar periodicidad entre 4 y 8,3 Hz
  let vib = null, wobble = null;
  if (sc.length >= 80) {
    const half = 17, det = [];
    for (let i = 0; i < sc.length; i++) {
      let s = 0, n = 0;
      for (let k = Math.max(0, i - half); k <= Math.min(sc.length - 1, i + half); k++) { s += sc[k]; n++; }
      det.push(sc[i] - s / n);
    }
    const m0 = mean(det), z = det.map(v => v - m0), e0 = z.reduce((s, v) => s + v * v, 0) || 1e-9;
    let best = 0, bestLag = 0;
    const ac = [];
    for (let lag = 10; lag <= 27; lag++) {
      let s = 0;
      for (let i = 0; i + lag < z.length; i++) s += z[i] * z[i + lag];
      ac[lag] = s / e0 * z.length / (z.length - lag);
      if (lag >= 12 && lag <= 25 && ac[lag] > best) { best = ac[lag]; bestLag = lag; }
    }
    wobble = std(det);
    if (best > 0.4 && wobble > 6) {
      let L = bestLag;
      const a = ac[bestLag - 1], b = ac[bestLag], cc = ac[bestLag + 1];
      const den = a - 2 * b + cc;
      if (den) L = bestLag + 0.5 * (a - cc) / den;
      vib = { rate: 100 / L, extent: Math.SQRT2 * wobble };
    }
  }
  const dbArr = F.map(f => f.db), q = Math.max(1, Math.floor(dbArr.length / 4));
  const hnrs = F.map(f => f.hnr).filter(v => v != null);
  return {
    nota: nameEs(seg.label), midi: seg.label, inicio: r1(t0 * 10) / 10, fin: r1(t1 * 10) / 10, duracion: r1((t1 - t0) * 10) / 10,
    centsMediana: Math.round(med), dentroTolerancia: Math.round(c.filter(v => Math.abs(v) <= 25).length / c.length * 100),
    asentamiento: Math.round(settle * 100) / 100, entradaCents: Math.round(onset), deriva: Math.round(drift),
    vibrato: vib ? { hz: r1(vib.rate), cents: Math.round(vib.extent) } : null,
    oscilacion: wobble == null ? null : Math.round(wobble),
    hnr: r1(median(hnrs)), volumenDb: r1(mean(dbArr)), caidaVolumenDb: r1(mean(dbArr.slice(-q)) - mean(dbArr.slice(0, q))),
    brillo: r1(median(F.map(f => f.bright))),
  };
}

function interpret(s) {
  const out = [];
  const a = Math.abs(s.centsMediana);
  if (a <= 10) out.push('afinación en el centro de la nota');
  else if (a <= 25) out.push(`afinada (${s.centsMediana > 0 ? '+' : ''}${s.centsMediana} cents)`);
  else out.push(`${a} cents ${s.centsMediana > 0 ? 'alta (sostenida de más)' : 'baja (calada)'}`);
  if (s.asentamiento > 0.1 || Math.abs(s.entradaCents) > 35)
    out.push(`entras ${Math.abs(s.entradaCents)} cents ${s.entradaCents < 0 ? 'por debajo' : 'por encima'} y tardas ${fmt(s.asentamiento, 2)} s en asentarte`);
  if (Math.abs(s.deriva) >= 20) out.push(`se va ${s.deriva < 0 ? 'bajando' : 'subiendo'} ${Math.abs(s.deriva)} cents durante la nota`);
  if (s.vibrato) {
    let v = `vibrato de ±${s.vibrato.cents} cents a ${fmt(s.vibrato.hz)} Hz`;
    if (s.vibrato.hz > 7.5) v += ' (rápido, puede sonar nervioso)';
    else if (s.vibrato.hz < 4.5) v += ' (lento, puede sonar a ondulación)';
    if (s.vibrato.cents > 100) v += ' (muy ancho)';
    out.push(v);
  } else if (s.oscilacion != null && s.oscilacion > 12) out.push(`tono inestable sin vibrato regular (oscila ±${s.oscilacion} cents)`);
  else if (s.oscilacion != null) out.push('tono estable, sin vibrato');
  if (s.hnr < 12) out.push(`voz con bastante aire (HNR ${fmt(s.hnr)} dB)`);
  else if (s.hnr < 18) out.push(`algo de aire en la voz (HNR ${fmt(s.hnr)} dB)`);
  else out.push(`sonido limpio (HNR ${fmt(s.hnr)} dB)`);
  if (s.caidaVolumenDb <= -6) out.push(`el volumen cae ${fmt(-s.caidaVolumenDb)} dB al final (posible falta de aire o apoyo)`);
  else if (s.caidaVolumenDb >= 6) out.push(`el volumen sube ${fmt(s.caidaVolumenDb)} dB durante la nota`);
  return out;
}

/* ---------------- Perfil de voz (para canciones) ---------------- */
// Tesitura, distribución por notas y cómo responde la voz en su zona grave, media y aguda.
// La afinación se mide respecto a tu propia referencia: si cantas sin acompañamiento
// todo un poco por debajo del La 440, eso no cuenta como desafinar.
function voiceProfile(frames, notas) {
  const V = frames.filter(f => f.pm != null);
  if (V.length < 1000) return null; // menos de 10 s de voz
  // Referencia: media circular de las notas sostenidas (≥0,4 s), ponderada por duración.
  // Los deslizamientos entre notas no cuentan: sesgaban la referencia.
  const held = notas.filter(n => n.duracion >= 0.4);
  let off = 0;
  if (held.length >= 3) {
    const w = held.map(n => n.duracion), a = held.map(n => n.centsMediana / 100 * 2 * Math.PI);
    const sx = a.reduce((s, v, i) => s + Math.cos(v) * w[i], 0), sy = a.reduce((s, v, i) => s + Math.sin(v) * w[i], 0);
    off = Math.atan2(sy, sx) / (2 * Math.PI); // semitonos
  }
  const dev = f => { const c = f.pm - off; return Math.abs(c - Math.round(c)) * 100; };
  const ms = V.map(f => f.pm).sort((a, b) => a - b);
  const p = q => ms[Math.floor(q * (ms.length - 1))];
  const hist = {};
  V.forEach(f => { const n = Math.round(f.pm - off); hist[n] = (hist[n] || 0) + 1; });
  const distribucion = Object.keys(hist).map(Number).sort((a, b) => b - a)
    .map(n => ({ nota: nameEs(n), pct: Math.round(hist[n] / V.length * 100) })).filter(d => d.pct >= 1);
  const dbAll = mean(V.map(f => f.db));
  const t1 = p(1 / 3), t2 = p(2 / 3);
  const zonas = [['grave', f => f.pm < t1], ['media', f => f.pm >= t1 && f.pm < t2], ['aguda', f => f.pm >= t2]].map(([zona, fn]) => {
    const Z = V.filter(fn), zm = Z.map(f => f.pm).sort((a, b) => a - b);
    const zq = q => zm[Math.floor(q * (zm.length - 1))]; // percentiles: un dato suelto no mueve los bordes
    return {
      zona, desde: nameEs(Math.round(zq(0.02) - off)), hasta: nameEs(Math.round(zq(0.98) - off)),
      desviacion: Math.round(mean(Z.map(dev))), hnr: r1(median(Z.map(f => f.hnr).filter(v => v != null))),
      volumenRel: r1(mean(Z.map(f => f.db)) - dbAll), brillo: r1(median(Z.map(f => f.bright))),
    };
  });
  return {
    tesitura: { desde: nameEs(Math.round(p(0.1) - off)), hasta: nameEs(Math.round(p(0.9) - off)), centro: nameEs(Math.round(p(0.5) - off)), centroMidi: Math.round(p(0.5) - off) },
    extremos: { grave: nameEs(Math.round(p(0.01) - off)), agudo: nameEs(Math.round(p(0.99) - off)) },
    referenciaCents: Math.round(off * 100), distribucion, zonas,
  };
}

function profileReport(P) {
  const L = ['', 'Perfil de tu voz'];
  L.push(`Tesitura (donde pasas el 80 % del tiempo): ${P.tesitura.desde} – ${P.tesitura.hasta} · centro ${P.tesitura.centro}`);
  L.push(`Extremos usados: ${P.extremos.grave} – ${P.extremos.agudo}`);
  if (Math.abs(P.referenciaCents) >= 15) L.push(`Referencia: cantas ${Math.abs(P.referenciaCents)} cents ${P.referenciaCents < 0 ? 'por debajo' : 'por encima'} del La 440 de forma constante (sin acompañamiento no importa; con pista, sí).`);
  L.push('Distribución por notas:');
  P.distribucion.forEach(d => L.push(`  ${d.nota.padEnd(5)} ${'█'.repeat(Math.max(1, Math.round(d.pct / 2)))} ${d.pct} %`));
  L.push('Por zonas (desviación respecto a tu referencia · aire · volumen relativo · brillo):');
  P.zonas.forEach(z => L.push(`  ${z.zona.padEnd(6)} ${z.desde}–${z.hasta}: ${z.desviacion} cents · HNR ${fmt(z.hnr)} dB · volumen ${z.volumenRel >= 0 ? '+' : ''}${fmt(z.volumenRel)} dB · brillo ${fmt(z.brillo)} dB`));
  return L;
}

/* ---------------- PNG ---------------- */
const CRC = new Int32Array(256).map((_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1; return c; });
function crc32(buf) { let c = -1; for (const b of buf) c = CRC[(c ^ b) & 255] ^ (c >>> 8); return (c ^ -1) >>> 0; }
function chunk(type, data) {
  const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
  const td = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(td));
  return Buffer.concat([len, td, crc]);
}
function writePng(file, w, h, rgb) {
  const raw = Buffer.alloc((w * 3 + 1) * h);
  for (let y = 0; y < h; y++) { raw[y * (w * 3 + 1)] = 0; rgb.copy(raw, y * (w * 3 + 1) + 1, y * w * 3, (y + 1) * w * 3); }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 2;
  fs.writeFileSync(file, Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]));
}
const GLYPHS = {
  D: ['11110', '10001', '10001', '10001', '10001', '10001', '11110'], o: ['00000', '00000', '01110', '10001', '10001', '10001', '01110'],
  R: ['11110', '10001', '10001', '11110', '10100', '10010', '10001'], e: ['00000', '00000', '01110', '10001', '11111', '10000', '01110'],
  M: ['10001', '11011', '10101', '10101', '10001', '10001', '10001'], i: ['00100', '00000', '01100', '00100', '00100', '00100', '01110'],
  F: ['11111', '10000', '10000', '11110', '10000', '10000', '10000'], a: ['00000', '00000', '01110', '00001', '01111', '10001', '01111'],
  S: ['01111', '10000', '10000', '01110', '00001', '00001', '11110'], l: ['01100', '00100', '00100', '00100', '00100', '00100', '01110'],
  L: ['10000', '10000', '10000', '10000', '10000', '10000', '11111'], s: ['00000', '00000', '01111', '10000', '01110', '00001', '11110'],
  k: ['10000', '10000', '10010', '10100', '11000', '10100', '10010'], '#': ['01010', '01010', '11111', '01010', '11111', '01010', '01010'],
  0: ['01110', '10001', '10011', '10101', '11001', '10001', '01110'], 1: ['00100', '01100', '00100', '00100', '00100', '00100', '01110'],
  2: ['01110', '10001', '00001', '00010', '00100', '01000', '11111'], 3: ['11110', '00001', '00001', '01110', '00001', '00001', '11110'],
  4: ['00010', '00110', '01010', '10010', '11111', '00010', '00010'], 5: ['11111', '10000', '11110', '00001', '00001', '10001', '01110'],
  6: ['00110', '01000', '10000', '11110', '10001', '10001', '01110'], 7: ['11111', '00001', '00010', '00100', '01000', '01000', '01000'],
  8: ['01110', '10001', '10001', '01110', '10001', '10001', '01110'], 9: ['01110', '10001', '10001', '01111', '00001', '00010', '01100'],
};
const MAGMA = [[0, 0, 4], [40, 11, 84], [101, 21, 110], [159, 42, 99], [212, 72, 66], [245, 125, 21], [250, 193, 39], [252, 253, 191]];

function drawImage(file, frames, segs, nb, binHz) {
  const step = Math.max(1, Math.ceil(frames.length / 1400)), cols = Math.ceil(frames.length / step);
  const LM = 46, RM = 10, TOP = 12, P1 = 280, GAP = 16, P2 = 320, BOT = 22;
  const W = LM + cols + RM, H = TOP + P1 + GAP + P2 + BOT;
  const img = Buffer.alloc(W * H * 3);
  const px = (x, y, c) => { if (x < 0 || y < 0 || x >= W || y >= H) return; const o = (y * W + x) * 3; img[o] = c[0]; img[o + 1] = c[1]; img[o + 2] = c[2]; };
  const text = (s, x, y, c) => { for (const ch of String(s)) { const g = GLYPHS[ch]; if (g) g.forEach((row, ry) => [...row].forEach((b, rx) => { if (b === '1') px(x + rx, y + ry, c); })); x += 6; } };
  const BG = [17, 22, 28], PANEL = [24, 30, 38], TXT = [200, 208, 218], GOOD = [61, 214, 160], BAD = [255, 92, 147];
  for (let i = 0; i < W * H; i++) { img[i * 3] = BG[0]; img[i * 3 + 1] = BG[1]; img[i * 3 + 2] = BG[2]; }
  for (let y = TOP; y < TOP + P1; y++) for (let x = LM; x < LM + cols; x++) px(x, y, PANEL);

  // Panel 1: curva de tono
  const ms = frames.filter(f => f.pm != null).map(f => f.pm);
  let lo = ms.length ? Math.floor(pct(ms, 0.01)) - 2 : 55, hi = ms.length ? Math.ceil(pct(ms, 0.99)) + 2 : 67;
  if (hi - lo < 12) { const c = (hi + lo) / 2; lo = Math.floor(c - 6); hi = lo + 12; }
  const yOf = m => Math.round(TOP + P1 - (m - lo) / (hi - lo) * P1);
  const perSemi = P1 / (hi - lo);
  for (let n = lo; n <= hi; n++) {
    const y = yOf(n), natural = ![1, 3, 6, 8, 10].includes(pc(n));
    const col = natural ? [58, 68, 80] : [36, 43, 52];
    for (let x = LM; x < LM + cols; x++) px(x, y, col);
    if (natural && (perSemi >= 9 || pc(n) === 0)) text(nameEs(n), 4, y - 3, TXT);
  }
  const secStep = frames.length * 0.01 > 40 ? 5 : 1;
  const xOfT = t => LM + Math.round(t / 0.01 / step);
  for (let s = secStep; s < frames[frames.length - 1].t; s += secStep) {
    const x = xOfT(s);
    for (let y = TOP; y < TOP + P1; y += 3) px(x, y, [48, 57, 68]);
    text(s + 's', x - 6, TOP + P1 + GAP + P2 + 8, TXT);
  }
  for (let c = 0; c < cols; c++) {
    const fr = frames[c * step];
    if (!fr || fr.pm == null) continue;
    const y = yOf(fr.pm), col = Math.abs(fr.cents) <= 25 ? GOOD : BAD;
    for (let dy = -1; dy <= 1; dy++) for (let dx = 0; dx <= 1; dx++) px(LM + c + dx, y + dy, col);
  }
  segs.forEach((s, k) => text(String(k + 1), xOfT(s.inicio), TOP + 3, [255, 255, 255]));

  // Panel 2: espectrograma 0–5 kHz
  const y2 = TOP + P1 + GAP;
  let maxDb = -Infinity;
  for (const fr of frames) for (let k = 2; k < nb; k++) if (fr.spec[k] > maxDb) maxDb = fr.spec[k];
  const range = 75;
  for (let c = 0; c < cols; c++) {
    const fr = frames[c * step];
    for (let y = 0; y < P2; y++) {
      const hz = (1 - y / P2) * 5000, k = Math.min(nb - 1, Math.round(hz / binHz));
      const v = Math.max(0, Math.min(1, (fr.spec[k] - (maxDb - range)) / range)) * (MAGMA.length - 1);
      const i0 = Math.floor(v), i1 = Math.min(MAGMA.length - 1, i0 + 1), t = v - i0;
      px(LM + c, y2 + y, MAGMA[i0].map((a, j) => Math.round(a + (MAGMA[i1][j] - a) * t)));
    }
  }
  for (let khz = 1; khz <= 5; khz++) { const y = Math.round(y2 + P2 - khz * 1000 / 5000 * P2); text(khz + 'k', 4, Math.max(y2, y - 3), TXT); for (let x = LM - 4; x < LM; x++) px(x, y, TXT); }
  writePng(file, W, H, img);
}

/* ---------------- Principal ---------------- */
function latestRecording() {
  const dir = path.join(__dirname, 'grabaciones');
  if (!fs.existsSync(dir)) return null;
  const wavs = fs.readdirSync(dir).filter(f => f.toLowerCase().endsWith('.wav'))
    .map(f => ({ f: path.join(dir, f), t: fs.statSync(path.join(dir, f)).mtimeMs })).sort((a, b) => b.t - a.t);
  return wavs.length ? wavs[0].f : null;
}

function main() {
  const file = process.argv[2] || latestRecording();
  if (!file) { console.error('No hay grabaciones. Graba una desde el afinador o indica un archivo .wav.'); process.exit(1); }
  const wav = readWav(file);
  const srIn = wav.sr;
  let x = wav.x, sr = wav.sr;
  if (sr >= 32000) {
    // Canciones largas a 44,1/48 kHz: se reduce a ~16 kHz (promediando) para analizar rápido.
    // La voz cantada tiene su tono por debajo de 1 kHz, así que la afinación no cambia.
    const k = Math.round(sr / 16000), y = new Float32Array(Math.floor(x.length / k));
    for (let i = 0; i < y.length; i++) { let s = 0; for (let j = 0; j < k; j++) s += x[i * k + j]; y[i] = s / k; }
    x = y; sr = sr / k;
  }
  let meta = null;
  try { meta = JSON.parse(fs.readFileSync(file.replace(/\.wav$/i, '.meta.json'), 'utf8')); } catch (e) { /* sin título */ }
  let peakAbs = 0, clipped = 0;
  for (const v of x) { const a = Math.abs(v); if (a > peakAbs) peakAbs = a; if (a >= 0.99) clipped++; }
  const { frames, binHz, nb } = analyzeFrames(x, sr);
  const { segs } = segmentNotes(frames);
  const notas = segs.map(s => analyzeSegment(frames, s));
  const voiced = frames.filter(f => f.label != null);
  const resumen = {
    archivo: path.basename(file), duracion: r1(x.length / sr), sampleRate: srIn,
    tiempoCantando: r1(voiced.length * 0.01), picoDbFS: r1(20 * Math.log10(peakAbs + 1e-12)),
    saturacionPct: Math.round(clipped / x.length * 10000) / 100,
    dentroTolerancia: voiced.length ? Math.round(voiced.filter(f => Math.abs(f.cents) <= 25).length / voiced.length * 100) : null,
    desviacionMedia: voiced.length ? Math.round(mean(voiced.map(f => Math.abs(f.cents)))) : null,
    rango: notas.length ? { grave: nameEs(Math.min(...notas.map(n => n.midi))), agudo: nameEs(Math.max(...notas.map(n => n.midi))), semitonos: Math.max(...notas.map(n => n.midi)) - Math.min(...notas.map(n => n.midi)) } : null,
    hnrMediana: voiced.length ? r1(median(voiced.map(f => f.hnr).filter(v => v != null))) : null,
    brilloMediana: voiced.length ? r1(median(voiced.map(f => f.bright))) : null,
  };

  const L = [];
  L.push(`Análisis de ${resumen.archivo}` + (meta && meta.titulo ? ` · «${meta.titulo}»` : ''));
  L.push(`Duración ${fmt(resumen.duracion)} s · cantando ${fmt(resumen.tiempoCantando)} s · ${srIn} Hz`);
  if (resumen.saturacionPct > 0.05) L.push(`AVISO: el audio satura (${fmt(resumen.saturacionPct, 2)} % de muestras al máximo). Aléjate un poco del micrófono.`);
  else if (resumen.picoDbFS < -30) L.push(`AVISO: el nivel es muy bajo (pico ${fmt(resumen.picoDbFS)} dBFS). Acércate al micrófono o sube su volumen.`);
  if (srIn <= 16000) L.push('Nota: audio de banda estrecha (' + Math.round(sr / 1000) + ' kHz, típico de un micrófono Bluetooth en modo manos libres). Afinación y vibrato son fiables; aire (HNR) y brillo son aproximados.');
  if (!notas.length) L.push('No encontré notas sostenidas (de al menos 0,25 s). Canta notas largas en vocal abierta, «aaaa».');
  else {
    L.push(`Afinación global: ${resumen.dentroTolerancia} % del tiempo dentro de ±25 cents · desviación media ${resumen.desviacionMedia} cents`);
    L.push(`Rango en esta grabación: ${resumen.rango.grave} – ${resumen.rango.agudo} (${resumen.rango.semitonos} semitonos)`);
    L.push(`Aire (HNR mediano): ${fmt(resumen.hnrMediana)} dB · brillo (2–4 kHz frente a graves): ${fmt(resumen.brilloMediana)} dB`);
    L.push('');
    notas.forEach((n, k) => {
      L.push(`${k + 1}. ${n.nota} (${fmt(n.inicio)}–${fmt(n.fin)} s, ${fmt(n.duracion)} s)`);
      interpret(n).forEach(t => L.push('   - ' + t));
    });
  }
  const perfil = voiceProfile(frames, notas);
  if (perfil) L.push(...profileReport(perfil));
  L.push('');
  L.push('Guía: ±25 cents casi no se nota; HNR >18 dB es sonido limpio y <12 dB mucho aire (depende también del micro y la sala).');
  const report = L.join('\n');

  const base = file.replace(/\.wav$/i, '');
  fs.writeFileSync(base + '.txt', report + '\n', 'utf8');
  fs.writeFileSync(base + '.json', JSON.stringify({ resumen, perfil, notas }, null, 2), 'utf8');
  drawImage(base + '.png', frames, notas, nb, binHz);
  console.log(report);
  console.log('\nImagen: ' + base + '.png');
}

main();
