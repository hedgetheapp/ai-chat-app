#!/usr/bin/env python3
"""Runner watchdog for a Linux host with procfs."""

import argparse
from contextlib import contextmanager
from datetime import datetime, timezone
import fcntl
import json
import math
import os
from pathlib import Path
import signal
import subprocess
import sys
import tempfile
import time


BOOT_ID_PATH = Path("/proc/sys/kernel/random/boot_id")
UUID_PATH = Path("/proc/sys/kernel/random/uuid")

IDENTITY = "runner.identity.json"
HEARTBEAT = "runner.heartbeat.json"
BREAKER = "watchdog.breaker.json"
RESERVATION = "watchdog.start-reservation.json"
BREAKER_VERSION = 2
SENT_WAKES_LIMIT = 16
WAKE_KINDS = ("breaker_tripped", "stop_unconfirmed")


def utc_now():
    return datetime.now(timezone.utc)


def iso(value):
    if value is None:
        return None
    return value.astimezone(timezone.utc).isoformat(
        timespec="seconds"
    ).replace("+00:00", "Z")


def iso_ms(value):
    if value is None:
        return None
    return value.astimezone(timezone.utc).isoformat(
        timespec="milliseconds"
    ).replace("+00:00", "Z")


def timestamp(value):
    if not isinstance(value, str):
        return None
    if value.endswith("Z"):
        value = value[:-1] + "+00:00"
    try:
        parsed = datetime.fromisoformat(value)
        if parsed.utcoffset() is None:
            return None
        return parsed.astimezone(timezone.utc)
    except (ValueError, OverflowError):
        return None


def baseline_timestamp(value):
    parsed = timestamp(value)
    if parsed is None:
        return None
    return parsed.replace(microsecond=0)


def required_timestamp(value):
    parsed = timestamp(value)
    if parsed is None:
        raise ValueError("invalid watchdog state timestamp")
    return parsed


def newer(current, baseline):
    return current is not None and (baseline is None or current > baseline)


def kernel_value(path):
    try:
        return path.read_text(encoding="ascii").strip() or None
    except (OSError, UnicodeError):
        return None


def new_id():
    return kernel_value(UUID_PATH) or f"{time.time_ns()}-{os.getpid()}"


def read_json(path):
    with path.open(encoding="utf-8") as handle:
        value = json.load(handle)
    if not isinstance(value, dict):
        raise ValueError(f"{path.name} must contain a JSON object")
    return value


def optional_state(path):
    try:
        return read_json(path)
    except FileNotFoundError:
        return None


def sync_directory(path):
    fd = os.open(path, os.O_RDONLY | os.O_DIRECTORY)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def write_json(path, value):
    temporary = None
    try:
        with tempfile.NamedTemporaryFile(
            mode="w",
            encoding="utf-8",
            dir=path.parent,
            prefix=f".{path.name}.",
            delete=False,
        ) as handle:
            temporary = Path(handle.name)
            json.dump(value, handle, ensure_ascii=False, allow_nan=False)
            handle.write("\n")
            handle.flush()
            os.fsync(handle.fileno())
        os.replace(temporary, path)
        temporary = None
        sync_directory(path.parent)
    finally:
        if temporary is not None:
            temporary.unlink(missing_ok=True)


def remove_state(path):
    path.unlink()
    sync_directory(path.parent)


