import type { OutboxEntry } from "./types";

// HTTP 409 by itself says nothing about a previous acceptance.
export function isFingerprintConflict(entry: OutboxEntry): boolean {
  return (
    entry.state === "failed_permanent" &&
    entry.last_error_class === "http_409" &&
    entry.last_error_code === "fingerprint_mismatch"
  );
}
