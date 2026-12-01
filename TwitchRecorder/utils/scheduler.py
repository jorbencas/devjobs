import time
import threading
import signal
import sys
from datetime import datetime

from utils.config import get_channels_with_platform, load_config, parse_duration
from utils.logger import log
from utils.recorder import Recorder

running = True

# English weekday names for consistent matching regardless of locale
WEEKDAYS_EN = ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"]

def signal_handler(sig, frame):
    global running
    log.info("=== Señal SIGTERM recibida, apagando scheduler ===")
    running = False

def _parse_minutes(t: str) -> int:
    h, m = map(int, t.split(":"))
    return h * 60 + m

def is_after_time(t: str) -> bool:
    now = datetime.now()
    return now.hour * 60 + now.minute >= _parse_minutes(t)

def _seconds_until_time(t: str) -> int:
    now = datetime.now()
    now_minutes = now.hour * 60 + now.minute
    diff = _parse_minutes(t) - now_minutes
    if diff <= 0:
        return 0
    return diff * 60

ALL_DAYS = WEEKDAYS_EN

def _get_weekday_en(now: datetime = None) -> str:
    """Get English weekday name regardless of locale."""
    if now is None:
        now = datetime.now()
    return WEEKDAYS_EN[now.weekday()]


def _build_schedule_from_legacy(extra: dict, config: dict) -> list:
    schedule = []
    def _get_dias_plataforma():
        dp = extra.get("dias_plataforma")
        if dp is None:
            dp = config.get("dias_plataforma")
        return dp if isinstance(dp, dict) else {}
    dias_plataforma = _get_dias_plataforma()
    dias = extra.get("days") or config.get("days") or ALL_DAYS
    if isinstance(dias, str):
        dias = [dias]
    dias = [d.capitalize() for d in dias]
    st = extra.get("start_time") or config.get("start_time", "19:55")
    if isinstance(st, dict):
        for day, time_str in st.items():
            if day == "*":
                continue
            if day.capitalize() in ALL_DAYS:
                schedule.append({
                    "days": [day.capitalize()],
                    "time": time_str,
                    "platforms": dias_plataforma.get(day.capitalize(), dias_plataforma.get("*", ["web"]))
                })
        if "*" in st:
            schedule.append({
                "days": ALL_DAYS,
                "time": st["*"],
                "platforms": dias_plataforma.get("*", ["web"])
            })
    else:
        schedule.append({
            "days": dias,
            "time": st,
            "platforms": dias_plataforma.get("*", ["web"])
        })
    if not schedule:
        schedule.append({"days": dias, "time": "19:55", "platforms": dias_plataforma.get("*", ["web"])})
    return schedule


def _get_channel_schedule(extra: dict, config: dict) -> list:
    if "schedule" in extra:
        return extra["schedule"]
    platforms = extra.get("platform", [])
    if isinstance(platforms, list):
        combined = []
        for p in platforms:
            if isinstance(p, dict) and "schedule" in p:
                for rule in p.get("schedule", []):
                    rule_with_platform = dict(rule)
                    rule_with_platform["platforms"] = [p.get("platform", "web")]
                    combined.append(rule_with_platform)
        if combined:
            return combined
    return _build_schedule_from_legacy(extra, config)


def _get_platforms_for_now(extra: dict, config: dict, now: datetime = None) -> list:
    if now is None:
        now = datetime.now()
    today = _get_weekday_en(now)
    current_minutes = now.hour * 60 + now.minute
    platforms = extra.get("platform", [])
    if isinstance(platforms, list):
        matched = []
        for p in platforms:
            if not isinstance(p, dict):
                continue
            platform_name = p.get("platform")
            if not platform_name:
                continue
            for rule in p.get("schedule", []):
                rule_days = rule.get("days", [])
                rule_time = rule.get("time", "00:00")
                if today in rule_days:
                    try:
                        rule_h, rule_m = map(int, rule["time"].split(":"))
                        rule_minutes = rule_h * 60 + rule_m
                    except Exception:
                        continue
                    if current_minutes >= rule_minutes:
                        matched.append(platform_name)
                        break
        if matched:
            return matched
    schedule = _get_channel_schedule(extra, config)
    current_minutes = now.hour * 60 + now.minute
    today = _get_weekday_en(now)
    for rule in schedule:
        rule_days = rule.get("days", [])
        rule_time = rule.get("time", "00:00")
        rule_platforms = rule.get("platforms", ["web"])
        if today in rule_days:
            try:
                rule_h, rule_m = map(int, rule["time"].split(":"))
                rule_minutes = rule_h * 60 + rule_m
            except Exception:
                continue
            if current_minutes >= rule_minutes:
                return rule_platforms
    return []


