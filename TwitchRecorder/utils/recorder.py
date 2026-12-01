import json
import os
import platform
from datetime import datetime
import re
import shutil
import signal
import subprocess
import sys
import threading
import time
import queue
from pathlib import Path

from utils.files import get_recording_path
from utils.logger import log


IS_WINDOWS = platform.system() == "Windows"
CONTAINER_NAME = "twitchrecorder-sendo"

# Cache de rutas de ffmpeg/ffprobe (se resuelven una sola vez)
_FFMPEG = shutil.which("ffmpeg")
_FFPROBE = shutil.which("ffprobe")


def _log_stderr(process: subprocess.Popen, channel: str, prefix: str = "yt-dlp") -> threading.Thread:
    """Captura stderr del proceso en un hilo y loguea líneas con ERROR/[requests con timestamp + contenedor."""
    q = queue.Queue()
    
    def reader():
        try:
            for line in iter(process.stderr.readline, b''):
                q.put(line.decode('utf-8', errors='replace').rstrip())
        except Exception:
            pass
        finally:
            q.put(None)
    
    def logger():
        while True:
            line = q.get()
            if line is None:
                break
            ts = datetime.now().strftime("%Y-%m-%d %H:%M:%S")
            if "ERROR:" in line and "[requests]" in line:
                log.error(f"[{CONTAINER_NAME}] {ts} [{channel}] {prefix}: {line}")
            elif "ERROR:" in line:
                log.error(f"[{CONTAINER_NAME}] {ts} [{channel}] {prefix}: {line}")
            elif "WARNING:" in line or "WARN:" in line:
                log.warning(f"[{CONTAINER_NAME}] {ts} [{channel}] {prefix}: {line}")
            # debug lines silently ignored
    
    t_reader = threading.Thread(target=reader, daemon=True)
    t_logger = threading.Thread(target=logger, daemon=True)
    t_reader.start()
    t_logger.start()
    return t_logger


def _normalize_keyword(text: str, max_len: int = 40) -> str:
    """Reduce el título del directo a una keyword segura para el nombre del archivo."""
    if not text:
        return ""
    text = re.sub(r"[\W_]+", " ", text.lower())
    text = re.sub(r"\s+", " ", text).strip()
    words = [w for w in text.split(" ") if w]
    # Intentar quedarse con las primeras palabras que sean 'informativas'
    stop = {"de", "la", "el", "los", "las", "del", "en", "con", "y", "a", "para", "por", "es", "un", "una",
            "lo", "que", "se", "su", "al", "no", "mi", "me", "te", "le"}
    selected = [w for w in words if w not in stop][:2] or words[:2]
    return "_".join(selected)[:max_len]


def _find_executable(name: str, module: str) -> tuple:
    """Localiza un ejecutable (o su módulo -m como fallback en Windows)."""
    if IS_WINDOWS:
        return sys.executable, ["-m", module]
    exe = shutil.which(name)
    return (exe, []) if exe else (sys.executable, ["-m", module])


def _is_generic_live_title(title: str, channel: str, uploader: str = "") -> bool:
    """True si `title` es el título genérico de Twitch ("<nombre> (live)") y no el
    real. El título real de muchos directos de Twitch va en la descripción."""
    t = (title or "").strip().lower()
    if not t:
        return True
    # Quitar marcas de fecha que a veces yt-dlp añade: "<name> (live) 2026-08-13 21:48"
    t = re.sub(r"\b20\d{2}-?\d{0,2}-?\d{0,2}.*$", "", t).strip()
    names = {n.strip().lower() for n in (channel, uploader) if n}
    for name in names:
        if name and re.match(rf"^{re.escape(name)}(\s*\(?\s*live?\s*\)?)?$", t):
            return True
    return False


def _format_size(size_bytes: int) -> str:
    """Bytes → string legible (MB/GB)."""
    if size_bytes >= 1024 * 1024 * 1024:
        return f"{size_bytes / (1024 * 1024 * 1024):.1f} GB"
    return f"{size_bytes / (1024 * 1024):.1f} MB"


