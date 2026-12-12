#!/usr/bin/env python3
"""Scenario tests for ops/watchdog/watchdog.py (CLI black-box tests)."""

from datetime import datetime, timezone
import json
import os
from pathlib import Path
import shlex
import signal
import subprocess
import sys
import tempfile
import time
import unittest


WATCHDOG_PY = Path(__file__).resolve().parent / "watchdog.py"
BOOT_ID_PATH = Path("/proc/sys/kernel/random/boot_id")

FAKE_RUNNER_SCRIPT = r'''#!/usr/bin/env python3
"""Fake runner for watchdog scenario tests."""

from datetime import datetime, timezone
import json
import os
from pathlib import Path
import signal
import sys
import tempfile
import time


def utc_iso():
    return datetime.now(timezone.utc).isoformat().replace("+00:00", "Z")


def read_boot_id():
    return Path("/proc/sys/kernel/random/boot_id").read_text(encoding="ascii").strip()


def read_start_ticks(pid):
    stat = Path(f"/proc/{pid}/stat").read_bytes()
    end_comm = stat.rfind(b")")
    fields = stat[end_comm + 1:].split()
    return int(fields[19])


def write_json_atomic(path, data):
    tmp = None
    try:
        with tempfile.NamedTemporaryFile(
            mode="w",
            encoding="utf-8",
            dir=path.parent,
            prefix=f".{path.name}.",
            delete=False,
        ) as handle:
            tmp = Path(handle.name)
            json.dump(data, handle)
            handle.write("\n")
            handle.flush()
        os.replace(tmp, path)
        tmp = None
    finally:
        if tmp is not None:
            tmp.unlink(missing_ok=True)


def main():
    state_dir = Path(os.environ["WATCHDOG_STATE_DIR"])
    mode = os.environ.get("FAKE_RUNNER_MODE", "normal")
    pid = os.getpid()

    if mode == "stubborn":
        signal.signal(signal.SIGTERM, signal.SIG_IGN)

    # Record PID for reliable test cleanup.
    with (state_dir / "fake_pids.log").open("a", encoding="utf-8") as handle:
        handle.write(f"{pid}\n")
        handle.flush()

    identity = {
        "boot_id": read_boot_id(),
        "pid": pid,
        "proc_start_ticks": read_start_ticks(pid),
        "started_at": utc_iso(),
    }
    write_json_atomic(state_dir / "runner.identity.json", identity)

    heartbeat_path = state_dir / "runner.heartbeat.json"
    write_json_atomic(heartbeat_path, {"ts": utc_iso()})

    if mode in ("stale", "stubborn"):
        while True:
            time.sleep(0.5)
    else:
        while True:
            time.sleep(0.2)
            write_json_atomic(heartbeat_path, {"ts": utc_iso()})


if __name__ == "__main__":
    main()
'''


def read_proc_start_ticks(pid):
    try:
        stat = Path(f"/proc/{pid}/stat").read_bytes()
    except (FileNotFoundError, ProcessLookupError):
        return None
    end_comm = stat.rfind(b")")
    if end_comm < 0:
        return None
    fields = stat[end_comm + 1:].split()
    if len(fields) <= 19:
        return None
    return int(fields[19])


def is_pid_alive(pid, expected_ticks=None):
    ticks = read_proc_start_ticks(pid)
    if ticks is None:
        return False
    if expected_ticks is not None and ticks != expected_ticks:
        return False
    # Treat zombie processes as not alive.
    try:
        stat = Path(f"/proc/{pid}/stat").read_bytes()
        end_comm = stat.rfind(b")")
        state = stat[end_comm + 1:].split()[0]
        if state == b"Z":
            return False
    except (FileNotFoundError, ProcessLookupError, IndexError):
        return False
    return True


def parse_iso(value):
    if value.endswith("Z"):
        value = value[:-1] + "+00:00"
    return datetime.fromisoformat(value).astimezone(timezone.utc)


def wait_until(predicate, timeout=5.0, interval=0.1, description="condition"):
    deadline = time.monotonic() + timeout
    while True:
        result = predicate()
        if result:
            return result
        if time.monotonic() >= deadline:
            raise AssertionError(f"Timed out waiting for {description}")
        time.sleep(interval)


