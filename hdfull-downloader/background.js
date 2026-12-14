/* PlayCapture — service worker MV3
 * Detecta medios que reproduce el navegador (webRequest + content script)
 * y descarga el vídeo en reproducción a la carpeta de descargas.
 */

const SESSION_KEY = (tabId) => `tab:${tabId}`;
const MAX_ITEMS = 400;
const SEGMENT_MAX_BYTES = 5 * 1024 * 1024; // <5 MB sin extensión => chunk, no archivo
const YT_MIN_SEGS = 6; // mín. fragmentos videoplayback para ofrecer ensamblado
const YT_COOLDOWN_MS = 8000; // auto-descarga al pausar: una vez por ventana

const DEFAULT_SETTINGS = {
  filenamePrefix: "",
  subfolder: "",
  autoDownloadOnPause: false
};

// requestId -> {url, tabId} (para cruzar cabeceras con la petición)
const reqMeta = new Map();

// auto-descargas por pestaña: tabId -> ts último auto-download
const autoDlAt = new Map();

// ───────────────────────── utilidades de estado ─────────────────────────

async function getSettings() {
  try {
    return { ...DEFAULT_SETTINGS, ...(await chrome.storage.sync.get(DEFAULT_SETTINGS)) };
  } catch (e) {
    return { ...DEFAULT_SETTINGS };
  }
}

async function getState(tabId) {
  const key = SESSION_KEY(tabId);
  const got = await chrome.storage.session.get(key);
  return got[key] || { items: [], playing: null, pageTitle: "", yt: {} };
}

async function setState(tabId, state) {
  await chrome.storage.session.set({ [SESSION_KEY(tabId)]: state });
}

async function clearState(tabId) {
  await chrome.storage.session.remove(SESSION_KEY(tabId));
}

function classifyUrl(url) {
  const clean = url.split("?")[0].split("#")[0].toLowerCase();
  if (/\.m3u8$/.test(clean)) return "manifest";
  if (/\.mpd$/.test(clean)) return "manifest";
  if (/\.(mp4|m4v|webm|mkv|mov|flv|avi|ogv|3gp)$/.test(clean)) return "file";
  if (/\.(m4a|mp3|aac|ogg|oga|wav|opus|flac)$/.test(clean)) return "file";
  if (/\.(vtt|srt|ass|ssa|sub)$/.test(clean)) return "subtitle";
  if (/\.(ts|m4s|cmfv|cmfa|mp4a|aac\.url|key)$/.test(clean)) return "segment";
  return null;
}

function extFromUrl(url) {
  const clean = url.split("?")[0].split("#")[0];
  const m = clean.match(/\.([a-z0-9]{2,5})$/i);
  return m ? m[1].toLowerCase() : null;
}

function extFromContentType(ct) {
  if (!ct) return null;
  ct = ct.split(";")[0].trim().toLowerCase();
  const map = {
    "video/mp4": "mp4",
    "video/webm": "webm",
    "video/x-matroska": "mkv",
    "video/quicktime": "mov",
    "video/mp2t": "ts",
    "audio/mpeg": "mp3",
    "audio/mp4": "m4a",
    "audio/aac": "aac",
    "audio/ogg": "ogg",
    "audio/wav": "wav",
    "audio/x-wav": "wav",
    "text/vtt": "vtt",
    "application/x-subrip": "srt",
    "application/vnd.apple.mpegurl": "m3u8",
    "application/x-mpegurl": "m3u8",
    "application/dash+xml": "mpd"
  };
  return map[ct] || null;
}

