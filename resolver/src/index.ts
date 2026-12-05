/**
 * Called It — Resolution Desk (skeleton, Day 4 build target).
 *
 * Predict's pm-AMM resolves through a single authority with no dispute
 * process (their docs name this as the open problem). The Desk adds the
 * missing layer on top:
 *
 *   propose(outcome, evidence[]) -> challenge window (bonded disputes)
 *   -> finalize -> winners claim through the pm-AMM.
 *
 * State machine per market: OPEN -> PROPOSED -> (CHALLENGED -> PROPOSED)*
 * -> FINALIZED.
 */

export type DeskState = "OPEN" | "PROPOSED" | "CHALLENGED" | "FINALIZED";

export interface Proposal {
  market: string;
  outcomeYes: boolean;
  evidenceUrls: string[];
  proposedAt: number; // unix secs
  challengeWindowSecs: number;
}

export interface Challenge {
  market: string;
  challenger: string;
  bondUsdc: number;
  counterEvidenceUrls: string[];
}

export async function proposeOutcome(p: Proposal): Promise<void> {
  // TODO Day 4: record proposal, open the challenge window, notify watchers.
  throw new Error("resolver not wired yet");
}

export async function challengeOutcome(c: Challenge): Promise<void> {
  // TODO Day 4: accept bonded challenge, escalate to review, re-propose.
  throw new Error("resolver not wired yet");
}

export async function finalizeOutcome(market: string): Promise<void> {
  // TODO Day 4: after an unchallenged window, call the pm-AMM resolution
  // path via @pm-amm/sdk so winners can claimWinnings.
  throw new Error("resolver not wired yet");
}

console.log("called-it resolver up (skeleton)");
