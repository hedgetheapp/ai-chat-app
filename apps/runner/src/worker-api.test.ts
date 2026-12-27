import { describe, expect, it, vi } from "vitest";
import {
  type ClaimResponse,
  type CompleteBody,
  WorkerApi,
  WorkerApiAuthError,
  WorkerApiError,
  WorkerApiNetworkError,
  WorkerApiServerError,
} from "./worker-api";

const baseUrl = "https://worker.example";
const authToken = "test-token";
const claimInput = {
  runnerId: "runner-1",
  runtimeEnvId: "env-1",
  eligibleProviderIds: ["provider-1"],
};
const ownership = { leaseToken: "lease-1", generation: 1 };
const claim: ClaimResponse = {
  job: {
    id: "job-1",
    conversation_id: "conversation-1",
    message_id: "message-1",
    provider_id: "provider-1",
    provider_key: "provider-1",
    target_member_id: "member-1",
    job_type: "reply",
    retry_policy: "at_least_once",
    effective_model: null,
    effective_effort: null,
    effective_custom_prompt: null,
    effective_config_hash: "config-hash",
    turn_seq: 1,
  },
  lease_token: "lease-1",
  attempt_generation: 1,
  lease_expires_at: "2026-12-09T00:01:00.000Z",
  session_plan: {
    mode: "fresh_initial",
    provider_session_id: null,
    execution_session_id: null,
  },
  confirmed_history: [],
};

const completeBody: CompleteBody = {
  ...ownership,
  result_id: "job-1:1",
  payload_hash: "payload-hash",
  payload: { content_md: "Answer" },
  session_outcome: {
    mode: "fresh_initial",
    provider_session_id: null,
    actual_model: null,
    usage: null,
  },
  runtime_env_id: "env-1",
};

function mockWorker(response: Response) {
  const fetchFn = vi.fn<typeof fetch>().mockResolvedValue(response);
  const api = new WorkerApi({ baseUrl, authToken, fetchFn });
  return { api, fetchFn };
}

