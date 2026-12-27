import { describe, expect, it, vi } from "vitest";
import { WorkerApi, WorkerApiError } from "./worker-api";

const ownership = { leaseToken: "fixture-lease", generation: 7 };
const job = "sample/id";
function setup(status: number, json: unknown) {
  const send = vi
    .fn<typeof fetch>()
    .mockResolvedValue(new Response(JSON.stringify(json), { status }));
  const api = new WorkerApi({
    baseUrl: "https://worker.invalid/",
    authToken: "fixture-only",
    fetchFn: send,
  });
  return { api, send };
}

describe("WorkerApi.fetchContext", () => {
  it("uses POST, encodes job ID, maps ownership and projects document_id", async () => {
    const body = {
      kind: "document",
      job_id: job,
      attempt_generation: 7,
      document: { id: "d", content_md: "abc" },
    };
    const { api, send } = setup(200, body);
    expect(await api.fetchContext(job, ownership, { kind: "document", documentId: "d" })).toEqual({
      kind: "ok",
      body,
    });
    const [url, init] = send.mock.calls[0] ?? [];
    expect(url).toBe("https://worker.invalid/api/v1/runner/jobs/sample%2Fid/context");
    expect(init?.method).toBe("POST");
    expect(new Headers(init?.headers).get("authorization")).toBe("Bearer fixture-only");
    expect(JSON.parse(String(init?.body))).toEqual({
      lease_token: "fixture-lease",
      attempt_generation: 7,
      kind: "document",
      document_id: "d",
    });
  });
  it("omits an absent cursor and preserves a provided opaque cursor", async () => {
    for (const cursor of [undefined, "pg+2="]) {
      const { api, send } = setup(200, {
        kind: "history_full",
        job_id: job,
        attempt_generation: 7,
        entries: [],
        next_cursor: null,
      });
      await api.fetchContext(
        job,
        ownership,
        cursor === undefined ? { kind: "history_full" } : { kind: "history_full", cursor },
      );
      expect(JSON.parse(String(send.mock.calls[0]?.[1]?.body))).toEqual({
        kind: "history_full",
        lease_token: "fixture-lease",
        attempt_generation: 7,
        ...(cursor === undefined ? {} : { cursor }),
      });
    }
  });
  it("throws actual WorkerApiError(409), preserving status and reason", async () => {
    const { api } = setup(409, { reason: "already_disposed" });
    const result = api.fetchContext(job, ownership, { kind: "history_full" });
    await expect(result).rejects.toBeInstanceOf(WorkerApiError);
    await expect(result).rejects.toMatchObject({ status: 409, error: "already_disposed" });
  });
  it("rejects a different generation or job, and non-200 statuses", async () => {
    for (const body of [
      { job_id: job, attempt_generation: 6 },
      { job_id: "different", attempt_generation: 7 },
    ]) {
      await expect(
        setup(200, body).api.fetchContext(job, ownership, { kind: "history_full" }),
      ).rejects.toMatchObject({ error: "context_identity_mismatch" });
    }
    await expect(
      setup(503, { error: "busy" }).api.fetchContext(job, ownership, { kind: "history_full" }),
    ).rejects.toMatchObject({ status: 503 });
  });
});
