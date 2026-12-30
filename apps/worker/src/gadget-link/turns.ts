import type { Link } from "./link";
import type { Claim, Context, Receipt, Turn, TurnEvent, Turns } from "./procedure";
// Exact session choice, package rendering, machine-line generation, event classification
// belong to the existing executor. Their missing definitions are deliberately not guessed.
export interface CanonicalExecutor {
  make(c: Claim, ctx: Context): { session: string; message: string; machineLine: string } | null;
  bind(
    c: Claim,
    ctx: Context,
    session: string,
  ): {
    take(raw: Record<string, unknown>): TurnEvent | null;
    acknowledge(ack: Record<string, unknown>): void;
  };
}
type Obj = Record<string, unknown>;
export class LinkedTurns implements Turns {
  private sink?: { take: (e: Obj) => void; end: () => void };
  constructor(
    private link: () => Link | undefined,
    private canon: CanonicalExecutor,
  ) {}
  event(e: Obj) {
    this.sink?.take(e);
  }
  disconnected() {
    this.sink?.end();
  }
  async prepare(c: Claim, ctx: Context, signal: AbortSignal): Promise<Turn | null> {
    const link = this.link();
    if (!link?.ready || this.sink || signal.aborted) return null;
    const prep = this.canon.make(c, ctx);
    if (!prep) return null;
    const classifier = this.canon.bind(c, ctx, prep.session);
    let ended = false,
      ack = false,
      called = false,
      held: Obj[] = [],
      pending: TurnEvent[] = [],
      size = 0;
    let wake: undefined | (() => void);
    const finish = () => {
      ended = true;
      held = [];
      pending = [];
      size = 0;
      wake?.();
      signal.removeEventListener("abort", finish);
      if (this.sink === sink) this.sink = undefined;
    };
    const add = (raw: Obj) => {
      const e = classifier.take(raw);
      if (e) {
        size += new TextEncoder().encode(e.text).length;
        if (pending.length >= 256 || size > 1024 * 1024) {
          finish();
          return;
        }
        pending.push(e);
        wake?.();
      }
    };
    const sink = {
      end: finish,
      take: (raw: Obj) => {
        if (ended) return;
        if (!ack) {
          size += new TextEncoder().encode(JSON.stringify(raw)).length;
          if (held.length >= 256 || size > 64 * 1024) {
            finish();
            return;
          }
          held.push(raw);
        } else add(raw);
      },
    };
    this.sink = sink;
    signal.addEventListener("abort", finish, { once: true });
    async function* events() {
      while (!ended) {
        if (!pending.length) {
          await new Promise<void>((r) => (wake = r));
          wake = undefined;
          continue;
        }
        const e = pending.shift()!;
        size -= new TextEncoder().encode(e.text).length;
        yield e;
      }
    }
    return {
      ...prep,
      events: events(),
      close: finish,
      send: async (): Promise<Receipt> => {
        if (called || ended || signal.aborted || this.link() !== link || !link.ready)
          return "not_sent";
        called = true;
        const result = await link.sendChat(prep.session, prep.message);
        if (ended || signal.aborted) return "unknown";
        if (result.kind !== "accepted") return result.kind;
        classifier.acknowledge(result.ack);
        ack = true;
        size = 0;
        for (const raw of held) {
          if (ended) break;
          add(raw);
        }
        held = [];
        return "accepted";
      },
    };
  }
}