def _get_duration_str(file_path: Path) -> str:
    """Obtiene la duración de un vídeo en formato HH:MM:SS usando ffprobe."""
    if not _FFPROBE:
        return "duración desconocida"
    try:
        out = subprocess.check_output(
            [_FFPROBE, "-v", "error", "-show_entries", "format=duration",
             "-of", "csv=p=0", str(file_path)],
            stderr=subprocess.DEVNULL,
        )
        seconds = float(out.decode().strip().splitlines()[0])
        hours = int(seconds // 3600)
        minutes = int((seconds % 3600) // 60)
        secs = int(seconds % 60)
        return f"{hours:02d}:{minutes:02d}:{secs:02d}"
    except Exception:
        return "duración desconocida"


def parse_sources(platform, url: str = "") -> list:
    """Normaliza la config de fuentes de un canal a una lista ordenada por prioridad.

    - `platform` puede ser un str ("twitch") o una lista donde cada elemento es
      un str (plataforma) o un dict {"platform": ..., "url": ...} (para la
      fuente "web" con su URL).
    - Mantiene compatibilidad con la config antigua (platform como str).
    - Conserva campos extra del dict (ej. "detectar": false, "corte": true).
    Devuelve una lista de dicts {'platform', 'url', ...}."""
    if isinstance(platform, (list, tuple)):
        sources = []
        for s in platform:
            if isinstance(s, str):
                sources.append({"platform": s, "url": url or ""})
            elif isinstance(s, dict):
                source = dict(s)
                source.setdefault("platform", "web")
                if not source.get("url"):
                    source["url"] = url or ""
                sources.append(source)
        return sources or [{"platform": "twitch", "url": ""}]
    return [{"platform": platform, "url": url or ""}]


# def _sidecar_path(video_path: Path) -> Path:
#     """Ruta del sidecar _descripcion.json para un vídeo (INACTIU: no s'escriu)."""
#     return video_path.with_name(video_path.stem + "_descripcion.json")


class Recorder:
    """Grabador de un canal. Gestiona el ciclo completo: detección de directo
    entre fuentes ordenadas, arranque de streamlink/yt-dlp, corte en partes
    por cambio de plataforma, reparación de mp4 truncados y concatenación."""

    def __init__(self, channel: str, platform_name: str, url: str = "", record_path: str = "", max_duration_hours: int = 12, max_duration_str: str = "24:00:00", retry_interval: int = 60, copy_to_test: bool = False, test_path: str = "", dias_plataforma: dict = None, schedule: list = None, platform_configs: list = None):
        """Prepara el grabador: normaliza fuentes, guarda config de rutas,
        duración máxima, prioridad por día (schedule unificado) y flags."""
        self.channel = channel
        self.sources = parse_sources(platform_name, url)
        self.platform_name = self.sources[0]["platform"]
        self.dias_plataforma = dias_plataforma or {}
        self.schedule = schedule
        self._platform_configs = platform_configs or []
        self._active = None
        self._probed_sources = set()
        self.record_path = Path(record_path)
        self.max_duration_hours = max_duration_hours
        self.max_duration_str = max_duration_str
        self.retry_interval = retry_interval
        self.copy_to_test = copy_to_test
        self.test_path = Path(test_path) if test_path else None
        self.process = None
        self.is_recording = False
        self.finished = False
        self._current_file = None
        self._partes = []
        self._stop_event = threading.Event()
        self._consecutive_fails = 0
        self._last_start_time = 0
        self._live_cache = None
        self._live_cache_time = 0

    @property
    def _active_source(self) -> dict:
        """Fuente activa (la que está grabando) o la primera de la lista."""
        return self._active or self.sources[0]

    def _is_source_live(self, src: dict) -> bool:
        """Comprueba si una fuente (twitch/youtube/kick/web) está en directo,
        delegando en el módulo correspondiente."""
        platform = src["platform"]
        s_url = src.get("url", "")
        if platform == "twitch":
            from utils.twitch import is_live
            return is_live(self.channel)
        elif platform == "youtube":
            from utils.youtube import is_live
            return is_live(self.channel)
        elif platform == "kick":
            from utils.kick import is_live
            return is_live(self.channel)
        elif platform == "web":
            from utils.web import is_live
            return is_live(s_url or self.channel)
        return False

    def _autoprobar_web(self, src: dict) -> None:
        """Cuando la fuente activa es la web del streamer, ejecuta UNA vez la
        prueba de captura (yt-dlp -F) y guarda el informe en record_path/web_probe.log.
        Se re-activa si la web se detecta caída (para volver a probar en la
        siguiente vez que esté activa)."""
        platform = src["platform"]
        s_url = src.get("url", "")
        if platform != "web":
            return
        key = s_url or self.channel
        if key in self._probed_sources:
            return
        self._probed_sources.add(key)
        try:
            from utils.web import probe
            probe(key, out_dir=str(self.record_path))
        except Exception as e:
            log.warning(f"[{self.channel}] web.probe falló: {e}")

    def _reordenar_por_dia(self) -> None:
        """Fija las plataformas a usar según el día.
        
        Prioridad:
        1. Si cada platform tiene su 'schedule' -> usa el schedule de cada platform
        2. Si hay `self.schedule` (legacy channel-level) -> usa ese
        3. Legacy `dias_plataforma` dict
        """
        now = datetime.now()
        day = now.strftime("%A")
        current_minutes = now.hour * 60 + now.minute
        
        # Determinar plataformas ordenadas para hoy
        order = []
        
        # 1. Schedule por platform (nuevo formato)
        platform_order = []
        for src in self.sources:
            platform_name = src["platform"]
            # Buscar schedule en la config original del platform
            platform_config = None
            for p in self._platform_configs:
                if p.get("platform") == src.get("platform"):
                    platform_config = p
                    break
            if platform_config:
                for rule in platform_config.get("schedule", []):
                    rule_days = rule.get("days", [])
                    rule_time = rule.get("time", "00:00")
                    if day in rule_days:
                        try:
                            rule_h, rule_m = map(int, rule["time"].split(":"))
                            rule_minutes = rule_h * 60 + rule_m
                        except Exception:
                            continue
                        if current_minutes >= rule_minutes:
                            if src["platform"] not in platform_order:
                                platform_order.append(src["platform"])
                            break  # primera regla que coincida para esta platform
        
        if platform_order:
            order = platform_order
        elif self.schedule:
            # 2. Legacy channel-level schedule
            for rule in self.schedule:
                rule_days = rule.get("days", [])
                rule_time = rule.get("time", "00:00")
                rule_platforms = rule.get("platforms", [])
                
                if day in rule_days:
                    try:
                        rule_h, rule_m = map(int, rule["time"].split(":"))
                        rule_minutes = rule_h * 60 + rule_m
                    except Exception:
                        continue
                    if current_minutes >= rule_minutes:
                        order = rule_platforms
                        break
        else:
            # 3. Legacy: dias_plataforma dict
            if not self.dias_plataforma:
                return
            order = self.dias_plataforma.get(day) or self.dias_plataforma.get("*")
        
        if not order:
            return
        
        by_platform = {}
        for src in self.sources:
            by_platform.setdefault(src["platform"], []).append(src)
        ordered = []
        for plat in order:
            ordered.extend(by_platform.pop(plat, []))
        # Las plataformas NO listadas se descartan (no se usan ese día).
        if ordered:
            self.sources = ordered

    def is_live(self) -> bool:
        """¿Hay alguna fuente en directo? Con cache de 10s para evitar
        llamadas repetidas a APIs en la misma iteración."""
        import time
        now = time.time()
        if self._live_cache is not None and now - self._live_cache_time < 10:
            return self._live_cache

        self._reordenar_por_dia()

        for src in self.sources:
            key = src.get("url", "") or self.channel
            if not self._is_source_live(src):
                self._probed_sources.discard(key)
                continue
            self._active = src
            self.platform_name = src["platform"]
            if src["platform"] == "web":
                self._autoprobar_web(src)
            self._live_cache = True
            self._live_cache_time = now
            return True
        
        self._live_cache = False
        self._live_cache_time = now
        return False

    def is_platform_live(self, platform: str) -> bool:
        """Comprueba si una plataforma específica está en directo."""
        for src in self.sources:
            if src["platform"] == platform:
                return self._is_source_live(src)
        return False

    def get_stream_url(self) -> str:
        """URL directa del stream de la fuente activa (o la 1ª) lista para yt-dlp."""
        src = self._active_source
        platform = src["platform"]
        s_url = src.get("url", "")
        if platform == "twitch":
            return f"https://www.twitch.tv/{self.channel}"
        elif platform == "youtube":
            return f"https://www.youtube.com/@{self.channel}/live"
        elif platform == "kick":
            return f"https://kick.com/{self.channel}"
        elif platform == "web":
            from utils.web import get_stream_url as web_get_stream_url
            return web_get_stream_url(s_url or self.channel)
        return ""

    def get_live_title(self) -> str:
        """Obtiene el título real del directo.
        - Web wrappers: SOLO Kick API (https://kick.com/api/v2/channels/{canal}).
          Sin fallbacks a yt-dlp/HTML; si falla, devuelve vacío.
        - Otras plataformas (Twitch, YouTube, Kick directo): yt-dlp.
        Si el título es genérico ("<canal> (live)"), usa la descripción."""
        src = self._active_source
        platform = src["platform"]
        s_url = src.get("url", "")

        # La web es SIEMPRE un wrapper de Kick o de Twitch. Nunca fiarse del <title>
        # del HTML (los wrappers dan "<canal> (live)" genérico): consultar SIEMPRE la
        # API real de la plataforma (Kick sin OAuth, Twitch vía yt-dlp sin OAuth).
        # El HTML queda como ÚLTIMO recurso, no como primero.
        if platform == "web":
            kick_ch = self._active_source.get("kick_channel") or self.channel

            # FORZAR SOLO Kick API: si falla, no hay título (no caemos a yt-dlp/HTML)
            try:
                import requests
                resp = requests.get(
                    f"https://kick.com/api/v2/channels/{kick_ch}", timeout=5
                )
                resp.raise_for_status()
                data = resp.json()
                session = data.get("livestream", {})
                if session and session.get("is_live"):
                    t = (session.get("session_title") or "").strip()
                    if t:
                        log.info(f"[{self.channel}] Título directo (Kick API): {t}")
                        return t
            except Exception as e:
                log.warning(f"[{self.channel}] Kick API falló al obtener título: {e}")

            # Si Kick API no devuelve título, NO caemos a yt-dlp/HTML → devolvemos vacío
            log.warning(f"[{self.channel}] Kick API no devolvió título válido para web wrapper")
            return ""

        info = self._fetch_live_info()
        if not info:
            return ""

        title = info.get("title", "") or ""
        desc = info.get("description", "") or ""

        generic = _is_generic_live_title(title, self.channel, info.get("uploader", ""))
        if generic and desc:
            log.info(f"[{self.channel}] Título directo (descripción): {desc[:80]}")
            return desc
        log.info(f"[{self.channel}] Título directo (yt-dlp): {title[:80]}")
        return title

    def _fetch_live_info(self) -> dict:
        """Extrae la metadata del directo con yt-dlp (info dict). Devuelve {}
        si falla o no hay URL."""
        url = self.get_stream_url()
        if not url:
            return {}
        try:
            from yt_dlp import YoutubeDL
            with YoutubeDL({
                "quiet": True,
                "skip_download": True,
                "noplaylist": True,
                "js_runtimes": ["deno"],
                "remote_components": ["ejs:github"],
            }) as ydl:
                return ydl.extract_info(url, download=False) or {}
        except Exception:
            return {}

    def get_live_description(self) -> str:
        """Descripción completa del directo (p. ej. la de YouTube). Se usa como
        caption de Telegram para canales que no detectan episodios."""
        return (self._fetch_live_info().get("description") or "").strip()

    def get_live_keyword(self) -> str:
        """Keyword (para el nombre del archivo) derivada del título del directo.
        Si el título está vacío (API falla), usa el nombre del canal como fallback."""
        title = self.get_live_title()
        if not title:
            kw = _normalize_keyword(self.channel)
            log.info(f"[{self.channel}] Keyword (fallback canal): {kw}")
            return kw
        kw = _normalize_keyword(title)
        log.info(f"[{self.channel}] Keyword (título): {kw}")
        return kw

    def start(self, keyword: str = "") -> bool:
        """Arranca la grabación de la fuente activa. Devuelve True si empezó.
        - Si ya se graba y hay archivo, SIGUE escribiendo al mismo archivo
          (reconexión/salto de medianoche) en vez de crear otro.
        - Si ya hay partes, crea una parte nueva '<mismo nombre>__parteN.mp4'.
        Guarda el sidecar de descripción para el compresor."""
        if not self.is_live():
            log.info(f"[{self.channel}] No está en directo")
            return False

        # RECONEXIÓN: si ya hay una grabación con archivo, seguir escribiendo
        # en el mismo archivo, NO crear uno nuevo (evita doble vídeo al cruzar
        # la medianoche o tras un corte de conexión).
        if self.is_recording and self._current_file and self._current_file.exists():
            output_path = self._current_file
        else:
            output_path = get_recording_path(self.channel, self.record_path, keyword)
            # Cambio de plataforma a mitad del directo (p. ej. Twitch → Kick):
            # se graba en una parte nueva con el MISMO nombre base + "__parteN".
            if self._partes:
                base = self._partes[0]
                output_path = base.with_name(base.stem + f"__parte{len(self._partes) + 1}.mp4")

        output_path.parent.mkdir(parents=True, exist_ok=True)

        log.info(f"[{self.channel}] Grabación iniciada -> {output_path}")

        popen_kwargs = dict(
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
        )
        if IS_WINDOWS:
            popen_kwargs["creationflags"] = subprocess.CREATE_NO_WINDOW

        try:
            src = self._active_source
            if src["platform"] == "twitch":
                self._start_streamlink(output_path, popen_kwargs)
            else:
                self._start_ytdlp(output_path, popen_kwargs)

            self.is_recording = True
            self.finished = False
            self._current_file = output_path
            self._stop_event.clear()
            self._last_start_time = time.time()

            return True
        except Exception as e:
            log.error(f"[{self.channel}] Error al iniciar grabación: {e}")
            return False

    def _start_streamlink(self, output_path: Path, popen_kwargs: dict) -> None:
        """Lanza streamlink para grabar Twitch en la mejor calidad disponible."""
        log.info(f"[{self.channel}] Usando calidad 'best' (streamlink la selecciona automáticamente)")

        sl_exe, sl_prefix = _find_executable("streamlink", "streamlink")
        cmd = sl_prefix + [
            f"https://www.twitch.tv/{self.channel}",
            "best",
            "-o", str(output_path),
            "--force"
        ]

        pk = dict(popen_kwargs)
        pk["stderr"] = subprocess.PIPE
        self.process = subprocess.Popen([sl_exe] + cmd, **pk)
        _log_stderr(self.process, self.channel, "streamlink")

    def _start_ytdlp(self, output_path: Path, popen_kwargs: dict) -> None:
        """Lanza yt-dlp para grabar YouTube/Kick/web en 'best' (con thumbnail jpg)."""
        url = self.get_stream_url()
        ytdlp_exe, ytdlp_prefix = _find_executable("yt-dlp", "yt_dlp")

        output_template = str(output_path)

        cmd = ytdlp_prefix + [
            url,
            "-f", "best",
            "-o", output_template,
            "--no-part",
            "--no-overwrites",
    #            "--write-thumbnail",
    #            "--convert-thumbnails", "jpg",
            "--no-warnings",
            "--js-runtimes", "deno",
            "--remote-components", "ejs:github",
        ]

        pk = dict(popen_kwargs)
        pk["stderr"] = subprocess.PIPE
        self.process = subprocess.Popen([ytdlp_exe] + cmd, **pk)
        _log_stderr(self.process, self.channel, "yt-dlp")

    def stop(self) -> None:
        """Finaliza la grabación: detiene el proceso de forma limpia (moov),
        repara el archivo si quedó truncado, concatena las partes en un único
        vídeo y lo copia a test/ (si copy_to_test está activo)."""
        self._stop_event.set()
        self.finished = True
        self._terminar_proceso()
        if self._current_file:
            self._reparar_video(self._current_file)
        self.is_recording = False
        if self._current_file and self._current_file.exists():
            size = _format_size(self._current_file.stat().st_size)
            duration = _get_duration_str(self._current_file)
            ts = datetime.now().strftime("%Y-%m-%d %H:%M:%S")
            log.info(f"[{CONTAINER_NAME}] {ts} [{self.channel}] Grabación finalizada ({size}, {duration})")
            self._concatenar_partes()
            self._move_to_completed()
        elif self._partes:
            ts = datetime.now().strftime("%Y-%m-%d %H:%M:%S")
            log.info(f"[{CONTAINER_NAME}] {ts} [{self.channel}] Grabación finalizada ({len(self._partes)} partes)")
            self._concatenar_partes()
            self._move_to_completed()
        else:
            ts = datetime.now().strftime("%Y-%m-%d %H:%M:%S")
            log.info(f"[{CONTAINER_NAME}] {ts} [{self.channel}] Grabación finalizada")

    def _terminar_proceso(self, timeout: int = 30) -> None:
        """Detiene el proceso de grabación de forma controlada.

        yt-dlp/streamlink finalizan el mp4 (escriben el moov) al recibir SIGINT,
        así que se envía SIGINT primero, luego SIGTERM y solo como último recurso
        SIGKILL. Si se mata el proceso a mitad, el archivo queda sin moov y el
        compresor lo enviaría a .corruptos.
        """
        proc = self.process
        self.process = None
        if proc is None or proc.poll() is not None:
            return
        log.info(f"[{self.channel}] Deteniendo proceso de grabación (pid {proc.pid})...")
        for sig_name in ("SIGINT", "SIGTERM"):
            try:
                if IS_WINDOWS:
                    proc.terminate()
                else:
                    proc.send_signal(getattr(signal, sig_name))
                try:
                    proc.wait(timeout=timeout)
                    log.info(f"[{self.channel}] Proceso de grabación finalizado ({sig_name})")
                    return
                except subprocess.TimeoutExpired:
                    continue
            except Exception as e:
                log.warning(f"[{self.channel}] Error al detener el proceso con {sig_name}: {e}")
                continue
        try:
            proc.kill()
            proc.wait(timeout=10)
        except Exception:
            pass

    def _reparar_video(self, file_path: Path) -> None:
        """Repara un mp4 truncado (sin moov) recopándolo con ffmpeg.

        El moov se escribe al final del archivo; si la grabación se corta (p. ej.
        la web deja de emitir a mitad de segmento) el mp4 queda ilegible y el
        compresor lo movería a .corruptos. Con ffmpeg -c copy se regenera el
        moov sin recodificar."""
        if not file_path.exists():
            return
        if not _FFPROBE or not _FFMPEG:
            return
        try:
            subprocess.check_output(
                [_FFPROBE, "-v", "error", "-show_entries", "format=duration",
                 "-of", "csv=p=0", str(file_path)],
                stderr=subprocess.DEVNULL,
            )
            return  # Archivo legible, no hay nada que reparar.
        except subprocess.CalledProcessError:
            pass
        log.warning(f"[{self.channel}] {file_path.name} truncado (sin moov), intentando reparar con ffmpeg...")
        repaired = file_path.with_name(file_path.stem + "_reparado.mp4")
        try:
            subprocess.run(
                [_FFMPEG, "-y", "-err_detect", "ignore_err", "-i", str(file_path),
                 "-c", "copy", "-movflags", "+faststart", str(repaired)],
                check=True,
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
            )
            if repaired.exists() and repaired.stat().st_size > 0:
                shutil.move(str(repaired), str(file_path))
                log.info(f"[{self.channel}] {file_path.name} reparado correctamente")
            else:
                repaired.unlink(missing_ok=True)
        except Exception as e:
            log.warning(f"[{self.channel}] No se pudo reparar {file_path.name}: {e}")
            repaired.unlink(missing_ok=True)

    def _add_parte_actual(self) -> None:
        """Cierra la parte actual de un directo (cambio de plataforma a mitad de
        emisión) y la guarda en self._partes para concatenarla al final.

        Detiene el proceso de grabación y repara el archivo ANTES de cerrar la
        parte, para que nunca quede sin moov (corrupta)."""
        self._terminar_proceso()
        if self._current_file and self._current_file.exists():
            self._reparar_video(self._current_file)
            if self._current_file.exists():
                self._partes.append(self._current_file)
                log.info(f"[{self.channel}] Parte {len(self._partes)} cerrada: {self._current_file.name}")
        self._current_file = None
        self.is_recording = False

    def _concatenar_partes(self) -> None:
        """Une todas las partes de un directo (cambio de plataforma o
        reconexiones) en un único archivo. Si algo falla, se mantienen
        las partes por separado."""
        partes = [p for p in (self._partes + [self._current_file]) if p and p.exists()]
        if len(partes) < 2:
            return
        base = self._partes[0] if self._partes else self._current_file
        final = base.with_name(base.stem + ".mp4")
        tmp = final.with_name(final.stem + "_tmp.mp4")
        log.info(f"[{self.channel}] Concatenando {len(partes)} partes del directo...")
        # Intentar concat con -c copy primero (muy rápido si los códecs coinciden);
        # si falla, reencode completo (más lento pero compatible).
        ok = self._concatenar_con_copy(partes, tmp) or self._concatenar(partes, tmp)
        if not ok:
            log.warning(f"[{self.channel}] No se pudo concatenar; se mantienen las partes por separado")
            return
        try:
            shutil.move(str(tmp), str(final))
        except Exception as e:
            log.error(f"[{self.channel}] Error moviendo concat a su nombre final: {e}")
            return
        # Sidecar de descripción (INACTIU: _descripcion.json no s'escriu)
        # for p in partes:
        #     sc = _sidecar_path(p)
        #     if sc.exists():
        #         try:
        #             shutil.copy(sc, _sidecar_path(final))
        #         except Exception:
        #             pass
        #         break
        # Asegurar que el concat final sea legible (moov presente)
        self._reparar_video(final)
        self._partes = []
        self._current_file = final
        log.info(f"[{self.channel}] Partes del directo unidas en {final.name}")

    def _concatenar(self, partes: list, output: Path) -> bool:
        """Concatena las partes con ffmpeg (concat filter + re-encode), escalando
        cada entrada a la altura común más baja para que el filtro no falle."""
        if not _FFMPEG or not _FFPROBE:
            log.warning(f"[{self.channel}] ffmpeg/ffprobe no disponibles, sin concatenar")
            return False
        try:
            heights = []
            for p in partes:
                out = subprocess.check_output(
                    [_FFPROBE, "-v", "error", "-select_streams", "v:0",
                     "-show_entries", "stream=height", "-of", "csv=p=0", str(p)],
                    stderr=subprocess.DEVNULL,
                )
                out = out.decode().strip()
                if out:
                    heights.append(int(out.splitlines()[0]))
            if not heights:
                return False
            h = min(heights)
            n = len(partes)
            filters = [f"[{i}:v]scale=-2:{h}[v{i}]" for i in range(n)]
            vlabels = "".join(f"[v{i}]" for i in range(n))
            alabels = "".join(f"[{i}:a]" for i in range(n))
            filters.append(f"{vlabels}{alabels}concat=n={n}:v=1:a=1[vout][aout]")
            cmd = [_FFMPEG, "-y"]
            for p in partes:
                cmd += ["-i", str(p)]
            cmd += [
                "-filter_complex", ";".join(filters),
                "-map", "[vout]", "-map", "[aout]",
                "-c:v", "libx264", "-crf", "23", "-preset", "medium",
                "-c:a", "aac", "-b:a", "128k",
                "-movflags", "+faststart", "-f", "mp4",
                str(output),
            ]
            subprocess.run(cmd, check=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
            return True
        except Exception as e:
            log.warning(f"[{self.channel}] Error al concatenar: {e}")
            return False

    def _copiar_a_test(self, orig: Path) -> Path:
        """Copia un archivo de grabación a test_path como '<stem>_completed.mp4'.
        Devuelve el destino. (Sidecar INACTIU)"""
        self.test_path.mkdir(parents=True, exist_ok=True)
        dest = self.test_path / f"{orig.stem}_completed.mp4"
        dest.unlink(missing_ok=True)
        try:
            os.link(str(orig), str(dest))
        except OSError:
            shutil.copy2(str(orig), str(dest))
        # sidecar = _sidecar_path(orig)
        # if sidecar.exists():
        #     shutil.copy2(str(sidecar), str(_sidecar_path(dest)))
        #     log.info(f"[{self.channel}] Sidecar de descripción copiado junto al completado")
        return dest

    def _move_to_completed(self) -> None:
        """Copia las grabaciones terminadas a test/ como '<stem>_completed.mp4'.
        Si hay varias partes (concat falló), las copia TODAS por separado para
        no perder parte del directo en la subida."""
        if not self.copy_to_test or not self.test_path:
            return
        partes = [p for p in (self._partes + [self._current_file]) if p and p.exists()]
        if not partes:
            return
        try:
            if len(partes) > 1:
                # La concatenación falló: copiar TODAS las partes por separado
                # para no perder parte del directo en la subida.
                for p in partes:
                    self._copiar_a_test(p)
                self._current_file = self.test_path / f"{partes[-1].stem}_completed.mp4"
            else:
                self._current_file = self._copiar_a_test(partes[0])
        except Exception as e:
            log.error(f"[{self.channel}] Error copiando a test/: {e}")

    def _esperar_directo(self, prev_platform: str, max_wait: int = 120):
        """Tras caerse el proceso de grabación y no haber nada en directo ahora
        mismo, espera un margen antes de dar el directo por terminado: el corte
        puede ser un cambio de plataforma en marcha (la web se cae y Kick/Twitch
        aún no ha arrancado). Devuelve la plataforma activa si el directo vuelve,
        o None si pasó el margen sin que nada reapareciera."""
        wait_start = time.time()
        while not self._stop_event.is_set() and (time.time() - wait_start) < max_wait:
            if self.is_live():
                new_platform = self._active_source["platform"]
                log.info(f"[{self.channel}] El directo vuelve en {new_platform}")
                return new_platform
            remaining = int(max_wait - (time.time() - wait_start))
            log.info(f"[{self.channel}] Esperando a que el directo vuelva o cambie de plataforma ({remaining}s restantes)...")
            time.sleep(10)
        return None

    def _cambiar_plataforma(self, prev_platform: str, new_platform: str) -> bool:
        """Cierra la parte actual y pasa a grabar desde la nueva plataforma.

        Espera hasta 60s a que la nueva plataforma esté lista (su stream tarda en
        arrancar) y devuelve True si se reanudó la grabación en ella."""
        log.warning(
            f"[{self.channel}] Cambio de plataforma {prev_platform} → {new_platform}: "
            f"cerrando parte actual y esperando a que {new_platform} esté listo"
        )
        # Preservar la keyword original para que todas las partes tengan la misma
        keyword_original = self.get_live_keyword()
        self._add_parte_actual()

        wait_start = time.time()
        max_wait = 60
        while not self._stop_event.is_set() and (time.time() - wait_start) < max_wait:
            if self.is_platform_live(new_platform):
                log.info(f"[{self.channel}] {new_platform} listo, empezando grabación")
                return self.start(keyword_original)
            remaining = int(max_wait - (time.time() - wait_start))
            log.info(f"[{self.channel}] Esperando a que {new_platform} esté listo ({remaining}s restantes)...")
            time.sleep(10)
        if not self._stop_event.is_set():
            log.warning(f"[{self.channel}] {new_platform} no estuvo listo en {max_wait}s")
        return False

    def monitor(self) -> None:
        """Bucle de vigilancia de una grabación en curso (hilo daemon):
        - Corta al alcanzar max_duration.
        - Si el proceso de grabación muere, espera margen (_esperar_directo)
          por si vuelve o cambia de plataforma; si no, cierra.
        - Mientras graba, comprueba si la fuente prioritaria cambió
          (p. ej. aparece la web) y pasa a la nueva plataforma.
        Al terminar por cualquier vía, llama a stop() (→ concat + copia)."""
        max_seconds = self.max_duration_hours * 3600
        start_time = time.time()

        while not self._stop_event.is_set():
            elapsed = time.time() - start_time
            if elapsed >= max_seconds:
                log.info(f"[{self.channel}] Límite de duración alcanzado ({self.max_duration_str})")
                self.stop()
                return

            if self.process and self.process.poll() is not None:
                # El proceso de grabación terminó: la plataforma se cayó o se
                # acabó el directo. No dar la grabación por terminada todavía:
                # puede ser un cambio de plataforma en marcha (p. ej. la web se
                # cae y Kick/Twitch aún no ha arrancado).
                prev_platform = self._active_source["platform"]
                # Backoff: si el proceso muere muy rápido (<30s), esperar más
                elapsed_since_start = time.time() - self._last_start_time
                if elapsed_since_start < 30:
                    self._consecutive_fails += 1
                    if self._consecutive_fails >= 5:
                        log.error(f"[{self.channel}] {self._consecutive_fails} fallos consecutivos rápidos, terminando grabación")
                        self.stop()
                        return
                    backoff = min(5 * self._consecutive_fails, 30)
                    log.warning(f"[{self.channel}] Proceso murió en {int(elapsed_since_start)}s, backoff {backoff}s (fallo {self._consecutive_fails}/5)")
                    time.sleep(backoff)
                else:
                    self._consecutive_fails = 0

                new_platform = self._esperar_directo(prev_platform)
                if new_platform is None:
                    log.info(f"[{self.channel}] Directo finalizado")
                    self.stop()
                    return
                if new_platform != prev_platform:
                    # Cambio de plataforma a mitad del directo (p. ej. se corta
                    # la web y se pasa a Kick): se cierra la parte actual y se
                    # abre una nueva (mismo nombre base + "__parteN"). Al
                    # terminar el directo se concatenan en un único vídeo.
                    if not self._cambiar_plataforma(prev_platform, new_platform):
                        log.warning(f"[{self.channel}] No se pudo empezar en {new_platform}, terminando grabación")
                        self.stop()
                        return
                else:
                    # Misma plataforma de vuelta: se perdió la conexión.
                    # Cerrar parte actual y abrir nueva (evita desync A/V).
                    log.warning(f"[{self.channel}] Conexión perdida, reconectando (nueva parte)...")
                    keyword_original = self.get_live_keyword()
                    self._add_parte_actual()
                    if not self.start(keyword_original):
                        log.warning(f"[{self.channel}] No se pudo reconectar, terminando grabación")
                        self.stop()
                        return
            else:
                # Mientras graba, comprobar si cambió la plataforma activa
                # (p. ej. web apareció, o Twitch/Kick cambió).
                if self.is_recording and self._active:
                    prev_platform = self._active["platform"]
                    if self.is_live():  # is_live() elige según el orden de fuentes
                        new_platform = self._active["platform"]
                        if new_platform != prev_platform:
                            if not self._cambiar_plataforma(prev_platform, new_platform):
                                log.warning(f"[{self.channel}] {new_platform} no estuvo listo, continuando en {prev_platform}")
                                if not self.start():
                                    log.warning(f"[{self.channel}] Tampoco se pudo reanudar en {prev_platform}, terminando grabación")
                                    self.stop()
                                    return

            time.sleep(5)

    def _concatenar_con_copy(self, partes: list, output: Path) -> bool:
        """Intenta concatenar las partes usando ffmpeg concat demuxer con
        -c copy (muy rápido, lossless si los códecs coinciden). Si falla,
        retorna False para que el caller use _concatenar (reencode)."""
        if not _FFMPEG or not _FFPROBE:
            return False
        # Verificar que todas las partes tengan el mismo códec y resolución
        first_height = None
        first_vcodec = None
        for p in partes:
            try:
                out = subprocess.check_output(
                    [_FFPROBE, "-v", "error", "-select_streams", "v:0",
                     "-show_entries", "stream=codec_height,codec_name", "-of", "csv=p=0", str(p)],
                    stderr=subprocess.DEVNULL,
                ).decode().strip().splitlines()[0]
                parts_info = out.split(",")
                height = int(parts_info[0]) if len(parts_info) > 0 else None
                vcodec = parts_info[1] if len(parts_info) > 1 else None
                if first_height is None:
                    first_height = height
                    first_vcodec = vcodec
                elif height != first_height or vcodec != first_vcodec:
                    return False
            except Exception:
                return False
        # Crear archivo de lista para concat demuxer
        list_file = output.parent / (output.stem + "_concat.txt")
        try:
            with open(list_file, "w") as f:
                for p in partes:
                    f.write(f"file '{p.resolve()}'\n")
            cmd = [
                _FFMPEG, "-y",
                "-f", "concat", "-safe", "0",
                "-i", str(list_file),
                "-c", "copy",
                "-movflags", "+faststart",
                str(output),
            ]
            subprocess.run(cmd, check=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
            return True
        except Exception as e:
            log.warning(f"[{self.channel}] Error en concat rápido: {e}")
            return False
        finally:
            list_file.unlink(missing_ok=True)
