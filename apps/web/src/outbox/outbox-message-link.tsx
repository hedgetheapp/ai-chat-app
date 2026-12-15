import { Link } from "@tanstack/react-router";

// Button asChild に実際の Link を渡すため、ラッパー要素は増やさない。
export function outboxMessageLink(
  target:
    | { readonly to: "/" }
    | { readonly to: "/projects/$projectId"; readonly params: { readonly projectId: string } },
  entry: { readonly message_id: string; readonly conversation_id: string },
  purpose: "409" | "403" | "acked",
  className?: string,
) {
  const hash = `outbox:${purpose}:${encodeURIComponent(entry.conversation_id)}`;
  const search = { message: entry.message_id };
  const label = purpose === "403" ? "原因を確認（対象会話へ）" : "対象会話を開く";
  return target.to === "/" ? (
    <Link to="/" search={search} hash={hash} className={className}>
      {label}
    </Link>
  ) : (
    <Link
      to="/projects/$projectId"
      params={target.params}
      search={search}
      hash={hash}
      className={className}
    >
      {label}
    </Link>
  );
}
