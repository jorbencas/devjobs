/* PlayCapture — ensamblaje HLS / DASH / MSE → blob descargable
 * Compartido por:
 *  - Chrome: documento offscreen (offscreen.html, marca __PC_ENGINE__)
 *  - Firefox: scripts del event page (manifest.firefox.json)
 * Solo registra listener de mensajes si es el contexto motor (offscreen).
 */

const liveBlobs = new Map(); // blobUrl -> blob

async function fetchText(url, headers) {
  const res = await fetch(url, { headers: headers || {}, credentials: "include" });
  if (!res.ok) throw new Error(`HTTP ${res.status} al obtener ${shortUrl(url)}`);
  return res.text();
}

async function fetchBytes(url, range) {
  const headers = {};
  if (range) headers.Range = range;
  const res = await fetch(url, { headers, credentials: "include" });
  if (!res.ok && res.status !== 206) {
    throw new Error(`HTTP ${res.status} al obtener ${shortUrl(url)}`);
  }
  return new Uint8Array(await res.arrayBuffer());
}

function shortUrl(url) {
  try {
    const u = new URL(url);
    return u.pathname.split("/").pop() || u.hostname;
  } catch (e) {
    return String(url).slice(0, 60);
  }
}

function resolveUrl(base, rel) {
  return new URL(rel, base).href;
}

