import type { LandingRequest } from "./types";

export type ApprovalLandingFailure = "lookup_failed" | "not_found";
export type ApprovalLandingOutcome = ApprovalLandingFailure | "proposal";

// Existing callback wrappers forward only LandingRequest; evidence stays tied to
// the same in-process request object, never to a reusable ID or URL.
const outcomes = new WeakMap<LandingRequest, ApprovalLandingOutcome>();

export function isBoardApprovalRequest(request: LandingRequest) {
  return (
    "fromBoard" in request &&
    request.fromBoard === true &&
    "boardApproval" in request &&
    request.boardApproval === true
  );
}
export function reportApprovalLanding(request: LandingRequest, outcome: ApprovalLandingOutcome) {
  outcomes.set(request, outcome);
}
export function consumeApprovalLanding(request: LandingRequest) {
  const outcome = outcomes.get(request);
  outcomes.delete(request);
  return outcome;
}
