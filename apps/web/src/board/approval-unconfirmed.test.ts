// @vitest-environment jsdom
import { afterEach, describe, expect, it } from "vitest";
import {
  clearUnconfirmedApproval,
  loadUnconfirmedApproval,
  saveUnconfirmedApproval,
  type UnconfirmedApproval,
} from "./approval-unconfirmed";

const record = (operationId: string): UnconfirmedApproval => ({
  job_id: "job-1",
  operation_id: operationId,
  approval_source: "job_detail",
});

afterEach(() => {
  window.localStorage.clear();
});

describe("unconfirmed approval storage (multi-screen rules, §4-2/§5)", () => {
  it("saves and loads a record", () => {
    expect(saveUnconfirmedApproval(record("op-1"))).toBe(true);
    expect(loadUnconfirmedApproval("job-1")?.operation_id).toBe("op-1");
  });

  it("refuses to overwrite a different operation_id for the same job", () => {
    expect(saveUnconfirmedApproval(record("op-1"))).toBe(true);
    expect(saveUnconfirmedApproval(record("op-2"))).toBe(false);
    expect(loadUnconfirmedApproval("job-1")?.operation_id).toBe("op-1");
  });

  it("re-saving the same operation_id is idempotent", () => {
    expect(saveUnconfirmedApproval(record("op-1"))).toBe(true);
    expect(saveUnconfirmedApproval(record("op-1"))).toBe(true);
    expect(loadUnconfirmedApproval("job-1")?.operation_id).toBe("op-1");
  });

  it("clearing is limited to the matching operation_id", () => {
    saveUnconfirmedApproval(record("op-1"));
    // A late outcome for another operation must not erase this record.
    expect(clearUnconfirmedApproval("job-1", "op-2")).toBe(false);
    expect(loadUnconfirmedApproval("job-1")?.operation_id).toBe("op-1");
    expect(clearUnconfirmedApproval("job-1", "op-1")).toBe(true);
    expect(loadUnconfirmedApproval("job-1")).toBeNull();
  });
});
