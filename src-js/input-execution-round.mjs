import { INPUT_DECISION_REQUEST_ID } from './input-decision-request.mjs';
import { createInputReplaySession } from './replay/ttrm-simulator.mjs';
import { inputExecutionOptions, INPUT_EXECUTION_PROFILE } from './replay/engine-config.mjs';
import { resolveQualifiedInputSubmission } from './s2-input-public-resolver.mjs';
import { PIECE } from './replay/pieces.mjs';
import { projectOpponentScreenObservation } from './opponent-screen-observation.mjs';

const ROUNDS = new WeakMap();

/** NETWORK DELAY: frames from the lock that sends rows to their confirmation at the other side, where the 20 frames of the rules begin. */
export const NETWORK_DELAY = Object.freeze({ minimum: 2, maximum: 60, tetrio: 29 });
/** Measured in TETR.IO replays: rows are on the gauge, where they can be cancelled, this many frames before they are confirmed. */
const SHOWN_BEFORE_CONFIRMED = 9;

/** One referee owns both clocks, delivery and the observed terminal receipt. */
export function createInputExecutionRound({ seed, ids = ['left', 'right'], handlingById = {},
  stallPenaltyForgivenessId = null, initialGarbageById = {}, timeProgression = true,
  naturalGravity = true, seedById = null, networkDelay = null, startPositionById = {} } = {}) {
  if (typeof timeProgression !== 'boolean') throw new Error('input round time progression must be boolean');
  if (typeof naturalGravity !== 'boolean') throw new Error('input round natural gravity must be boolean');
  // null: rows reach the other side on the next tick, as they always have here.
  if (networkDelay !== null && !(Number.isSafeInteger(networkDelay) && networkDelay >= NETWORK_DELAY.minimum && networkDelay <= NETWORK_DELAY.maximum)) throw new Error('invalid input round network delay');
  const confirmedAfter = networkDelay ?? 1, shownAfter = Math.max(1, confirmedAfter - SHOWN_BEFORE_CONFIRMED);
  if (!Array.isArray(ids) || ids.length !== 2 || new Set(ids).size !== 2 || ids.some(id => typeof id !== 'string' || !id)) {
    throw new Error('input round requires two distinct player ids');
  }
  ids = [...ids];
  if (Object.keys(handlingById).some(id => !ids.includes(id))) throw new Error('unknown handling player');
  if (stallPenaltyForgivenessId !== null && !ids.includes(stallPenaltyForgivenessId)) throw new Error('unknown STALL forgiveness player');
  if (Object.keys(initialGarbageById).some(id => !ids.includes(id))) throw new Error('unknown initial garbage player');
  if (Object.keys(startPositionById).some(id => !ids.includes(id) || initialGarbageById[id])) throw new Error('unknown start position player, or one with initial garbage too');
  // Diagnostic opt-in (runner only): a different seed per player (distinct pieces); null gives both players `seed`.
  if (seedById !== null && !(seedById && typeof seedById === 'object' && Object.keys(seedById).length === 2 &&
    ids.every(id => Number.isSafeInteger(seedById[id]) && seedById[id] >= 0))) throw new Error('invalid input round seedById');
  const sessions = ids.map((id, index) => createInputReplaySession({ id, replay: {
    frames: 0, events: [], options: inputExecutionOptions({ seed: seedById === null ? seed : seedById[id], handling: handlingById[id], timeProgression, naturalGravity }), results: { stats: { garbage: { sent: 0 } } },
  } }, { canonicalProfile: INPUT_EXECUTION_PROFILE.id, forgiveStallPenalty: id === stallPenaltyForgivenessId,
    initialGarbageCells: initialGarbageById[id] ?? null,
    startPosition: startPositionById[id] ? { ...startPositionById[id], opponentGameId: 2 - index } : null,
    // Live play keeps no ReplayIR viewer series: views, receipts and the .ttrm
    // export read only locks, garbage events and the terminal state.
    recordVisual: false }));
  let status = 'active';
  let terminal = null;
  let frame = 0;
  // Messages on their way to each side, in the order of their frames.
  const pending = [[], []];
  const arrived = (index) => {
    const messages = pending[index], later = messages.findIndex(message => message.frame > frame);
    return messages.splice(0, later < 0 ? messages.length : later);
  };
  const nextIgeId = [0, 0];
  const nextCid = [1, 1];
  const completeTopOut = (losingIndex = null) => {
    terminal = { frame, winnerId: losingIndex === null
      ? (sessions.filter(session => !session.toppedOut).length === 1
        ? ids[sessions.findIndex(session => !session.toppedOut)] : null)
      : ids[1 - losingIndex], reason: 'top-out' };
    for (const session of sessions) session.finish();
    status = 'complete';
  };
  const round = {
    get status() { return status; },
    get frame() { return frame; },
    // Both sides play the round's own time rule; planners read it from here.
    get timeProgression() { return timeProgression; },
    // …and its own descent rule. A turn match removes natural gravity, so a
    // planner that still searched routes under the observed descent would plan
    // a path the referee never executes.
    get naturalGravity() { return naturalGravity; },
    get networkDelay() { return networkDelay; },
    refereeView() {
      return { terminal: structuredClone(terminal), players: sessions.map((session, index) =>
        ({ id: ids[index], ...session.refereeView() })) };
    },
    executedEventCount(id) {
      const index = ids.indexOf(id);
      if (index < 0) throw new Error('unknown input round player');
      return sessions[index].executedEventCount();
    },
    refereeLastLock(id) {
      const index = ids.indexOf(id);
      if (index < 0) throw new Error('unknown input round player');
      return sessions[index].refereeLastLock();
    },
    // Settled locks so far: a new one is the only time `refereeLastLock` changes.
    lockCount(id) {
      const index = ids.indexOf(id);
      if (index < 0) throw new Error('unknown input round player');
      return sessions[index].lockCount;
    },
    publicState(id) {
      const index = ids.indexOf(id);
      if (index < 0 || status !== 'active') throw new Error('active input round player required');
      return sessions[index].publicState();
    },
    // `publicState(id).decision.incoming` alone, for per-frame change checks;
    // with `atFrame`, as a lock at that later frame would count it.
    publicIncoming(id, atFrame) {
      const index = ids.indexOf(id);
      if (index < 0 || status !== 'active') throw new Error('active input round player required');
      return sessions[index].publicIncoming(atFrame);
    },
    publicB2b(id) {
      const index = ids.indexOf(id);
      if (index < 0 || status !== 'active') throw new Error('active input round player required');
      return sessions[index].publicB2b();
    },
    // The rows `id`'s own last eight locks sent to the opponent after cancelling, newest first.
    recentSentRows(id) {
      const index = ids.indexOf(id);
      if (index < 0 || status !== 'active') throw new Error('active input round player required');
      return sessions[index].recentSentRows();
    },
    // What `id` may read of its opponent: the opponent as the screen shows it at this frame.
    opponentScreenObservation(id) {
      const index = ids.indexOf(id);
      if (index < 0 || status !== 'active') throw new Error('active input round player required');
      return projectOpponentScreenObservation(sessions[1 - index].refereeView(), frame);
    },
    plan(id, { moves, type = 'cc2-s2-f14', engineId = type }, budget) {
      const { decision, movement } = round.publicState(id);
      const request = { id: engineId === type ? INPUT_DECISION_REQUEST_ID : 's2-amount-only-decision-request/1', sessionKey: 'input-round',
        decision, moves, type, engine: { botType: type, engineId } };
      return resolveQualifiedInputSubmission(request, movement, { timeProgression, naturalGravity, ...budget });
    },
    applyStallPenalty(id, penalty) {
      const index = ids.indexOf(id);
      if (index < 0 || status !== 'active') throw new Error('active input round player required');
      if (penalty === 'penalty-line') {
        const result = sessions[index].applyStallPenaltyLine();
        if (result.toppedOut) completeTopOut(index);
        return result;
      }
      if (penalty === 'forced-lock') {
        sessions[index].prepareStallForcedLock();
        return { rows: sessions[index].stallPenaltyRows, toppedOut: false };
      }
      throw new Error('unsupported STALL PENALTY');
    },
    refereeStallPenaltyRows(id) {
      const index = ids.indexOf(id);
      if (index < 0) throw new Error('unknown input round player');
      return sessions[index].stallPenaltyRows;
    },
    refereeInitialGarbageCells(id) {
      const index = ids.indexOf(id);
      if (index < 0) throw new Error('unknown input round player');
      return sessions[index].initialGarbageCellCount;
    },
    tick(inputs = {}) {
      if (status !== 'active') throw new Error('input round is not active');
      try {
        if (Object.keys(inputs).some(id => !ids.includes(id))) throw new Error('unknown input player');
        for (const id of ids) {
          if (inputs[id] !== undefined && (!Array.isArray(inputs[id]) || inputs[id].some(event =>
            event.frame !== frame || !['keydown', 'keyup'].includes(event.type)))) {
            throw new Error('round callers may supply only current-frame key input');
          }
        }
        for (const [index, session] of sessions.entries()) {
          session.tick([
            ...(frame === 0 ? [{ frame, type: 'start' },
              { frame, type: 'ige', data: { type: 'target', data: { targets: [2 - index] } } }] : []),
            ...arrived(index),
            ...(inputs[ids[index]] ?? []),
          ].map(event => event.type === 'ige' ? { ...event,
            data: { id: nextIgeId[index]++, frame: event.frame, ...event.data },
          } : event));
        }
        frame += 1;
        if (sessions.some(session => session.frame !== frame)) throw new Error('input round clocks diverged');
        // The only external dispatcher: each observed post-cancel chunk is delivered once, in execution order, on the
        // receiver's next tick or after the NETWORK DELAY. What crosses on the way is settled by the receiver's Engine, from
        // the numbers each message carries (passthrough `zero`). Nobody is told of a message before it arrives.
        for (const [index, session] of sessions.entries()) {
          for (const sent of session.takeOutgoing()) {
            if (sent.target !== 2 - index) throw new Error('unexpected input round garbage target');
            const { iid, ackiid } = sent;
            const gameid = index + 1;
            // TETR.IO deduplicates envelope IDs and confirms pending garbage
            // by cid. These transport identities are separate from send/ack iid.
            const data = { type: 'garbage', amt: sent.amount, size: 1,
              iid, gameid, ackiid, cid: nextCid[1 - index]++, frame: sent.frame,
              x: sent.x, y: sent.y };
            const messages = pending[1 - index], lockFrame = frame - 1;
            messages.push(
              { frame: lockFrame + shownAfter, type: 'ige', data: { type: 'interaction', data: { ...data } } },
              { frame: lockFrame + confirmedAfter, type: 'ige', data: { type: 'interaction_confirm', data: { ...data } } },
            );
            // A later attack can be on the gauge before an earlier one is confirmed.
            if (shownAfter !== confirmedAfter) messages.sort((a, b) => a.frame - b.frame);
          }
        }
        if (sessions.some(session => session.toppedOut)) completeTopOut();
      } catch (error) {
        status = 'invalid';
        throw error;
      }
    },
  };
  ROUNDS.set(round, { sessions, readTerminal: () => terminal, readStatus: () => status });
  return Object.freeze(round);
}

