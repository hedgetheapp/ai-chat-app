import { expect, type Page, test } from "@playwright/test";
import type { Detail } from "../src/documents/documents-api";

const make = (id: string, x: Partial<Detail> = {}): Detail => ({
  id,
  project_id: null,
  doc_kind: "standalone",
  doc_status: "draft",
  title: `文書-${id}`,
  content_md: "最初の段落\n\n次の段落",
  revision: 1,
  is_pinned_context: 0,
  base_document_id: null,
  base_document_revision: null,
  base_document: null,
  latest_canonical_document_id: null,
  successor_document_id: null,
  author: {
    type: "user",
    member_id: null,
    display_name: null,
    model_snapshot: null,
    effort_snapshot: null,
  },
  created_at: "2026-01-01T00:00:00Z",
  updated_at: "2026-01-01T00:00:00Z",
  ...x,
});
type Write = { path: string; body: Record<string, unknown> };
async function mock(page: Page, initial: Detail[], projectStatus = "active") {
  const docs = new Map(initial.map((d) => [d.id, d]));
  const writes: Write[] = [];
  const gets: string[] = [];
  const fault = { code: "" };
  const project = { id: "p", name: "編集部", status: projectStatus, sort_order: 0 };
  await page.route("**/api/v1/**", async (route) => {
    const req = route.request(),
      u = new URL(req.url()),
      path = u.pathname.slice(8);
    const reply = (json: unknown, status = 200) => route.fulfill({ json, status });
    const item = path.split("/")[1] ?? "";
    const prev = docs.get(item);
    if (req.method() === "GET") {
      gets.push(path + u.search);
      if (path === "projects") return reply({ projects: [project] });
      if (path === "projects/p/documents" || path === "documents/unaffiliated")
        return reply({
          documents: [...docs.values()].filter(
            (d) =>
              d.project_id === (path.startsWith("projects/") ? "p" : null) &&
              (u.searchParams.get("include_archived") === "true" || d.doc_status !== "archived"),
          ),
        });
      if (path.startsWith("documents/"))
        return prev ? reply({ document: prev }) : reply({ error: "document_not_found" }, 404);
      if (path === "conversations") return reply({ conversations: [] });
      return reply({});
    }
    const b = req.postDataJSON();
    writes.push({ path, body: b });
    if (fault.code) {
      const code = fault.code;
      fault.code = "";
      if (code === "unknown") return route.abort();
      return reply({ error: code, current_revision: prev?.revision }, 409);
    }
    if (path === "documents") {
      const d = make("new", { ...b });
      docs.set("new", d);
      return reply({ document: d }, 201);
    }
    if (!prev) return reply({ error: "document_not_found" }, 404);
    if (b.expected_revision !== prev.revision)
      return reply({ error: "revision_conflict", current_revision: prev.revision }, 409);
    const action = path.split("/")[2];
    const d: Detail = {
      ...prev,
      ...(action === "promote"
        ? { doc_status: "canonical" }
        : action === "pinned"
          ? { is_pinned_context: b.is_pinned_context ? 1 : 0 }
          : action === "archive"
            ? { doc_status: "archived", is_pinned_context: 0 }
            : b),
      revision: prev.revision + 1,
    };
    docs.set(item, d);
    return reply({ document: d });
  });
  return { docs, writes, gets, fault, project };
}
const button = (p: Page, n: string) => p.getByRole("button", { name: n, exact: true });
const link = (p: Page, n: string) => p.getByRole("link", { name: n, exact: true });
const goto = (p: Page, id: string) => p.goto(`/documents/${id}`);
const showArchived = (p: Page, w: number) =>
  w > 600
    ? p.getByRole("combobox", { name: "表示対象" }).selectOption("archived")
    : button(p, "アーカイブ済み").click();
const showActive = (p: Page, w: number) =>
  w > 600
    ? p.getByRole("combobox", { name: "表示対象" }).selectOption("active")
    : button(p, "有効な文書").click();
const online = (p: Page) => p.evaluate(() => window.dispatchEvent(new Event("online")));
const closeAction = (p: Page, a: string) => p.getByTestId(`window-close-confirm-${a}`).click();
function deferred() {
  let resolve = () => {};
  const promise = new Promise<void>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}
