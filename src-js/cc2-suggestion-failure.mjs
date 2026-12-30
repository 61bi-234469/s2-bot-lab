// How a failed CC2 suggestion request ends the current game.
//
// Background: an empty suggestion must end only the affected game.
// a CC2 process can answer a suggestion request with an empty `moves` array,
// or fail to answer at all. Both reach the GUI server as errors, and both used
// to escape `/api/match/step` and end the whole series. They end one game
// instead, but not unconditionally: the same empty-suggestion message also
// comes out of an infrastructure fault, and a fault scored as a loss silently
// contaminates a series in the way D-2 contaminated the arena runs.

import {
  NO_SUGGESTED_MOVE_MESSAGE,
  classifyProposalError,
  failedProposal,
  terminalProposal,
} from "./proposal-outcome.mjs";

export { NO_SUGGESTED_MOVE_MESSAGE } from "./proposal-outcome.mjs";

/**
 * The bridge throws these messages bare, but the arena's classification matches
 * by suffix so a wrapped message keeps its meaning. Match them the same way.
 *
 * The session waits on `info` and `ready` with the same timeout wording, so
 * only the message naming `suggestion` may end a game.
 */
export function isNoSuggestedMoveError(error) {
  return error instanceof Error && error.message.endsWith(NO_SUGGESTED_MOVE_MESSAGE);
}

/**
 * Classifies a Pages/WASM proposal failure at the GUI boundary.
 *
 * The browser worker has stronger evidence than the native compatibility
 * adapter when it reports an empty suggestion: it can prove that the empty
 * response came back from a completed search. Keep that admission local to
 * the GUI path so the experiment classifier retains its latency guard.
 *
 * Two more answers are a verified no-move of the GUI's bots, on both hosts: the
 * F14 core's checked `empty-candidates` (it carries itself as `nativeDecision`,
 * src-js/champion-parameters.mjs), and `noPlacementError` below.
 *
 * @param {{ error: unknown, locksPlayed: number, latencyMs?: number|null,
 *   diagnostics?: object, engineType?: string }} failure
 * @returns {object} canonical proposal result
 */
export function classifyGuiProposalError({
  error,
  locksPlayed,
  latencyMs = null,
  diagnostics = {},
  engineType = null,
}) {
  const message = proposalMessage(error);
  const basis = checkedNoMoveBasis(error);
  if (basis === null && !message.endsWith(NO_SUGGESTED_MOVE_MESSAGE)) {
    return classifyProposalError({ error, locksPlayed, latencyMs, diagnostics });
  }

  const measuredLatency = Number.isFinite(error?.requestToSuggestionMs)
    ? error.requestToSuggestionMs
    : latencyMs;
  const evidence = proposalEvidence(error, diagnostics);
  if (basis === null && !isVerifiedGuiEmptySuggestion(error, engineType)) {
    return failedProposal({
      code: error?.moveInfo?.selections === 0 && error?.moveInfo?.extra === "no active bot"
        ? "inactive-bot-empty-suggestion"
        : "invalid-gui-empty-suggestion-evidence",
      message: evidence.message,
      diagnostics: evidence,
      latencyMs: measuredLatency,
    });
  }
  if (!Number.isSafeInteger(locksPlayed) || locksPlayed < 1) {
    return failedProposal({
      code: "no-legal-move-before-first-lock",
      message: evidence.message,
      diagnostics: evidence,
      latencyMs: measuredLatency,
    });
  }

  // Do not pass this through classifyProposalError: a real WASM search can
  // complete below the native 1 ms transport floor. Keep the measured timing
  // in the result rather than clamping or replacing it.
  return terminalProposal({
    diagnostics: { ...evidence, noMoveBasis: basis ?? "verified-gui-empty-suggestion" },
    latencyMs: measuredLatency,
  });
}

/** The error of a bot that tried every final placement of its position and found none (`s2-simple`). */
export function noPlacementError(botId) {
  return Object.assign(new Error(`${botId} has no legal final placement`), { noPlacement: true });
}

/** A bot that gave no placement, as both GUI hosts take it: the loss of this game, or a failure that stops the series. */
export function unansweredProposal(botId, classification) {
  return classification.status === "terminal"
    ? { botId, type: "forfeit", reason: "no-suggested-move", proposalResult: classification }
    : { botId, type: "failure", proposalResult: classification };
}