/** An unforgeable completed-round owner, not arbitrary player snapshots. */
export function completedInputRoundRecording(round) {
  const owned = ROUNDS.get(round);
  if (!owned || owned.readStatus() !== 'complete' || !owned.readTerminal()) {
    throw new Error('a completed owned input round is required');
  }
  return { players: owned.sessions.map(session => ({
    observed: session.finish(), events: session.executedEvents(), frame: session.frame,
    toppedOut: session.toppedOut, profile: session.canonicalProfile,
    // A start position no consumed input log can reproduce. Export refuses it.
    initialGarbageCellCount: session.initialGarbageCellCount,
    startedFromPosition: session.startedFromPosition,
    comparedLocks: session.comparedLocks,
  })), terminal: structuredClone(owned.readTerminal()) };
}

/** Referee check after execution, never a fallback/selection predicate. */
export function assertInputPlanLock(planned, actual) {
  const actualCells = actual?.cells?.map(([x, y]) => `${x},${y}`).sort().join(';');
  if (actualCells !== planned.cells || actual.piece !== PIECE[planned.piece] ||
      actual.rotation !== planned.rotation || actual.clear.spin !== planned.spin ||
      actual.frame !== planned.frame || actual.subframe !== (planned.subframe ?? 0) || actual.usedHold !== planned.usedHold ||
      actual.hold !== (planned.holdAfter === null ? null : PIECE[planned.holdAfter]) ||
      JSON.stringify(actual.rotationEvidence) !== JSON.stringify(planned.evidence)) {
    throw new Error(`input execution differs from its planned lock at frame ${actual?.frame ?? 'missing'}`);
  }
}
