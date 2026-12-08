// Servidor local del afinador de voz.
// Sirve la página en http://127.0.0.1:8765/ (solo accesible desde este equipo)
// y guarda las grabaciones que envía la página en la carpeta "grabaciones".
// Uso: node servidor-afinador.js
'use strict';
const http = require('http');
const fs = require('fs');
const path = require('path');

const DIR = __dirname;
const PAGE = path.join(DIR, 'afinador-voz.html');
const REC_DIR = path.join(DIR, 'grabaciones');
const PORT = 8765;
const ALLOWED_ORIGINS = new Set(['http://127.0.0.1:' + PORT, 'http://localhost:' + PORT]);
const MAX_BYTES = 60 * 1024 * 1024; // ~10 min de audio mono a 48 kHz

function stamp() {
  const d = new Date(), p = n => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

http.createServer((req, res) => {
  const parsed = new URL(req.url, 'http://127.0.0.1');
  const url = parsed.pathname;
  // Prefijo del archivo: "voz" (grabación manual) o "clase1" (clase guiada); solo letras, números y guiones.
  const tipo = (parsed.searchParams.get('tipo') || 'voz').toLowerCase().replace(/[^a-z0-9-]/g, '').slice(0, 20) || 'voz';

  if (req.method === 'GET' && (url === '/' || url === '/afinador-voz.html')) {
    fs.readFile(PAGE, (err, data) => {
      if (err) { res.writeHead(500); res.end('No pude leer afinador-voz.html'); return; }
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(data);
    });
    return;
  }

  if (req.method === 'POST' && url === '/grabacion') {
    // Solo acepta envíos de la propia página del afinador.
    if (!ALLOWED_ORIGINS.has(req.headers.origin || '')) { res.writeHead(403); res.end(); return; }
    const chunks = [];
    let size = 0, aborted = false;
    req.on('data', c => {
      if (aborted) return;
      size += c.length;
      if (size > MAX_BYTES) { aborted = true; res.writeHead(413); res.end('Grabación demasiado larga'); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => {
      if (aborted) return;
      const body = Buffer.concat(chunks);
      if (body.length < 44 || body.toString('ascii', 0, 4) !== 'RIFF' || body.toString('ascii', 8, 12) !== 'WAVE') {
        res.writeHead(400); res.end('No es un archivo WAV'); return;
      }
      fs.mkdirSync(REC_DIR, { recursive: true });
      const name = tipo + '-' + stamp() + '.wav';
      fs.writeFile(path.join(REC_DIR, name), body, err => {
        if (err) { res.writeHead(500); res.end('No pude guardar la grabación'); return; }
        const titulo = (parsed.searchParams.get('titulo') || '').slice(0, 200);
        if (titulo) {
          fs.writeFile(path.join(REC_DIR, name.replace(/\.wav$/, '.meta.json')),
            JSON.stringify({ titulo, guardado: new Date().toISOString() }, null, 2), () => {});
        }
        console.log('Grabación guardada:', name);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ nombre: name, ruta: 'grabaciones/' + name }));
      });
    });
    return;
  }

  res.writeHead(404); res.end();
}).listen(PORT, '127.0.0.1', () => console.log('Afinador en http://127.0.0.1:' + PORT + '/'));