function sanitizeFilename(name) {
  return (name || "video")
    .replace(/[<>:"/\\|?*\x00-\x1f]/g, "_")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 150) || "video";
}

// ───────────────────────── YouTube / MSE chunks ─────────────────────────

function isYoutubeChunk(url, contentType, size) {
  if (!/googlevideo\.com\/videoplayback|\/youtube\.com\/api\/playback/.test(url)) {
    // también aplica a otros MSE genéricos con range=
    if (!/[?&]range=\d+-/.test(url)) return false;
    if (!contentType) return size > 0 && size < SEGMENT_MAX_BYTES;
    return /^video\/|^audio\//.test(contentType) && size < SEGMENT_MAX_BYTES;
  }
  return true;
}

function ytGroupKey(url) {
  try {
    const u = new URL(url);
    const keep = ["itag", "id", "mime", "mn", "ms", "mv", "mip", "mvi", "requiressl", "source", "ctier"];
    const parts = [];
    for (const k of keep) {
      const v = u.searchParams.get(k);
      if (v != null) parts.push(`${k}=${v}`);
    }
    // path de videoplayback solía llevar el id
    const pathId = (u.pathname.match(/\/([^/]+)\/videoplayback/) || [])[1] || "";
    return `${u.origin}|${pathId}|${parts.join("&")}`;
  } catch (e) {
    return url;
  }
}

function parseRangeParam(url) {
  try {
    const r = new URL(url).searchParams.get("range");
    if (!r) return null;
    const m = /^(\d+)-(\d*)$/.exec(r);
    if (!m) return null;
    return { start: parseInt(m[1], 10), end: m[2] ? parseInt(m[2], 10) : null };
  } catch (e) {
    return null;
  }
}

async function noteYtChunk(tabId, url, size, contentType) {
  const state = await getState(tabId);
  if (!state.yt) state.yt = {};
  const key = ytGroupKey(url);
  if (!state.yt[key]) state.yt[key] = { segs: [], size: 0, contentType: "", ts: Date.now() };
  const g = state.yt[key];
  if (g.segs.some((s) => s.url === url)) return;
  const range = parseRangeParam(url);
  g.segs.push({ url, start: range ? range.start : g.segs.length, end: range ? range.end : null, size: size || 0 });
  g.segs.sort((a, b) => a.start - b.start);
  g.size += size || 0;
  if (contentType) g.contentType = contentType;
  g.ts = Date.now();

  // podar grupos viejos
  const keys = Object.keys(state.yt);
  if (keys.length > 8) {
    keys.sort((a, b) => state.yt[a].ts - state.yt[b].ts);
    for (let i = 0; i < keys.length - 8; i++) delete state.yt[keys[i]];
  }

  if (g.segs.length >= YT_MIN_SEGS) {
    const mseUrl = `mse://${encodeURIComponent(key)}`;
    const existing = state.items.find((i) => i.url === mseUrl);
    const item = {
      url: mseUrl,
      kind: "mse",
      ext: "",
      contentType: g.contentType || "",
      size: g.size,
      name: "",
      segCount: g.segs.length,
      ts: Date.now()
    };
    if (existing) {
      Object.assign(existing, item);
    } else {
      state.items.push(item);
    }
  }
  await setState(tabId, state);
  await updateBadge(tabId);
}

// ───────────────────────── alto nivel de items ─────────────────────────

async function addItem(tabId, item) {
  if (tabId < 0) return;
  const state = await getState(tabId);
  const existing = state.items.find((i) => i.url === item.url);
  if (existing) {
    if (item.size && !existing.size) existing.size = item.size;
    if (item.contentType && !existing.contentType) existing.contentType = item.contentType;
    if (item.kind === "file" && existing.kind === "segment") existing.kind = "file";
    await setState(tabId, state);
    return;
  }
  state.items.push(item);
  if (state.items.length > MAX_ITEMS) {
    const idx = state.items.findIndex((i) => i.kind === "segment");
    state.items.splice(idx >= 0 ? idx : 0, 1);
  }
  await setState(tabId, state);
  await updateBadge(tabId);
}

async function updateBadge(tabId) {
  try {
    const tab = await chrome.tabs.get(tabId);
    if (!tab || !tab.active) return;
  } catch (e) {
    return;
  }
  const state = await getState(tabId);
  const interesting = state.items.filter((i) => i.kind !== "segment").length;
  const live = state.playing && !state.playing.paused;
  const text = live
    ? "▶"
    : interesting > 0
      ? String(Math.min(interesting, 99))
      : "";
  chrome.action.setBadgeText({ tabId, text });
  chrome.action.setBadgeBackgroundColor({ tabId, color: "#16a34a" });
}

// ───────────────────────── detección de red ─────────────────────────

chrome.webRequest.onBeforeRequest.addListener(
  (details) => {
    if (details.tabId < 0) return;
    if (details.type === "main_frame") {
      clearState(details.tabId);
      return;
    }
    const kind = classifyUrl(details.url);
    if (!kind) return;
    reqMeta.set(details.requestId, { url: details.url, tabId: details.tabId, kind });
    addItem(details.tabId, {
      url: details.url,
      kind,
      ext: extFromUrl(details.url),
      contentType: "",
      size: 0,
      ts: Date.now()
    });
  },
  { urls: ["<all_urls>"] }
);

chrome.webRequest.onHeadersReceived.addListener(
  (details) => {
    const meta = reqMeta.get(details.requestId);
    reqMeta.delete(details.requestId);
    if (!meta || meta.tabId < 0) return;

    let ct = "";
    let size = 0;
    let dispName = "";
    for (const h of details.responseHeaders || []) {
      const n = h.name.toLowerCase();
      if (n === "content-type") ct = h.value || "";
      if (n === "content-length") size = parseInt(h.value, 10) || 0;
      if (n === "content-disposition") {
        const m = /filename\*?=(?:UTF-8'')?"?([^";]+)"?/i.exec(h.value || "");
        if (m) {
          try { dispName = decodeURIComponent(m[1]); } catch (e) { dispName = m[1]; }
        }
      }
    }

    const ctBase = (ct.split(";")[0] || "").trim().toLowerCase();
    let kind = meta.kind || classifyUrl(meta.url);
    const ctExt = extFromContentType(ct);

    // chunks MSE / YouTube sin extensión
    if (!kind && isYoutubeChunk(meta.url, ctBase, size)) {
      noteYtChunk(meta.tabId, meta.url, size, ctBase);
      return;
    }

    // sin extensión útil: decidir por content-type y tamaño
    if (!kind && (ctBase.startsWith("video/") || ctBase.startsWith("audio/"))) {
      kind = size >= SEGMENT_MAX_BYTES || !size ? "file" : "segment";
      if (ctBase === "application/vnd.apple.mpegurl" || ctBase === "application/x-mpegurl") {
        kind = "manifest";
      }
      if (ctBase === "application/dash+xml") kind = "manifest";
    }
    if (!kind && (ctBase === "text/vtt" || ctBase === "application/x-subrip")) {
      kind = "subtitle";
    }
    if (!kind) return;

    if (kind === "segment" && size >= SEGMENT_MAX_BYTES) kind = "file";

    addItem(meta.tabId, {
      url: meta.url,
      kind,
      ext: extFromUrl(meta.url) || ctExt || "",
      contentType: ct,
      size,
      name: dispName,
      ts: Date.now()
    });
  },
  { urls: ["<all_urls>"] },
  ["responseHeaders"]
);

