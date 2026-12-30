// The object shape at the SDK codec boundary is deliberately isolated in Wire.
export type Bytes = Uint8Array;
export type Service = "daemon" | "gadget";
export type Headers = Array<{ name: string; value: string }>;
export type Frame = { streamId: bigint } & (
  | {
      kind: "request";
      value: { verb: string; path: string; headers: Headers; body: Bytes; endBody: boolean };
    }
  | { kind: "response"; value: { status: number; body: Bytes; endBody: boolean } }
  | { kind: "body_chunk"; value: { data: Bytes; endBody: boolean } }
  | { kind: "reset"; value: { code: number; reason: string } }
  | { kind: null; value: null }
);
export interface Wire {
  encodeServiceFrame(f: Frame): Bytes;
  decodeServiceFrame(b: Bytes): Frame;
  encodeServiceRequest(q: { service: Service; payload: Bytes }): Bytes;
  decodeServiceResponse(b: Bytes): { payload: Bytes };
  encodeNoiseFrames(b: Bytes): Iterable<Bytes>;
  NoiseFrameDecoder: new () => { decode(fragment: Bytes): Bytes | null };
  encodeControlFrame(b: Bytes): Bytes;
  LengthFrameDecoder: new () => { feed(b: Bytes): Iterable<Bytes> };
}
export interface Cipher {
  encrypt(b: Bytes): Bytes | Promise<Bytes>;
  decrypt(b: Bytes): Bytes | Promise<Bytes>;
  destroy(): void;
}
export interface Initiator {
  signal: AbortSignal;
  writeMessage1(): Promise<Bytes>;
  readMessage2(b: Bytes): Promise<void>;
  writeMessage3(): Promise<Bytes>;
  split(): Promise<Cipher>;
  destroy(): void;
}
export const empty = new Uint8Array(0);
export class Transport {
  private id = 1n;
  private tx = Promise.resolve();
  private rx = Promise.resolve();
  private ended = false;
  private readonly dec: InstanceType<Wire["NoiseFrameDecoder"]>;
  constructor(
    private readonly wire: Wire,
    private readonly pair: Cipher,
    private readonly send: (x: Bytes) => Promise<void>,
    private readonly onDead: () => void,
  ) {
    this.dec = new wire.NoiseFrameDecoder();
  }
  get dead() {
    return this.ended;
  }
  close() {
    if (this.ended) return;
    this.ended = true;
    try {
      this.pair.destroy();
    } finally {
      this.onDead();
    }
  }
  private live() {
    if (this.ended) throw Error("transport dead");
  }
  reserve() {
    this.live();
    if (this.id > 0x7fffffffffffffffn) {
      this.close();
      throw Error("stream ids exhausted");
    }
    return this.id++;
  }
  write(service: Service, frame: Frame) {
    const op = this.tx.then(async () => {
      try {
        this.live();
        const envelope = this.wire.encodeServiceRequest({
          service,
          payload: this.wire.encodeServiceFrame(frame),
        });
        for (const frag of this.wire.encodeNoiseFrames(envelope)) {
          this.live();
          const c = await this.pair.encrypt(frag);
          this.live();
          await this.send(c);
        }
      } catch (e) {
        this.close();
        throw e;
      }
    });
    this.tx = op.catch(() => {});
    return op;
  }
  read(ciphertext: Bytes): Promise<Frame | null> {
    const op = this.rx.then(async () => {
      try {
        this.live();
        const frag = await this.pair.decrypt(ciphertext);
        this.live();
        const env = this.dec.decode(frag);
        if (!env) return null;
        const { payload } = this.wire.decodeServiceResponse(env);
        if (!payload.length) throw Error("empty service response");
        const f = this.wire.decodeServiceFrame(payload);
        if (f.kind === "request") throw Error("inbound request");
        return f.kind === null ? null : f;
      } catch (e) {
        this.close();
        throw e;
      }
    });
    this.rx = op.then(
      () => {},
      () => {},
    );
    return op;
  }
}