@contextmanager
def watchdog_lock(directory):
    with (directory / "watchdog.lock").open("a", encoding="utf-8") as handle:
        try:
            fcntl.flock(handle.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            yield False
            return
        yield True
        # Closing the descriptor, including on exceptions, releases the lock.


def read_identity(directory):
    try:
        return read_json(directory / IDENTITY)
    except (OSError, ValueError):
        return None


def proc_stat(pid):
    """Return (state_bytes, start_ticks) or None if absent; raise on error."""
    try:
        stat = (Path("/proc") / str(pid) / "stat").read_bytes()
    except (FileNotFoundError, ProcessLookupError):
        return None

    # The first token after comm is field 3 (state). Field 22 has index 19.
    end_comm = stat.rfind(b")")
    if end_comm < 0:
        raise ValueError(f"invalid /proc/{pid}/stat")
    fields = stat[end_comm + 1:].split()
    if len(fields) <= 19:
        raise ValueError(f"invalid /proc/{pid}/stat")
    return fields[0], int(fields[19])


def proc_state(pid, ticks):
    try:
        info = proc_stat(pid)
    except (OSError, ValueError):
        return "unknown"
    if info is None:
        return "absent"
    state, start_ticks = info
    if state == b"Z" or start_ticks != ticks:
        return "absent"
    return "alive"


def classify_identity(directory):
    try:
        identity = read_json(directory / IDENTITY)
    except FileNotFoundError:
        return "absent", None
    except (OSError, ValueError):
        return "unknown", None

    boot_id = kernel_value(BOOT_ID_PATH)
    if not boot_id:
        return "unknown", None

    identity_boot = identity.get("boot_id")
    if not isinstance(identity_boot, str) or not identity_boot:
        return "unknown", None
    if boot_id != identity_boot:
        return "absent", None

    pid = identity.get("pid")
    ticks = identity.get("proc_start_ticks")
    if type(pid) is not int or pid <= 0 or type(ticks) is not int or ticks < 0:
        return "unknown", None

    state = proc_state(pid, ticks)
    if state == "alive":
        return "alive", identity
    return state, None


def heartbeat(directory):
    """Return (parsed ts, mtime), both from the same open file."""
    try:
        with (directory / HEARTBEAT).open(encoding="utf-8") as handle:
            modified = os.fstat(handle.fileno()).st_mtime
            try:
                value = json.load(handle)
            except ValueError:
                value = None
    except FileNotFoundError:
        return None, None

    parsed = timestamp(value.get("ts")) if isinstance(value, dict) else None
    return parsed, datetime.fromtimestamp(modified, timezone.utc)


def heartbeat_age(sample):
    parsed, modified = sample
    observed = parsed or modified
    if observed is None:
        return None
    return (utc_now() - observed).total_seconds()


def load_breaker(directory):
    state = optional_state(directory / BREAKER)
    if state is None:
        return {
            "version": BREAKER_VERSION,
            "attempts": [],
            "tripped": None,
            "pending_wakes": [],
            "sent_wakes": [],
            "pending_start": None,
            "resets": [],
        }

    if type(state["version"]) is not int or state["version"] != BREAKER_VERSION:
        raise ValueError("unsupported watchdog breaker version")

    for key in ("attempts", "resets"):
        if not isinstance(state[key], list):
            raise ValueError(f"invalid watchdog breaker field: {key}")
        for entry in state[key]:
            required_timestamp(entry["at"])

    for key in ("tripped", "pending_start"):
        entry = state[key]
        if entry is not None:
            required_timestamp(entry["at"])
            if not isinstance(entry["id"], str) or not entry["id"]:
                raise ValueError(f"invalid watchdog breaker ID: {key}")

    for key in ("pending_wakes", "sent_wakes"):
        if not isinstance(state[key], list):
            raise ValueError(f"invalid watchdog breaker field: {key}")
        for entry in state[key]:
            required_timestamp(entry["at"])
            if not isinstance(entry["id"], str) or not entry["id"]:
                raise ValueError(f"invalid watchdog breaker ID: {key}")
            if entry["kind"] not in WAKE_KINDS:
                raise ValueError(f"invalid wake kind in {key}")

    return state


def save_breaker(directory, state):
    write_json(directory / BREAKER, state)


def load_reservation(directory):
    reservation = optional_state(directory / RESERVATION)
    if reservation is not None:
        required_timestamp(reservation["requested_at"])
        for key in ("baseline_heartbeat_ts", "baseline_identity_started_at"):
            if reservation[key] is not None:
                required_timestamp(reservation[key])
    return reservation


def clear_reservation(directory, reservation, identity, heartbeat_ts):
    if reservation is None or identity is None:
        return
    started = baseline_timestamp(identity.get("started_at"))
    baseline_start = timestamp(reservation["baseline_identity_started_at"])
    baseline_heartbeat = timestamp(reservation["baseline_heartbeat_ts"])
    if newer(started, baseline_start) and newer(
        baseline_timestamp_value(heartbeat_ts), baseline_heartbeat
    ):
        remove_state(directory / RESERVATION)


def baseline_timestamp_value(value):
    return value.replace(microsecond=0) if value is not None else None


def reserve_start(directory):
    if optional_state(directory / RESERVATION) is not None:
        return
    heartbeat_ts, _ = heartbeat(directory)
    identity = read_identity(directory) or {}
    write_json(directory / RESERVATION, {
        "requested_at": iso(utc_now()),
        "baseline_heartbeat_ts": iso(heartbeat_ts),
        "baseline_identity_started_at": iso(timestamp(identity.get("started_at"))),
    })


def reset_breaker(directory):
    state = load_breaker(directory)
    state["tripped"] = None
    state["attempts"] = []
    state["resets"].append({"at": iso(utc_now())})
    save_breaker(directory, state)


def queue_wake(state, event_id, kind, at):
    for entry in state["pending_wakes"]:
        if entry["id"] == event_id:
            return False
    for entry in state["sent_wakes"]:
        if entry["id"] == event_id:
            return False
    state["pending_wakes"].append({"id": event_id, "kind": kind, "at": at})
    return True


def retain_wake(directory, state, event_id, kind, at):
    if queue_wake(state, event_id, kind, at):
        save_breaker(directory, state)


def send_pending(directory, state, wake_command):
    if not wake_command:
        return
    while state["pending_wakes"]:
        pending = state["pending_wakes"][0]
        env = os.environ.copy()
        env.update(WAKE_ID=pending["id"], WAKE_KIND=pending["kind"])
        try:
            result = subprocess.run(
                ["bash", "-c", wake_command],
                env=env,
                stdin=subprocess.DEVNULL,
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
                close_fds=True,
                timeout=10,
                check=False,
            )
        except subprocess.TimeoutExpired:
            return
        if result.returncode != 0:
            return
        state["pending_wakes"].pop(0)
        state["sent_wakes"].append(pending)
        if len(state["sent_wakes"]) > SENT_WAKES_LIMIT:
            state["sent_wakes"] = state["sent_wakes"][-SENT_WAKES_LIMIT:]
        save_breaker(directory, state)


def stop_unconfirmed_wake_id(identity):
    return (
        f"stop-unconfirmed:{identity['boot_id']}:"
        f"{identity['pid']}:{identity['proc_start_ticks']}"
    )


def stop_runner(directory, identity, timeout):
    """Return True when the original process may be treated as absent."""
    pid = identity["pid"]
    ticks = identity["proc_start_ticks"]
    pidfd = None
    try:
        if hasattr(os, "pidfd_open") and hasattr(signal, "pidfd_send_signal"):
            try:
                pidfd = os.pidfd_open(pid)
            except ProcessLookupError:
                return True
            except OSError as exc:
                # Python can expose pidfd APIs on a kernel without pidfd support.
                import errno
                if exc.errno != errno.ENOSYS:
                    raise

        current_state, current_identity = classify_identity(directory)
        if current_state == "unknown":
            return False
        if current_state == "absent" or current_identity != identity:
            return True
        try:
            if pidfd is None:
                os.kill(pid, signal.SIGTERM)
            else:
                signal.pidfd_send_signal(pidfd, signal.SIGTERM)
        except ProcessLookupError:
            return True

        deadline = time.monotonic() + timeout
        while True:
            if proc_state(pid, ticks) == "absent":
                return True
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                return False
            time.sleep(min(0.2, remaining))
    finally:
        if pidfd is not None:
            os.close(pidfd)


def wait_for_progress(directory, before, timeout):
    deadline = time.monotonic() + timeout
    while True:
        current, _ = heartbeat(directory)
        if newer(current, before):
            return current
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            return None
        time.sleep(min(0.5, remaining))


def prune_attempts(state, now, window):
    state["attempts"] = [
        attempt for attempt in state["attempts"]
        if (now - required_timestamp(attempt["at"])).total_seconds()
        <= window
    ]


def can_start_runner(directory, state, config):
    """Return True if a new start is allowed; otherwise handle wake/trip."""
    tripped = state["tripped"]
    if tripped is not None:
        retain_wake(directory, state, tripped["id"], "breaker_tripped", tripped["at"])
        send_pending(directory, state, config["wake"])
        return False

    now = utc_now()
    prune_attempts(state, now, config["window"])
    if len(state["attempts"]) >= config["max_attempts"]:
        trip = {"id": new_id(), "at": iso(now)}
        state["tripped"] = trip
        queue_wake(state, trip["id"], "breaker_tripped", trip["at"])
        save_breaker(directory, state)
        send_pending(directory, state, config["wake"])
        return False

    if not config["start"]:
        # 起動コマンド未設定は「起動無効」の構成として扱い、試行にも数えない。
        send_pending(directory, state, config["wake"])
        return False

    return True


def start_runner(directory, state, reservation, config):
    tripped = state["tripped"]
    if tripped is not None:
        retain_wake(directory, state, tripped["id"], "breaker_tripped", tripped["at"])
        send_pending(directory, state, config["wake"])
        return

    now = utc_now()
    pending_start = state["pending_start"]
    if pending_start is not None:
        elapsed = (now - required_timestamp(pending_start["at"])).total_seconds()
        if elapsed <= config["start_grace"]:
            send_pending(directory, state, config["wake"])
            return
        state["pending_start"] = None
        save_breaker(directory, state)

    prune_attempts(state, now, config["window"])
    if len(state["attempts"]) >= config["max_attempts"]:
        trip = {"id": new_id(), "at": iso(now)}
        state["tripped"] = trip
        queue_wake(state, trip["id"], "breaker_tripped", trip["at"])
        save_breaker(directory, state)
        send_pending(directory, state, config["wake"])
        return

    if not config["start"]:
        # 起動コマンド未設定は「起動無効」の構成として扱い、試行にも数えない。
        send_pending(directory, state, config["wake"])
        return

    attempt_id = new_id()
    attempt_at = iso_ms(now)
    before, _ = heartbeat(directory)
    state["attempts"].append({"id": attempt_id, "at": attempt_at})
    state["pending_start"] = {"id": attempt_id, "at": attempt_at}
    save_breaker(directory, state)

    with (directory / "runner.out.log").open("ab") as output:
        subprocess.Popen(
            ["bash", "-c", config["start"]],
            stdin=subprocess.DEVNULL,
            stdout=output,
            stderr=subprocess.STDOUT,
            start_new_session=True,
            close_fds=True,
        )

    progressed = wait_for_progress(directory, before, config["progress_wait"])
    if progressed is not None:
        state["pending_start"] = None
        save_breaker(directory, state)
        if reservation is not None:
            current_state, current_identity = classify_identity(directory)
            if current_state == "alive":
                clear_reservation(directory, reservation, current_identity, progressed)
    send_pending(directory, state, config["wake"])


def poll(directory, config):
    state = load_breaker(directory)
    identity_state, identity = classify_identity(directory)
    if identity_state == "unknown":
        send_pending(directory, state, config["wake"])
        return

    reservation = load_reservation(directory)
    if identity_state == "alive":
        if state["pending_start"] is not None:
            state["pending_start"] = None
            save_breaker(directory, state)

        sample = heartbeat(directory)
        age = heartbeat_age(sample)
        if age is None:
            # heartbeat ファイルがまだ無い起動直後は、identity の開始時刻で鮮度を見る。
            started = timestamp(identity.get("started_at"))
            if started is not None:
                age = (utc_now() - started).total_seconds()
        if age is not None and age <= config["stale"]:
            clear_reservation(directory, reservation, identity, sample[0])
            send_pending(directory, state, config["wake"])
            return

        if not can_start_runner(directory, state, config):
            return

        if not stop_runner(directory, identity, config["stop_confirm"]):
            retain_wake(
                directory,
                state,
                stop_unconfirmed_wake_id(identity),
                "stop_unconfirmed",
                iso(utc_now()),
            )
            send_pending(directory, state, config["wake"])
            return

    start_runner(directory, state, reservation, config)


def status(directory):
    identity_state, _ = classify_identity(directory)
    print(json.dumps({
        "breaker": load_breaker(directory),
        "runner_alive": identity_state == "alive",
        "heartbeat_age_sec": heartbeat_age(heartbeat(directory)),
        "start_reserved": (directory / RESERVATION).exists(),
    }, ensure_ascii=False, allow_nan=False))


def seconds_setting(name, default):
    value = float(os.environ.get(name, str(default)))
    if not math.isfinite(value) or value < 0:
        raise ValueError(f"{name} must be a finite, non-negative number")
    return value


def poll_config():
    max_attempts = int(os.environ.get("WATCHDOG_BREAKER_MAX_ATTEMPTS", "4"))
    if max_attempts < 1:
        raise ValueError("WATCHDOG_BREAKER_MAX_ATTEMPTS must be a positive integer")
    return {
        "start": os.environ.get("WATCHDOG_RUNNER_START_CMD"),
        "wake": os.environ.get("WATCHDOG_WAKE_CMD"),
        "stale": seconds_setting("WATCHDOG_STALE_SEC", 180),
        "window": seconds_setting("WATCHDOG_BREAKER_WINDOW_SEC", 600),
        "max_attempts": max_attempts,
        "progress_wait": seconds_setting("WATCHDOG_PROGRESS_WAIT_SEC", 30),
        "stop_confirm": seconds_setting("WATCHDOG_STOP_CONFIRM_SEC", 10),
        "start_grace": seconds_setting("WATCHDOG_START_GRACE_SEC", 120),
    }


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "command", nargs="?", choices=("reserve-start", "reset-breaker", "status")
    )
    args = parser.parse_args()

    try:
        directory_value = os.environ.get("WATCHDOG_STATE_DIR")
        if not directory_value:
            raise ValueError("WATCHDOG_STATE_DIR is required")
        directory = Path(directory_value)
        if args.command == "status":
            status(directory)
            return 0

        directory.mkdir(parents=True, exist_ok=True)
        with watchdog_lock(directory) as acquired:
            if not acquired:
                return 0
            if args.command == "reserve-start":
                reserve_start(directory)
            elif args.command == "reset-breaker":
                reset_breaker(directory)
            else:
                poll(directory, poll_config())
        return 0
    except Exception as exc:
        message = " ".join(str(exc).splitlines())
        print(f"watchdog: {type(exc).__name__}: {message}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    sys.exit(main())