def _dias_para(extra: dict, config: dict) -> list:
    platforms = extra.get("platform", [])
    if isinstance(platforms, list):
        days_set = set()
        for p in platforms:
            if isinstance(p, dict):
                for rule in p.get("schedule", []):
                    days_set.update(rule.get("days", []))
        if days_set:
            return list(days_set)
    schedule = _get_channel_schedule(extra, config)
    days_set = set()
    for rule in schedule:
        days_set.update(rule.get("days", []))
    if days_set:
        return list(days_set)
    dias = extra.get("days") or config.get("days")
    if isinstance(dias, str):
        dias = [dias]
    if not dias:
        return ALL_DAYS
    return [d.capitalize() for d in dias]


def _hora_inicio_para(extra: dict, config: dict, day: str) -> str:
    schedule = _get_channel_schedule(extra, config)
    for rule in schedule:
        if day in rule.get("days", []):
            return rule.get("time", "19:55")
    st = extra.get("start_time") or config.get("start_time", "19:55")
    if isinstance(st, dict):
        return st.get(day) or st.get("*") or "19:55"
    return st


def _programados_hoy(config: dict, channels: list) -> dict:
    now = datetime.now()
    today = _get_weekday_en(now)
    out = {}
    for channel, platform_name, url, extra in channels:
        schedule = _get_channel_schedule(extra, config)
        earliest = None
        for rule in schedule:
            if today in rule.get("days", []):
                t = rule.get("time")
                if t and (earliest is None or t < earliest):
                    earliest = t
        if earliest:
            out[channel] = {"start_time": earliest, "extra": extra}
    return out


def _get_today() -> str:
    return datetime.now().strftime("%Y-%m-%d")


def _canales_colisionan(config: dict, channels: list) -> list:
    """Detecta colisiones entre CANALES DISTINTOS que emiten a la misma hora.
    No considera colisión que el mismo canal tenga múltiples plataformas."""
    programados = {}
    for channel, platform_name, url, extra in channels:
        schedule = _get_channel_schedule(extra, config)
        for rule in schedule:
            for day in rule.get("days", []):
                hora = rule.get("time", "19:55")
                # Usar set para evitar duplicados del mismo canal en múltiples plataformas
                if (day, hora) not in programados:
                    programados[(day, hora)] = set()
                programados[(day, hora)].add(channel)
    return [
        (sorted(channels_set)[0], ch, day, hora)
        for (day, hora), channels_set in programados.items()
        if len(channels_set) > 1
        for ch in sorted(channels_set)[1:]
    ]