// ───────────────────────── mensajes ─────────────────────────

chrome.runtime.onMessage.addListener((msg, sender, respond) => {
  if (msg.type === "MEDIA_STATE") {
    const tabId = sender.tab && sender.tab.id;
    if (tabId == null) return false;
    (async () => {
      const state = await getState(tabId);
      const incoming = msg.playing || null;
      const wasLive = state.playing && !state.playing.paused;
      if (incoming) {
        const cur = state.playing;
        const score = (p) => (p ? (p.paused ? 0 : 1) * (p.w * p.h + 1) : -1);
        const sameSrc = cur && incoming.src && incoming.src === cur.src;
        // misma fuente → siempre (para reflejar pausa); si no, mayor reproducción
        if (!cur || sameSrc || score(incoming) > score(cur)) {
          state.playing = incoming;
        }
      } else if (msg.reset) {
        state.playing = null;
      }
      if (msg.pageTitle) state.pageTitle = msg.pageTitle;
      await setState(tabId, state);
      await updateBadge(tabId);

      // auto-descarga al pausar
      const nowPlaying = state.playing;
      const justPaused = wasLive && nowPlaying && nowPlaying.paused && msg.reason === "pause";
      if (justPaused) {
        await maybeAutoDownload(tabId, state);
      }
      respond({ ok: true });
    })();
    return true;
  }

  if (msg.type === "GET_STATE") {
    (async () => {
      const state = await getState(msg.tabId);
      respond(state);
    })();
    return true;
  }

  if (msg.type === "GET_SETTINGS") {
    (async () => respond(await getSettings()))();
    return true;
  }

  if (msg.type === "DOWNLOAD") {
    (async () => {
      try {
        const result = await startDownload(msg.item, msg.pageTitle || "", msg.tabId);
        respond({ ok: true, ...result });
      } catch (e) {
        respond({ ok: false, error: String(e && e.message || e) });
      }
    })();
    return true;
  }

  if (msg.type === "DOWNLOAD_STATUS") {
    (async () => {
      const found = await chrome.downloads.search({ id: msg.id });
      const d = found[0];
      respond({
        exists: !!d,
        state: d && d.state,
        bytes: d && d.bytesReceived,
        total: d && d.totalBytes
      });
    })();
    return true;
  }

  return false;
});