describe("WorkerApi", () => {
  it("claims a job, projects the job row, and sends an authenticated JSON request", async () => {
    const { api, fetchFn } = mockWorker(
      Response.json({ ...claim, job: { ...claim.job, status: "running" } }),
    );

    await expect(api.claim(claimInput)).resolves.toEqual({ kind: "claimed", claim });
    expect(fetchFn).toHaveBeenCalledExactlyOnceWith(
      `${baseUrl}/api/v1/runner/jobs/claim`,
      expect.objectContaining({ method: "POST" }),
    );
    const request = fetchFn.mock.calls[0]?.[1];
    const headers = new Headers(request?.headers);
    expect(headers.get("Authorization")).toBe(`Bearer ${authToken}`);
    expect(headers.get("Content-Type")).toBe("application/json");
    expect(JSON.parse(String(request?.body))).toEqual({
      runner_id: "runner-1",
      runtime_env_id: "env-1",
      eligible_provider_ids: ["provider-1"],
    });
  });

  it("keeps a UUIDv7 provider row ID and the explicit provider key as separate fields", async () => {
    const providerRowId = "019b4f0e-f800-7000-8000-000000000080";
    const response = {
      ...claim,
      job: { ...claim.job, provider_id: providerRowId, provider_key: "codex_exec" },
    };
    const { api } = mockWorker(Response.json(response));
    await expect(
      api.claim({ ...claimInput, eligibleProviderIds: ["codex_exec"] }),
    ).resolves.toEqual({ kind: "claimed", claim: response });
  });

  it("keeps the legacy ID-as-key behavior when an older Worker omits provider_key", async () => {
    const oldJob: Partial<ClaimResponse["job"]> = { ...claim.job };
    delete oldJob.provider_key;
    const { api } = mockWorker(Response.json({ ...claim, job: oldJob }));
    await expect(api.claim(claimInput)).resolves.toEqual({ kind: "claimed", claim });
  });

  it("preserves auxiliary_context in claim response when provided", async () => {
    const auxiliaryContext = {
      root_message: {
        id: "root-1",
        sender_type: "user",
        sender_member_id: null,
        content_md: "Root prompt",
      },
    };
    const { api } = mockWorker(Response.json({ ...claim, auxiliary_context: auxiliaryContext }));
    await expect(api.claim(claimInput)).resolves.toEqual({
      kind: "claimed",
      claim: { ...claim, auxiliary_context: auxiliaryContext },
    });
  });

  it("returns none for claim 204", async () => {
    const { api } = mockWorker(new Response(null, { status: 204 }));
    await expect(api.claim(claimInput)).resolves.toEqual({ kind: "none" });
  });

  it("returns conflict for claim 409", async () => {
    const { api } = mockWorker(Response.json({ error: "conflict" }, { status: 409 }));
    await expect(api.claim(claimInput)).resolves.toEqual({ kind: "conflict" });
  });

  it("returns the complete budget exhaustion delay and sends wire ownership fields", async () => {
    const { api, fetchFn } = mockWorker(
      Response.json({ error: "budget_exhausted", retry_after_sec: 37 }, { status: 503 }),
    );

    await expect(api.complete("job-1", completeBody)).resolves.toEqual({
      kind: "budget_exhausted",
      retryAfterSec: 37,
    });
    expect(fetchFn).toHaveBeenCalledExactlyOnceWith(
      `${baseUrl}/api/v1/runner/jobs/job-1/complete`,
      expect.objectContaining({ method: "POST" }),
    );
    const request = fetchFn.mock.calls[0]?.[1];
    expect(new Headers(request?.headers).get("Authorization")).toBe(`Bearer ${authToken}`);
    expect(JSON.parse(String(request?.body))).toEqual({
      lease_token: "lease-1",
      attempt_generation: 1,
      result_id: completeBody.result_id,
      payload_hash: completeBody.payload_hash,
      payload: completeBody.payload,
      session_outcome: completeBody.session_outcome,
      runtime_env_id: completeBody.runtime_env_id,
    });
  });

  it("preserves live_progress_interval_ms in claim response when valid and omits when invalid", async () => {
    const with900 = mockWorker(Response.json({ ...claim, live_progress_interval_ms: 900 }));
    await expect(with900.api.claim(claimInput)).resolves.toEqual({
      kind: "claimed",
      claim: { ...claim, live_progress_interval_ms: 900 },
    });

    const withInvalid = mockWorker(Response.json({ ...claim, live_progress_interval_ms: 0 }));
    await expect(withInvalid.api.claim(claimInput)).resolves.toEqual({
      kind: "claimed",
      claim,
    });

    const withString = mockWorker(Response.json({ ...claim, live_progress_interval_ms: "900" }));
    await expect(withString.api.claim(claimInput)).resolves.toEqual({
      kind: "claimed",
      claim,
    });
  });

  it("posts progress to the dedicated endpoint with wire ownership fields", async () => {
    const { api, fetchFn } = mockWorker(Response.json({ accepted: true }));

    await expect(
      api.reportProgress("job-1", ownership, {
        seq: 2,
        kind: "public_summary",
        text: "考え中",
      }),
    ).resolves.toEqual({ accepted: true, snapshotGeneration: null, snapshotSeq: null });
    expect(fetchFn).toHaveBeenCalledExactlyOnceWith(
      `${baseUrl}/api/v1/runner/jobs/job-1/progress`,
      expect.objectContaining({ method: "POST" }),
    );
    const request = fetchFn.mock.calls[0]?.[1];
    expect(JSON.parse(String(request?.body))).toEqual({
      lease_token: "lease-1",
      attempt_generation: 1,
      seq: 2,
      kind: "public_summary",
      text: "考え中",
    });
  });

  it("returns accepted=false from a 200 progress response without throwing", async () => {
    const { api } = mockWorker(Response.json({ accepted: false }));
    await expect(
      api.reportProgress("job-1", ownership, { seq: 1, kind: "phase", phase: "作業中" }),
    ).resolves.toEqual({ accepted: false, snapshotGeneration: null, snapshotSeq: null });
  });

  it("parses snapshot_generation and snapshot_seq and treats invalid values as null", async () => {
    const valid = mockWorker(
      Response.json({ accepted: true, snapshot_generation: 3, snapshot_seq: 12 }),
    );
    await expect(
      valid.api.reportProgress("job-1", ownership, { seq: 12, kind: "phase", phase: "作業中" }),
    ).resolves.toEqual({ accepted: true, snapshotGeneration: 3, snapshotSeq: 12 });

    const invalid = mockWorker(
      Response.json({ accepted: true, snapshot_generation: 0, snapshot_seq: "12" }),
    );
    await expect(
      invalid.api.reportProgress("job-1", ownership, { seq: 12, kind: "phase", phase: "作業中" }),
    ).resolves.toEqual({ accepted: true, snapshotGeneration: null, snapshotSeq: null });

    const partial = mockWorker(
      Response.json({ accepted: true, snapshot_generation: 3, snapshot_seq: null }),
    );
    await expect(
      partial.api.reportProgress("job-1", ownership, { seq: 12, kind: "phase", phase: "作業中" }),
    ).resolves.toEqual({ accepted: true, snapshotGeneration: 3, snapshotSeq: null });
  });

  it("includes resend on the wire only when resend is true", async () => {
    const withTrue = mockWorker(
      Response.json({ accepted: true, snapshot_generation: 1, snapshot_seq: 2 }),
    );
    await withTrue.api.reportProgress("job-1", ownership, {
      seq: 2,
      kind: "public_summary",
      text: "再送",
      resend: true,
    });
    expect(JSON.parse(String(withTrue.fetchFn.mock.calls[0]?.[1]?.body))).toEqual({
      lease_token: "lease-1",
      attempt_generation: 1,
      seq: 2,
      kind: "public_summary",
      text: "再送",
      resend: true,
    });

    const withFalse = mockWorker(Response.json({ accepted: true }));
    await withFalse.api.reportProgress("job-1", ownership, {
      seq: 2,
      kind: "public_summary",
      text: "通常",
      resend: false,
    });
    expect(JSON.parse(String(withFalse.fetchFn.mock.calls[0]?.[1]?.body))).toEqual({
      lease_token: "lease-1",
      attempt_generation: 1,
      seq: 2,
      kind: "public_summary",
      text: "通常",
    });
  });

  it("returns the report conflict reason", async () => {
    const { api } = mockWorker(
      Response.json({ error: "conflict", reason: "generation_superseded" }, { status: 409 }),
    );
    await expect(api.started("job-1", ownership)).resolves.toEqual({
      kind: "conflict",
      reason: "generation_superseded",
    });
  });

  it("throws WorkerApiAuthError with its status for 401", async () => {
    const { api } = mockWorker(new Response(null, { status: 401 }));
    const pending = api.claim(claimInput);
    await expect(pending).rejects.toBeInstanceOf(WorkerApiAuthError);
    await expect(pending).rejects.toMatchObject({ status: 401 });
  });

  it("throws WorkerApiNetworkError when fetch rejects", async () => {
    const cause = new TypeError("fetch failed");
    const fetchFn = vi.fn<typeof fetch>().mockRejectedValue(cause);
    const api = new WorkerApi({ baseUrl, authToken, fetchFn });
    const pending = api.claim(claimInput);
    await expect(pending).rejects.toBeInstanceOf(WorkerApiNetworkError);
    await expect(pending).rejects.toMatchObject({ cause });
  });

  it("preserves the status and error string for an unexpected client response", async () => {
    const { api } = mockWorker(Response.json({ error: "invalid_input" }, { status: 400 }));
    const pending = api.claim(claimInput);
    await expect(pending).rejects.toBeInstanceOf(WorkerApiError);
    await expect(pending).rejects.toMatchObject({ status: 400, error: "invalid_input" });
  });

  it("throws WorkerApiServerError for a generic complete 503", async () => {
    const { api } = mockWorker(new Response("service unavailable", { status: 503 }));
    const pending = api.complete("job-1", completeBody);
    await expect(pending).rejects.toBeInstanceOf(WorkerApiServerError);
    await expect(pending).rejects.toMatchObject({ status: 503 });
  });

  it("decides a 409 by status even when reading the body fails", async () => {
    const brokenBody = {
      status: 409,
      headers: new Headers(),
      text: () => Promise.reject(new Error("body read failed")),
    } as unknown as Response;
    const { api } = mockWorker(brokenBody);
    await expect(api.heartbeat("job-1", ownership)).resolves.toEqual({
      kind: "conflict",
      reason: "unknown",
    });
  });

  it("posts the status report with a snake_case body and resolves on 200", async () => {
    const { api, fetchFn } = mockWorker(
      Response.json({ accepted: true, last_heartbeat_at: "2026-12-09T00:00:00.000Z" }),
    );
    await expect(
      api.reportStatus({
        runnerId: "runner-1",
        hostLabel: "runner-host",
        bootId: "boot-1",
        wsConnected: true,
        activeJobsCount: 2,
        providerHealth: { "provider-1": { healthy: true } },
      }),
    ).resolves.toBeUndefined();
    expect(fetchFn).toHaveBeenCalledExactlyOnceWith(
      `${baseUrl}/api/v1/runner/heartbeat`,
      expect.objectContaining({ method: "POST" }),
    );
    const request = fetchFn.mock.calls[0]?.[1];
    expect(JSON.parse(String(request?.body))).toEqual({
      runner_id: "runner-1",
      host_label: "runner-host",
      boot_id: "boot-1",
      ws_connected: true,
      active_jobs_count: 2,
      provider_health_json: { "provider-1": { healthy: true } },
    });
  });

  it("omits provider_health_json from the status report when absent", async () => {
    const { api, fetchFn } = mockWorker(
      Response.json({ accepted: true, last_heartbeat_at: "2026-12-09T00:00:00.000Z" }),
    );
    await expect(
      api.reportStatus({
        runnerId: "runner-1",
        hostLabel: "runner-host",
        bootId: "boot-1",
        wsConnected: false,
        activeJobsCount: 0,
      }),
    ).resolves.toBeUndefined();
    const request = fetchFn.mock.calls[0]?.[1];
    expect(JSON.parse(String(request?.body))).toEqual({
      runner_id: "runner-1",
      host_label: "runner-host",
      boot_id: "boot-1",
      ws_connected: false,
      active_jobs_count: 0,
    });
  });

  it("throws WorkerApiServerError for a status report 503", async () => {
    const { api } = mockWorker(new Response("service unavailable", { status: 503 }));
    await expect(
      api.reportStatus({
        runnerId: "runner-1",
        hostLabel: "runner-host",
        bootId: "boot-1",
        wsConnected: false,
        activeJobsCount: 0,
      }),
    ).rejects.toBeInstanceOf(WorkerApiServerError);
  });

  it("times out a hung request as a network error", async () => {
    const fetchFn = vi.fn<typeof fetch>(
      (_input, init) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => reject(new Error("aborted")));
        }),
    );
    const api = new WorkerApi({ baseUrl, authToken, fetchFn, timeoutMs: 50 });
    await expect(api.claim(claimInput)).rejects.toBeInstanceOf(WorkerApiNetworkError);
  });
});