def run_scheduler(dry_run: bool = False):
    config = load_config()
    channels_with_platform = get_channels_with_platform(config)
    check_interval = config.get("check_every", 30)
    record_path = config.get("record_path", "")
    max_duration_str = config.get("max_duration", "24:00:00")
    max_duration = parse_duration(max_duration_str)
    retry_interval = config.get("retry_interval", 60)
    copy_to_test = config.get("copy_to_test", False)
    test_path = config.get("test_path", "")

    log.info("=== TwitchRecorder iniciado ===")
    log.info(f"Canales: {[ch for ch, _, _, _ in channels_with_platform]}")
    log.info(f"Comprobando cada {check_interval}s")
    for a, b, day, hora in _canales_colisionan(config, channels_with_platform):
        log.warning(f"COLISIÓN: {a} y {b} coinciden {day} a las {hora} -> se grabarán en paralelo (doble carga CPU/disco). Ajusta 'days'/'start_time' si no es deseado.")
    if dry_run:
        log.info("Modo DRY-RUN activo")

    recorders = {}
    for channel, platform_name, url, extra in channels_with_platform:
        schedule = _get_channel_schedule(extra, config)
        platform_configs = extra.get("platform", []) if isinstance(extra.get("platform"), list) else []
        recorders[channel] = Recorder(channel, platform_name, url, record_path, max_duration, max_duration_str, retry_interval, copy_to_test, test_path, extra.get("dias_plataforma"), schedule, platform_configs)

    progs = _programados_hoy(config, channels_with_platform)
    if not progs:
        log.info("Hoy no hay canales programados. Saliendo.")
        return
    earliest = min(p["start_time"] for p in progs.values())
    if not is_after_time(earliest):
        remaining = _seconds_until_time(earliest)
        mins, secs = divmod(remaining, 60)
        log.info(f"Hoy: {progs}")
        log.info(f"Aún no es hora de inicio (primera emisión a las {earliest}). Esperando {mins}m {secs:02d}s...")
        while not is_after_time(earliest):
            time.sleep(10)
            remaining = _seconds_until_time(earliest)
            if remaining > 0 and remaining % 60 < 10:
                mins, secs = divmod(remaining, 60)
                log.info(f"Esperando {mins}m {secs:02d}s...")
        log.info("Hora de inicio alcanzada")

    current_day = _get_today()

    while running:
        today = _get_today()
        if today != current_day:
            log.info("Nuevo día detectado, reiniciando grabadores...")
            for recorder in recorders.values():
                if not recorder.is_recording:
                    recorder.finished = False
            current_day = today

        config = load_config()
        new_channels_with_platform = get_channels_with_platform(config)
        for channel, platform_name, url, extra in new_channels_with_platform:
            if channel not in recorders:
                log.info(f"[{channel}] Nuevo canal detectado ({platform_name}), añadiendo...")
                schedule = _get_channel_schedule(extra, config)
                platform_configs = extra.get("platform", []) if isinstance(extra.get("platform"), list) else []
                recorders[channel] = Recorder(channel, platform_name, url, record_path, max_duration, max_duration_str, retry_interval, copy_to_test, test_path, extra.get("dias_plataforma"), schedule, platform_configs)
        channels_with_platform = new_channels_with_platform

        progs = _programados_hoy(config, channels_with_platform)
        if not progs:
            log.info("Ningún canal programado para hoy. Esperando al próximo día...")
            time.sleep(check_interval)
            continue

        all_offline = True

        for channel, recorder in recorders.items():
            if recorder.is_recording:
                all_offline = False
                continue

            if recorder.finished:
                # La grabación terminó: comprobar si el canal sigue en directo.
                # - Sigue en directo (mismo directo aún abierto / corte de
                #   max_duration): no reanudamos, para no grabar dos veces.
                # - Ya está offline: se limpia la bandera para volver a vigilar
                #   y detectar un PRÓXIMO directo el mismo día.
                if recorder.is_live():
                    all_offline = False
                    continue
                log.info(f"[{channel}] Offline tras grabación, volviendo a vigilar...")
                recorder.finished = False

            prog = progs.get(channel)
            if not prog:
                continue

            if not is_after_time(prog["start_time"]):
                continue

            if recorder.is_live():
                all_offline = False
                log.info(f"[{channel}] ¡Directo detectado! ({recorder.platform_name})")
                if dry_run:
                    log.info(f"[{channel}] DRY-RUN: grabaría aquí")
                else:
                    keyword = recorder.get_live_keyword()
                    if keyword:
                        log.info(f"[{channel}] Keyword del directo: {keyword}")
                    if recorder.start(keyword):
                        monitor_thread = threading.Thread(
                            target=recorder.monitor,
                            daemon=True
                        )
                        monitor_thread.start()

        if all_offline and not any(r.is_recording for r in recorders.values()):
            log.info("Todos los canales offline. Esperando...")

        time.sleep(check_interval)

    for recorder in recorders.values():
        if recorder.is_recording:
            recorder.stop()

    log.info("=== TwitchRecorder finalizado ===")
