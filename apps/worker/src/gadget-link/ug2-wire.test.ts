import { describe, expect, it } from "vitest";
import type { Frame } from "./transport";
import { ug1Wire } from "./ug2-wire";
import { decodeServiceRequest } from "./wire";

describe("U-G2 <-> U-G1 wire adapter", () => {
  it("round-trips a request frame through the real wire codec", () => {
    const f: Frame = {
      streamId: 7n,
      kind: "request",
      value: {
        verb: "POST",
        path: "/chat/stream",
        headers: [{ name: "content-type", value: "application/json" }],
        body: new Uint8Array([1, 2, 3]),
        endBody: true,
      },
    };
    const back = ug1Wire.decodeServiceFrame(ug1Wire.encodeServiceFrame(f));
    expect(back).toEqual(f);
  });

  it("round-trips body_chunk and reset frames", () => {
    const chunk: Frame = {
      streamId: 3n,
      kind: "body_chunk",
      value: { data: new Uint8Array([9, 8]), endBody: false },
    };
    expect(ug1Wire.decodeServiceFrame(ug1Wire.encodeServiceFrame(chunk))).toEqual(chunk);
    const reset: Frame = {
      streamId: 3n,
      kind: "reset",
      value: { code: 1, reason: "cancelled" },
    };
    expect(ug1Wire.decodeServiceFrame(ug1Wire.encodeServiceFrame(reset))).toEqual(reset);
  });

  it("maps service names to the real SDK enum numbers (daemon=0, gadget=6)", () => {
    const payload = new Uint8Array([42]);
    expect(
      decodeServiceRequest(ug1Wire.encodeServiceRequest({ service: "daemon", payload })).service,
    ).toBe(0);
    expect(
      decodeServiceRequest(ug1Wire.encodeServiceRequest({ service: "gadget", payload })).service,
    ).toBe(6);
  });

  it("control frames use the real little-endian length prefix and decode back", () => {
    const data = new Uint8Array([5, 6, 7, 8, 9]);
    const framed = ug1Wire.encodeControlFrame(data);
    expect([framed[0], framed[1], framed[2], framed[3]]).toEqual([5, 0, 0, 0]);
    const dec = new ug1Wire.LengthFrameDecoder();
    expect([...dec.feed(framed)]).toEqual([data]);
  });

  it("noise frames reassemble through the real decoder", () => {
    const data = new Uint8Array(70000).map((_, i) => i % 251);
    const dec = new ug1Wire.NoiseFrameDecoder();
    let out: Uint8Array | null = null;
    for (const fr of ug1Wire.encodeNoiseFrames(data)) out = dec.decode(fr) ?? out;
    expect(out).toEqual(data);
  });
});
