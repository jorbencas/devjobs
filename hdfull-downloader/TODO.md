# TODO — PlayCapture

## Hecho
- [x] Eliminar legado HDFull (Python, Docker, menús, `.env`)
- [x] Extensión MV3: detección `webRequest` + `<video>` en reproducción
- [x] Descarga directa con `chrome.downloads`
- [x] Ensamblaje HLS (master/media, TS + fMP4, BYTERANGE, AES-128)
- [x] Ensamblaje DASH básico (SegmentList, SegmentTemplate, archivo único)
- [x] Popup priorizando el vídeo en reproducción

## Siguiente
- [ ] Opciones: prefijo de nombre de archivo, carpeta relativa, auto-descarga al pausar
- [ ] Firefox (MV2 o `webRequest` + `browser.downloads`)
- [ ] Soporte DASH `SegmentTemplate` con `$Time$` / `template@presentationTimeOffset`
- [ ] HLS con `#EXT-X-DISCONTINUITY` → cue sheets / ffmpeg opcional
- [ ] YouTube: agrupar peticiones `videoplayback` (init + segments) cuando no hay m3u8
- [ ] Detección de subtítulos (`.vtt`, `TextTrack`) como descarga secundaria
- [ ] Tests manuales: Dailymotion, Vimeo, reproductores JW/Video.js, Plex, Kodi web