class WatchdogScenarioTest(unittest.TestCase):
    def setUp(self):
        self._tmpdir = tempfile.TemporaryDirectory(prefix="watchdog-test-")
        self.tmp_path = Path(self._tmpdir.name)
        self.state_dir = self.tmp_path / "state"
        self.state_dir.mkdir(parents=True, exist_ok=True)

        self.fake_runner_path = self.tmp_path / "fake_runner.py"
        self.fake_runner_path.write_text(FAKE_RUNNER_SCRIPT, encoding="utf-8")
        self.fake_runner_path.chmod(0o755)

        self._spawned_procs = []

    def tearDown(self):
        # Terminate any directly spawned helper processes (e.g., flock holder, fake runner).
        for proc in self._spawned_procs:
            if proc.poll() is None:
                try:
                    proc.kill()
                except ProcessLookupError:
                    pass
                try:
                    proc.wait(timeout=5)
                except subprocess.TimeoutExpired:
                    pass
            for stream in (proc.stdin, proc.stdout, proc.stderr):
                if stream is not None:
                    stream.close()

        # Clean up any fake runner processes started by watchdog.
        pids_to_kill = set()
        pid_log = self.state_dir / "fake_pids.log"
        if pid_log.exists():
            for line in pid_log.read_text(encoding="utf-8").splitlines():
                line = line.strip()
                if line.isdigit():
                    pids_to_kill.add(int(line))

        identity = self.read_json_optional("runner.identity.json")
        if isinstance(identity, dict) and isinstance(identity.get("pid"), int):
            pids_to_kill.add(identity["pid"])

        for pid in pids_to_kill:
            if pid == os.getpid() or pid <= 1:
                continue
            self._force_kill_pid(pid)

        self._tmpdir.cleanup()

    def _force_kill_pid(self, pid, expected_ticks=None):
        if not is_pid_alive(pid, expected_ticks):
            return
        try:
            os.kill(pid, signal.SIGKILL)
        except ProcessLookupError:
            return
        wait_until(
            lambda: not is_pid_alive(pid, expected_ticks),
            timeout=5.0,
            interval=0.05,
            description=f"pid {pid} to exit",
        )

    def make_env(self, **overrides):
        env = os.environ.copy()
        # Clear any pre-existing watchdog env vars from the host.
        for key in list(env):
            if key.startswith("WATCHDOG_") or key == "FAKE_RUNNER_MODE":
                del env[key]

        start_cmd = f"exec {shlex.quote(sys.executable)} {shlex.quote(str(self.fake_runner_path))}"
        env.update({
            "WATCHDOG_STATE_DIR": str(self.state_dir),
            "WATCHDOG_RUNNER_START_CMD": start_cmd,
            "WATCHDOG_STALE_SEC": "2",
            "WATCHDOG_STOP_CONFIRM_SEC": "2",
            "WATCHDOG_PROGRESS_WAIT_SEC": "3",
            "WATCHDOG_BREAKER_WINDOW_SEC": "600",
            "WATCHDOG_BREAKER_MAX_ATTEMPTS": "4",
            "FAKE_RUNNER_MODE": "normal",
        })
        for key, value in overrides.items():
            if value is None:
                env.pop(key, None)
            else:
                env[key] = str(value)
        return env

    def run_watchdog(self, *args, env=None, timeout=15):
        if env is None:
            env = self.make_env()
        return subprocess.run(
            [sys.executable, str(WATCHDOG_PY), *args],
            env=env,
            capture_output=True,
            text=True,
            timeout=timeout,
            check=False,
        )

    def read_json(self, filename):
        return json.loads((self.state_dir / filename).read_text(encoding="utf-8"))

    def read_json_optional(self, filename):
        path = self.state_dir / filename
        if not path.exists():
            return None
        try:
            return json.loads(path.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            return None

    def start_fake_runner_direct(self, mode="normal"):
        env = self.make_env(FAKE_RUNNER_MODE=mode)
        proc = subprocess.Popen(
            [sys.executable, str(self.fake_runner_path)],
            env=env,
            stdin=subprocess.DEVNULL,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
        )
        self._spawned_procs.append(proc)
        wait_until(
            lambda: (
                (ident := self.read_json_optional("runner.identity.json")) is not None
                and ident.get("pid") == proc.pid
                and self.read_json_optional("runner.heartbeat.json") is not None
            ),
            timeout=5.0,
            interval=0.1,
            description="direct fake runner to write identity and heartbeat",
        )
        return proc

    def wait_until_heartbeat_stale(self, min_age_sec=2.3):
        hb = self.read_json("runner.heartbeat.json")
        hb_ts = parse_iso(hb["ts"])
        wait_until(
            lambda: (datetime.now(timezone.utc) - hb_ts).total_seconds() >= min_age_sec,
            timeout=5.0,
            interval=0.1,
            description=f"heartbeat to become stale (>= {min_age_sec}s)",
        )

    # 1. 不在なら起動する
    def test_01_starts_runner_when_absent(self):
        result = self.run_watchdog()
        self.assertEqual(result.returncode, 0, msg=result.stderr)
        self.assertEqual(result.stdout, "")

        identity = self.read_json("runner.identity.json")
        self.assertTrue(
            is_pid_alive(identity["pid"], identity["proc_start_ticks"]),
            "Fake runner should be alive after poll",
        )

        breaker = self.read_json("watchdog.breaker.json")
        self.assertEqual(len(breaker["attempts"]), 1)

        first_hb = self.read_json("runner.heartbeat.json")
        first_ts = parse_iso(first_hb["ts"])
        wait_until(
            lambda: (
                (hb := self.read_json_optional("runner.heartbeat.json")) is not None
                and parse_iso(hb["ts"]) > first_ts
            ),
            timeout=5.0,
            interval=0.1,
            description="heartbeat timestamp to advance",
        )

    # 2. 健全なら何もしない
    def test_02_noop_when_healthy(self):
        res1 = self.run_watchdog()
        self.assertEqual(res1.returncode, 0, msg=res1.stderr)

        identity_before = self.read_json("runner.identity.json")
        breaker_before = self.read_json("watchdog.breaker.json")
        self.assertEqual(len(breaker_before["attempts"]), 1)

        res2 = self.run_watchdog()
        self.assertEqual(res2.returncode, 0, msg=res2.stderr)

        identity_after = self.read_json("runner.identity.json")
        breaker_after = self.read_json("watchdog.breaker.json")
        self.assertEqual(identity_after["pid"], identity_before["pid"])
        self.assertEqual(len(breaker_after["attempts"]), 1)
        self.assertTrue(
            is_pid_alive(identity_after["pid"], identity_after["proc_start_ticks"])
        )

    # 3. 陳腐化したら SIGTERM で入れ替える
    def test_03_replaces_stale_runner_with_sigterm(self):
        res1 = self.run_watchdog(env=self.make_env(FAKE_RUNNER_MODE="stale"))
        self.assertEqual(res1.returncode, 0, msg=res1.stderr)

        old_identity = self.read_json("runner.identity.json")
        old_pid = old_identity["pid"]
        old_ticks = old_identity["proc_start_ticks"]
        self.assertTrue(is_pid_alive(old_pid, old_ticks))
        self.assertEqual(len(self.read_json("watchdog.breaker.json")["attempts"]), 1)

        self.wait_until_heartbeat_stale()

        res2 = self.run_watchdog(env=self.make_env(FAKE_RUNNER_MODE="normal"))
        self.assertEqual(res2.returncode, 0, msg=res2.stderr)

        self.assertFalse(
            is_pid_alive(old_pid, old_ticks),
            "Stale runner should have been terminated by SIGTERM",
        )
        new_identity = self.read_json("runner.identity.json")
        self.assertNotEqual(new_identity["pid"], old_pid)
        self.assertTrue(
            is_pid_alive(new_identity["pid"], new_identity["proc_start_ticks"]),
            "Replacement runner should be alive",
        )
        self.assertEqual(len(self.read_json("watchdog.breaker.json")["attempts"]), 2)

    # 4. 停止を確認できなければ起動せず通知を保留する
    def test_04_retains_wake_when_stop_unconfirmed_and_flushes_on_success(self):
        proc = self.start_fake_runner_direct(mode="stubborn")
        old_identity = self.read_json("runner.identity.json")
        self.wait_until_heartbeat_stale()

        # First poll: WAKE_CMD fails -> no restart, pending_wake retained with stop_unconfirmed.
        res1 = self.run_watchdog(
            env=self.make_env(FAKE_RUNNER_MODE="normal", WATCHDOG_WAKE_CMD="exit 1")
        )
        self.assertEqual(res1.returncode, 0, msg=res1.stderr)

        self.assertIsNone(proc.poll(), "Stubborn runner should still be alive")
        self.assertEqual(self.read_json("runner.identity.json")["pid"], old_identity["pid"])

        breaker1 = self.read_json("watchdog.breaker.json")
        self.assertEqual(len(breaker1["attempts"]), 0)
        pending = breaker1["pending_wake"]
        self.assertIsNotNone(pending)
        self.assertEqual(pending["kind"], "stop_unconfirmed")
        wake_id = pending["id"]
        self.assertTrue(wake_id)

        # Second poll: WAKE_CMD succeeds and records WAKE_ID -> same ID sent, pending_wake cleared.
        wake_log = self.tmp_path / "wake_ids.log"
        wake_cmd = f'printf "%s %s\\n" "$WAKE_ID" "$WAKE_KIND" >> {shlex.quote(str(wake_log))}'
        res2 = self.run_watchdog(
            env=self.make_env(FAKE_RUNNER_MODE="normal", WATCHDOG_WAKE_CMD=wake_cmd)
        )
        self.assertEqual(res2.returncode, 0, msg=res2.stderr)

        self.assertEqual(self.read_json("runner.identity.json")["pid"], old_identity["pid"])
        breaker2 = self.read_json("watchdog.breaker.json")
        self.assertEqual(len(breaker2["attempts"]), 0)
        self.assertIsNone(breaker2["pending_wake"])

        lines = wake_log.read_text(encoding="utf-8").splitlines()
        self.assertEqual(lines, [f"{wake_id} stop_unconfirmed"])

    # 5. ブレーカー
    def test_05_breaker_trips_blocks_start_and_resets(self):
        fail_wake_env = self.make_env(WATCHDOG_WAKE_CMD="exit 1")

        # Accumulate 4 attempts by killing the fake runner between polls.
        for expected_attempts in range(1, 5):
            res = self.run_watchdog(env=fail_wake_env)
            self.assertEqual(res.returncode, 0, msg=res.stderr)

            identity = self.read_json("runner.identity.json")
            self.assertTrue(
                is_pid_alive(identity["pid"], identity["proc_start_ticks"])
            )
            breaker = self.read_json("watchdog.breaker.json")
            self.assertEqual(len(breaker["attempts"]), expected_attempts)
            self.assertIsNone(breaker["tripped"])

            self._force_kill_pid(identity["pid"], identity["proc_start_ticks"])

        last_pid = self.read_json("runner.identity.json")["pid"]

        # 5th poll: should trip breaker without starting runner, and retain pending_wake.
        res_trip = self.run_watchdog(env=fail_wake_env)
        self.assertEqual(res_trip.returncode, 0, msg=res_trip.stderr)

        self.assertEqual(self.read_json("runner.identity.json")["pid"], last_pid)
        breaker_tripped = self.read_json("watchdog.breaker.json")
        self.assertIsNotNone(breaker_tripped["tripped"])
        self.assertIsNotNone(breaker_tripped["pending_wake"])
        self.assertEqual(breaker_tripped["pending_wake"]["kind"], "breaker_tripped")
        self.assertEqual(
            breaker_tripped["pending_wake"]["id"],
            breaker_tripped["tripped"]["id"],
        )
        tripped_id = breaker_tripped["tripped"]["id"]

        # Poll with succeeding WAKE_CMD: pending_wake clears, tripped remains, still no start.
        wake_log = self.tmp_path / "breaker_wake.log"
        wake_cmd = f'printf "%s %s\\n" "$WAKE_ID" "$WAKE_KIND" >> {shlex.quote(str(wake_log))}'
        ok_wake_env = self.make_env(WATCHDOG_WAKE_CMD=wake_cmd)

        res_wake = self.run_watchdog(env=ok_wake_env)
        self.assertEqual(res_wake.returncode, 0, msg=res_wake.stderr)

        self.assertEqual(self.read_json("runner.identity.json")["pid"], last_pid)
        breaker_after_wake = self.read_json("watchdog.breaker.json")
        self.assertIsNone(breaker_after_wake["pending_wake"])
        self.assertIsNotNone(breaker_after_wake["tripped"])
        self.assertEqual(breaker_after_wake["tripped"]["id"], tripped_id)
        self.assertEqual(
            wake_log.read_text(encoding="utf-8").splitlines(),
            [f"{tripped_id} breaker_tripped"],
        )

        # Polling again while tripped still does not start a runner.
        res_still_tripped = self.run_watchdog(env=ok_wake_env)
        self.assertEqual(res_still_tripped.returncode, 0, msg=res_still_tripped.stderr)
        self.assertEqual(self.read_json("runner.identity.json")["pid"], last_pid)

        # reset-breaker clears tripped and attempts.
        res_reset = self.run_watchdog("reset-breaker", env=ok_wake_env)
        self.assertEqual(res_reset.returncode, 0, msg=res_reset.stderr)

        breaker_reset = self.read_json("watchdog.breaker.json")
        self.assertIsNone(breaker_reset["tripped"])
        self.assertEqual(breaker_reset["attempts"], [])
        self.assertEqual(len(breaker_reset["resets"]), 1)

        # Next poll starts the runner again.
        res_restart = self.run_watchdog(env=ok_wake_env)
        self.assertEqual(res_restart.returncode, 0, msg=res_restart.stderr)

        new_identity = self.read_json("runner.identity.json")
        self.assertNotEqual(new_identity["pid"], last_pid)
        self.assertTrue(
            is_pid_alive(new_identity["pid"], new_identity["proc_start_ticks"])
        )
        self.assertEqual(len(self.read_json("watchdog.breaker.json")["attempts"]), 1)

    # 6. 別ブートの identity は不在扱い
    def test_06_different_boot_id_treated_as_absent(self):
        current_boot_id = BOOT_ID_PATH.read_text(encoding="ascii").strip()
        other_boot_id = (
            "00000000-0000-0000-0000-000000000000"
            if current_boot_id != "00000000-0000-0000-0000-000000000000"
            else "11111111-1111-1111-1111-111111111111"
        )
        nonexistent_pid = 9999999
        self.assertFalse(is_pid_alive(nonexistent_pid))

        stale_identity = {
            "boot_id": other_boot_id,
            "pid": nonexistent_pid,
            "proc_start_ticks": 12345,
            "started_at": datetime.now(timezone.utc).isoformat().replace("+00:00", "Z"),
        }
        (self.state_dir / "runner.identity.json").write_text(
            json.dumps(stale_identity) + "\n", encoding="utf-8"
        )

        res = self.run_watchdog()
        self.assertEqual(res.returncode, 0, msg=res.stderr)

        new_identity = self.read_json("runner.identity.json")
        self.assertEqual(new_identity["boot_id"], current_boot_id)
        self.assertNotEqual(new_identity["pid"], nonexistent_pid)
        self.assertTrue(
            is_pid_alive(new_identity["pid"], new_identity["proc_start_ticks"])
        )
        self.assertEqual(len(self.read_json("watchdog.breaker.json")["attempts"]), 1)

    # 7. ロック競合では即終了する
    def test_07_lock_contention_exits_immediately_without_changes(self):
        lock_path = self.state_dir / "watchdog.lock"
        holder_code = (
            "import fcntl, sys, time\n"
            "f = open(sys.argv[1], 'a')\n"
            "fcntl.flock(f.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)\n"
            "print('LOCKED', flush=True)\n"
            "time.sleep(30)\n"
        )
        holder = subprocess.Popen(
            [sys.executable, "-c", holder_code, str(lock_path)],
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
        )
        self._spawned_procs.append(holder)

        ready_line = holder.stdout.readline().strip()
        self.assertEqual(ready_line, "LOCKED", "Lock holder failed to acquire flock")

        started = time.monotonic()
        res = self.run_watchdog()
        elapsed = time.monotonic() - started

        self.assertEqual(res.returncode, 0, msg=res.stderr)
        self.assertLess(elapsed, 2.0, "Contended poll should exit immediately")
        self.assertFalse((self.state_dir / "runner.identity.json").exists())
        self.assertFalse((self.state_dir / "runner.heartbeat.json").exists())
        self.assertFalse((self.state_dir / "watchdog.breaker.json").exists())

    # 8. 起動予約
    def test_08_reserve_start_clears_after_progress(self):
        res_reserve = self.run_watchdog("reserve-start")
        self.assertEqual(res_reserve.returncode, 0, msg=res_reserve.stderr)

        reservation_path = self.state_dir / "watchdog.start-reservation.json"
        self.assertTrue(reservation_path.exists())

        res_poll = self.run_watchdog()
        self.assertEqual(res_poll.returncode, 0, msg=res_poll.stderr)

        identity = self.read_json("runner.identity.json")
        self.assertTrue(
            is_pid_alive(identity["pid"], identity["proc_start_ticks"])
        )
        self.assertIsNotNone(self.read_json_optional("runner.heartbeat.json"))
        self.assertFalse(
            reservation_path.exists(),
            "Start reservation should be cleared after heartbeat progress",
        )


if __name__ == "__main__":
    unittest.main()
