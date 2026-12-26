import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createRole, deleteRole, fetchRoles, type Role, updateRole } from "./roles-api";

const role: Role = {
  id: "r-one",
  name: "設計",
  description: "架空の説明",
  prompt: "架空の設定文字列",
  sort_order: 10,
  created_at: "2026-12-26T00:00:00.000Z",
  updated_at: "2026-12-26T00:00:00.000Z",
};
const response = (data: unknown, status = 200) =>
  new Response(JSON.stringify(data), { status, headers: { "Content-Type": "application/json" } });
const fetchMock = vi.fn<typeof fetch>();

describe("roles-api", () => {
  beforeEach(() => {
    fetchMock.mockReset();
    vi.stubGlobal("fetch", fetchMock);
  });
  afterEach(() => vi.unstubAllGlobals());

  it("GETは役割一覧を返しサーバーの並び順を保持する", async () => {
    const second = { ...role, id: "r-two", sort_order: 20 };
    fetchMock.mockResolvedValueOnce(response({ roles: [role, second] }));
    await expect(fetchRoles()).resolves.toEqual([role, second]);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledWith(
      "/api/v1/roles",
      expect.objectContaining({ method: "GET", credentials: "same-origin" }),
    );
  });

  it.each([
    { roles: [role, role] },
    { roles: [{ ...role, prompt: 1 }] },
    { roles: [{ ...role, sort_order: 1.25 }] },
    { roles: [{ ...role, name: "  " }] },
    { roles: [{ ...role, id: "r-two", sort_order: 20 }, role] },
    {},
  ])("不正な一覧は取得済みとしない", async (body) => {
    fetchMock.mockResolvedValueOnce(response(body));
    await expect(fetchRoles()).rejects.toMatchObject({ kind: "read" });
  });

  it("作成は201と正当なroleの応答を確認し、本文は契約項目だけ", async () => {
    fetchMock.mockResolvedValueOnce(response({ role }, 201));
    await expect(
      createRole({ name: " 設計 ", description: role.description, prompt: role.prompt }),
    ).resolves.toEqual(role);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledWith(
      "/api/v1/roles",
      expect.objectContaining({
        method: "POST",
        body: JSON.stringify({ name: "設計", description: role.description, prompt: role.prompt }),
      }),
    );
  });

  it("作成時の任意項目を指定しなければ送出しない", async () => {
    const saved = { ...role, description: "", prompt: "" };
    fetchMock.mockResolvedValueOnce(response({ role: saved }, 201));
    await expect(createRole({ name: "設計" })).resolves.toEqual(saved);
    expect(fetchMock).toHaveBeenCalledWith(
      "/api/v1/roles",
      expect.objectContaining({ body: JSON.stringify({ name: "設計" }) }),
    );
  });

  it("空名は既存APIへ送らず確定拒否", async () => {
    await expect(createRole({ name: "  " })).rejects.toMatchObject({ kind: "rejected" });
    await expect(updateRole(role.id, { name: "" })).rejects.toMatchObject({ kind: "rejected" });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("PATCHは指定項目だけを更新し、対象及び応答を照合する", async () => {
    const updated = { ...role, name: "レビュー", updated_at: "2026-12-26T00:01:00.000Z" };
    fetchMock.mockResolvedValueOnce(response({ role: updated }));
    await expect(updateRole(role.id, { name: "レビュー" })).resolves.toEqual(updated);
    expect(fetchMock).toHaveBeenCalledWith(
      "/api/v1/roles/r-one",
      expect.objectContaining({ method: "PATCH", body: JSON.stringify({ name: "レビュー" }) }),
    );
  });

  it("並び順だけを1回のPATCHで変更する", async () => {
    const moved = { ...role, sort_order: 1 };
    fetchMock.mockResolvedValueOnce(response({ role: moved }));
    await expect(updateRole(role.id, { sort_order: 1 })).resolves.toEqual(moved);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledWith(
      "/api/v1/roles/r-one",
      expect.objectContaining({ method: "PATCH", body: JSON.stringify({ sort_order: 1 }) }),
    );
  });

  it.each([
    { ...role, id: "another", sort_order: 1 },
    { ...role, sort_order: 10 },
  ])("応答の対象・指定値不一致を変更成功にしない", async (body) => {
    fetchMock.mockResolvedValueOnce(response({ role: body }));
    await expect(updateRole(role.id, { sort_order: 1 })).rejects.toMatchObject({ kind: "unknown" });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("DELETEは明示されたok=trueだけを成功応答として返す", async () => {
    fetchMock.mockResolvedValueOnce(response({ ok: true }));
    await expect(deleteRole(role.id)).resolves.toEqual({ ok: true });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledWith(
      "/api/v1/roles/r-one",
      expect.objectContaining({ method: "DELETE" }),
    );
  });

  it("不完全なDELETEの応答を成功にしない", async () => {
    fetchMock.mockResolvedValueOnce(response({ ok: false }));
    await expect(deleteRole(role.id)).rejects.toMatchObject({ kind: "unknown" });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("作成の応答消失は成否未確認として返し再送しない", async () => {
    fetchMock.mockRejectedValueOnce(new Error("fictional connection error"));
    await expect(createRole({ name: "設計" })).rejects.toMatchObject({ kind: "creation" });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it.each([
    [400, "rejected"],
    [404, "rejected"],
    [403, "forbidden"],
    [401, "auth"],
    [409, "stale"],
    [500, "unknown"],
  ])("変更時の非正常応答を区別して1回で終える", async (status, kind) => {
    fetchMock.mockResolvedValueOnce(response({ error: "fictional" }, status as number));
    await expect(updateRole(role.id, { name: "レビュー" })).rejects.toMatchObject({ kind });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});
