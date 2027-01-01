#!/usr/bin/env python3
"""Register one factory evidence pack. See README.md for the finish-job contract."""

import argparse
from contextlib import suppress
import http.client
import json
import os
from pathlib import Path
import re
import shlex
import sys
import time
from urllib.parse import urlsplit

DEFAULT_BASE = "https://chat.hedgetheapp.dev"
ALLOWED_ORIGINS = (DEFAULT_BASE, "https://stg.hedgetheapp.dev")
DECISION_ORDER = ("approve", "reject")
ENDPOINT = "/api/v1/factory/board-cards"
TOKEN_KEY = "FACTORY_INGEST_TOKEN"
TEST_TOKEN_KEY = "FACTORY_INGEST_TOKEN_TEST"
RETRY_DELAYS = (1, 2)  # Seconds after failures 1 and 2, at most 3 attempts.
TIMEOUT = 10
# Same whitespace as JavaScript String.trim() in the shared schema.
TRIM_CHARS = ("\t\n\v\f\r \xa0\u1680\u2028\u2029\u202f\u205f\u3000\ufeff"
              + "".join(map(chr, range(0x2000, 0x200B))))

INVALID_INPUT = 2
TOKEN_ERROR = 3
VALIDATION_ERROR = 4
UNAUTHORIZED = 5
CONFLICT = 6
RETRIES_EXHAUSTED = 7
UNEXPECTED_RESPONSE = 8


class InvalidField(ValueError):
    """Only pass static field names, never input values."""


def nonblank(value, field):
    if not isinstance(value, str) or not value.strip(TRIM_CHARS):
        raise InvalidField(field)
    return value.strip(TRIM_CHARS)


def positive_int(value, field):
    # z.number().int() requires a safe JS integer. Python bool is an int subclass.
    if type(value) is not int or not 1 <= value <= 2**53 - 1:
        raise InvalidField(field)
    return value


def decision_options(options):
    if options is None:
        return None
    if (not isinstance(options, list) or len(options) != 2
            or not all(isinstance(option, dict) for option in options)):
        raise InvalidField("decision_options")

    # The wire format has no id. Position carries the action instead.
    if any("id" in option for option in options):
        by_id = {}
        for option in options:
            action = option.get("id")
            if action not in DECISION_ORDER or action in by_id:
                raise InvalidField("decision_options")
            by_id[action] = option
        options = [by_id[action] for action in DECISION_ORDER]

    result = []
    for option in options:
        label = option.get("label")
        description = option.get("description", option.get("id"))
        nonblank(label, "decision_options")
        nonblank(description, "decision_options")
        result.append({"label": label, "description": description})
    return result


def registration(pack):
    """Mirror factory-ingest registrationSchema, including its explicit round."""
    if not isinstance(pack, dict):
        raise InvalidField("body")
    if pack.get("verdict") not in ("PASS", "DESIGN_NG", "ESCALATED"):
        raise InvalidField("verdict")
    task = nonblank(pack.get("task_id"), "task_id")
    if len(task.encode("utf-16-le")) > 240 * 2 or re.search(r"[\x00-\x1f\x7f]", task):
        raise InvalidField("task_id")
    sha = pack.get("head_sha")
    if not isinstance(sha, str) or not re.fullmatch(r"(?:[0-9a-f]{40}|[0-9a-f]{64})", sha, re.I):
        raise InvalidField("head_sha")
    if pack.get("ci_status") not in ("green", "red", "pending"):
        raise InvalidField("ci_status")
    lines = pack.get("summary_lines")
    if not isinstance(lines, list) or len(lines) > 5:
        raise InvalidField("summary_lines")
    lines = [nonblank(line, "summary_lines") for line in lines]
    if any("\r" in line or "\n" in line for line in lines):
        raise InvalidField("summary_lines")
    pr = pack.get("pr_number")
    ref = pack.get("evidence_ref")
    return {
        "task_id": task,
        "head_sha": sha.lower(),
        "round": positive_int(pack.get("round"), "round"),
        "pr_number": None if pr is None else positive_int(pr, "pr_number"),
        "verdict": pack["verdict"],
        "ci_status": pack["ci_status"],
        "summary_lines": lines,
        "decision_options": decision_options(pack.get("decision_options")),
        "evidence_ref": None if ref is None else nonblank(ref, "evidence_ref"),
    }


def read_token(env_file):
    if TOKEN_KEY in os.environ:
        return os.environ[TOKEN_KEY]
    # Parse only the requested assignment. Never execute or expand shell input.
    with env_file.expanduser().open(encoding="utf-8") as source:
        for line in source:
            match = re.match(r"\s*(?:export\s+)?FACTORY_INGEST_TOKEN\s*=(.*)", line)
            if match:
                values = shlex.split(match.group(1), comments=True)
                return values[0] if len(values) == 1 else ""
    return ""


