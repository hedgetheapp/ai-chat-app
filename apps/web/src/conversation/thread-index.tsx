import { useSearch } from "@tanstack/react-router";
import { useEffect, useState } from "react";
import { MemberIcon } from "../components/member/member-icon";
import { ContextualDateTime } from "../components/time";
import { toPlainTextExcerpt } from "./labels";
import {
  affiliation,
  type Bucket,
  groupCards,
  initialScope,
  type ThreadCard,
} from "./thread-index-model";
import { useIndexConsumer, useThreadWorkspace } from "./thread-workspace";
import "./thread-index.css";

export function ThreadIndexRoute() {
  const { chat } = useSearch({ strict: false }) as { chat?: string };
  return <ThreadIndex origin="nav" project={chat ?? null} />;
}
export function ThreadIndex({
  origin,
  project,
  visible = true,
}: {
  origin: "nav" | "chat";
  project: string | null;
  visible?: boolean;
}) {
  const c = useThreadWorkspace(),
    [scope, setScope] = useState(() => initialScope(origin)),
    [tab, setTab] = useState<Bucket>("active");
  useIndexConsumer(visible);
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (!visible) return;
    const id = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, [visible]);
  const snapshot = c?.snapshot,
    data = snapshot?.items,
    groups = groupCards(data ?? [], scope, project);
  const current = c?.indexState === "ready";
  const count = (n: number) => (!data ? "—" : current ? String(n) : "—（前回 " + n + "）");
  const labels = { active: "進行中", approval: "承認待ち", complete: "✓ 完了スレッド" } as const;
  const member = (id: string) => c?.members.find((m) => m.id === id);
  const actor = (v: string) =>
    v === "user" ? "清志" : (member(v.slice(7))?.name ?? "メンバー " + v.slice(7, 15));
  const elapsed = (s: string | null) => {
    const v = s ? Date.parse(s) : NaN;
    if (!Number.isFinite(v)) return "";
    const n = Math.max(0, Math.floor((now - v) / 1000));
    return " " + Math.floor(n / 60) + ":" + String(n % 60).padStart(2, "0");
  };
  const card = (r: ThreadCard) => (
    <li key={r.id}>
      <button
        type="button"
        className="g3-card"
        onClick={() =>
          c?.open({
            kind: "card",
            ref: { id: r.id, parent_id: r.parent_id, root_id: r.root_id, project_id: r.project_id },
          })
        }
      >
        {!current && <small>前回取得時の状態</small>}
        {scope === "all" && <small>{affiliation(r)}</small>}
        <b>{r.title || "スレッド"}</b>
        <span>
          {r.state === "approval"
            ? "承認待ち"
            : r.state === "complete"
              ? "✓ 完了"
              : r.state === "running"
                ? "● 実行中" + (current ? elapsed(r.started_at) : "")
                : r.state === "queued"
                  ? "待機・引継ぎ中"
                  : r.state === "attention"
                    ? "要対応"
                    : "状態未確認"}
        </span>
        {r.is_archived === 1 && <small>アーカイブ済み</small>}
        {/* biome-ignore lint/a11y/useAriaPropsSupportedByRole: 参加メンバーのアイコン列へのラベル付けのため（中身は title 付きアイコン） */}
        <span aria-label="参加メンバー">
          {r.actors.length
            ? r.actors.map((a) => (
                <span key={a} title={actor(a)}>
                  <MemberIcon
                    size="sm"
                    name={actor(a)}
                    iconPresetId={
                      a === "user" ? null : (member(a.slice(7))?.icon_preset_id ?? null)
                    }
                  />
                </span>
              ))
            : "参加記録なし"}
        </span>
        <span className="g3-excerpt">
          {r.excerpt !== null
            ? (r.sender_type === "user"
                ? "清志"
                : r.sender_member_id
                  ? actor("member:" + r.sender_member_id)
                  : "AI メンバー") +
              "：" +
              toPlainTextExcerpt(r.excerpt)
            : "まだ返信はありません"}
        </span>
        <small>
          返信 {r.replies}件 ・ <ContextualDateTime value={r.updated} />
          　›
        </small>
      </button>
    </li>
  );
  return (
    <section aria-label="全スレッド一覧" className="g3-index">
      <div className="g3-head">
        <h2>全スレッド一覧</h2>
        {/* biome-ignore lint/a11y/useSemanticElements: 切替ボタンのグループで、fieldset 化すると表示が変わるため role="group" を使う */}
        <div role="group" aria-label="表示範囲">
          {(["all", "chat"] as const).map((k) => (
            <button key={k} type="button" aria-pressed={scope === k} onClick={() => setScope(k)}>
              {k === "all" ? "全チャット" : "このチャット"}
            </button>
          ))}
        </div>
        <button type="button" onClick={c?.reload} disabled={!c || !visible}>
          最新を取得
        </button>
        {/* biome-ignore lint/a11y/useSemanticElements: 切替ボタンのグループで、fieldset 化すると表示が変わるため role="group" を使う */}
        <div role="group" aria-label="表示状態">
          {(["active", "approval", "complete"] as const).map((k) => (
            <button
              key={k}
              className={k === "complete" ? "g3-last" : ""}
              type="button"
              aria-pressed={tab === k}
              onClick={() => setTab(k)}
            >
              {labels[k]} {count(groups[k].length)}
            </button>
          ))}
        </div>
      </div>
      <div className="g3-items">
        {!c ? (
          <p role="alert">スレッド表示に接続できません</p>
        ) : (
          !current && (
            <p role="status">
              現在は未確認。{snapshot && <>最後の取得時刻：{snapshot.as_of}。 </>}
              {c.indexState === "error"
                ? c.error
                : c.indexState === "loading"
                  ? "取得中…"
                  : "取得停止中"}{" "}
              <button type="button" onClick={c.reload}>
                再取得
              </button>
            </p>
          )
        )}
        {data && (
          <>
            {groups[tab].length ? (
              <ul>{groups[tab].map(card)}</ul>
            ) : (
              <p>
                {current ? "この範囲に" : "前回取得時、この範囲に"}「{labels[tab]}
                」のスレッドはありません。
              </p>
            )}
            {tab === "active" && groups.other.length > 0 && (
              <details>
                <summary>要対応・状態未確認（件数外）{count(groups.other.length)}</summary>
                <ul>{groups.other.map(card)}</ul>
              </details>
            )}
          </>
        )}
      </div>
    </section>
  );
}
