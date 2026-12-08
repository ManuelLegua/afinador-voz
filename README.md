# Afinador de voz

Herramientas para aprender a cantar con un profesor que no puede oír: un afinador en el
navegador que escucha el micrófono, da clases guiadas con voz y graba canciones con karaoke,
y un analizador que convierte cada grabación en números y una imagen.

## Qué incluye

| Archivo | Qué hace |
|---|---|
| `afinador-voz.html` | Afinador en tiempo real (nota, cents, línea de la voz), clases guiadas con voz (lecciones 1–3), grabación libre y canción completa con karaoke de YouTube. |
| `servidor-afinador.js` | Servidor local en `http://127.0.0.1:8765/` (solo accesible desde este equipo). Sirve la página y guarda las grabaciones en `grabaciones/`. |
| `analizar-voz.js` | Analiza un WAV: afinación por nota, entrada, deriva, vibrato, aire (HNR), volumen al final de frase, tesitura y perfil por zonas. Genera `.txt`, `.json` y `.png` (curva de tono + espectrograma). |

No necesita dependencias: solo [Node.js](https://nodejs.org/) y un navegador basado en Chromium (Chrome, Edge, Brave).

## Uso

```bash
node servidor-afinador.js
```

Abre `http://127.0.0.1:8765/` en el navegador, elige el micrófono y pulsa «Activar micrófono».

Para analizar una grabación:

```bash
node analizar-voz.js                         # la más reciente de grabaciones/
node analizar-voz.js grabaciones/archivo.wav # una concreta
```

## Notas

- El audio se procesa en tu equipo; nada se envía a internet salvo los videos de YouTube que cargues.
- Un micrófono Bluetooth en modo manos libres graba a 16 kHz: la afinación se mide bien, pero el aire y el brillo son aproximados. Un micrófono con cable o USB da mejores resultados.
- Algunos karaokes de YouTube no se dejan insertar en otras páginas; para esos está el botón «Abrir en YouTube y grabar».
- La carpeta `grabaciones/` no se sube al repositorio (`.gitignore`): contiene tu voz y ocupa mucho.
