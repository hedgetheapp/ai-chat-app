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


def utc_now():
    return datetime.now(timezone.utc)


def iso(value):
    if value is None:
        return None
    return value.astimezone(timezone.utc).isoformat(
        timespec="seconds"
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


def proc_start_ticks(pid):
    try:
        stat = (Path("/proc") / str(pid) / "stat").read_bytes()
    except (FileNotFoundError, ProcessLookupError):
        return None

    # The first token after comm is field 3. Field 22 has index 19.
    end_comm = stat.rfind(b")")
    fields = stat[end_comm + 1:].split()
    if end_comm < 0 or len(fields) <= 19:
        raise ValueError(f"invalid /proc/{pid}/stat")
    return int(fields[19])


def live_identity(directory):
    boot_id = kernel_value(BOOT_ID_PATH)
    identity = read_identity(directory)
    if identity is None:
        return None

    identity_boot = identity.get("boot_id")
    if boot_id and identity_boot and boot_id != identity_boot:
        return None

    pid = identity.get("pid")
    ticks = identity.get("proc_start_ticks")
    if type(pid) is not int or pid <= 0 or type(ticks) is not int or ticks < 0:
        return None
    return identity if proc_start_ticks(pid) == ticks else None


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
            "version": 1,
            "attempts": [],
            "tripped": None,
            "pending_wake": None,
            "resets": [],
        }

    if type(state["version"]) is not int or state["version"] != 1:
        raise ValueError("unsupported watchdog breaker version")

    for key in ("attempts", "resets"):
        if not isinstance(state[key], list):
            raise ValueError(f"invalid watchdog breaker field: {key}")
        for entry in state[key]:
            required_timestamp(entry["at"])

    for key in ("tripped", "pending_wake"):
        entry = state[key]
        if entry is not None:
            required_timestamp(entry["at"])
            if not isinstance(entry["id"], str) or not entry["id"]:
                raise ValueError(f"invalid watchdog breaker ID: {key}")

    pending = state["pending_wake"]
    if pending is not None and pending["kind"] not in (
        "breaker_tripped", "stop_unconfirmed"
    ):
        raise ValueError("invalid pending wake kind")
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


def retain_wake(directory, state, event_id, kind, at):
    if state["pending_wake"] is None:
        state["pending_wake"] = {"id": event_id, "kind": kind, "at": at}
        save_breaker(directory, state)


def send_pending(directory, state, wake_command):
    pending = state["pending_wake"]
    if pending is None or not wake_command:
        return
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
    state["pending_wake"] = None
    save_breaker(directory, state)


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

        if live_identity(directory) != identity:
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
            if proc_start_ticks(pid) != ticks:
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


def start_runner(directory, state, reservation, config):
    tripped = state["tripped"]
    if tripped is not None:
        retain_wake(directory, state, tripped["id"], "breaker_tripped", tripped["at"])
        send_pending(directory, state, config["wake"])
        return

    now = utc_now()
    state["attempts"] = [
        attempt for attempt in state["attempts"]
        if (now - required_timestamp(attempt["at"])).total_seconds()
        <= config["window"]
    ]
    if len(state["attempts"]) >= config["max_attempts"]:
        trip = {"id": new_id(), "at": iso(now)}
        state["tripped"] = trip
        if state["pending_wake"] is None:
            state["pending_wake"] = {**trip, "kind": "breaker_tripped"}
        save_breaker(directory, state)
        send_pending(directory, state, config["wake"])
        return

    if not config["start"]:
        # 起動コマンド未設定は「起動無効」の構成として扱い、試行にも数えない。
        send_pending(directory, state, config["wake"])
        return

    before, _ = heartbeat(directory)
    state["attempts"].append({"id": new_id(), "at": iso(now)})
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
    if reservation is not None and progressed is not None:
        clear_reservation(directory, reservation, live_identity(directory), progressed)
    send_pending(directory, state, config["wake"])


def poll(directory, config):
    state = load_breaker(directory)
    identity = live_identity(directory)
    reservation = load_reservation(directory)
    if identity is not None:
        sample = heartbeat(directory)
        age = heartbeat_age(sample)
        if age is None:
            # heartbeat ファイルがまだ無い起動直後は、identity の開始時刻で鮮度を見る。
            started = timestamp(identity.get("started_at"))
            if started is not None:
                age = (utc_now() - started).total_seconds()
        if age is not None and age <= config["stale"]:
            clear_reservation(directory, reservation, identity, sample[0] or sample[1])
            send_pending(directory, state, config["wake"])
            return

        if not stop_runner(directory, identity, config["stop_confirm"]):
            if state["pending_wake"] is None:
                retain_wake(
                    directory, state, new_id(), "stop_unconfirmed", iso(utc_now())
                )
            send_pending(directory, state, config["wake"])
            return

    start_runner(directory, state, reservation, config)


def status(directory):
    print(json.dumps({
        "breaker": load_breaker(directory),
        "runner_alive": live_identity(directory) is not None,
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