const body = (p: Page) => p.getByRole("textbox", { name: "本文" });
for (const [label, width, height] of [
  ["PC", 1280, 900],
  ["Android幅", 390, 844],
] as const) {
  test.describe(label, () => {
    test.use({ viewport: { width, height } });

    for (const outcome of ["slow", "failed"] as const) {
      test(`F1 競合の再読確認後の入力を消さない：${outcome}`, async ({ page }) => {
        const a = await mock(page, [make("a")]);
        await goto(page, "a");
        await button(page, "編集").click();
        await body(page).fill("手元");
        const server = make("a", { revision: 2, title: "外部変更", content_md: "別内容" });
        a.docs.set("a", server);
        await button(page, "保存").click();
        await expect(page.getByRole("heading", { name: "外部変更" })).toBeVisible();
        const start = deferred(),
          end = deferred();
        await page.route("**/api/v1/documents/a", async (r) => {
          start.resolve();
          await end.promise;
          if (outcome === "slow") await r.fulfill({ json: { document: server } });
          else await r.abort();
        });
        page.once("dialog", (d) => d.accept());
        await button(page, "最新の内容で読み込み直す").click();
        await start.promise;
        await body(page).fill("確認の後に追記");
        const response =
          outcome === "slow"
            ? page.waitForResponse((r) => r.url().endsWith("/documents/a"))
            : page.waitForEvent("requestfailed", (r) => r.url().endsWith("/documents/a"));
        end.resolve();
        await response;
        await expect(page.getByText("読み込み中…")).toHaveCount(0);
        await expect(body(page)).toHaveValue("確認の後に追記");
        expect(a.writes).toHaveLength(1);
      });
    }
    for (const scenario of ["archive", "error"] as const) {
      test(`F2 コピー先の追記を保持・救出：${scenario}`, async ({ page }) => {
        const original = make("a", { project_id: "p", doc_kind: "project_note" });
        const a = await mock(page, [original]);
        await goto(page, "a");
        await button(page, "編集").click();
        await body(page).fill("原稿");
        a.docs.set("a", { ...original, revision: 2, doc_status: "archived" });
        await online(page);
        await button(page, "コピーして新規ノートとして保存").click();
        const title = page.getByLabel("タイトル");
        await title.fill("追記タイトル");
        await body(page).fill("コピー先の追記");
        if (scenario === "archive") a.project.status = "archived";
        else await page.route("**/api/v1/projects?*", (r) => r.abort());
        await online(page);
        await expect(button(page, "保存")).toBeDisabled();
        for (const [field, value] of [
          [title, "追記タイトル"],
          [body(page), "コピー先の追記"],
        ] as const) {
          await expect(field).toHaveValue(value);
          await expect(field).toHaveJSProperty("readOnly", true);
          expect(
            await field.evaluate((n: HTMLInputElement | HTMLTextAreaElement) => {
              n.focus();
              n.select();
              return n.value.slice(n.selectionStart ?? 0, n.selectionEnd ?? 0);
            }),
          ).toBe(value);
        }
        expect(a.writes).toHaveLength(0);
      });
    }

    for (const projectState of ["archived", "error"] as const) {
      test(`F2 所属が${projectState}になった元文書では追加入力せず選択できる`, async ({ page }) => {
        const a = await mock(page, [make("a", { project_id: "p", doc_kind: "project_note" })]);
        await goto(page, "a");
        await button(page, "編集").click();
        await body(page).fill("救出対象");
        if (projectState === "archived") a.project.status = "archived";
        else await page.route("**/api/v1/projects?*", (r) => r.abort());
        await online(page);
        await expect(body(page)).toHaveJSProperty("readOnly", true);
        await expect(page.getByLabel("タイトル")).toHaveJSProperty("readOnly", true);
        await expect(body(page)).toHaveValue("救出対象");
        await expect(button(page, "保存")).toBeDisabled();
        expect(a.writes).toHaveLength(0);
      });
    }
    for (const outcome of ["network", "404", "stale"] as const)
      test(`F3 PATCH確定版・後続GET ${outcome} でも次の基点を維持`, async ({ page }) => {
        const a = await mock(page, [make("a")]);
        await goto(page, "a");
        await button(page, "編集").click();
        await body(page).fill("確定した新本文");
        await page.route("**/api/v1/documents/a", (r) =>
          r.request().method() !== "GET"
            ? r.fallback()
            : outcome === "network"
              ? r.abort()
              : outcome === "404"
                ? r.fulfill({ status: 404, json: { error: "document_not_found" } })
                : r.fulfill({ json: { document: make("a") } }),
        );
        await button(page, "保存").click();
        await expect(page.getByText(/最新の情報を取得できません/)).toBeVisible();
        await expect(
          page.locator(".doc-detail p").filter({ hasText: /^確定した新本文$/ }),
        ).toBeVisible();
        expect(a.writes).toHaveLength(1);
        await button(page, "編集").click();
        await expect(body(page)).toHaveValue("確定した新本文");
        await body(page).fill("さらに編集");
        await button(page, "保存").click();
        await expect.poll(() => a.writes.map((w) => w.body.expected_revision)).toEqual([1, 2]);
      });
    for (const exit of ["戻る", "編集キャンセル"] as const) {
      test(`F4 専用 ${exit} の三択・拒否後の保存は一度だけ移動`, async ({ page }) => {
        const a = await mock(page, [make("a")]);
        await goto(page, "a");
        const ask = () =>
          exit === "戻る" ? link(page, "一覧に戻る").click() : button(page, "キャンセル").click();
        await button(page, "編集").click();
        await body(page).fill("初稿");
        await ask();
        await closeAction(page, "cancel");
        await expect(body(page)).toHaveValue("初稿");
        await ask();
        await closeAction(page, "discard");
        await expect(body(page)).toHaveCount(0);
        expect(a.writes).toHaveLength(0);
        if (exit === "戻る") await link(page, "文書-a").click();
        await button(page, "編集").click();
        await body(page).fill("再編集");
        await ask();
        a.fault.code = "denied";
        await closeAction(page, "save");
        await expect(page.getByTestId("window-close-confirm-error")).toBeVisible();
        await expect(body(page)).toHaveValue("再編集");
        await closeAction(page, "save");
        await expect(page.getByTestId("window-close-confirm-dialog")).toHaveCount(0);
        if (exit === "戻る") await expect(page).toHaveURL(/documents\/unaffiliated/);
        else await expect(button(page, "編集")).toBeVisible();
        expect(a.writes).toHaveLength(2);
        expect(a.docs.get("a")?.revision).toBe(2);
      });
    }
    for (const exit of ["キャンセル", "遷移"] as const) {
      test(`F4 新規 ${exit} の三択`, async ({ page }) => {
        const a = await mock(page, []);
        await page.goto("/tasks");
        await link(page, "未所属ノート").click();
        const begin = async () => {
          await button(page, "新規ノートを作成").click();
          await page.getByLabel("タイトル").fill("新規草稿");
        };
        const ask = () =>
          exit === "遷移"
            ? page.evaluate(() => history.back())
            : button(page, "キャンセル").click();
        await begin();
        await ask();
        await closeAction(page, "cancel");
        await expect(page.getByLabel("タイトル")).toHaveValue("新規草稿");
        await ask();
        await closeAction(page, "discard");
        expect(a.writes).toHaveLength(0);
        if (exit === "遷移") await link(page, "未所属ノート").click();
        await begin();
        await ask();
        a.fault.code = "denied";
        await closeAction(page, "save");
        await expect(page.getByTestId("window-close-confirm-error")).toBeVisible();
        await closeAction(page, "save");
        await expect(page.getByTestId("window-close-confirm-dialog")).toHaveCount(0);
        await expect(page).toHaveURL(exit === "遷移" ? /\/tasks$/ : /documents\/unaffiliated/);
        expect(a.writes).toHaveLength(2);
        expect(a.writes[0]?.body.operation_id).toBe(a.writes[1]?.body.operation_id);
      });
    }

    async function archivedCopy(page: Page, originalDirty: boolean, floating = false) {
      const original = make("a", { project_id: "p", doc_kind: "project_note" });
      const a = await mock(page, [original]);
      await goto(page, "a");
      await button(page, "ペインで開く").click();
      const panel = page.getByTestId("window-content-note:a");
      if (floating) await page.getByTestId("window-switch-floating-note:a").click();
      await panel.getByRole("button", { name: "編集", exact: true }).click();
      const area = panel.getByLabel("本文");
      if (originalDirty) await area.fill("元の原稿");
      a.docs.set("a", { ...original, revision: 2, doc_status: "archived" });
      await online(page);
      await panel.getByRole("button", { name: "コピーして新規ノートとして保存" }).click();
      await panel.getByLabel("タイトル").fill("コピー先");
      await area.fill("コピー先だけの加筆");
      return { ...a, panel, area, close: () => page.getByTestId("window-close-note:a").click() };
    }

    test("F4-A clean原稿からコピー先を閉じるとキャンセル保持・破棄は書込みなし", async ({
      page,
    }) => {
      const a = await archivedCopy(page, false);
      await a.close();
      await closeAction(page, "cancel");
      await expect(a.area).toHaveValue("コピー先だけの加筆");
      await a.close();
      await closeAction(page, "discard");
      await expect(a.panel).toHaveCount(0);
      expect(a.writes).toHaveLength(0);
    });
    for (const originalDirty of [false, true]) {
      test(`F4-A 元のdirty=${originalDirty}：拒否・不明は保持し、成功POSTだけで閉じる`, async ({
        page,
      }) => {
        const a = await archivedCopy(page, originalDirty, originalDirty && width > 600);
        await a.close();
        const dialog = page.getByTestId("window-close-confirm-dialog");
        for (const fault of ["denied", "unknown"]) {
          a.fault.code = fault;
          await closeAction(page, "save");
          await expect(dialog.getByTestId("window-close-confirm-error")).toBeVisible();
          await expect(a.area).toHaveValue("コピー先だけの加筆");
        }
        const start = deferred(),
          end = deferred();
        await page.route("**/api/v1/documents", async (r) => {
          start.resolve();
          await end.promise;
          await r.fallback();
        });
        try {
          await closeAction(page, "save");
          await start.promise;
          await expect(a.panel).toBeVisible();
          await expect(dialog.getByTestId("window-close-confirm-discard")).toBeDisabled();
        } finally {
          end.resolve();
        }
        await expect(a.panel).toHaveCount(0);
        expect(a.writes.map((w) => w.path)).toEqual(["documents", "documents", "documents"]);
        expect(a.writes.map((w) => w.body.operation_id)).toEqual(
          Array(3).fill(a.writes[0]?.body.operation_id),
        );
        expect(a.docs.get("new")?.content_md).toBe("コピー先だけの加筆");
        expect(a.docs.get("a")?.revision).toBe(2);
      });
    }
    for (const lockReason of ["archived", "unknown"] as const) {
      test(`F4-A locked（${lockReason}）では枠の保存は書かず、コピー先を保持する`, async ({
        page,
      }) => {
        const a = await archivedCopy(page, true);
        if (lockReason === "archived") a.project.status = "archived";
        else await page.route("**/api/v1/projects?*", (r) => r.abort());
        await online(page);
        await expect(a.area).toHaveJSProperty("readOnly", true);
        await a.close();
        await closeAction(page, "save");
        await expect(page.getByTestId("window-close-confirm-error")).toBeVisible();
        await closeAction(page, "cancel");
        await expect(a.area).toHaveValue("コピー先だけの加筆");
        expect(a.writes).toHaveLength(0);
      });
    }
    test("F4-A コピー先だけ破棄して戻ると、枠の三択は元の原稿を再度保護する", async ({ page }) => {
      const a = await archivedCopy(page, true);
      await a.panel.getByRole("button", { name: "キャンセル", exact: true }).click();
      await closeAction(page, "discard");
      await expect(a.area).toHaveValue("元の原稿");
      await a.close();
      await closeAction(page, "cancel");
      await expect(a.area).toHaveValue("元の原稿");
      expect(a.writes).toHaveLength(0);
    });
    for (const outcome of ["success", "refused", "unknown"] as const) {
      test(`F4-B 通常POST中は外枠遷移を待機し、${outcome}でも選択を上書きしない`, async ({
        page,
      }) => {
        const a = await mock(page, []);
        await page.goto("/tasks");
        await link(page, "未所属ノート").click();
        await button(page, "新規ノートを作成").click();
        await page.getByLabel("タイトル").fill("保留タイトル");
        await body(page).fill("保留本文");
        if (outcome !== "success") a.fault.code = outcome === "unknown" ? "unknown" : "denied";
        const start = deferred(),
          end = deferred();
        await page.route("**/api/v1/documents", async (r) => {
          start.resolve();
          await end.promise;
          await r.fallback();
        });
        try {
          await button(page, "保存").click();
          await start.promise;
          await link(page, "タスク").click();
          await expect(
            page.getByText("送信中です。結果が返るまで画面の移動を待っています。"),
          ).toBeVisible();
          await expect(page.getByTestId("window-close-confirm-discard")).toHaveCount(0);
          await expect(page).toHaveURL(/documents\/unaffiliated/);
          await expect(body(page)).toHaveValue("保留本文");
        } finally {
          end.resolve();
        }
        if (outcome === "success") {
          await expect(page).toHaveURL(/\/tasks$/);
          expect(a.docs.get("new")?.content_md).toBe("保留本文");
        } else {
          await closeAction(page, "cancel");
          await expect(page).toHaveURL(/documents\/unaffiliated/);
          await expect(page.getByLabel("タイトル")).toHaveValue("保留タイトル");
          await expect(body(page)).toHaveValue("保留本文");
          if (outcome === "unknown") {
            await button(page, "一覧で確認する").click();
            await expect(page.getByText(/一覧ではまだ確認できません/)).toBeVisible();
          }
          expect(a.docs.has("new")).toBe(false);
        }
        expect(a.writes.map((w) => w.path)).toEqual(["documents"]);
        if (outcome === "unknown") {
          const originalId = a.writes[0]?.body.operation_id;
          expect(typeof originalId).toBe("string");
          await button(page, "保存").click();
          await expect(page).toHaveURL(/\/documents\/new$/);
          expect(a.writes.map((w) => w.body.operation_id)).toEqual([originalId, originalId]);
        }
      });
    }
    for (const scope of ["project", "unaffiliated"] as const) {
      test(`F5 不明な作成の一覧照合は追加POSTなし：${scope}`, async ({ page }) => {
        const a = await mock(page, []);
        const project = scope === "project" ? "p" : null;
        await page.goto(project ? "/projects/p?tab=documents" : "/documents/unaffiliated");
        await button(page, "新規ノートを作成").click();
        await page.getByLabel("タイトル").fill("新規");
        await body(page).fill("下書き");
        a.fault.code = "unknown";
        await button(page, "保存").click();
        const check = button(page, "一覧で確認する");
        a.docs.set(
          "wrong",
          make("wrong", {
            project_id: project,
            doc_kind: project ? "project_note" : "standalone",
            title: "新規",
            content_md: "旧本文",
          }),
        );
        await check.click();
        await expect(page.getByText(/一覧ではまだ確認できません/)).toBeVisible();
        expect(a.writes).toHaveLength(1);
        await expect(body(page)).toHaveValue("下書き");
        a.fault.code = "unknown";
        await button(page, "保存").click();
        await expect(check).toBeVisible();
        expect(a.writes[1]?.body.operation_id).toBe(a.writes[0]?.body.operation_id);
        await body(page).fill("追記");
        a.fault.code = "unknown";
        await button(page, "保存").click();
        await expect(check).toBeVisible();
        expect(a.writes[2]?.body.operation_id).not.toBe(a.writes[0]?.body.operation_id);
        a.docs.set(
          "found",
          make("found", {
            project_id: project,
            doc_kind: project ? "project_note" : "standalone",
            title: "新規",
            content_md: "追記",
          }),
        );
        await check.click();
        await link(page, "作成済みの文書を開く").click();
        await expect(page).toHaveURL(/documents\/found$/);
        expect(a.writes).toHaveLength(3);
      });
    }
    for (const scope of ["project", "unaffiliated"] as const) {
      test(`F6/F7 条件ごとの空・作成・最後の正常値：${scope}`, async ({ page }) => {
        const project = scope === "project" ? "p" : null;
        const a = await mock(page, [
          make("current", { project_id: project }),
          make("archive", { project_id: project, doc_status: "archived" }),
        ]);
        await page.goto(project ? "/projects/p?tab=documents" : "/documents/unaffiliated");
        await expect(link(page, "文書-current")).toBeVisible();
        await expect(button(page, "新規ノートを作成")).toBeVisible();
        const start = deferred(),
          end = deferred();
        let fail = true;
        const endpoint = project ? "projects/p/documents" : "documents/unaffiliated";
        await page.route(`**/api/v1/${endpoint}?include_archived=true`, async (r) => {
          start.resolve();
          await end.promise;
          if (fail) await r.abort();
          else await r.fallback();
        });
        await showArchived(page, width);
        await start.promise;
        await expect(page.getByText("アーカイブ済みのドキュメントはありません")).toHaveCount(0);
        await expect(button(page, "新規ノートを作成")).toHaveCount(0);
        end.resolve();
        await expect(page.locator(".doc-list").getByText("取得できませんでした")).toBeVisible();
        await expect(page.getByText("アーカイブ済みのドキュメントはありません")).toHaveCount(0);
        fail = false;
        await button(page, "再取得").click();
        await expect(link(page, "文書-archive")).toBeVisible();
        fail = true;
        await online(page);
        await expect(page.getByText(/最終取得/)).toBeVisible();
        await expect(link(page, "文書-archive")).toBeVisible();
        await showActive(page, width);
        await expect(button(page, "新規ノートを作成")).toBeVisible();
        expect(a.writes).toHaveLength(0);
      });
    }
    test("F8 ブロック外の定義を詳細と同じ安全なリンクとして描画", async ({ page }) => {
      const md = "[設計書][d]\n\n[d]: https://example.com/design\n\n**カーソル**";
      await mock(page, [make("a", { content_md: md })]);
      await goto(page, "a");
      const attrs = (l: ReturnType<Page["locator"]>) =>
        l.evaluate((n) => [
          n.textContent,
          n.getAttribute("href"),
          n.getAttribute("target"),
          n.getAttribute("rel"),
        ]);
      const expected = await attrs(link(page, "設計書"));
      await button(page, "編集").click();
      await body(page).focus();
      await body(page).press("Control+End");
      const preview = page.locator(".doc-render a");
      await expect(preview).toHaveCount(1);
      expect(await attrs(preview)).toEqual(expected);
      await expect(page.locator(".doc-raw span:last-child")).not.toHaveClass("doc-mirror");
      await expect(body(page)).toHaveValue(md);
    });

    test("一覧 → 詳細 → 編集 → 保存、戻ると選択条件・フォーカスを復元", async ({ page }) => {
      const a = await mock(page, [make("a"), make("b", { doc_status: "canonical" })]);
      await goto(page, "unaffiliated");
      await page.getByRole("combobox", { name: "状態", exact: true }).selectOption("draft");
      await link(page, "文書-a").click();
      await button(page, "編集").click();
      await body(page).fill("確定");
      await button(page, "保存").click();
      await expect(body(page)).toHaveCount(0);
      await expect(page.locator(".doc-detail p").filter({ hasText: /^確定$/ })).toBeVisible();
      expect(a.writes[0]).toEqual({
        path: "documents/a",
        body: { expected_revision: 1, content_md: "確定" },
      });
      await link(page, "一覧に戻る").click();
      await expect(link(page, "文書-a")).toBeFocused();
      await expect(link(page, "文書-b")).toHaveCount(0);
    });
    for (const status of ["draft", "canonical"] as const)
      test(`新規 ${status}・unknown 手動再試行は同じ operation_id`, async ({ page }) => {
        const a = await mock(page, []);
        await goto(page, "unaffiliated");
        await expect(page.getByText("未所属ノートはまだありません")).toBeVisible();
        await button(page, "新規ノートを作成").click();
        await page.getByLabel("タイトル").fill("新規");
        if (status === "canonical") await page.getByLabel("正本として保存").check();
        await body(page).fill("新しい本文");
        a.fault.code = "unknown";
        await button(page, "保存").click();
        await expect(page.getByText(/同じ入力で再試行/)).toBeVisible();
        await button(page, "保存").click();
        await expect(page).toHaveURL(/documents\/new$/);
        expect(a.writes).toHaveLength(2);
        expect(a.writes[1]?.body).toEqual({
          ...a.writes[0]?.body,
          project_id: null,
          doc_kind: "standalone",
          doc_status: status,
        });
      });
    test("pinned直リンク・作成者・アーカイブ→一覧→後継正本", async ({ page }) => {
      const a = await mock(page, [
        make("a", {
          project_id: "p",
          doc_kind: "project_note",
          doc_status: "canonical",
          is_pinned_context: 1,
          successor_document_id: "intermediate",
          latest_canonical_document_id: "z",
          author: {
            type: "ai_member",
            member_id: "m",
            display_name: "ミューズ",
            model_snapshot: "M",
            effort_snapshot: "H",
          },
        }),
        make("z", { project_id: "p", doc_kind: "project_primary", doc_status: "canonical" }),
      ]);
      await page.goto("/projects/p?pinned=1");
      await expect(page.getByLabel("自動参照のみ")).toBeChecked();
      await expect(link(page, "文書-z")).toHaveCount(0);
      await expect(page.getByText(/ミューズ（モデル：M／推論レベル：H）/)).toBeVisible();
      await link(page, "文書-a").click();
      await button(page, "アーカイブする").click();
      await expect(page.getByRole("dialog", { name: "アーカイブの確認" })).toContainText(
        "自動参照の指定も OFF",
      );
      await button(page, "確定する").click();
      await expect(button(page, "編集")).toHaveCount(0);
      await link(page, "一覧に戻る").click();
      await showArchived(page, width);
      await link(page, "文書-a").click();
      await link(page, "後継の正本を開く").click();
      await expect(page).toHaveURL(/documents\/z$/);
      expect(a.writes).toEqual([{ path: "documents/a/archive", body: { expected_revision: 1 } }]);
    });
    test("判定A: archived projectに新規・変更手段がない", async ({ page }) => {
      const a = await mock(
        page,
        [
          make("a", {
            project_id: "p",
            doc_kind: "project_note",
            doc_status: "canonical",
            is_pinned_context: 1,
          }),
        ],
        "archived",
      );
      await page.goto("/projects/p?tab=documents");
      await expect(link(page, "文書-a")).toBeVisible();
      await expect(button(page, "新規ノートを作成")).toHaveCount(0);
      await showArchived(page, width);
      await expect(page.getByText("アーカイブ済みのドキュメントはありません")).toBeVisible();
      await expect(button(page, "新規ノートを作成")).toHaveCount(0);
      await showActive(page, width);
      await link(page, "文書-a").click();
      await expect(page.getByText("自動参照：ON")).toBeVisible();
      for (const n of ["正本にする", "編集", "アーカイブする"])
        await expect(button(page, n)).toHaveCount(0);
      await expect(page.getByRole("switch")).toHaveCount(0);
      expect(a.writes).toEqual([]);
    });
    test("正本化・参照競合で再取得し自動再送しない", async ({ page }) => {
      const a = await mock(page, [make("a", { project_id: "p", doc_kind: "project_note" })]);
      await goto(page, "a");
      await button(page, "正本にする").click();
      await button(page, "確定する").click();
      const pin = page.getByRole("switch");
      await expect(pin).toBeEnabled();
      a.fault.code = "revision_conflict";
      // A rejected toggle can already be back to OFF before check() inspects it.
      await pin.click();
      await expect(page.getByText(/変更できませんでした：revision_conflict/)).toBeVisible();
      await expect(pin).not.toBeChecked();
      expect(a.writes).toEqual([
        { path: "documents/a/promote", body: { expected_revision: 1 } },
        { path: "documents/a/pinned", body: { expected_revision: 2, is_pinned_context: true } },
      ]);
    });
    test("二度続く競合: 確認した版を使い入力を失わない", async ({ page }) => {
      const a = await mock(page, [make("a")]);
      await goto(page, "a");
      await button(page, "編集").click();
      await body(page).fill("自分の原稿");
      a.docs.set("a", make("a", { revision: 2, content_md: "他の版" }));
      await button(page, "保存").click();
      await button(page, "最新の内容を確認する").click();
      await expect(page.getByRole("dialog")).toContainText("他の版");
      a.docs.set("a", make("a", { revision: 3 }));
      await button(page, "最新の内容へ上書き保存する").click();
      await expect(body(page)).toHaveValue("自分の原稿");
      await expect(button(page, "最新の内容を確認する")).toBeVisible();
      expect(a.writes.map((w) => w.body.expected_revision)).toEqual([1, 2]);
    });
    test("形の切替・折返し選択・記法Undo・IME中に要素を保持", async ({ page }) => {
      await mock(page, [make("a")]);
      await goto(page, "a");
      await button(page, "編集").click();
      const original = `${"あいうえお".repeat(33)}\n\n次`;
      await body(page).fill(original);
      await body(page).evaluate((n: HTMLTextAreaElement) => {
        n.focus();
        n.setSelectionRange(4, 118);
        n.dispatchEvent(new Event("select", { bubbles: true }));
      });
      await button(page, "太字").click();
      await expect(body(page)).toHaveValue(
        `${original.slice(0, 4)}**${original.slice(4, 118)}**${original.slice(118)}`,
      );
      await body(page).press("Control+z");
      await expect(body(page)).toHaveValue(original);
      await button(page, "ペインで開く").click();
      const panel = page.getByTestId("window-content-note:a");
      await expect(panel.getByLabel("本文")).toHaveValue(original);
      const pos = () =>
        body(page).evaluate((n: HTMLTextAreaElement) => [n.selectionStart, n.selectionEnd]);
      expect(await pos()).toEqual([4, 118]);
      if (width > 600) {
        await page.getByTestId("window-switch-floating-note:a").click();
        expect(await pos()).toEqual([4, 118]);
      }
      await button(page, "専用画面で開く").click();
      await expect(body(page)).toHaveValue(original);
      expect(await pos()).toEqual([4, 118]);
      expect(
        await body(page).evaluate((n: HTMLTextAreaElement) => {
          n.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true, data: "変" }));
          n.scrollTop = 15;
          n.dispatchEvent(new Event("scroll"));
          n.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true, data: "変換" }));
          return n.isConnected;
        }),
      ).toBe(true);
    });
    test("共通の閉鎖確認: cancel / discard / save", async ({ page }) => {
      const a = await mock(page, [make("a")]);
      await goto(page, "unaffiliated");
      const pane = () => button(page, "ペインで開く").click();
      await pane();
      await button(page, "編集").click();
      await body(page).fill("破棄候補");
      const close = () => page.getByTestId("window-close-note:a").click();
      await close();
      await page.getByTestId("window-close-confirm-cancel").click();
      await expect(body(page)).toHaveValue("破棄候補");
      await close();
      await page.getByTestId("window-close-confirm-discard").click();
      expect(a.writes).toHaveLength(0);
      await pane();
      await button(page, "編集").click();
      await body(page).fill("確定");
      await close();
      a.fault.code = "denied";
      await closeAction(page, "save");
      await expect(page.getByTestId("window-close-confirm-error")).toBeVisible();
      await expect(body(page)).toHaveValue("確定");
      await page.getByTestId("window-close-confirm-save").click();
      await expect(page.getByTestId("window-content-note:a")).toHaveCount(0);
      expect(a.docs.get("a")?.content_md).toBe("確定");
    });
    test("Markdown表示と編集面が外部画像・生HTMLを能動DOMにしない", async ({ page }) => {
      let hits = 0;
      await page.route("**/standin-image.png", (r) => {
        hits++;
        return r.abort();
      });
      const md =
        "見出し前の段落\n\n<div data-inert-specimen>目印</div>\n\n![代替](/standin-image.png) [無効](javascript:noop)\n\n`<var>コード</var>`";
      await mock(page, [make("a", { content_md: md })]);
      await goto(page, "a");
      await expect(button(page, "編集")).toBeVisible();
      const bad = page.locator(".doc img, .doc [data-inert-specimen], .doc a[href^='javascript:']");
      await expect(bad).toHaveCount(0);
      await button(page, "編集").click();
      await expect(page.locator(".doc-render").first()).toBeVisible();
      await expect(bad).toHaveCount(0);
      expect(hits).toBe(0);
    });
    test("専用詳細で改訂案・旧版・直接後継を分ける。無い文書は404", async ({ page }) => {
      await mock(page, [
        make("proposal", {
          doc_status: "proposal",
          base_document_id: "base",
          base_document_revision: 1,
        }),
        make("base", { doc_status: "archived", successor_document_id: "next" }),
        make("next", {
          doc_status: "canonical",
          base_document: { id: "base", revision: 1, doc_status: "archived" },
        }),
      ]);
      await goto(page, "unaffiliated");
      const line = page.locator("li").filter({ has: link(page, "文書-proposal") });
      await expect(line.getByText("比較・承認")).toHaveAttribute(
        "href",
        "/documents/proposal/revision-review",
      );
      await link(page, "文書-proposal").click();
      await expect(link(page, "現在の正本と比較・承認")).toBeVisible();
      await expect(button(page, "正本にする")).toHaveCount(0);
      await goto(page, "base");
      await link(page, "後継の文書を開く（現在は正本ではありません）").click();
      await expect(link(page, "改訂前の旧版（アーカイブ）を開く")).toBeVisible();
      await goto(page, "absent");
      await expect(page.getByText("指定されたドキュメントが見つかりません")).toBeVisible();
    });
    test("編集中アーカイブ: 原稿を新規コピー、大元を書き換えない", async ({ page }) => {
      const a = await mock(page, [make("a")]);
      await goto(page, "a");
      await button(page, "編集").click();
      await body(page).fill("残す草稿");
      a.fault.code = "document_archived";
      a.docs.set("a", make("a", { doc_status: "archived", revision: 2 }));
      await button(page, "保存").click();
      await button(page, "コピーして新規ノートとして保存").click();
      await expect(body(page)).toHaveValue("残す草稿");
      await button(page, "保存").click();
      await expect(page).toHaveURL(/documents\/new$/);
      expect(a.writes.map((w) => w.path)).toEqual(["documents/a", "documents"]);
      expect(a.docs.get("a")?.content_md).not.toBe("残す草稿");
    });
    test("空のプロジェクト/アーカイブ/不一致・作成の種別選択", async ({ page }) => {
      const a = await mock(page, [make("a")]);
      await page.goto("/projects/p?tab=documents");
      await expect(page.getByText("このプロジェクトのドキュメントはまだありません")).toBeVisible();
      await showArchived(page, width);
      await expect(page.getByText("アーカイブ済みのドキュメントはありません")).toBeVisible();
      await expect(button(page, "新規ノートを作成")).toHaveCount(0);
      await showActive(page, width);
      await button(page, "新規ノートを作成").click();
      await page.getByLabel("主要資料").check();
      await page.getByLabel("タイトル").fill("主要");
      await button(page, "保存").click();
      await expect(page).toHaveURL(/documents\/new$/);
      expect(a.writes[0]?.body.doc_kind).toBe("project_primary");
      await goto(page, "unaffiliated");
      await page.getByRole("combobox", { name: "状態" }).selectOption("minutes");
      await button(page, "絞り込みを解除").click();
      await expect(link(page, "文書-a")).toBeVisible();
    });
    test("更新失敗: 最後の表示を維持・再取得 / 結果不明の更新を再送しない", async ({ page }) => {
      const a = await mock(page, [
        make("a", { doc_status: "canonical", project_id: "p", doc_kind: "project_note" }),
      ]);
      await goto(page, "a");
      const s = page.getByRole("switch");
      await expect(s).toBeEnabled();
      a.fault.code = "unknown";
      await s.check();
      await expect(button(page, "最新の状態を確認")).toBeVisible();
      await expect(s).toBeDisabled();
      await button(page, "最新の状態を確認").click();
      await expect(s).toBeEnabled();
      expect(a.writes).toHaveLength(1);
      await page.route("**/api/v1/documents/a", (r) => r.abort());
      await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
      await expect(page.getByText(/最新の情報を取得できません/)).toBeVisible();
      await expect(page.getByRole("heading", { name: "文書-a" })).toBeVisible();
      await page.unroute("**/api/v1/documents/a");
      await button(page, "再取得").click();
      await expect(button(page, "再取得")).toHaveCount(0);
    });
    test("S15→未所属→詳細から戻り先を保持・一覧スクロールを復元", async ({ page }) => {
      const docs = Array.from({ length: 28 }, (_, i) => make(String(i).padStart(2, "0")));
      await mock(page, docs);
      await page.goto("/tasks");
      await link(page, "未所属ノート").click();
      const row = link(page, "文書-22");
      await row.scrollIntoViewIfNeeded();
      const before = await page.locator(".doc-list").evaluate((n) => n.scrollTop);
      expect(before).toBeGreaterThan(0);
      await row.click();
      await link(page, "一覧に戻る").click();
      await expect(row).toBeFocused();
      await expect(link(page, "タスク一覧へ戻る")).toBeVisible();
      expect(
        Math.abs((await page.locator(".doc-list").evaluate((n) => n.scrollTop)) - before),
      ).toBeLessThan(3);
    });
    test("オフライン・更新結果不明を区別し、原稿の破棄を明示確認", async ({ page }) => {
      const a = await mock(page, [make("a")]);
      await goto(page, "a");
      await button(page, "編集").click();
      await body(page).fill("未確定");
      a.fault.code = "unknown";
      await button(page, "保存").click();
      await expect(body(page)).toHaveValue("未確定");
      await expect(button(page, "保存")).toBeDisabled();
      expect(a.writes).toHaveLength(1);
      await link(page, "一覧に戻る").click();
      await page.getByTestId("window-close-confirm-cancel").click();
      await expect(body(page)).toHaveValue("未確定");
      await page.context().setOffline(true);
      await expect(page.getByText(/オフライン。/)).toBeVisible();
      await page.context().setOffline(false);
      page.once("dialog", (d) => d.accept());
      await button(page, "最新の内容で読み込み直す").click();
      await expect(body(page)).toHaveValue("最初の段落\n\n次の段落");
    });
    test("別文書のドロワー/シートへ切り替えると、編集の破棄と維持を選べる", async ({ page }) => {
      const a = await mock(page, [
        make("a", {
          doc_status: "canonical",
          base_document_id: "before",
          base_document: { id: "before", doc_status: "archived", revision: 2 },
        }),
        make("before", { doc_status: "archived" }),
      ]);
      await goto(page, "unaffiliated");
      await button(page, "ペインで開く").click();
      await button(page, "編集").click();
      await body(page).fill("一時の草稿");
      await link(page, "改訂前の旧版（アーカイブ）を開く").click();
      await page.getByTestId("window-close-confirm-cancel").click();
      await expect(body(page)).toHaveValue("一時の草稿");
      await link(page, "改訂前の旧版（アーカイブ）を開く").click();
      await page.getByTestId("window-close-confirm-discard").click();
      await expect(
        page
          .getByTestId("window-content-note:before")
          .getByRole("heading", { name: "文書-before" }),
      ).toBeVisible();
      expect(a.writes).toHaveLength(0);
    });
    test("F4 別ペインへの置換は保存失敗なら留まり、成功で一度だけ置換", async ({ page }) => {
      const a = await mock(page, [
        make("a", {
          doc_status: "canonical",
          base_document_id: "before",
          base_document: { id: "before", doc_status: "archived", revision: 2 },
        }),
        make("before", { doc_status: "archived" }),
      ]);
      await goto(page, "unaffiliated");
      await button(page, "ペインで開く").click();
      await button(page, "編集").click();
      await body(page).fill("確定原稿");
      await link(page, "改訂前の旧版（アーカイブ）を開く").click();
      a.fault.code = "denied";
      await closeAction(page, "save");
      await expect(page.getByTestId("window-close-confirm-error")).toBeVisible();
      await expect(body(page)).toHaveValue("確定原稿");
      await closeAction(page, "save");
      await expect(page.getByTestId("window-content-note:before")).toBeVisible();
      expect(a.writes).toHaveLength(2);
      expect(a.docs.get("a")?.revision).toBe(2);
    });
    test("折返しの原文と描画位置・OS履歴イベント・変換中のraw表示", async ({ page }) => {
      const base = `${"入力".repeat(105)}\n\n**装飾** 内容`;
      await mock(page, [make("a", { content_md: base })]);
      await goto(page, "a");
      await button(page, "編集").click();
      const area = body(page);
      await area.evaluate((n: HTMLTextAreaElement) => {
        n.focus();
        n.setSelectionRange(0, 9);
        n.dispatchEvent(new Event("select", { bubbles: true }));
      });
      const rendered = page.locator(".doc-render").filter({ has: page.locator("strong") });
      await expect(rendered).toBeVisible();
      const gap = await rendered.evaluate((n) =>
        Math.abs(
          n.getBoundingClientRect().top -
            (document.querySelector(".doc-raw .doc-mirror:last-child")?.getBoundingClientRect()
              .top ?? -1000),
        ),
      );
      expect(gap).toBeLessThan(2);
      await button(page, "太字").click();
      await area.evaluate((n) =>
        n.dispatchEvent(
          new InputEvent("beforeinput", {
            inputType: "historyUndo",
            bubbles: true,
            cancelable: true,
          }),
        ),
      );
      await expect(area).toHaveValue(base);
      await area.evaluate((n) =>
        n.dispatchEvent(
          new InputEvent("beforeinput", {
            inputType: "historyRedo",
            bubbles: true,
            cancelable: true,
          }),
        ),
      );
      await expect(area).toHaveValue(`**${base.slice(0, 9)}**${base.slice(9)}`);
      await area.evaluate((n: HTMLTextAreaElement) => {
        n.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
        n.scrollTop = 15;
        n.dispatchEvent(new Event("scroll"));
      });
      await expect(page.locator(".doc-raw span").first()).not.toHaveClass("doc-mirror");
      await area.evaluate((n) =>
        n.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true })),
      );
    });
  });
}
