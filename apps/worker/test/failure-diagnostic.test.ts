import { describe, expect, test } from "vitest";
import { safeArrival, safeFailureDiagnostic } from "../src/observability/diagnostics";

const sample = {
  stage: "collect",
  reason: "non_zero_exit",
  side_effect: "unknown",
  child: "exited",
  exit_code: 1,
  signal: null,
  error_summary: "type=http_error http_status=503 host=api.openai.com",
};

describe("private failure diagnostic", () => {
  test("projects a complete bounded issuer shape only", () => {
    expect(
      safeFailureDiagnostic(JSON.stringify({ ...sample, unknown_field: "not retained" })),
    ).toEqual(sample);
    expect(safeFailureDiagnostic(null)).toBeUndefined();
  });

  test.each([
    { error_summary: "type=benign secret=opaque" },
    { error_summary: "type=http_error http_status=503 host=other.invalid" },
    { error_summary: "type=tls_error\n" },
    { signal: "SIGPRIVATE" },
    { reason: "opaqueprivate" },
    { provider_status: "OPAQUE" },
  ])("rejects the entire unsafe projection", (bad) => {
    expect(safeFailureDiagnostic(JSON.stringify({ ...sample, ...bad }))).toBeUndefined();
  });

  test("validates the optional measurement separately", () => {
    const measurement = {
      category: "transport_limit",
      measured: 13,
      limit: 12,
      unit: "utf8_bytes",
    };
    expect(safeFailureDiagnostic(JSON.stringify({ ...sample, measurement }))).toEqual({
      ...sample,
      measurement,
    });
    expect(
      safeFailureDiagnostic(
        JSON.stringify({ ...sample, measurement: { ...measurement, limit: -1 } }),
      ),
    ).toEqual(sample);
  });

  test("never includes the diagnostic in a system arrival", () => {
    expect(safeArrival({ type: "job_state", failure_diagnostic: sample })).toEqual({
      type: "job_state",
    });
  });
});