async function maybeAutoDownload(tabId, state) {
  const settings = await getSettings();
  if (!settings.autoDownloadOnPause) return;
  const last = autoDlAt.get(tabId) || 0;
  if (Date.now() - last < YT_COOLDOWN_MS) return;
  autoDlAt.set(tabId, Date.now());

  const item = pickDownloadableItem(state);
  if (!item) return;
  try {
    await startDownload(item, state.pageTitle || "", tabId);
  } catch (e) {
    console.warn("PlayCapture: auto-download falló", e);
  }
}

function pickDownloadableItem(state) {
  const playing = state.playing;
  if (playing && !playing.isBlob && !playing.isMse && playing.src && /^https?:/.test(playing.src)) {
    return {
      url: playing.src,
      kind: "file",
      ext: extFromUrl(playing.src) || "",
      contentType: "",
      size: 0,
      name: ""
    };
  }
  const streams = (state.items || []).filter((i) => i.kind === "manifest");
  if (streams.length) {
    return streams.slice().sort((a, b) => (b.size || 0) - (a.size || 0))[0];
  }
  const mses = (state.items || []).filter((i) => i.kind === "mse");
  if (mses.length) {
    return mses.slice().sort((a, b) => (b.segCount || 0) - (a.segCount || 0))[0];
  }
  return null;
}

// ───────────────────────── descarga ─────────────────────────

async function applyFilename(name, settings) {
  let out = sanitizeFilename(name);
  if (settings.filenamePrefix) {
    out = sanitizeFilename(settings.filenamePrefix + out);
  }
  if (settings.subfolder) {
    const folder = settings.subfolder.replace(/^\/+|\/+$/g, "");
    if (folder && !folder.includes("..")) {
      return `${folder}/${out}`;
    }
  }
  return out;
}

