import { describe, expect, it } from "vitest";
import {
  isValidMeResponse,
  mapMeHttpStatusToError,
  mapSignInHttpStatusToError,
  NETWORK_ERROR_PRESENTATION,
} from "./login-api";

describe("mapSignInHttpStatusToError", () => {
  it("maps 401 to invalid_credentials with password clear and focus", () => {
    expect(mapSignInHttpStatusToError(401)).toEqual({
      kind: "invalid_credentials",
      message: "メールアドレスまたはパスワードが正しくありません",
      clearPasswordAndFocus: true,
    });
  });

  it("maps 429 to rate_limited without clearing password", () => {
    expect(mapSignInHttpStatusToError(429)).toEqual({
      kind: "rate_limited",
      message: "ログインの試行回数が上限に達しました。しばらく時間をおいてから再度お試しください",
      clearPasswordAndFocus: false,
    });
  });

  it("maps 403 to forbidden without clearing password", () => {
    expect(mapSignInHttpStatusToError(403)).toEqual({
      kind: "forbidden",
      message: "このアカウントでは利用できません",
      clearPasswordAndFocus: false,
    });
  });

  it("maps 5xx and other unexpected statuses to server_error", () => {
    const expected = {
      kind: "server_error",
      message: "一時的なエラーが発生しました。時間をおいて再度お試しください",
      clearPasswordAndFocus: false,
    };
    expect(mapSignInHttpStatusToError(500)).toEqual(expected);
    expect(mapSignInHttpStatusToError(502)).toEqual(expected);
    expect(mapSignInHttpStatusToError(503)).toEqual(expected);
    expect(mapSignInHttpStatusToError(400)).toEqual(expected);
    expect(mapSignInHttpStatusToError(404)).toEqual(expected);
  });
});

describe("mapMeHttpStatusToError", () => {
  it("maps 403 to forbidden", () => {
    expect(mapMeHttpStatusToError(403)).toEqual({
      kind: "forbidden",
      message: "このアカウントでは利用できません",
      clearPasswordAndFocus: false,
    });
  });

  it("maps 401 to invalid_credentials with password clear and focus", () => {
    expect(mapMeHttpStatusToError(401)).toEqual({
      kind: "invalid_credentials",
      message: "メールアドレスまたはパスワードが正しくありません",
      clearPasswordAndFocus: true,
    });
  });

  it("maps 5xx and other statuses to server_error", () => {
    const expected = {
      kind: "server_error",
      message: "一時的なエラーが発生しました。時間をおいて再度お試しください",
      clearPasswordAndFocus: false,
    };
    expect(mapMeHttpStatusToError(500)).toEqual(expected);
    expect(mapMeHttpStatusToError(503)).toEqual(expected);
    expect(mapMeHttpStatusToError(429)).toEqual(expected);
  });
});

describe("NETWORK_ERROR_PRESENTATION", () => {
  it("describes network errors without clearing password", () => {
    expect(NETWORK_ERROR_PRESENTATION).toEqual({
      kind: "network_error",
      message: "ネットワークに接続できません。通信状況を確認して再度お試しください",
      clearPasswordAndFocus: false,
    });
  });
});

describe("isValidMeResponse", () => {
  it("accepts objects with a non-empty string appUserId", () => {
    expect(isValidMeResponse({ appUserId: "user-1" })).toBe(true);
    expect(isValidMeResponse({ appUserId: "user-1", email: "a@example.com" })).toBe(true);
  });

  it("rejects missing, empty, or non-string appUserId and non-object values", () => {
    expect(isValidMeResponse(null)).toBe(false);
    expect(isValidMeResponse(undefined)).toBe(false);
    expect(isValidMeResponse("user-1")).toBe(false);
    expect(isValidMeResponse(["user-1"])).toBe(false);
    expect(isValidMeResponse({})).toBe(false);
    expect(isValidMeResponse({ appUserId: "" })).toBe(false);
    expect(isValidMeResponse({ appUserId: 123 })).toBe(false);
    expect(isValidMeResponse({ appUserId: null })).toBe(false);
  });
});