function sanitize(name) {
  return (name || "video")
    .replace(/[<>:"/\\|?*\x00-\x1f]/g, "_")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 150) || "video";
}

function registerBlob(parts, mime) {
  const blob = new Blob(parts, { type: mime || "application/octet-stream" });
  const url = URL.createObjectURL(blob);
  liveBlobs.set(url, blob);
  return url;
}

// ───────────────────────── HLS ─────────────────────────

function parseAttributes(s) {
  const attrs = {};
  const re = /([A-Z0-9-]+)=("[^"]*"|[^,]*)/g;
  let m;
  while ((m = re.exec(s))) {
    let v = m[2];
    if (v.startsWith('"') && v.endsWith('"')) v = v.slice(1, -1);
    attrs[m[1]] = v;
  }
  return attrs;
}

function parseMaster(text, baseUrl) {
  const lines = text.split(/\r?\n/);
  const variants = [];
  let pending = null;
  for (const raw of lines) {
    const line = raw.trim();
    if (!line) continue;
    if (line.startsWith("#EXT-X-STREAM-INF:")) {
      pending = parseAttributes(line.slice("#EXT-X-STREAM-INF:".length));
    } else if (!line.startsWith("#") && pending) {
      variants.push({ attrs: pending, url: resolveUrl(baseUrl, line), bandwidth: parseInt(pending.BANDWIDTH || "0", 10) });
      pending = null;
    }
  }
  return variants;
}

function parseMedia(text, baseUrl) {
  const lines = text.split(/\r?\n/);
  const segments = [];
  let init = null;
  let key = null;
  let pendingDur = null;
  let pendingRange = null;
  let endlist = false;
  let mediaSequence = 0;
  let segIndex = 0;
  let discontinuity = false;

  for (const raw of lines) {
    const line = raw.trim();
    if (!line) continue;
    if (line.startsWith("#EXT-X-ENDLIST")) endlist = true;
    else if (line.startsWith("#EXT-X-DISCONTINUITY")) discontinuity = true;
    else if (line.startsWith("#EXT-X-MAP:")) {
      const a = parseAttributes(line.slice("#EXT-X-MAP:".length));
      init = { url: resolveUrl(baseUrl, a.URI), range: a.BYTERANGE || null };
    } else if (line.startsWith("#EXT-X-KEY:")) {
      const a = parseAttributes(line.slice("#EXT-X-KEY:".length));
      if (a.METHOD && a.METHOD !== "NONE") {
        key = { method: a.METHOD, uri: a.URI ? resolveUrl(baseUrl, a.URI) : null, iv: a.IV || null };
      } else {
        key = null;
      }
    } else if (line.startsWith("#EXT-X-BYTERANGE:")) {
      pendingRange = line.slice("#EXT-X-BYTERANGE:".length);
    } else if (line.startsWith("#EXTINF:")) {
      pendingDur = parseFloat(line.slice("#EXTINF:".length)) || 0;
    } else if (!line.startsWith("#")) {
      let range = pendingRange;
      if (range) {
        const m = /^(\d+)(?:@(\d+))?$/.exec(range);
        if (m) {
          const len = parseInt(m[1], 10);
          // sin @offset: continúa donde terminó el anterior (spec HLS)
          const prev = segments.length ? segments[segments.length - 1] : null;
          const start = m[2] != null
            ? parseInt(m[2], 10)
            : prev && prev.range
              ? prev.range.start + prev.range.len
              : 0;
          range = { len, start };
        } else range = null;
      }
      segments.push({
        url: resolveUrl(baseUrl, line),
        duration: pendingDur || 0,
        range,
        mediaSequence: mediaSequence + segIndex,
        discontinuity
      });
      discontinuity = false;
      segIndex++;
      pendingDur = null;
      pendingRange = null;
    }
  }
  return { segments, init, key, endlist };
}

async function decryptSegment(data, key, ivInput) {
  if (!key || !key.method || key.method.toUpperCase() !== "AES-128") {
    if (key) throw new Error(`Cifrado no soportado: ${key.method}`);
    return data;
  }
  if (!key.iv && key.iv !== 0) {
    // IV por defecto: número de secuencia de 16 bytes big-endian
    const n = ivInput || 0;
    const iv = new Uint8Array(16);
    new DataView(iv.buffer).setUint32(12, n >>> 0, false);
    return await aesDecrypt(data, key.url, iv);
  }
  let iv;
  if (key.iv.startsWith("0x") || key.iv.startsWith("0X")) {
    const hex = key.iv.slice(2);
    iv = new Uint8Array(hex.match(/.{1,2}/g).map((b) => parseInt(b, 16)));
  } else {
    iv = new Uint8Array(16);
  }
  return await aesDecrypt(data, key.url, iv);
}

async function aesDecrypt(data, keyUrl, iv) {
  const keyBytes = await fetchBytes(keyUrl);
  const cryptoKey = await crypto.subtle.importKey(
    "raw",
    keyBytes,
    { name: "AES-CBC" },
    false,
    ["decrypt"]
  );
  // crypto.subtle necesita ArrayBuffer con offset exacto
  const buf = data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength);
  const out = await crypto.subtle.decrypt({ name: "AES-CBC", iv }, cryptoKey, buf);
  return new Uint8Array(out);
}

async function assembleHls(job) {
  let text = await fetchText(job.url);
  let mediaUrl = job.url;
  let variant = null;

  // ¿master playlist?
  if (/#EXT-X-STREAM-INF/.test(text)) {
    const variants = parseMaster(text, job.url);
    if (!variants.length) throw new Error("Master playlist sin variantes");
    variants.sort((a, b) => b.bandwidth - a.bandwidth);
    variant = variants[0];
    mediaUrl = variant.url;
    text = await fetchText(mediaUrl);
  }

  const media = parseMedia(text, mediaUrl);
  if (!media.segments.length) throw new Error("Playlist sin segmentos");
  if (!media.endlist) {
    // directo: aun así descargamos lo disponible, pero avisamos
    console.warn("PlayCapture: playlist en directo (sin EXT-X-ENDLIST)");
  }

  let initBytes = null;
  if (media.init) {
    initBytes = await fetchBytes(media.init.url, rangeToHeader(media.init.range));
    if (media.key) initBytes = await decryptSegment(initBytes, media.key, 0);
  }

  const parts = initBytes ? [initBytes] : [];
  const isTs = !initBytes && /\.ts($|\?)/i.test(media.segments[0].url);
  let failed = 0;

  for (let i = 0; i < media.segments.length; i++) {
    const seg = media.segments[i];
    try {
      let bytes = await fetchBytes(seg.url, rangeToHeader(seg.range));
      bytes = await decryptSegment(bytes, media.key, seg.mediaSequence);
      parts.push(bytes);
    } catch (e) {
      failed++;
      console.warn("PlayCapture: fallo en segmento", i, e.message);
      if (failed > Math.max(3, media.segments.length * 0.1)) {
        throw new Error(`Demasiados segmentos fallidos (${failed}/${media.segments.length})`);
      }
    }
  }

  const ext = isTs ? "ts" : "mp4";
  const filename = ensureExt(sanitize(job.filename), ext);
  const blobUrl = registerBlob(parts, isTs ? "video/mp2t" : "video/mp4");
  return { ok: true, blobUrl, filename, mode: `hls (${media.segments.length} segmentos${variant ? `, ${variant.attrs.RESOLUTION || variant.bandwidth + "bps"}` : ""})` };
}

function rangeToHeader(range) {
  if (!range) return null;
  return `bytes=${range.start}-${range.start + range.len - 1}`;
}

function ensureExt(name, ext) {
  return /\.[a-z0-9]{2,5}$/i.test(name) ? name : `${name}.${ext}`;
}

// ───────────────────────── DASH ─────────────────────────

function localName(el) {
  return (el.localName || el.tagName || "").toLowerCase();
}

function childByLocal(el, name) {
  for (const c of el.children || []) {
    if (localName(c) === name) return c;
  }
  return null;
}

function childrenByLocal(el, name) {
  const out = [];
  for (const c of el.children || []) {
    if (localName(c) === name) out.push(c);
  }
  return out;
}

function textOf(el) {
  return (el && el.textContent || "").trim();
}

async function assembleDash(job) {
  const xmlText = await fetchText(job.url);
  const doc = new DOMParser().parseFromString(xmlText, "application/xml");
  if (doc.querySelector("parsererror")) throw new Error("MPD inválido");

  const mpd = doc.documentElement;
  const mpdType = mpd.getAttribute("type") || "";
  if (mpdType === "dynamic") throw new Error("MPD en directo (type=dynamic) no soportado");

  const period = childrenByLocal(mpd, "period")[0];
  if (!period) throw new Error("MPD sin Period");

  // elegir la representación de vídeo de mayor ancho de banda
  let best = null;
  const adapts = childrenByLocal(period, "adaptationSet");
  for (const as of adapts) {
    const contentType = (as.getAttribute("contentType") || as.getAttribute("mimeType") || "").toLowerCase();
    const reps = childrenByLocal(as, "representation");
    for (const rep of reps) {
      const mime = (rep.getAttribute("mimeType") || as.getAttribute("mimeType") || "").toLowerCase();
      const isVideo = contentType.startsWith("video") || mime.startsWith("video");
      const isAudio = contentType.startsWith("audio") || mime.startsWith("audio");
      if (!isVideo && !isAudio) continue;
      if (isAudio && best && best.isVideo) continue; // no mezclar audio si ya hay vídeo
      const bw = parseInt(rep.getAttribute("bandwidth") || "0", 10);
      const width = parseInt(rep.getAttribute("width") || as.getAttribute("width") || "0", 10);
      const cand = { rep, as, bw, width, isVideo: isVideo || !isAudio, mime };
      if (
        !best ||
        (cand.isVideo && !best.isVideo) ||
        (cand.isVideo === best.isVideo && (cand.bw > best.bw || cand.width > best.width))
      ) {
        best = cand;
      }
    }
  }
  if (!best) throw new Error("Sin representaciones en el MPD");

  const { rep, as } = best;
  const periodBase = childByLocal(period, "BaseURL");
  const repBase = childByLocal(rep, "BaseURL");
  const base = job.url;
  const periodUrl = periodBase ? resolveUrl(base, textOf(periodBase)) : base;
  const repUrl = repBase ? resolveUrl(periodBase ? periodUrl : base, textOf(repBase)) : periodUrl;

  const template = childByLocal(rep, "SegmentTemplate") || childByLocal(as, "SegmentTemplate");
  const list = childByLocal(rep, "SegmentList") || childByLocal(as, "SegmentList");

  // 1) SegmentList
  if (list) {
    const init = childByLocal(list, "Initialization");
    const initUrl = init && childByLocal(init, "SourceURL")
      ? resolveUrl(repUrl, textOf(childByLocal(init, "SourceURL")))
      : init && init.getAttribute("sourceURL")
        ? resolveUrl(repUrl, init.getAttribute("sourceURL"))
        : null;
    const segUrls = childrenByLocal(list, "SegmentURL")
      .map((s) => s.getAttribute("media"))
      .filter(Boolean)
      .map((u) => resolveUrl(repUrl, u));
    if (!segUrls.length) throw new Error("SegmentList vacío");
    return await concatUrls(initUrl, segUrls, job, as);
  }

  // 2) SegmentTemplate + SegmentTimeline (o duration)
  if (template) {
    const mediaTpl = template.getAttribute("media");
    const initTpl = template.getAttribute("initialization");
    const startNumber = parseInt(template.getAttribute("startNumber") || "1", 10);
    const timescale = parseInt(template.getAttribute("timescale") || "1", 10);
    const pto = parseInt(
      template.getAttribute("presentationTimeOffset") ||
      rep.getAttribute("presentationTimeOffset") ||
      as.getAttribute("presentationTimeOffset") ||
      "0",
      10
    );
    if (!mediaTpl) throw new Error("SegmentTemplate sin media");

    const timeline = childByLocal(template, "SegmentTimeline");
    const timelineSegs = []; // {n, t}

    if (timeline) {
      let n = startNumber;
      let currentTime = 0;
      let first = true;
      for (const s of childrenByLocal(timeline, "S")) {
        const tAttr = s.getAttribute("t");
        const d = parseInt(s.getAttribute("d") || "0", 10);
        const r = parseInt(s.getAttribute("r") || "0", 10);
        if (tAttr != null) {
          currentTime = parseInt(tAttr, 10);
        } else if (first && pto) {
          currentTime = pto;
        }
        first = false;
        for (let i = 0; i <= r; i++) {
          timelineSegs.push({ n, t: currentTime });
          n++;
          currentTime += d;
        }
      }
    } else {
      const segDur = parseInt(template.getAttribute("duration") || "0", 10);
      const mpdDur = mpd.getAttribute("mediaPresentationDuration") || "";
      const secs = parseIsoDuration(mpdDur);
      if (!segDur || !secs) throw new Error("No se pudo calcular el nº de segmentos DASH");
      const count = Math.ceil((secs * timescale) / segDur);
      const t0 = pto || 0;
      for (let i = 0; i < count; i++) {
        timelineSegs.push({ n: startNumber + i, t: t0 + i * segDur });
      }
    }
    if (!timelineSegs.length) throw new Error("SegmentTemplate sin segmentos");

    const repId = rep.getAttribute("id") || "";
    const width = rep.getAttribute("width") || as.getAttribute("width") || "";
    const bandw = rep.getAttribute("bandwidth") || "";
    const NUM = "«NUM»";
    const TIME = "«TIME»";
    const fill = (tpl) =>
      tpl
        .replace(/\$RepresentationID\$/g, repId)
        .replace(/\$Bandwidth\$/g, bandw)
        .replace(/\$Width\$/g, width)
        .replace(/\$Number(%0\d+d)?\$/g, (m, pad) => NUM + (pad || ""))
        .replace(/\$Time\$/g, TIME);

    const applyNum = (s, n) =>
      s.replace(/«NUM»(%0\d+d)?/g, (m, pad) => {
        if (pad) {
          const mm = /0(\d+)/.exec(pad);
          const w = mm ? parseInt(mm[1], 10) : 0;
          return w ? String(n).padStart(w, "0") : String(n);
        }
        return String(n);
      });

    const mediaPattern = fill(mediaTpl);
    const firstT = pto || (timelineSegs[0] ? timelineSegs[0].t : 0);
    const initUrl = initTpl
      ? resolveUrl(repUrl, applyNum(fill(initTpl), startNumber).split(TIME).join(String(firstT)))
      : null;

    const segUrls = timelineSegs.map((seg) => {
      const u = applyNum(mediaPattern, seg.n).split(TIME).join(String(seg.t));
      return resolveUrl(repUrl, u);
    });
    return await concatUrls(initUrl, segUrls, job, as);
  }

  // 3) archivo único (BaseURL directo)
  if (repBase) {
    const bytes = await fetchBytes(repUrl);
    const mime = best.mime || "video/mp4";
    const ext = extFromMime(mime);
    const filename = ensureExt(sanitize(job.filename), ext);
    const blobUrl = registerBlob([bytes], mime);
    return { ok: true, blobUrl, filename, mode: "dash (archivo único)" };
  }

  throw new Error("Estructura DASH no soportada (falta SegmentTemplate/SegmentList/BaseURL)");
}

function parseIsoDuration(s) {
  const m = /PT(?:(\d+)H)?(?:(\d+)M)?(?:(\d+(?:\.\d+)?)S)?/.exec(s || "");
  if (!m) return 0;
  return (parseInt(m[1] || "0", 10) * 3600) +
    (parseInt(m[2] || "0", 10) * 60) +
    parseFloat(m[3] || "0");
}

function extFromMime(mime) {
  const map = {
    "video/mp4": "mp4",
    "video/webm": "webm",
    "audio/mp4": "m4a",
    "audio/mpeg": "mp3"
  };
  return map[(mime || "").split(";")[0].trim().toLowerCase()] || "mp4";
}

async function concatUrls(initUrl, segUrls, job, as) {
  const parts = [];
  if (initUrl) parts.push(await fetchBytes(initUrl));
  let failed = 0;
  for (let i = 0; i < segUrls.length; i++) {
    try {
      parts.push(await fetchBytes(segUrls[i]));
    } catch (e) {
      failed++;
      if (failed > Math.max(3, segUrls.length * 0.1)) {
        throw new Error(`Demasiados fragmentos fallidos (${failed}/${segUrls.length})`);
      }
    }
  }
  const mime = (as && (as.getAttribute("mimeType") || "")) || "video/mp4";
  const filename = ensureExt(sanitize(job.filename), extFromMime(mime));
  const blobUrl = registerBlob(parts, mime);
  return { ok: true, blobUrl, filename, mode: `dash (${segUrls.length} fragmentos)` };
}

// ───────────────────────── MSE (YouTube / videoplayback) ─────────────────────────

async function assembleMse(job) {
  const segs = Array.isArray(job.segs) ? job.segs.slice() : [];
  if (!segs.length) throw new Error("Grupo MSE sin segmentos");
  segs.sort((a, b) => (a.start || 0) - (b.start || 0));

  const parts = [];
  let failed = 0;
  for (let i = 0; i < segs.length; i++) {
    const s = segs[i];
    try {
      let range = null;
      if (s.start != null && s.end != null && s.end > s.start) {
        range = `bytes=${s.start}-${s.end}`;
      }
      parts.push(await fetchBytes(s.url, range));
    } catch (e) {
      failed++;
      if (failed > Math.max(3, segs.length * 0.15)) {
        throw new Error(`Demasiados fragmentos fallidos (${failed}/${segs.length})`);
      }
    }
  }
  if (!parts.length) throw new Error("Ningún fragmento MSE se pudo descargar");

  // init en el primer rango que empieza en 0 suele ser la inicialización fMP4
  const isTs = !/mp4|cmfv|init/i.test(String(job.filename || ""));
  const ext = /\.(ts)$/i.test(String(job.filename || "")) ? "ts" : "mp4";
  const filename = ensureExt(sanitize(job.filename), ext);
  const blobUrl = registerBlob(parts, isTs ? "video/mp2t" : "video/mp4");
  return {
    ok: true,
    blobUrl,
    filename,
    mode: `mse (${segs.length} fragmentos)`
  };
}

// ───────────────────────── mensajes (solo contexto motor / offscreen) ─────────────────────────

globalThis.assembleHls = assembleHls;
globalThis.assembleDash = assembleDash;
globalThis.assembleMse = assembleMse;
globalThis.playCaptureRevoke = function revokeBlob(url) {
  const blob = liveBlobs.get(url);
  if (blob) {
    URL.revokeObjectURL(url);
    liveBlobs.delete(url);
  }
};

if (globalThis.__PC_ENGINE__) {
  chrome.runtime.onMessage.addListener((msg, sender, respond) => {
    if (msg.target !== "offscreen") return false;

    if (msg.type === "REVOKE") {
      globalThis.playCaptureRevoke(msg.url);
      respond({ ok: true });
      return false;
    }

    const runners = {
      HLS_ASSEMBLE: assembleHls,
      DASH_ASSEMBLE: assembleDash,
      MSE_ASSEMBLE: assembleMse
    };
    const run = runners[msg.type];
    if (run) {
      run(msg).then(respond).catch((e) => {
        respond({ ok: false, error: String((e && e.message) || e) });
      });
      return true;
    }

    return false;
  });
}
