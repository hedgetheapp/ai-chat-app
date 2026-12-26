import { expect, test, vi } from "vitest";
import { logFailure } from "../src/observability/diagnostics";

test("request logs only the redacted, 200-character exception message", () => {
  const logged = vi.spyOn(console, "error").mockImplementation(() => {});
  try {
    const correlation = "trace-test";
    const tail = "x".repeat(250);
    const error = new Error(`D1 failed: Bearer example-secret; ${tail}`);
    logFailure("request", correlation, error);
    expect(logged).toHaveBeenCalledTimes(1);
    expect(logged).toHaveBeenCalledWith({
      operation: "request",
      code: "WORKER_REQUEST_FAILED",
      correlation_id: correlation,
      error_message: `D1 failed: [redacted]; ${tail}`.slice(0, 200),
    });
  } finally {
    logged.mockRestore();
  }
});
