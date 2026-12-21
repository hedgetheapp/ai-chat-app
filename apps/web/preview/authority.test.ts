import { expect, it } from "vitest";
import { scopeDecision } from "./authority";

const now = 100000;
const authorisedFixture = {
  sessionUserId: "owner1",
  ownerUserId: "owner1",
  sessionExpiresAtMs: now + 4500,
  approvedTarget: "/__ui-v2-preview",
  mayView: true,
  revision: "r1",
};
it("uses both the authenticated owner and the existing target permission", () => {
  expect(scopeDecision(authorisedFixture, now)).toEqual({
    allowed: true,
    target: "/__ui-v2-preview",
    revision: "r1",
    validUntil: now + 4500,
  });
  for (const r of [
    null,
    { ...authorisedFixture, sessionUserId: "another" },
    { ...authorisedFixture, sessionUserId: "", ownerUserId: "" },
    { ...authorisedFixture, sessionExpiresAtMs: now },
    { ...authorisedFixture, approvedTarget: "/settings" },
    { ...authorisedFixture, mayView: false },
    { ...authorisedFixture, revision: "" },
  ])
    expect(scopeDecision(r, now)).toBeNull();
});
