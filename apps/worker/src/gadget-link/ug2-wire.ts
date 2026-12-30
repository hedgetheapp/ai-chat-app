// U-G2 (transport/link) を U-G1 の実モジュール (wire/noise) へ接続する薄い変換層。
// 変換点は delivery.md (c116) の指定どおり:
// - Frame の入れ子形 (kind + value) と実 ServiceFrame の平坦形の相互変換
// - Header の name <-> key
// - Service の文字列 ("daemon"|"gadget") と実 enum 数値 (0|6)
// - 応答フレームの headers は U-G2 形に無いため、復号時は落とし、符号化時は空配列にする
// 制御フレームの長さ接頭辞は実 wire.ts の little-endian が正本 (実 SDK link_client.py の "<I" と一致)。
// U-G2 の隔離試験ダブルは big-endian だったため、隔離試験は制御フレームの実 wire 互換を証明しない。

import { createInitiator } from "./noise";
import type { Frame, Initiator, Wire } from "./transport";
import {
  decodeServiceFrame,
  decodeServiceResponse,
  encodeControlFrame,
  encodeNoiseFrames,
  encodeServiceFrame,
  encodeServiceRequest,
  LengthFrameDecoder,
  NoiseFrameDecoder,
  type ServiceFrame,
} from "./wire";

const SERVICE_NUMBER = { daemon: 0, gadget: 6 } as const;

function toReal(f: Frame): ServiceFrame {
  switch (f.kind) {
    case "request":
      return {
        streamId: f.streamId,
        kind: "request",
        verb: f.value.verb,
        path: f.value.path,
        headers: f.value.headers.map((h) => ({ key: h.name, value: h.value })),
        body: f.value.body,
        endBody: f.value.endBody,
      };
    case "response":
      return {
        streamId: f.streamId,
        kind: "response",
        status: f.value.status,
        headers: [],
        body: f.value.body,
        endBody: f.value.endBody,
      };
    case "body_chunk":
      return {
        streamId: f.streamId,
        kind: "body_chunk",
        data: f.value.data,
        endBody: f.value.endBody,
      };
    case "reset":
      return {
        streamId: f.streamId,
        kind: "reset",
        code: f.value.code,
        reason: f.value.reason,
      };
    case null:
      return { streamId: f.streamId, kind: null };
  }
}

function fromReal(f: ServiceFrame): Frame {
  switch (f.kind) {
    case "request":
      return {
        streamId: f.streamId,
        kind: "request",
        value: {
          verb: f.verb,
          path: f.path,
          headers: f.headers.map((h) => ({ name: h.key, value: h.value })),
          body: f.body,
          endBody: f.endBody,
        },
      };
    case "response":
      // 実フレームの headers は U-G2 形に存在しないため落とす (受信専用経路)。
      return {
        streamId: f.streamId,
        kind: "response",
        value: { status: f.status, body: f.body, endBody: f.endBody },
      };
    case "body_chunk":
      return {
        streamId: f.streamId,
        kind: "body_chunk",
        value: { data: f.data, endBody: f.endBody },
      };
    case "reset":
      return {
        streamId: f.streamId,
        kind: "reset",
        value: { code: f.code, reason: f.reason },
      };
    case null:
      return { streamId: f.streamId, kind: null, value: null };
  }
}

export const ug1Wire: Wire = {
  encodeServiceFrame: (f) => encodeServiceFrame(toReal(f)),
  decodeServiceFrame: (b) => fromReal(decodeServiceFrame(b)),
  encodeServiceRequest: (q) =>
    encodeServiceRequest({
      service: SERVICE_NUMBER[q.service],
      payload: q.payload,
    }),
  decodeServiceResponse: (b) => decodeServiceResponse(b),
  encodeNoiseFrames: (b) => encodeNoiseFrames(b),
  NoiseFrameDecoder,
  encodeControlFrame,
  LengthFrameDecoder,
};

export function ug1Initiator(): Initiator {
  // noise.ts の createInitiator は split() が NoiseSession (Cipher と同形) を返す。
  // readMessage2 は実体が値を返すため、U-G2 の契約 (Promise<void>) に合わせて捨てる。
  const h = createInitiator();
  return {
    signal: h.signal,
    destroy: h.destroy,
    writeMessage1: h.writeMessage1,
    readMessage2: async (b) => {
      await h.readMessage2(b);
    },
    writeMessage3: h.writeMessage3,
    split: h.split,
  };
}
