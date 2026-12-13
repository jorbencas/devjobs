# PlayCapture

Extensión de navegador (Chrome/Edge, Manifest V3) que detecta **el vídeo que se está reproduciendo** en cualquier web y lo descarga con un clic en la carpeta de descargas del navegador. Estilo Video DownloadHelper: sin selectores por sitio, sin claves de API, sin dependencias externas.

---

## Instalación

### Requisitos

- Google Chrome 116+ o Microsoft Edge (Chromium) 116+.
- No hace falta Python, Docker ni cuenta de ningún sitio.

### Pasos

1. Localiza la carpeta `hdfull-downloader/` (la que contiene `manifest.json`).
2. Abre `chrome://extensions` (Edge: `edge://extensions`).
3. Activa **Modo de desarrollador**.
4. Pulsa **Cargar descomprimida** y selecciona esa carpeta.
5. Comprueba que aparece la tarjeta **PlayCapture** sin errores.
6. *(Opcional)* Fija el icono en la barra de herramientas para acceso rápido.

> Al modificar el código, recarga ↻ la extensión desde `chrome://extensions`.

---

## Uso

### Flujo básico

1. Abre la web y **reproduce el vídeo** ▶ (espera 1–2 s a que arranque).
2. Haz clic en el icono de **PlayCapture**.
3. En la tarjeta **▶ Reproduciendo**, pulsa **Descargar este vídeo**.
4. Sigue el progreso en el popup; al terminar, el archivo está en tu carpeta de descargas normal.

### Casos especiales

#### Streams HLS/DASH (Vimeo, deportes, cine…)

Reproduce **3–5 segundos** para que se solicite el manifiesto (`.m3u8`/`.mpd`). Si el vídeo se ensambla en memoria (MSE), la tarjeta principal mostrará `stream detectado: …`. El botón **Descargar este vídeo** ensambla entonces todos los segmentos (mejor calidad del master) en un único archivo. El modo usado aparece en el estado: p. ej. `hls (84 segmentos, 1920×1080)`.

#### Vídeo en iframe

Funciona igual: el *content script* corre en **todos los frames**, incluidos iframes de otros dominios.

#### Varias fuentes en la página

Sin reproducir nada (o en pausa), revisa **Streams detectados** y **Archivos en la página** y pulsa **Descargar** en la fila que quieras. El checkbox **mostrar todo** añade segmentos (`.ts`, chunks); por defecto está apagado.

### Interfaz

#### Popup

| Zona | Función |
|---|---|
| Cabecera + ⟳ | Título de la pestaña; **⟳** recarga el estado detectado. |
| **▶ Reproduciendo** | Vídeo actual (resolución, duración, URL). Botón **Descargar este vídeo**. |
| **Streams detectados** | Manifiestos `.m3u8`/`.mpd`; **Descargar** ensambla ese stream. |
| **Archivos en la página** | MP4/WebM/audio ≥ 5 MB; **Descargar** va directo a la URL con cookies del sitio. |
| Barra de estado | Progreso (verde) o error (rojo) de la descarga en curso. |
| Pie | **Abrir carpeta de descargas**. |

#### Badge del icono

| Marca | Significado |
|---|---|
| **▶** | Hay un vídeo reproduciéndose en la pestaña. |
| **Número** | Medios descargables detectados (sin contar segmentos). |
| *(vacío)* | Nada detectado todavía. |

---

## Comportamiento interno

1. **Detección de red** — `chrome.webRequest` clasifica cada petición de la pestaña por extensión (`.m3u8`, `.mpd`, `.mp4`, `.ts`…) o, si no la tiene, por `Content-Type` y `Content-Length` (chunk pequeño = segmento; ≥ 5 MB = archivo). El resultado se guarda en `chrome.storage.session` por pestaña y se limpia al navegar o cerrarla.
2. **Vídeo en reproducción** — `content.js` rastrea los `<video>` (todos los frames) y envía al *service worker* cuál reproduce y su tamaño en píxeles (para elegir el principal si hay varios).
3. **Descarga directa** — `chrome.downloads.download(url)`: el navegador usa sus cookies de ese dominio, igual que en un enlace normal.
4. **Descarga de streams** — el *service worker* MV3 no puede crear `URL.createObjectURL`, así que un documento **offscreen** ensambla el stream en un `Blob` y lo pasa a `chrome.downloads`:
   - **HLS**: mejor variante del master → segmentos (con `#EXT-X-MAP`, `#EXT-X-BYTERANGE`, AES-128 si `#EXT-X-KEY`) → concatenado TS o fMP4.
   - **DASH**: `SegmentList`, `SegmentTemplate` (`$Number$`/`SegmentTimeline`) o archivo único por `BaseURL`.
   - Al terminar se revoca el blob para liberar memoria.

---

## Limitaciones

| Área | Límite |
|---|---|
| **DRM** | Widevine / FairPlay / PlayReady no soportados (imposible para cualquier extensión). |
| **YouTube** | MSE sin manifiesto accesible; el botón principal puede no aparecer (ver `TODO.md`). |
| **Directos en vivo** | HLS sin `#EXT-X-ENDLIST` y DASH `type=dynamic`: solo lo ya disponible, no captura continua. |
| **Cifrado HLS** | Solo AES-128; `SAMPLE-AES` y métodos propietarios → error. |
| **DASH avanzado** | `SegmentTemplate` con `$Time$` / `presentationTimeOffset` pendiente. |
| **Pistas** | Un solo flujo (mayor bitrate de vídeo); no combina audio separado ni subtítulos. |
| **Navegadores** | Solo Chromium (Chrome/Edge). Firefox y Safari no probados. |
| **Alcance** | Detecta y descarga; no reproduce, no quita anuncios. |

---

## Solución de problemas

| Síntoma | Qué probar |
|---|---|
| *No se está reproduciendo ningún vídeo* | Dale a ▶ y espera 2 s; pulsa ⟳. |
| *Descargar este vídeo* desactivado con *stream en memoria* | Reproduce 5–10 s y pulsa ⟳ (el manifiesto suele pedirse al empezar). |
| *HTTP 403/404 al obtener…* | Enlace firmado caducado: vuelve a reproducir y descarga enseguida. |
| *Demasiados segmentos fallidos* | CDN inestable o URLs de corta vida; reintenta. |
| La extensión no aparece en `chrome://extensions` | Elige la carpeta que **contiene** `manifest.json`, no un nivel superior. |
| Los cambios no se aplican | Recarga ↻ la extensión en `chrome://extensions`. |
| Badge siempre vacío | Prueba en una web `https` normal; Plex local o `file://` pueden no exponer tráfico. |

---

## Estructura

```
hdfull-downloader/
├── manifest.json       MV3: permisos y entradas
├── background.js       service worker: detección + descargas
├── content.js          rastreo de <video> (todos los frames)
├── offscreen.html/js   ensamblaje HLS/DASH → blob
├── popup/              interfaz (HTML / CSS / JS)
├── icons/              PNG 16 · 48 · 128
├── README.md           este archivo
├── TODO.md             roadmap
└── LICENSE             MIT
```

---

## Privacidad

Todo el procesamiento es **local**: sin servidores ni analítica. Solo se lee el tráfico de red y el DOM de las pestañas para detectar medios; las descargas las gestiona el propio navegador.

---

## Licencia

MIT — ver `LICENSE`.