def parse_base(url, allow_loopback=False):
    # Check the raw input before urlsplit can discard controls or empty ?/#.
    if not allow_loopback:
        for origin in ALLOWED_ORIGINS:
            if url in (origin, origin + "/", origin + ":443", origin + ":443/"):
                return urlsplit(url)
    elif re.fullmatch(
        r"https?://(?:127\.0\.0\.1|\[::1\]|localhost)(?::[0-9]+)?/?", url
    ):
        base = urlsplit(url)
        if base.port != 0:  # Accessing .port also rejects out-of-range ports.
            return base
    raise ValueError


def post(base, body, token):
    # One direct request. Never follow a redirect with the Bearer header.
    connection = http.client.HTTPSConnection if base.scheme == "https" else http.client.HTTPConnection
    conn = connection(base.hostname, base.port, timeout=TIMEOUT)
    response = None
    try:
        conn.request("POST", ENDPOINT, body, {
            "Authorization": "Bearer " + token,
            "Content-Type": "application/json",
        })
        response = conn.getresponse()
        status = response.status
        if status in (200, 201):
            return status, response.read()
        if status == 400:
            # A broken diagnostic body must not trigger a retry.
            with suppress(OSError, http.client.HTTPException):
                return status, response.read()
        return status, b""
    finally:
        # Cleanup must not mask the HTTP result or the original request error.
        if response is not None:
            with suppress(Exception):
                response.close()
        with suppress(Exception):
            conn.close()


def fail(code, message):
    print(message, file=sys.stderr)
    return code


def handle_response(status, data, token, fields):
    if status == 409:
        return fail(CONFLICT, "HTTP 409 fingerprint_mismatch: manual review required")
    if status == 401:
        return fail(UNAUTHORIZED, "HTTP 401 unauthorized: check credentials")
    try:
        result = json.loads(data)
    except (ValueError, RecursionError):
        result = None
    if status == 400:
        field = result.get("field") if isinstance(result, dict) else None
        if not isinstance(field, str) or (field != "body" and field not in fields) or token in field:
            field = "unknown"
        return fail(VALIDATION_ERROR, f"HTTP 400 validation_error field={field}")
    if status in (200, 201) and isinstance(result, dict) and result.get("registered") is True:
        ids = {key: result.get(key) for key in ("id", "case_id")}
        if all(isinstance(v, str) and v.strip() and token not in v for v in ids.values()):
            print(json.dumps({"registered": True, **ids}))
            return 0
    return fail(UNEXPECTED_RESPONSE, f"HTTP {status}: unexpected registration response")


def deliver(base, body, token, fields):
    # The worker deduplicates (task_id, head_sha, round). Reuse identical bytes.
    for attempt in range(len(RETRY_DELAYS) + 1):
        try:
            status, data = post(base, body, token)
        except http.client.InvalidURL:
            return fail(INVALID_INPUT, "invalid request URL")
        except (OSError, http.client.HTTPException):
            reason = "network error"
        else:
            if not 500 <= status < 600:
                return handle_response(status, data, token, fields)
            reason = f"HTTP {status}"
        if attempt < len(RETRY_DELAYS):
            time.sleep(RETRY_DELAYS[attempt])
    return fail(RETRIES_EXHAUSTED, f"{reason}: retry limit reached")


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__, allow_abbrev=False)
    parser.add_argument("payload", type=Path, help="one UTF-8 JSON file")
    parser.add_argument("--base-url", default=DEFAULT_BASE, help="worker origin (default: %(default)s)")
    parser.add_argument("--allow-loopback", action="store_true",
                        help=f"require a loopback --base-url and use only {TEST_TOKEN_KEY}")
    parser.add_argument("--env-file", type=Path, default="~/factory/.env",
                        help="production or staging only (default: %(default)s)")
    parser.add_argument("--dry-run", action="store_true", help="print the validated payload without POST")
    args = parser.parse_args(argv)

    try:
        base = parse_base(args.base_url, args.allow_loopback)
    except ValueError:
        if args.allow_loopback:
            return fail(INVALID_INPUT, "--allow-loopback requires a loopback --base-url")
        return fail(INVALID_INPUT, "invalid --base-url: use production, staging or --allow-loopback for tests")
    try:
        payload = registration(json.loads(args.payload.read_text(encoding="utf-8")))
        body = json.dumps(payload, ensure_ascii=False)
        encoded = body.encode("utf-8")
    except InvalidField as error:
        return fail(INVALID_INPUT, f"invalid or ineligible field={error}")
    except (OSError, ValueError, RecursionError):
        return fail(INVALID_INPUT, "cannot read a valid UTF-8 JSON payload")
    if args.allow_loopback:
        token = os.environ.get(TEST_TOKEN_KEY, "")
    else:
        try:
            token = read_token(args.env_file)
        except (OSError, ValueError, RuntimeError):
            token = ""
    if not args.dry_run and not re.fullmatch(r"[A-Za-z0-9._~+/-]+=*", token):
        key = TEST_TOKEN_KEY if args.allow_loopback else TOKEN_KEY
        return fail(TOKEN_ERROR, f"{key} missing, empty or invalid")
    if token and token in body:
        return fail(INVALID_INPUT, "credential found in payload")
    if args.dry_run:
        print(body)
        return 0
    return deliver(base, encoded, token, payload.keys())


if __name__ == "__main__":
    sys.exit(main())
