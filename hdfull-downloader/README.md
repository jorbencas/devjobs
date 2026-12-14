# PlayCapture

Extensión de navegador (Chrome/Edge, Manifest V3) que detecta **el vídeo que se está reproduciendo** en cualquier web y lo descarga con un clic en la carpeta de descargas del navegador. Estilo Video DownloadHelper: sin selectores por sitio, sin claves de API, sin dependencias externas.

---

## Instalación

### Requisitos

- **Chrome/Edge** 116+ o **Firefox** 115+ (MV3).
- No hace falta Python, Docker ni cuenta de ningún sitio.

### Chrome / Edge (modo desarrollador)

1. Localiza la carpeta `hdfull-downloader/` (la que contiene `manifest.json`).
2. Abre `chrome://extensions` (Edge: `edge://extensions`).
3. Activa **Modo de desarrollador**.
4. Pulsa **Cargar descomprimida** y selecciona esa carpeta.
5. Comprueba que aparece la tarjeta **PlayCapture** sin errores.
6. *(Opcional)* Fija el icono en la barra de herramientas para acceso rápido.

> Al modificar el código, recarga ↻ la extensión desde `chrome://extensions`.

### Firefox (complemento temporal)

Firefox exige otro `manifest.json` (sin permiso `offscreen`, con `scripts` en background e ID de Gecko). No edites el de Chrome: usa una **copia**.

```bash
# desde la raíz del repo (WSL o terminal)
rm -rf /tmp/playcapture-ff
mkdir -p /tmp/playcapture-ff
cp -r hdfull-downloader/. /tmp/playcapture-ff/
cp /tmp/playcapture-ff/manifest.firefox.json /tmp/playcapture-ff/manifest.json
```

1. Abre `about:debugging#/runtime/this-firefox`.
2. Pulsa **Cargar complemento temporal…**.
3. Selecciona `/tmp/playcapture-ff/manifest.json`.
4. Fija el icono en la barra si quieres.

> El complemento temporal se elimina al cerrar Firefox. Para desarrollo diario, repite el `cp` y recarga desde `about:debugging`.

**En Firefox**, el ensamblaje de streams HLS/DASH/MSE se hace en el *event page* (o en una pestaña oculta de respaldo), ya que no existe `chrome.offscreen`.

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

#### YouTube y otros MSE sin manifiesto

Reproduce **unos segundos** para que se emitan los fragmentos `videoplayback` (o equivalentes). La extensión los agrupa (init + segmentos) y ofrece la fila **mse** en **Streams detectados**; al descargar, se concatenan en un `.mp4`.

#### Vídeo en iframe

Funciona igual: el *content script* corre en **todos los frames**, incluidos iframes de otros dominios.

#### Varias fuentes en la página

Sin reproducir nada (o en pausa), revisa **Streams detectados**, **Subtítulos** y **Archivos en la página**. El checkbox **mostrar todo** añade segmentos (`.ts`, chunks); por defecto está apagado.

### Opciones

Clic derecho en el icono → **Opciones** (o desde el pie del popup → **Opciones**):

| Opción | Efecto |
|---|---|
| **Prefijo de nombre** | Se antepondrá a cada archivo descargado. |
| **Subcarpeta en Descargas** | Subdirectorio relativo (p. ej. `PlayCapture`). Vacío = raíz. |
| **Descargar al pausar** | Al pausar el vídeo en reproducción, inicia la descarga una sola vez (cooldown 8 s). |

Los ajustes se guardan en `chrome.storage.sync` (se sincronizan con tu perfil de Chrome).

### Interfaz

#### Popup

| Zona | Función |
|---|---|
| Cabecera + ⟳ | Título de la pestaña; **⟳** recarga el estado detectado. |
| **▶ Reproduciendo** | Vídeo actual (resolución, duración, URL). Botón **Descargar este vídeo**. |
| **Streams detectados** | Manifiestos `.m3u8`/`.mpd` y grupos **mse**; **Descargar** ensambla. |
| **Subtítulos** | `.vtt`/`.srt` detectados; descarga directa. |
| **Archivos en la página** | MP4/WebM/audio ≥ 5 MB; **Descargar** va directo a la URL con cookies del sitio. |
| Barra de estado | Progreso (verde) o error (rojo) de la descarga en curso. |
| Pie | **Abrir carpeta de descargas** · **Opciones**. |

#### Badge del icono

| Marca | Significado |
|---|---|
| **▶** | Hay un vídeo reproduciéndose en la pestaña. |
| **Número** | Medios descargables detectados (sin contar segmentos). |
| *(vacío)* | Nada detectado todavía. |

