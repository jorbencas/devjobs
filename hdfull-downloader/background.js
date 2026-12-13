/* PlayCapture — service worker MV3
 * Detecta medios que reproduce el navegador (webRequest + content script)
 * y descarga el vídeo en reproducción a la carpeta de descargas.
 */

const SESSION_KEY = (tabId) => `tab:${tabId}`;
const MAX_ITEMS = 400;
const SEGMENT_MAX_BYTES = 5 * 1024 * 1024; // <5 MB sin extensión => chunk, no archivo

// requestId -> {url, tabId} (para cruzar cabeceras con la petición)
const reqMeta = new Map();

// ───────────────────────── utilidades de estado ─────────────────────────

async function getState(tabId) {
  const key = SESSION_KEY(tabId);
  const got = await chrome.storage.session.get(key);
  return got[key] || { items: [], playing: null, pageTitle: "" };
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
    // descartar primero segmentos antiguos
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
    reqMeta.set(details.requestId, { url: details.url, tabId: details.tabId });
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
    let kind = classifyUrl(meta.url);
    const ctExt = extFromContentType(ct);

    // sin extensión útil: decidir por content-type y tamaño
    if (!kind && (ctBase.startsWith("video/") || ctBase.startsWith("audio/"))) {
      kind = size >= SEGMENT_MAX_BYTES || !size ? "file" : "segment";
      if (ctBase === "application/vnd.apple.mpegurl" || ctBase === "application/x-mpegurl") {
        kind = "manifest";
      }
      if (ctBase === "application/dash+xml") kind = "manifest";
    }
    if (!kind) return;

    // enlace directo grande sin extensión conocida => archivo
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

// ───────────────────────── estado del <video> (content script) ─────────────────────────

chrome.runtime.onMessage.addListener((msg, sender, respond) => {
  if (msg.type === "MEDIA_STATE") {
    const tabId = sender.tab && sender.tab.id;
    if (tabId == null) return false;
    (async () => {
      const state = await getState(tabId);
      // priorizar el frame con el vídeo más grande que se esté reproduciendo;
      // null no borra (otros frames/iframes pueden tener el vídeo)
      const incoming = msg.playing || null;
      if (incoming) {
        const cur = state.playing;
        const score = (p) => (p ? (p.paused ? 0 : 1) * (p.w * p.h + 1) : -1);
        if (!cur || score(incoming) > score(cur)) state.playing = incoming;
      } else if (msg.reset) {
        state.playing = null;
      }
      if (msg.pageTitle) state.pageTitle = msg.pageTitle;
      await setState(tabId, state);
      await updateBadge(tabId);
      respond({ ok: true });
    })();
    return true; // respuesta async
  }

  if (msg.type === "GET_STATE") {
    (async () => {
      const state = await getState(msg.tabId);
      respond(state);
    })();
    return true;
  }

  if (msg.type === "DOWNLOAD") {
    (async () => {
      try {
        const result = await startDownload(msg.item, msg.pageTitle || "");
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

// ───────────────────────── descarga ─────────────────────────

function suggestFilename(item, pageTitle) {
  if (item.name) return sanitizeFilename(item.name);
  let base = "";
  try {
    const u = new URL(item.url);
    base = decodeURIComponent(u.pathname.split("/").pop() || "");
  } catch (e) { /* ignore */ }
  base = sanitizeFilename(base.replace(/\.[a-z0-9]{2,5}$/i, ""));
  const ext = item.ext || extFromUrl(item.url) || extFromContentType(item.contentType) || "mp4";
  if (base && base !== "video" && !/^(index|master|playlist|chunk|segment|init)$/i.test(base)) {
    return `${base}.${ext}`;
  }
  const title = sanitizeFilename(pageTitle || "video");
  return `${title}.${ext}`;
}

async function startDownload(item, pageTitle) {
  const filename = suggestFilename(item, pageTitle);

  if (item.kind === "file") {
    const id = await chrome.downloads.download({
      url: item.url,
      filename,
      saveAs: false
    });
    return { id, filename, mode: "directo" };
  }

  if (item.kind === "manifest") {
    const ext = (item.ext || extFromUrl(item.url) || "").toLowerCase();
    if (ext === "m3u8" || /m3u8/i.test(item.url)) {
      return await downloadHls(item, filename);
    }
    if (ext === "mpd" || /\.mpd/i.test(item.url)) {
      return await downloadDash(item, filename);
    }
    throw new Error("Tipo de manifiesto no soportado");
  }

  throw new Error("Este elemento es un fragmento; descarga el manifiesto o el archivo completo");
}

async function ensureOffscreen() {
  try {
    const contexts = await chrome.runtime.getContexts({
      contextTypes: ["OFFSCREEN_DOCUMENT"]
    });
    if (contexts.length > 0) return;
    await chrome.offscreen.createDocument({
      url: "offscreen.html",
      reasons: ["BLOBS"],
      justification: "Ensamblar streams HLS/DASH en un blob descargable"
    });
  } catch (e) {
    // ya existe (carrera entre descargas) u otro error no fatal
    if (!/already exists|Only a single offscreen/i.test(String(e && e.message))) {
      throw e;
    }
  }
}

async function downloadViaOffscreen(job) {
  await ensureOffscreen();
  const res = await chrome.runtime.sendMessage({ target: "offscreen", ...job });
  if (!res || !res.ok) {
    throw new Error((res && res.error) || "Fallo al ensamblar el stream");
  }
  const id = await chrome.downloads.download({
    url: res.blobUrl,
    filename: res.filename,
    saveAs: false
  });
  // liberar el blob cuando termine
  const listener = (delta) => {
    if (delta.id !== id || !delta.state) return;
    const st = delta.state.current;
    if (st === "complete" || st === "interrupted") {
      chrome.downloads.onChanged.removeListener(listener);
      chrome.runtime.sendMessage({ target: "offscreen", type: "REVOKE", url: res.blobUrl }).catch(() => {});
    }
  };
  chrome.downloads.onChanged.addListener(listener);
  return { id, filename: res.filename, mode: res.mode || "stream" };
}

function downloadHls(item, filename) {
  return downloadViaOffscreen({
    type: "HLS_ASSEMBLE",
    url: item.url,
    filename
  });
}

function downloadDash(item, filename) {
  return downloadViaOffscreen({
    type: "DASH_ASSEMBLE",
    url: item.url,
    filename
  });
}

// ───────────────────────── limpieza ─────────────────────────

chrome.tabs.onRemoved.addListener((tabId) => {
  clearState(tabId);
});

chrome.tabs.onActivated.addListener(async ({ tabId }) => {
  await updateBadge(tabId);
});

// limpiar estados huérfanos de sesión al arrancar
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