async function suggestFilename(item, pageTitle, settings) {
  let base;
  if (item.name) {
    base = sanitizeFilename(item.name);
  } else {
    let raw = "";
    try {
      const u = new URL(item.url);
      raw = decodeURIComponent(u.pathname.split("/").pop() || "");
    } catch (e) { /* ignore */ }
    if (item.kind === "mse") raw = "";
    const stem = sanitizeFilename(raw.replace(/\.[a-z0-9]{2,5}$/i, ""));
    const ext =
      item.ext ||
      extFromUrl(item.url) ||
      extFromContentType(item.contentType) ||
      (item.kind === "subtitle" ? "vtt" : item.kind === "mse" ? "mp4" : "mp4");
    if (stem && stem !== "video" && !/^(index|master|playlist|chunk|segment|init)$/i.test(stem)) {
      base = `${stem}.${ext}`;
    } else {
      base = `${sanitizeFilename(pageTitle || "video")}.${ext}`;
    }
  }
  // asegurar extensión
  if (!/\.[a-z0-9]{2,5}$/i.test(base)) {
    const ext = item.ext || extFromContentType(item.contentType) || (item.kind === "subtitle" ? "vtt" : "mp4");
    base = `${base}.${ext}`;
  }
  return applyFilename(base, settings);
}

