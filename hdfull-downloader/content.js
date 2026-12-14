/* PlayCapture — content script
 * Rastrea los <video> de la página (incl. iframes) y reporta cuál se está
 * reproduciendo al service worker.
 */

(() => {
  let lastSent = 0;
  let pending = null;

  function videoInfo(v) {
    const src = v.currentSrc || v.src || "";
    return {
      src,
      isBlob: src.startsWith("blob:"),
      isMse: !!v.srcObject || src.startsWith("blob:"),
      paused: v.paused,
      w: v.videoWidth || 0,
      h: v.videoHeight || 0,
      duration: isFinite(v.duration) ? v.duration : 0,
      currentTime: v.currentTime || 0
    };
  }

  function pickPrimary() {
    const videos = Array.from(document.querySelectorAll("video"));
    if (!videos.length) return null;
    const withSrc = videos.filter((v) => (v.currentSrc || v.src || v.srcObject));
    const pool = withSrc.length ? withSrc : videos;
    const playing = pool.filter((v) => !v.paused && !v.ended && v.readyState >= 2);
    const candidates = playing.length ? playing : pool;
    let best = candidates[0];
    let bestArea = -1;
    for (const v of candidates) {
      const area = (v.videoWidth || 320) * (v.videoHeight || 180);
      if (area > bestArea) {
        bestArea = area;
        best = v;
      }
    }
    return best;
  }

  function send(reason) {
    lastSent = Date.now();
    const v = pickPrimary();
    // null solo si este frame no tiene <video>; el SW decide con scoring
    // y limpia al navegar (main_frame), no por mensajes null de otros frames
    const playing = v ? videoInfo(v) : null;
    chrome.runtime.sendMessage({
      type: "MEDIA_STATE",
      playing,
      reason: reason || "",
      pageTitle: document.title
    }).catch(() => {});
  }

  function scheduleSend(reason) {
    if (pending) return;
    const wait = Math.max(0, 400 - (Date.now() - lastSent));
    pending = setTimeout(() => {
      pending = null;
      send(reason);
    }, wait);
  }

  const events = ["play", "pause", "ended", "emptied", "loadeddata", "seeking", "seeked", "durationchange", "resize"];
  function watch(v) {
    for (const ev of events) {
      v.addEventListener(ev, () => scheduleSend(ev === "pause" ? "pause" : ""), { passive: true });
    }
    v.addEventListener("timeupdate", () => scheduleSend(""), { passive: true });
  }

  document.querySelectorAll("video").forEach(watch);

  const mo = new MutationObserver((muts) => {
    let added = false;
    for (const m of muts) {
      for (const n of m.addedNodes) {
        if (n.nodeType !== 1) continue;
        if (n.tagName === "VIDEO") {
          watch(n);
          added = true;
        } else if (n.querySelectorAll) {
          n.querySelectorAll("video").forEach(watch);
          if (n.querySelector("video")) added = true;
        }
      }
    }
    if (added) scheduleSend();
  });
  mo.observe(document.documentElement || document.body, {
    childList: true,
    subtree: true
  });

  // latido: confirmar que el vídeo sigue avanzando
  setInterval(() => {
    const v = pickPrimary();
    if (v && !v.paused) scheduleSend();
  }, 2000);

  scheduleSend();
})();
