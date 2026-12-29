import {
  type Bytes,
  Cipher,
  InitiatorCore,
  empty,
  fresh,
} from "./noise-core.js";
export const HANDSHAKE_TIMEOUT_MS = 20000;
export interface NoiseSession {
  encrypt(data: Uint8Array): Promise<Bytes>;
  decrypt(data: Uint8Array): Promise<Bytes>;
  destroy(): void;
}
function transport(tx: Cipher, rx: Cipher): NoiseSession {
  let dead = false;
  const lanes: [Promise<void>, Promise<void>] = [Promise.resolve(), Promise.resolve()];
  function op(i: 0 | 1, src: Uint8Array) {
    if (dead) return Promise.reject(Error("closed session"));
    const copy = Uint8Array.from(src);
    const run = lanes[i].then(async () => {
      if (dead) throw Error("closed session");
      try {
        const out = await (i === 0 ? tx : rx).crypt(i === 0, empty, copy);
        if (dead) throw Error("closed session");
        return out;
      } catch {
        dead = true;
        throw Error("transport failed");
      }
    });
    lanes[i] = run.then(
      () => {},
      () => {},
    );
    return run;
  }
  return {
    encrypt: (x) => op(0, x),
    decrypt: (x) => op(1, x),
    destroy() {
      dead = true;
    },
  };
}
export function createInitiator() {
  let phase = 0,
    core: InitiatorCore | undefined;
  const ac = new AbortController(),
    deadline = Date.now() + HANDSHAKE_TIMEOUT_MS;
  const destroy = () => {
    phase = -1;
    core = undefined;
    clearTimeout(timer);
    ac.abort();
  };
  const timer = setTimeout(destroy, HANDSHAKE_TIMEOUT_MS);
  async function step<T>(
    expected: number,
    next: number,
    fn: () => Promise<T>,
  ): Promise<T> {
    if (Date.now() >= deadline) destroy();
    if (phase !== expected) throw Error("handshake not ready");
    phase = -2;
    let abort: () => void = () => {};
    try {
      const closed = new Promise<never>((_, rej) => {
        abort = () => rej(Error("closed handshake"));
        ac.signal.addEventListener("abort", abort, { once: true });
      });
      const v = await Promise.race([closed, fn()]);
      if (ac.signal.aborted || Date.now() >= deadline)
        throw Error("expired handshake");
      phase = next;
      return v;
    } catch {
      destroy();
      throw Error("handshake failed");
    } finally {
      ac.signal.removeEventListener("abort", abort);
      if (ac.signal.aborted) core = undefined;
    }
  }
  return {
    signal: ac.signal,
    destroy,
    writeMessage1: () =>
      step(0, 1, async () => {
        const [e, s] = await Promise.all([fresh(), fresh()]);
        if (ac.signal.aborted) throw Error("closed");
        core = new InitiatorCore(e, s);
        return core.first(empty, empty);
      }),
    readMessage2: (msg: Uint8Array) => {
      const data = Uint8Array.from(msg);
      return step(1, 2, () => core!.second(data));
    },
    writeMessage3: () => step(2, 3, () => core!.third(empty)),
    split: () =>
      step(3, 4, async () => {
        const [tx, rx] = await core!.state.split();
        core = undefined;
        clearTimeout(timer);
        return transport(tx, rx);
      }),
  };
}