async function startDownload(item, pageTitle, tabId) {
  const settings = await getSettings();
  const filename = await suggestFilename(item, pageTitle, settings);

  if (item.kind === "file" || item.kind === "subtitle") {
    const id = await chrome.downloads.download({
      url: item.url,
      filename,
      saveAs: false
    });
    return { id, filename, mode: item.kind === "subtitle" ? "subtítulo" : "directo" };
  }

  if (item.kind === "manifest") {
    const ext = (item.ext || extFromUrl(item.url) || "").toLowerCase();
    if (ext === "m3u8" || /m3u8/i.test(item.url)) {
      return await downloadViaAssembler({ type: "HLS_ASSEMBLE", url: item.url, filename });
    }
    if (ext === "mpd" || /\.mpd/i.test(item.url)) {
      return await downloadViaAssembler({ type: "DASH_ASSEMBLE", url: item.url, filename });
    }
    throw new Error("Tipo de manifiesto no soportado");
  }

  if (item.kind === "mse") {
    if (tabId == null) throw new Error("Pestaña desconocida para ensamblar MSE");
    const state = await getState(tabId);
    const key = decodeURIComponent(String(item.url).replace(/^mse:\/\//, ""));
    const group = state.yt && state.yt[key];
    if (!group || !group.segs || !group.segs.length) {
      throw new Error("Grupo MSE expirado; vuelve a reproducir unos segundos");
    }
    return await downloadViaAssembler({
      type: "MSE_ASSEMBLE",
      segs: group.segs,
      filename
    });
  }

  throw new Error("Este elemento es un fragmento; descarga el manifiesto o el archivo completo");
}

// ───────────────────────── ensamblaje multi-navegador ─────────────────────────

function canDirectAssemble() {
  return (
    typeof globalThis.assembleHls === "function" &&
    typeof URL !== "undefined" &&
    typeof URL.createObjectURL === "function"
  );
}

async function runAssembleDirect(job) {
  const map = {
    HLS_ASSEMBLE: globalThis.assembleHls,
    DASH_ASSEMBLE: globalThis.assembleDash,
    MSE_ASSEMBLE: globalThis.assembleMse
  };
  const fn = map[job.type];
  if (!fn) throw new Error(`Ensamblador no disponible: ${job.type}`);
  return fn(job);
}

async function ensureOffscreen() {
  if (!chrome.offscreen || typeof chrome.offscreen.createDocument !== "function") {
    throw new Error("chrome.offscreen no disponible");
  }
  try {
    if (typeof chrome.runtime.getContexts === "function") {
      const contexts = await chrome.runtime.getContexts({
        contextTypes: ["OFFSCREEN_DOCUMENT"]
      });
      if (contexts.length > 0) return;
    }
    await chrome.offscreen.createDocument({
      url: "offscreen.html",
      reasons: ["BLOBS"],
      justification: "Ensamblar streams HLS/DASH/MSE en un blob descargable"
    });
  } catch (e) {
    if (!/already exists|Only a single offscreen/i.test(String(e && e.message))) {
      throw e;
    }
  }
}

async function waitForExtensionPage(url, timeoutMs = 8000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const hits = await chrome.tabs.query({ url });
    if (hits.length) {
      const tab = hits[0];
      if (tab.status === "complete") return tab;
    }
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error("El motor de ensamblaje no cargó a tiempo");
}

async function sendToEngineTab(job) {
  const url = chrome.runtime.getURL("offscreen.html");
  let created = false;
  let tab = null;
  try {
    const hits = await chrome.tabs.query({ url });
    tab = hits[0] || null;
    if (!tab) {
      tab = await chrome.tabs.create({ url, active: false });
      created = true;
    }
    tab = await waitForExtensionPage(url);
    const res = await chrome.runtime.sendMessage({ target: "offscreen", ...job });
    if (!res || !res.ok) {
      throw new Error((res && res.error) || "Fallo al ensamblar el stream (motor)");
    }
    return res;
  } finally {
    if (created && tab && tab.id != null) {
      try {
        await chrome.tabs.remove(tab.id);
      } catch (e) { /* ya cerrada */ }
    }
  }
}

async function runAssembly(job) {
  // 1) Directo: Firefox event page con assemble.js (createObjectURL OK)
  if (canDirectAssemble()) {
    try {
      return await runAssembleDirect(job);
    } catch (e) {
      console.warn("PlayCapture: ensamblaje directo falló, pruebo offscreen/pestaña", e);
    }
  }
  // 2) Chrome: documento offscreen
  if (chrome.offscreen) {
    try {
      await ensureOffscreen();
      const res = await chrome.runtime.sendMessage({ target: "offscreen", ...job });
      if (res && res.ok) return res;
      if (res && res.error) throw new Error(res.error);
    } catch (e) {
      if (!/no disponible|Receiving end does not exist/i.test(String(e && e.message))) {
        // sigue a la pestaña motor
      }
    }
  }
  // 3) Firefox sin offscreen: pestaña oculta con offscreen.html
  return sendToEngineTab(job);
}

function revokeAssembled(res) {
  if (!res || !res.blobUrl) return;
  if (typeof globalThis.playCaptureRevoke === "function") {
    globalThis.playCaptureRevoke(res.blobUrl);
    return;
  }
  chrome.runtime.sendMessage({ target: "offscreen", type: "REVOKE", url: res.blobUrl }).catch(() => {});
}

async function downloadViaAssembler(job) {
  const res = await runAssembly(job);
  if (!res || !res.ok) {
    throw new Error((res && res.error) || "Fallo al ensamblar el stream");
  }
  const id = await chrome.downloads.download({
    url: res.blobUrl,
    filename: res.filename,
    saveAs: false
  });
  const listener = (delta) => {
    if (delta.id !== id || !delta.state) return;
    const st = delta.state.current;
    if (st === "complete" || st === "interrupted") {
      chrome.downloads.onChanged.removeListener(listener);
      revokeAssembled(res);
    }
  };
  chrome.downloads.onChanged.addListener(listener);
  return { id, filename: res.filename, mode: res.mode || "stream" };
}

// ───────────────────────── limpieza ─────────────────────────

chrome.tabs.onRemoved.addListener((tabId) => {
  clearState(tabId);
  autoDlAt.delete(tabId);
});

chrome.tabs.onActivated.addListener(async ({ tabId }) => {
  await updateBadge(tabId);
});

chrome.runtime.onStartup.addListener(async () => {
  const all = await chrome.storage.session.get();
  const keep = {};
  const tabs = await chrome.tabs.query({});
  const ids = new Set(tabs.map((t) => t.id));
  for (const [k, v] of Object.entries(all)) {
    if (k.startsWith("tab:")) {
      const id = parseInt(k.slice(4), 10);
      if (ids.has(id)) keep[k] = v;
    }
  }
  await chrome.storage.session.clear();
  await chrome.storage.session.set(keep);
});
