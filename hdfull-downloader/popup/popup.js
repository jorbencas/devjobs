/* PlayCapture — popup */

const $ = (id) => document.getElementById(id);

let activeTabId = null;
let state = null;
let showAll = false;
let pollTimer = null;

async function init() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab) {
    $("page-title").textContent = "Sin pestaña activa";
    return;
  }
  activeTabId = tab.id;
  $("page-title").textContent = tab.title || tab.url || "…";
  await loadState();

  $("btn-refresh").addEventListener("click", loadState);
  $("btn-download-playing").addEventListener("click", downloadPlaying);
  $("toggle-all").addEventListener("change", (e) => {
    showAll = e.target.checked;
    renderFiles();
  });
  $("btn-open-downloads").addEventListener("click", () => {
    chrome.downloads.showDefaultFolder();
  });
  $("btn-options").addEventListener("click", () => {
    chrome.runtime.openOptionsPage();
  });
}

async function loadState() {
  state = await chrome.runtime.sendMessage({ type: "GET_STATE", tabId: activeTabId });
  if (!state) state = { items: [], playing: null, pageTitle: "" };
  if (state.pageTitle) $("page-title").textContent = state.pageTitle;
  render();
}

function fmtSize(n) {
  if (!n || n <= 0) return "";
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(0)} KB`;
  if (n < 1024 * 1024 * 1024) return `${(n / 1024 / 1024).toFixed(1)} MB`;
  return `${(n / 1024 / 1024 / 1024).toFixed(2)} GB`;
}

function fmtDur(s) {
  if (!s || !isFinite(s)) return "";
  const m = Math.floor(s / 60);
  const sec = Math.floor(s % 60);
  return `${m}:${String(sec).padStart(2, "0")}`;
}

function shortUrl(url, max = 64) {
  try {
    const u = new URL(url);
    const path = decodeURIComponent(u.pathname);
    const short = path.length > 40 ? "…" + path.slice(-40) : path;
    return u.hostname + short;
  } catch (e) {
    return url.length > max ? "…" + url.slice(-max) : url;
  }
}

function baseName(url) {
  try {
    const u = new URL(url);
    return decodeURIComponent(u.pathname.split("/").pop() || u.hostname);
  } catch (e) {
    return url;
  }
}

function render() {
  renderPlaying();
  renderStreams();
  renderSubs();
  renderFiles();
}

function renderPlaying() {
  const section = $("playing-section");
  const idle = $("idle-section");
  const playing = state.playing;

  if (!playing || !playing.src && !playing.isBlob && !playing.isMse) {
    section.classList.add("hidden");
    idle.classList.remove("hidden");
    return;
  }
  idle.classList.add("hidden");
  section.classList.remove("hidden");

  const badge = section.querySelector(".badge");
  if (playing.paused) {
    badge.textContent = "En pausa";
    badge.classList.remove("playing");
  } else {
    badge.textContent = "▶ Reproduciendo";
    badge.classList.add("playing");
  }

  const meta = [];
  if (playing.w && playing.h) meta.push(`${playing.w}×${playing.h}`);
  if (playing.duration) meta.push(fmtDur(playing.duration));
  $("playing-meta").textContent = meta.join(" · ");

  const streams = (state.items || []).filter((i) => i.kind === "manifest" || i.kind === "mse");
  let srcText;
  if (playing.isBlob || playing.isMse) {
    srcText = streams.length
      ? `stream detectado: ${shortUrl(streams[0].url)}`
      : "stream en memoria (MSE) — sin manifiesto detectado aún";
  } else {
    srcText = playing.src ? shortUrl(playing.src) : "desconocido";
  }
  $("playing-src").textContent = srcText;

  const hint = $("playing-hint");
  const canDirect = !playing.isBlob && !playing.isMse && playing.src && /^https?:/.test(playing.src);
  const canStream = streams.length > 0;

  if (canDirect || canStream) {
    hint.classList.add("hidden");
  } else {
    hint.classList.remove("hidden");
    hint.textContent =
      "Este vídeo se ensambla en memoria (MSE) y aún no hay manifiesto ni fragmentos suficientes. Reproduce unos segundos y pulsa ⟳.";
  }

  const btn = $("btn-download-playing");
  btn.disabled = !(canDirect || canStream);
}

async function downloadPlaying() {
  const playing = state.playing;
  if (!playing) return;
  const streams = (state.items || []).filter((i) => i.kind === "manifest");
  const mses = (state.items || []).filter((i) => i.kind === "mse");
  let item;
  if (!playing.isBlob && !playing.isMse && playing.src && /^https?:/.test(playing.src)) {
    item = {
      url: playing.src,
      kind: "file",
      ext: extOf(playing.src),
      contentType: "",
      size: 0,
      name: ""
    };
  } else if (streams.length) {
    item = streams.slice().sort((a, b) => (b.size || 0) - (a.size || 0))[0];
  } else if (mses.length) {
    item = mses.slice().sort((a, b) => (b.segCount || 0) - (a.segCount || 0))[0];
  } else {
    return;
  }
  await runDownload(item);
}

function extOf(url) {
  try {
    const clean = new URL(url).pathname;
    const m = clean.match(/\.([a-z0-9]{2,5})$/i);
    return m ? m[1].toLowerCase() : "";
  } catch (e) {
    return "";
  }
}

function renderStreams() {
  const streams = (state.items || []).filter((i) => i.kind === "manifest" || i.kind === "mse");
  const section = $("streams-section");
  if (!streams.length) {
    section.classList.add("hidden");
    return;
  }
  section.classList.remove("hidden");
  $("streams-count").textContent = String(streams.length);
  const ul = $("streams-list");
  ul.innerHTML = "";
  for (const item of streams) {
    ul.appendChild(rowFor(item, item.kind === "mse" ? "mse" : true));
  }
}

function renderSubs() {
  const subs = (state.items || []).filter((i) => i.kind === "subtitle");
  const section = $("subs-section");
  if (!subs.length) {
    section.classList.add("hidden");
    return;
  }
  section.classList.remove("hidden");
  $("subs-count").textContent = String(subs.length);
  const ul = $("subs-list");
  ul.innerHTML = "";
  for (const item of subs.slice(0, 30)) {
    ul.appendChild(rowFor(item, "sub"));
  }
}

function renderFiles() {
  let files = (state.items || []).filter((i) => i.kind === "file");
  if (!showAll) {
    files = files.filter((i) => i.size >= 5 * 1024 * 1024 || /\.(mp4|m4v|webm|mkv|mov|m4a|mp3)$/i.test(i.url));
  } else {
    const segs = (state.items || []).filter((i) => i.kind === "segment");
    files = files.concat(segs);
  }
  const section = $("files-section");
  if (!files.length) {
    section.classList.add("hidden");
    return;
  }
  section.classList.remove("hidden");
  $("files-count").textContent = String(files.length);
  const ul = $("files-list");
  ul.innerHTML = "";
  for (const item of files.slice(0, showAll ? 100 : 30)) {
    ul.appendChild(rowFor(item, false));
  }
}

function rowFor(item, kind) {
  const li = document.createElement("li");

  const info = document.createElement("div");
  info.className = "info";

  const name = document.createElement("div");
  name.className = "name";
  name.textContent = item.name || baseName(item.url);
  name.title = item.url;

  const meta = document.createElement("div");
  meta.className = "meta";
  const bits = [];
  if (kind === "mse") {
    bits.push(`MSE · ${item.segCount || "?"} frag.`);
  } else if (kind === "sub") {
    bits.push((item.ext || "vtt").toUpperCase());
  } else if (kind === true || kind === "stream") {
    bits.push((item.ext || "stream").toUpperCase());
  } else {
    bits.push(item.ext || item.contentType || "archivo");
  }
  if (item.size) bits.push(fmtSize(item.size));
  meta.textContent = bits.join(" · ");

  info.appendChild(name);
  info.appendChild(meta);

  const isStream = kind === true || kind === "mse";
  const badge = document.createElement("span");
  const badgeCls = kind === "mse" ? "stream" : kind === "sub" ? "seg" : isStream ? "stream" : item.kind === "segment" ? "seg" : "file";
  badge.className = `badge ${badgeCls}`;
  badge.textContent =
    kind === "mse" ? "mse" :
    kind === "sub" ? "sub" :
    isStream ? "stream" :
    item.kind === "segment" ? "seg" : "archivo";

  const btn = document.createElement("button");
  btn.className = "btn small";
  btn.textContent = "Descargar";
  btn.addEventListener("click", () => runDownload(item));

  li.appendChild(badge);
  li.appendChild(info);
  li.appendChild(btn);
  return li;
}

async function runDownload(item) {
  const status = $("status");
  status.classList.remove("hidden", "error", "ok");
  status.textContent = "Preparando descarga…";

  let res;
  try {
    res = await chrome.runtime.sendMessage({
      type: "DOWNLOAD",
      item,
      tabId: activeTabId,
      pageTitle: state.pageTitle || $("page-title").textContent || ""
    });
  } catch (e) {
    status.classList.add("error");
    status.textContent = `Error: ${e.message || e}`;
    return;
  }

  if (!res || !res.ok) {
    status.classList.add("error");
    status.textContent = `Error: ${(res && res.error) || "descarga fallida"}`;
    return;
  }

  status.classList.add("ok");
  status.textContent = `Descargando (${res.mode}): ${res.filename}`;
  trackProgress(res.id);
}

function trackProgress(id) {
  if (pollTimer) clearInterval(pollTimer);
  const status = $("status");
  pollTimer = setInterval(async () => {
    const st = await chrome.runtime.sendMessage({ type: "DOWNLOAD_STATUS", id });
    if (!st || !st.exists) {
      clearInterval(pollTimer);
      return;
    }
    if (st.state === "in_progress") {
      status.classList.remove("error");
      status.classList.add("ok");
      status.textContent = st.total > 0
        ? `Descargando… ${fmtSize(st.bytes)} / ${fmtSize(st.total)}`
        : `Descargando… ${fmtSize(st.bytes)}`;
    } else if (st.state === "complete") {
      clearInterval(pollTimer);
      status.classList.add("ok");
      status.textContent = "✓ Descarga completada";
      setTimeout(() => status.classList.add("hidden"), 2500);
    } else if (st.state === "interrupted") {
      clearInterval(pollTimer);
      status.classList.add("error");
      status.textContent = "✗ Descarga interrumpida";
    }
  }, 500);
}

init();