---

## Comportamiento interno

1. **Detección de red** — `chrome.webRequest` clasifica cada petición de la pestaña por extensión (`.m3u8`, `.mpd`, `.mp4`, `.vtt`, `.ts`…) o, si no la tiene, por `Content-Type` y `Content-Length`. Los chunks MSE/YouTube se agrupan por `itag`/id. El estado se guarda en `chrome.storage.session` por pestaña y se limpia al navegar o cerrarla.
2. **Vídeo en reproducción** — `content.js` rastrea los `<video>` (todos los frames) y envía al *service worker* cuál reproduce, su tamaño en píxeles y el motivo de pausa.
3. **Descarga directa** — `chrome.downloads.download(url)`: el navegador usa sus cookies de ese dominio; el nombre aplica prefijo y subcarpeta de Opciones.
4. **Descarga de streams** — el *service worker* MV3 de Chrome no puede crear `URL.createObjectURL`, así que un documento **offscreen** ensambla el stream en un `Blob` y lo pasa a `chrome.downloads`. En **Firefox** (sin `offscreen`) se usa el *event page* con `assemble.js`, o una pestaña oculta de respaldo:
   - **HLS**: mejor variante del master → segmentos (`#EXT-X-MAP`, `#EXT-X-BYTERANGE`, AES-128, discontinuidades) → TS o fMP4.
   - **DASH**: `SegmentList`, `SegmentTemplate` (`$Number$`, `$Time$`, `SegmentTimeline`, `presentationTimeOffset`) o archivo único.
   - **MSE**: fragmentos ordenados por rango `bytes=` → concatenado.
   - Al terminar se revoca el blob para liberar memoria.

---

## Limitaciones

| Área | Límite |
|---|---|
| **DRM** | Widevine / FairPlay / PlayReady no soportados (imposible para cualquier extensión). |
| **Directos en vivo** | HLS sin `#EXT-X-ENDLIST` y DASH `type=dynamic`: solo lo ya disponible, no captura continua. |
| **Cifrado HLS** | Solo AES-128; `SAMPLE-AES` y métodos propietarios → error. |
| **Pistas** | Un solo flujo de vídeo; no combina audio separado. |
| **Navegadores** | Chrome/Edge y Firefox 115+ (con `manifest.firefox.json`). Safari no soportado. |
| **Alcance** | Detecta y descarga; no reproduce, no quita anuncios. |

---

## Solución de problemas

| Síntoma | Qué probar |
|---|---|
| *No se está reproduciendo ningún vídeo* | Dale a ▶ y espera 2 s; pulsa ⟳. |
| *Descargar este vídeo* desactivado con *stream en memoria* | Reproduce 5–10 s y pulsa ⟳ (suelen faltar fragmentos o manifiesto). |
| *HTTP 403/404 al obtener…* | Enlace firmado caducado: vuelve a reproducir y descarga enseguida. |
| *Demasiados segmentos fallidos* | CDN inestable o URLs de corta vida; reintenta. |
| *Grupo MSE expirado* | Vuelve a reproducir unos segundos y descarga de nuevo. |
| La extensión no aparece en `chrome://extensions` | Elige la carpeta que **contiene** `manifest.json`, no un nivel superior. |
| Los cambios no se aplican | Recarga ↻ la extensión en `chrome://extensions`. |
| Badge siempre vacío | Prueba en una web `https` normal; Plex local o `file://` pueden no exponer tráfico. |

---

## Estructura

```
hdfull-downloader/
├── manifest.json           Chrome/Edge MV3 (service worker + offscreen)
├── manifest.firefox.json   Firefox MV3 (scripts + gecko id; copiar a manifest.json)
├── background.js           service worker / event page: detección + descargas
├── content.js              rastreo de <video> (todos los frames)
├── assemble.js             ensamblaje HLS/DASH/MSE → blob (compartido)
├── offscreen.html          motor de blobs (Chrome offscreen / pestaña FF)
├── popup/                  interfaz (HTML / CSS / JS)
├── options/                página de opciones
├── icons/                  PNG 16 · 48 · 128
├── README.md               este archivo
├── TODO.md                 roadmap
└── LICENSE                 MIT
```

---

## Privacidad

Todo el procesamiento es **local**: sin servidores ni analítica. Solo se lee el tráfico de red y el DOM de las pestañas para detectar medios; las descargas las gestiona el propio navegador.

---

## Licencia

MIT — ver `LICENSE`.
