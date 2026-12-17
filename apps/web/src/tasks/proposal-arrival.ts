import { proposalFromResponse } from "../conversation/proposal";

export type ProposalArrival = Readonly<{
  proposal_id: string;
  conversation_id: string;
  at: number;
}>;
type ReceiptMessage = Parameters<typeof proposalFromResponse>[0] & {
  readonly id: string;
  readonly conversation_id: string;
  readonly server_seq: number;
};

const observed = new Set<string>();
const listeners = new Set<(arrival: ProposalArrival) => void>();

export function subscribeProposalArrival(listener: (arrival: ProposalArrival) => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

// Read-only observer of a fully applied incremental snapshot; never requests
// messages, interprets a render, or mutates the conversation engine.
export function observeProposalCommit(
  conversation: string,
  messages: readonly ReceiptMessage[],
  lower: number,
  upper: number,
  at: number,
) {
  if (upper <= lower) return;
  const canonical = new Map(messages.map((message) => [message.id, message] as const));
  for (const message of canonical.values()) {
    if (
      message.conversation_id !== conversation ||
      message.server_seq <= lower ||
      message.server_seq > upper ||
      !proposalFromResponse(message)
    )
      continue;
    const key = `t25:proposal-received:${JSON.stringify([conversation, message.id])}`;
    if (observed.has(key)) continue;
    observed.add(key);
    const receipt: ProposalArrival = { proposal_id: message.id, conversation_id: conversation, at };
    try {
      if (sessionStorage.getItem(key) !== null) continue;
      sessionStorage.setItem(key, String(at));
      sessionStorage.setItem("t25:proposal-arrived", JSON.stringify(receipt));
    } catch {
      // Storage can be disabled; in-memory delivery must not affect sync.
    }
    for (const listener of listeners) {
      try {
        listener(receipt);
      } catch {
        /* An S15 observer cannot fail the commit. */
      }
    }
  }
}