function checkedNoMoveBasis(error) {
  if (error?.nativeDecision?.status === "error" && error.nativeDecision.reason === "empty-candidates") {
    return "f14-empty-candidates-after-lock";
  }
  return error?.noPlacement === true ? "no-final-placement-after-lock" : null;
}

function isVerifiedGuiEmptySuggestion(error, engineType) {
  if (!(error instanceof Error) || error.message !== NO_SUGGESTED_MOVE_MESSAGE ||
      error.suggestionReceived !== true) return false;
  const info = error.moveInfo;
  if (info === null || typeof info !== "object" || Array.isArray(info)) return false;
  if (!Number.isSafeInteger(info.selections) || info.selections <= 0) return false;
  if (!Number.isSafeInteger(info.nodes) || info.nodes < 0) return false;
  if (typeof info.extra !== "string" || info.extra.includes("no active bot")) return false;
  if (engineType === "cc2-raw" || engineType === "cc2-chouhy") {
    return info.candidate_values === undefined ||
      (Array.isArray(info.candidate_values) && info.candidate_values.length === 0);
  }
  return Array.isArray(info.candidate_values) && info.candidate_values.length === 0;
}

function proposalEvidence(error, diagnostics) {
  const evidence = {
    ...diagnostics,
    message: proposalMessage(error),
    ...(error?.moveInfo !== undefined ? { moveInfo: structuredClone(error.moveInfo) } : {}),
  };
  if (error?.protocolTrace !== undefined) evidence.protocolTrace = structuredClone(error.protocolTrace);
  if (error?.nativeDecision !== undefined) evidence.nativeDecision = structuredClone(error.nativeDecision);
  return evidence;
}

function proposalMessage(error) {
  return typeof error?.message === "string" ? error.message : String(error);
}

/**
 * Classifies an empty suggestion as a forfeit of the current game or as an
 * infrastructure failure.
 *
 * A genuine no-placement answer needs a board to have no placement on and a
 * full TBP round trip to say so. An answer before the bot's first lock comes
 * from a board that cannot be blocked, and a sub-floor answer never reached
 * the process at all — both are faults, and both must stop the series rather
 * than hand the opponent a win.
 *
 * Timeouts and other transport errors remain failures. This compatibility
 * adapter exposes only the historical empty-suggestion result shape.
 *
 * @param {{ error: unknown, locksPlayed: number, elapsedMs: number|null }} failure
 * @returns {{ type: "forfeit" }|{ type: "failure", reason: string }}
 */
export function classifyEmptySuggestion({ error, locksPlayed, elapsedMs }) {
  const result = classifyProposalError({ error, locksPlayed, latencyMs: elapsedMs });
  if (result.status === "terminal") return { type: "forfeit" };
  const reason = result.failure.code === "inactive-bot-empty-suggestion"
    ? "inactive-bot"
    : result.failure.code === "no-legal-move-before-first-lock"
      ? "before-first-lock"
      : result.failure.code === "no-legal-move-below-latency-floor"
        ? "below-latency-floor"
        : "not-empty-suggestion";
  return { type: "failure", reason };
}

/** Terminal reasons a suggestion failure can end a game with. */
export const SUGGESTION_FAILURE_REASONS = Object.freeze(["no-suggested-move"]);

/**
 * The completed-game view a suggestion failure produces: the side that could
 * not answer loses, and the match view reports the game as over for that
 * reason so the browser starts the next game of the series instead of ending
 * it.
 */
export function suggestionFailureOutcome(bots, losingBotId, reason) {
  if (!SUGGESTION_FAILURE_REASONS.includes(reason)) {
    throw new Error(`unknown suggestion failure reason ${reason}`);
  }
  const winner = bots.find((bot) => bot.id !== losingBotId);
  if (winner === undefined) throw new Error(`no opponent for losing bot ${losingBotId}`);
  return Object.freeze({
    complete: true,
    reason,
    winnerBotId: winner.id,
  });
}

/** Explains a rejected forfeit in the error the series stops on. */
export function emptySuggestionFailureMessage(botId, { reason, locksPlayed, elapsedMs }) {
  const latency = elapsedMs === null || elapsedMs === undefined
    ? "unknown"
    : `${elapsedMs.toFixed(3)} ms`;
  return `${botId} (${reason}, ${locksPlayed} locks, ${latency}): ${NO_SUGGESTED_MOVE_MESSAGE}`;
}
