# TODO — PlayCapture

## Hecho
- [x] Eliminar legado HDFull (Python, Docker, menús, `.env`)
- [x] Extensión MV3: detección `webRequest` + `<video>` en reproducción
- [x] Descarga directa con `chrome.downloads`
- [x] Ensamblaje HLS (master/media, TS + fMP4, BYTERANGE, AES-128, discontinuidades)
- [x] Ensamblaje DASH (SegmentList, SegmentTemplate `$Number$`/`$Time$`/timeline, PTO, archivo único)
- [x] Popup priorizando el vídeo en reproducción
- [x] Opciones: prefijo de nombre, subcarpeta, auto-descarga al pausar
- [x] YouTube/MSE: agrupar `videoplayback` (init + fragmentos) y ensamblar
- [x] Subtítulos `.vtt`/`.srt`: detección + descarga

## Siguiente
- [ ] Firefox (MV2 o `webRequest` + `browser.downloads`; sin `chrome.offscreen`)
- [ ] HLS: cue sheets / ffmpeg opcional para discontinuidades en fMP4
- [ ] YouTube: calidad/itag elegible en el popup
- [ ] Pistas de audio separadas en DASH (mux opicional)
- [ ] Tests manuales: Dailymotion, Vimeo, JW/Video.js, Plex, Kodi web, YouTube

## Fuera de alcance
- DRM (Widevine/FairPlay/PlayReady)
- Directos en vivo continuos (HLS sin ENDLIST / DASH dynamic)
