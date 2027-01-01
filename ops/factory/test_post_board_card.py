"""Exercise the CLI and HTTP framing with an in-memory HTTP stub."""

from contextlib import redirect_stderr, redirect_stdout
from http.server import BaseHTTPRequestHandler
from io import BytesIO, StringIO
import json
import os
from pathlib import Path
import secrets
import unittest
from unittest.mock import Mock, patch

if __package__:
    from . import post_board_card as cli
else:
    import post_board_card as cli


RECEIPT = {"registered": True, "id": "evidence-1", "case_id": "case-1"}
MINIMAL = {
    "task_id": "W1-3-20270102",
    "head_sha": "ab" * 20,
    "round": 1,
    "verdict": "PASS",
    "ci_status": "green",
    "summary_lines": ["最終レビュー通過"],
}


class Stub(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def do_POST(self):
        body = self.rfile.read(int(self.headers["Content-Length"]))
        self.server.requests.append((self.path, self.headers, body))
        status, result = self.server.responses.pop(0) if self.server.responses else (418, {})
        if status is None:  # Drop the connection after receiving the request.
            return
        data = json.dumps(result).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(data)))
        if status == 302:
            self.send_header("Location", "/other")
        self.end_headers()
        self.wfile.write(data)


def memory_socket(server):
    """Pass http.client's exact request bytes to the same HTTP handler."""
    request, response = BytesIO(), BytesIO()
    client = Mock()
    client.sendall.side_effect = request.write

    def receive(mode):
        request.seek(0)
        peer = Mock()
        peer.makefile.return_value = request
        peer.sendall.side_effect = response.write
        Stub(peer, ("127.0.0.1", 0), server)
        response.seek(0)
        return response

    client.makefile.side_effect = receive
    return client


class PostBoardCardTest(unittest.TestCase):
    def setUp(self):
        self.server = Mock(requests=[], responses=[])
        self.url = "http://127.0.0.1:8080"
        sockets = patch("socket.create_connection", side_effect=lambda *a: memory_socket(self.server))
        sockets.start()
        self.addCleanup(sockets.stop)
        self.env_text = None
        self.token = secrets.token_urlsafe()
        self.operational_token = secrets.token_urlsafe()
        self.file_token = secrets.token_urlsafe()
        environment = patch.dict(os.environ, {
            "FACTORY_INGEST_TOKEN_TEST": self.token,
            "FACTORY_INGEST_TOKEN": self.operational_token,
            "HOME": str(Path(__file__).parent),
        }, clear=True)
        environment.start()
        self.addCleanup(environment.stop)
        self.pack = MINIMAL.copy()

    def invoke(self, *args, stub=True, raw_payload=None):
        payload = json.dumps(self.pack) if raw_payload is None else raw_payload
        stdout, stderr = StringIO(), StringIO()
        target = ["--base-url", self.url, "--allow-loopback"] if stub else []
        with redirect_stdout(stdout), redirect_stderr(stderr), patch("time.sleep") as sleep, \
                patch.object(Path, "read_text", return_value=payload), \
                patch.object(Path, "open", autospec=True) as self.open_env, \
                patch.object(cli, "read_token", wraps=cli.read_token) as self.read_operational:
            if self.env_text is None:
                self.open_env.side_effect = FileNotFoundError
            else:
                self.open_env.return_value = StringIO(self.env_text)
            self.code = cli.main(["pack.json", *target, *args])
        self.out, self.err = stdout.getvalue(), stderr.getvalue()
        self.delays = [call.args[0] for call in sleep.call_args_list]
        for secret in (self.token, self.operational_token, self.file_token):
            self.assertFalse(secret in self.out + self.err, "credential leaked to output")
        if stub or "--allow-loopback" in args:
            self.read_operational.assert_not_called()
            self.open_env.assert_not_called()

    def assert_no_post(self, code):
        self.assertEqual(self.code, code)
        self.assertFalse(self.server.requests)
        self.assertEqual(self.delays, [])

    def test_section_four_input_and_created_receipt(self):
        self.pack.update(
            title="タイトル", case_id="ignored", extra="ignored", head_sha="AB" * 20,
            pr_number=225, evidence_ref="https://example.invalid/pack",
            decision_options=[{"id": "approve", "label": "承認して次へ"},
                              {"id": "reject", "label": "差し戻す"}],
        )
        self.server.responses = [(201, {**RECEIPT, "debug": self.token})]
        self.invoke()
        self.assertEqual(self.code, 0)
        self.assertEqual(json.loads(self.out), RECEIPT)
        self.assertEqual(self.err, "")
        self.assertEqual(len(self.server.requests), 1)
        path, headers, body = self.server.requests[0]
        self.assertEqual(path, "/api/v1/factory/board-cards")
        self.assertTrue(headers.get_all("Authorization") == ["Bearer " + self.token])
        self.assertEqual(headers["Content-Type"], "application/json")
        self.assertFalse(self.token.encode() in body)
        self.assertEqual(json.loads(body), {
            **MINIMAL, "pr_number": 225, "evidence_ref": "https://example.invalid/pack",
            "decision_options": [{"label": "承認して次へ", "description": "approve"},
                                 {"label": "差し戻す", "description": "reject"}],
        })

    def test_replay_allowed_verdicts_and_nullable_defaults(self):
        for verdict, ci in (("PASS", "green"), ("DESIGN_NG", "red"), ("ESCALATED", "pending")):
            with self.subTest(verdict=verdict):
                self.pack.update(verdict=verdict, ci_status=ci, head_sha="a" * 64)
                self.server.responses = [(200, RECEIPT)]
                self.invoke()
                self.assertEqual(self.code, 0)
                self.assertEqual(json.loads(self.out), RECEIPT)
                self.assertEqual(json.loads(self.server.requests[-1][2]), {
                    **self.pack, "pr_number": None, "decision_options": None, "evidence_ref": None,
                })

    def test_dry_run_normalizes_without_credentials(self):
        del os.environ[cli.TOKEN_KEY]
        del os.environ[cli.TEST_TOKEN_KEY]
        self.pack.update(title="ignored", task_id="  Task  ", pr_number=None, evidence_ref=None,
                         summary_lines=[" テスト "] * 5, decision_options=[
                             {"label": "B", "description": "Second", "id": "reject"},
                             {"label": " A ", "description": " First ", "id": "approve"},
                         ])
        self.invoke("--dry-run")
        self.assert_no_post(0)
        actual = json.loads(self.out)
        self.assertNotIn("title", actual)
        self.assertEqual(actual["task_id"], "Task")
        self.assertEqual(actual["summary_lines"], ["テスト"] * 5)
        self.assertEqual(actual["decision_options"], [
            {"label": " A ", "description": " First "},
            {"label": "B", "description": "Second"},
        ])

    def test_decision_ids_determine_wire_order_even_with_descriptions(self):
        first = {"label": "A", "description": "First"}
        second = {"label": "B", "description": "Second"}
        approve = {**first, "id": "approve"}
        reject = {**second, "id": "reject"}
        self.server.responses = [(200, RECEIPT)] * 3
        for options in ([approve, reject], [reject, approve],
                        [{**first, "id": "reject"}, {**second, "id": "approve"}]):
            self.pack["decision_options"] = options
            self.invoke()
            self.assertEqual(self.code, 0)
        original, reversed_input, reassigned = [request[2] for request in self.server.requests]
        self.assertEqual(original, reversed_input)
        self.assertNotEqual(original, reassigned)
        self.assertEqual(json.loads(original)["decision_options"], [first, second])
        self.assertEqual(json.loads(reassigned)["decision_options"], [second, first])

    def test_positional_decision_options_preserve_text_and_order(self):
        options = [{"label": " Z ", "description": " First "},
                   {"label": "A", "description": "Second"}]
        self.pack["decision_options"] = options
        self.server.responses = [(201, RECEIPT)]
        self.invoke()
        self.assertEqual(self.code, 0)
        self.assertEqual(json.loads(self.server.requests[0][2])["decision_options"], options)

    def test_invalid_decision_ids_and_descriptions_before_http(self):
        first = {"label": "A", "description": "First", "id": "approve"}
        second = {"label": "B", "description": "Second"}
        invalid = [{**second, "id": value} for value in
                   ("approve", "other", " reject ", "", "  ", None, 1, [], {})]
        invalid.extend([second, {**second, "id": "reject", "description": None},
                        {**second, "id": "reject", "description": " "}])
        for option in invalid:
            for pair in ([first, option], [option, first]):
                with self.subTest(options=pair):
                    self.pack["decision_options"] = pair
                    self.invoke()
                    self.assert_no_post(2)
                    self.assertIn("decision_options", self.err)

    def test_verdict_gate_before_http(self):
        for verdict in ("FIX_IMPL", "OTHER", "pass", None, []):
            with self.subTest(verdict=verdict):
                self.pack["verdict"] = verdict
                self.invoke()
                self.assert_no_post(2)
                self.assertIn("verdict", self.err)

    def test_schema_rejections_before_http(self):
        for field, value in [
            ("task_id", "x\ty"), ("task_id", "😀" * 121), ("task_id", " "), ("task_id", "\ufeff"),
            ("round", 0), ("round", True), ("round", 1.5), ("round", "1"),
            ("pr_number", -1), ("pr_number", 2**53), ("head_sha", "abc1234def..."),
            ("head_sha", "g" * 40), ("ci_status", "unknown"), ("evidence_ref", " "),
            ("summary_lines", ["x"] * 6), ("summary_lines", ["x\ny"]), ("summary_lines", [" "]),
            ("decision_options", []), ("decision_options", [{"label": "X"}] * 2),
            ("decision_options", [{"label": "X", "description": " "}] * 2),
        ]:
            with self.subTest(field=field, value=value):
                self.pack = {**MINIMAL, field: value}
                self.invoke()
                self.assert_no_post(2)
                self.assertIn(field, self.err)
        for field in MINIMAL:
            self.pack = MINIMAL.copy()
            del self.pack[field]
            self.invoke()
            self.assert_no_post(2)
            self.assertIn(field, self.err)

    def test_env_file_and_process_precedence(self):
        self.env_text = f'OTHER=ignored\nexport FACTORY_INGEST_TOKEN="{self.file_token}" # ok\n'
        with patch.object(cli, "post", return_value=(201, json.dumps(RECEIPT).encode())) as post:
            self.invoke("--env-file", "test.env", stub=False)
            self.assertEqual(self.code, 0)
            self.open_env.assert_not_called()
            self.assertTrue(post.call_args.args[2] == self.operational_token)
            del os.environ[cli.TOKEN_KEY]
            self.invoke("--env-file", "test.env", stub=False)
            self.assertEqual(self.code, 0)
            self.open_env.assert_called_once_with(Path("test.env"), encoding="utf-8")
            self.assertTrue(post.call_args.args[2] == self.file_token)

    @patch.object(cli, "deliver")
    def test_loopback_rejects_missing_empty_and_invalid_test_token(self, deliver):
        del os.environ[cli.TEST_TOKEN_KEY]
        self.invoke()
        self.assert_no_post(3)
        self.assertIn(cli.TEST_TOKEN_KEY, self.err)
        del os.environ[cli.TOKEN_KEY]
        self.env_text = f"FACTORY_INGEST_TOKEN={self.file_token}\n"
        self.invoke("--env-file", "test.env")
        self.assert_no_post(3)
        for value in ("", " ", self.token + "\r\n"):
            os.environ[cli.TEST_TOKEN_KEY] = value
            self.invoke("--env-file", "test.env")
            self.assert_no_post(3)
        deliver.assert_not_called()

    def test_loopback_uses_only_test_token(self):
        self.env_text = f"FACTORY_INGEST_TOKEN={self.file_token}\n"
        self.server.responses = [(201, RECEIPT), (200, RECEIPT)]
        self.invoke("--env-file", "test.env")
        self.assertEqual(self.code, 0)
        del os.environ[cli.TOKEN_KEY]
        self.invoke()
        self.assertEqual(self.code, 0)
        self.assertEqual(len(self.server.requests), 2)
        for _, headers, _ in self.server.requests:
            self.assertTrue(headers.get_all("Authorization") == ["Bearer " + self.token])

    @patch.object(cli, "deliver")
    def test_loopback_flag_rejects_operational_origins_before_token_access(self, deliver):
        targets = [()] + [("--base-url", origin + suffix)
                          for origin in cli.ALLOWED_ORIGINS for suffix in ("", "/", ":443", ":443/")]
        for args in targets:
            for flags in ((), ("--dry-run",)):
                with self.subTest(args=args, flags=flags), patch.object(cli, "os") as cli_os:
                    self.invoke("--allow-loopback", *args, *flags, stub=False)
                    self.assert_no_post(2)
                    self.assertEqual(cli_os.environ.mock_calls, [])
        deliver.assert_not_called()

    @patch.object(cli, "deliver")
    def test_operational_origins_reject_test_token_alone(self, deliver):
        del os.environ[cli.TOKEN_KEY]
        for origin in cli.ALLOWED_ORIGINS:
            with self.subTest(origin=origin):
                self.invoke("--base-url", origin, stub=False)
                self.assert_no_post(3)
                self.open_env.assert_called_once_with(Path("~/factory/.env").expanduser(), encoding="utf-8")
        deliver.assert_not_called()

    def test_dry_run_checks_only_the_selected_token_source(self):
        self.pack["summary_lines"] = [self.token]
        self.invoke("--dry-run", "--env-file", "test.env")
        self.assert_no_post(2)
        self.pack["summary_lines"] = [self.operational_token]
        self.invoke("--dry-run", stub=False)
        self.assert_no_post(2)
        del os.environ[cli.TOKEN_KEY]
        self.env_text = f"FACTORY_INGEST_TOKEN={self.file_token}\n"
        self.pack["summary_lines"] = [self.file_token]
        self.invoke("--dry-run", stub=False)
        self.assert_no_post(2)
        self.env_text = None
        self.pack = MINIMAL.copy()
        self.invoke("--dry-run", stub=False)
        self.assert_no_post(0)

    @patch.object(cli, "post")
    def test_fail_closed_missing_empty_and_invalid_credentials(self, post):
        del os.environ[cli.TOKEN_KEY]
        self.invoke(stub=False)
        self.assert_no_post(3)
        self.assertIn(cli.TOKEN_KEY, self.err)
        for value in ("", "   ", "''", '"' + self.file_token):
            self.env_text = f"FACTORY_INGEST_TOKEN={value}\n"
            self.invoke(stub=False)
            self.assert_no_post(3)
        self.env_text = f"FACTORY_INGEST_TOKEN={self.file_token}\n"
        for value in ("", " ", self.operational_token + "\r\n"):
            os.environ[cli.TOKEN_KEY] = value
            self.invoke(stub=False)
            self.assert_no_post(3)
            self.open_env.assert_not_called()
        post.assert_not_called()

    def test_4xx_never_retried(self):
        for status, error, code in [(400, "validation_error", 4), (401, "unauthorized", 5),
                                    (409, "fingerprint_mismatch", 6)]:
            with self.subTest(status=status):
                self.server.requests.clear()
                self.server.responses = [(status, {"error": error, "field": "round", "debug": self.token})]
                self.invoke()
                self.assertEqual(self.code, code)
                self.assertIn(error, self.err)
                self.assertIn(str(status), self.err)
                if status == 400:
                    self.assertIn("field=round", self.err)
                self.assertEqual(self.out, "")
                self.assertEqual(self.delays, [])
                self.assertEqual(len(self.server.requests), 1)

    def test_close_errors_preserve_http_result(self):
        for status, code in [(400, 4), (401, 5), (409, 6), (429, 8), (200, 0), (201, 0)]:
            for failing_close in ("response", "connection"):
                with self.subTest(status=status, failing_close=failing_close), \
                        patch.object(cli.http.client, "HTTPConnection") as connection:
                    conn = connection.return_value
                    response = conn.getresponse.return_value
                    response.status = status
                    data = {"field": "round"} if status == 400 else RECEIPT
                    response.read.return_value = json.dumps(data).encode()
                    target = response if failing_close == "response" else conn
                    target.close.side_effect = OSError(self.token)
                    self.invoke()
                    self.assertEqual(self.code, code)
                    self.assertEqual(self.delays, [])
                    self.assertEqual(conn.request.call_count, 1)
                    response.close.assert_called_once_with()
                    conn.close.assert_called_once_with()
                    if code == 0:
                        self.assertEqual(json.loads(self.out), RECEIPT)
                    if status == 400:
                        self.assertIn("field=round", self.err)

    def test_unreadable_400_body_is_not_retried(self):
        with patch.object(cli.http.client, "HTTPConnection") as connection:
            conn = connection.return_value
            response = conn.getresponse.return_value
            response.status = 400
            response.read.side_effect = cli.http.client.IncompleteRead(b"")
            self.invoke()
            self.assertEqual(self.code, 4)
            self.assertIn("field=unknown", self.err)
            self.assertEqual(conn.request.call_count, 1)
            self.assertEqual(self.delays, [])

    def test_invalid_url_is_not_retried(self):
        with patch.object(cli, "post", side_effect=cli.http.client.InvalidURL(self.token)) as post:
            self.invoke()
            self.assert_no_post(2)
            self.assertEqual(post.call_count, 1)

    def test_drop_then_503_then_idempotent_receipt(self):
        self.server.responses = [(None, None), (503, {}), (200, RECEIPT)]
        self.invoke()
        self.assertEqual(self.code, 0)
        self.assertEqual(json.loads(self.out), RECEIPT)
        self.assertEqual(self.delays, [1, 2])
        self.assertEqual(len(self.server.requests), 3)
        self.assertEqual(len({r[2] for r in self.server.requests}), 1)

    def test_retry_bound(self):
        self.server.responses = [(500, {"error": self.token})] * 3 + [(200, RECEIPT)]
        self.invoke()
        self.assertEqual(self.code, 7)
        self.assertIn("500", self.err)
        self.assertEqual(self.delays, [1, 2])
        self.assertEqual(len(self.server.requests), 3)

    def test_transport_exception_is_not_printed(self):
        with patch.object(cli, "post", side_effect=TimeoutError(self.token)) as post:
            self.invoke()
        self.assertEqual(self.code, 7)
        self.assertEqual(post.call_count, 3)
        self.assertIn("network", self.err)

    def test_bad_receipts_and_redirect_do_not_succeed(self):
        for status, data in [(200, {"registered": False, "reason": "FIX_IMPL"}),
                             (201, {"registered": True}), (302, {}), (429, {}),
                             (200, {**RECEIPT, "case_id": self.token})]:
            self.server.responses = [(status, data)]
            self.invoke()
            self.assertEqual(self.code, 8)
            self.assertEqual(self.delays, [])
            self.assertEqual(self.out, "")

    def test_credential_echo_in_field_and_input_is_suppressed(self):
        self.server.responses = [(400, {"field": self.token})]
        self.invoke()
        self.assertEqual(self.code, 4)
        self.server.requests.clear()
        self.pack["summary_lines"] = [self.token]
        self.invoke("--dry-run")
        self.assert_no_post(2)
        self.invoke()
        self.assert_no_post(2)

    def test_invalid_json_is_not_echoed(self):
        self.invoke(raw_payload='{"bad": "' + self.token)
        self.assert_no_post(2)
        self.assertIn("JSON", self.err)

    def test_reject_unsafe_base_before_connecting(self):
        for base in (
            "https://example.invalid", "https://chat.hedgetheapp.dev.evil.invalid",
            "https://chat.hedgetheapp.dev.", "http://chat.hedgetheapp.dev",
            "https://stg.hedgetheapp.dev:8443", "https://user@chat.hedgetheapp.dev",
            "https://chat.hedgetheapp.dev/path", "https://chat.hedgetheapp.dev/?q",
            "https://chat.hedgetheapp.dev/#fragment", "https://stg.hedgetheapp.dev?",
            "https://stg.hedgetheapp.dev#", "https://chat.hedgetheapp.\ndev",
            "http://127.0.0.2", "http://localhost.invalid", "https://localhost:0",
            "http://[::1]:65536", "http://user@localhost", "http://localhost/path",
        ):
            for flags in ([], ["--allow-loopback"]):
                with self.subTest(base=base, flags=flags), patch.object(cli, "post") as post:
                    self.invoke("--base-url", base, *flags, stub=False)
                    self.assert_no_post(2)
                    post.assert_not_called()

    def test_loopback_requires_explicit_flag(self):
        for scheme in ("http", "https"):
            for host in ("127.0.0.1", "[::1]", "localhost"):
                base = f"{scheme}://{host}:8080/"
                with self.subTest(base=base), patch.object(cli, "post") as post:
                    post.return_value = (201, json.dumps(RECEIPT).encode())
                    self.invoke("--base-url", base, stub=False)
                    self.assert_no_post(2)
                    post.assert_not_called()
                    self.invoke("--base-url", base, "--allow-loopback", stub=False)
                    self.assertEqual(self.code, 0)
                    self.assertEqual(post.call_count, 1)
                    self.assertEqual(post.call_args.args[0].hostname, host.strip("[]"))
                    self.assertEqual(post.call_args.args[0].port, 8080)

    def test_default_and_staging_origins_without_network(self):
        for args, expected, port in [
            ([], "chat.hedgetheapp.dev", None),
            (["--base-url", "https://stg.hedgetheapp.dev/"], "stg.hedgetheapp.dev", None),
            (["--base-url", "https://chat.hedgetheapp.dev:443/"], "chat.hedgetheapp.dev", 443),
            (["--base-url", "https://stg.hedgetheapp.dev:443"], "stg.hedgetheapp.dev", 443),
        ]:
            with self.subTest(args=args), patch.object(cli.http.client, "HTTPSConnection") as https:
                response = https.return_value.getresponse.return_value
                response.status = 201
                response.read.return_value = json.dumps(RECEIPT).encode()
                self.invoke(*args, stub=False)
                self.assertEqual(self.code, 0)
                https.assert_called_once_with(expected, port, timeout=10)
                headers = https.return_value.request.call_args.args[3]
                self.assertTrue(headers["Authorization"] == "Bearer " + self.operational_token)


if __name__ == "__main__":
    unittest.main()
