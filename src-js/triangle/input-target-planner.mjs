import { Engine, Tetromino, kickData, legal } from '@haelp/teto/engine';
import { buildEngineConfig, inputExecutionOptions, INPUT_EXECUTION_PROFILE } from '../replay/engine-config.mjs';
import { assertInputDecisionRequest } from '../input-decision-request.mjs';
import { validateInputPublicMovement, projectInputPublicMovement } from './input-public-movement.mjs';
import { clearStaleSpin, createInputRotationObserver } from './input-rotation-observer.mjs';
import { dynamicValue } from '../dynamic-values.mjs';
import { MAX_TTRM_FRAMES_PER_PLAYER } from '../replay/ttrm-parser.mjs';

// /4: a compact soft drop finishes inside its frame (see FLOOR_SUBFRAME_STEP).
export const INPUT_TARGET_CONTROLLER = 's2-public-target-input/4';
const ROTATIONS = ['spawn', 'right', 'reverse', 'left'];
const cellKey = cells => cells.map(([x, y]) => `${x},${y}`).sort().join(';');
const key = (frame, name, type = 'keydown', subframe = 0) => ({ frame, type, data: { key: name, subframe } });
// A compact `floor` presses soft drop and releases it this much later in the
// same frame. The Engine advances the falling piece to each key's subframe
// first, and at SDF 41 a held soft drop falls 400 cells per frame, so the piece
// reaches the floor before the release; the inputs after it share the
// release's subframe. Three such floors fit in a frame; a fourth takes the
// two-frame form (press, then release on the next frame).
const FLOOR_SUBFRAME_STEP = 0.25;
const MAX_FLOOR_SUBFRAME = 0.75;

/** Bounded target search. Only a validated public request and movement enter.
 * Neutral Engine execution stops at Board.add, before any rule/garbage result.
 */
export function planInputTarget(request, movement, candidate, {
  maxNodes = 128, maxFrames = 60, maxTimeMs = 250, compactInputs = false,
  allowEquivalentSpinWitness = false, timeProgression = true, naturalGravity = true, reusePlan = null,
} = {}) {
  if (typeof timeProgression !== 'boolean') throw new Error('invalid input target time progression option');
  if (typeof naturalGravity !== 'boolean') throw new Error('invalid input target natural gravity option');
  assertInputDecisionRequest(request);
  if (typeof allowEquivalentSpinWitness !== 'boolean') throw new Error('invalid equivalent spin witness option');
  validateInputPublicMovement(movement);
  if (!Number.isSafeInteger(movement.frame) || movement.frame > MAX_TTRM_FRAMES_PER_PLAYER - maxFrames) {
    throw new Error('input target frame budget exceeded');
  }
  if (!Number.isSafeInteger(maxNodes) || maxNodes < 1 || maxNodes > 1024 ||
      !Number.isSafeInteger(maxFrames) || maxFrames < 1 || maxFrames > 120 ||
      !Number.isFinite(maxTimeMs) || maxTimeMs <= 0 || maxTimeMs > 1000) throw new Error('invalid input target budget');
  const { decision } = request;
  if (decision.board.width !== 10 || decision.board.height !== 40 || decision.board.visibleHeight !== 20 ||
      typeof decision.board.cells !== 'string' || !/^[IJLOSTZG_]{400}$/.test(decision.board.cells) ||
      !Array.isArray(decision.pieces.known) || decision.pieces.known.length > INPUT_EXECUTION_PROFILE.publicNextMaximum ||
      decision.pieces.known.some(value => !/^[IJLOSTZ]$/.test(value)) ||
      decision.pieces.holdAvailable !== !movement.holdLocked) throw new Error('invalid input target public board/pieces');
  if (decision.rulesetId !== INPUT_EXECUTION_PROFILE.rulesetId ||
      decision.lockTime.logicalFrame !== movement.frame ||
      decision.pieces.current?.toLowerCase() !== movement.falling.symbol ||
      decision.pieces.hold?.toLowerCase() !== (movement.hold ?? undefined) ||
      JSON.stringify(movement.handling) !== JSON.stringify(INPUT_EXECUTION_PROFILE.handling)) {
    throw new Error('input target public state/profile mismatch');
  }
  const target = candidate.placement;
  const available = target.usedHold ? decision.pieces.hold ?? decision.pieces.known[0] : decision.pieces.current;
  if (typeof target.usedHold !== 'boolean' || target.piece !== available ||
      (target.usedHold && (!decision.pieces.holdAvailable || movement.holdLocked))) throw new Error('input target HOLD mismatch');
  const rotation = ROTATIONS.indexOf(target.rotation);
  if (rotation < 0 || !/^[IJLOSTZ]$/.test(target.piece) ||
      !Number.isSafeInteger(target.x) || !Number.isSafeInteger(target.y)) throw new Error('invalid input target placement');
  const piece = new Tetromino({ symbol: target.piece.toLowerCase(), initialRotation: rotation, boardHeight: 20, boardWidth: 10 });
  piece.x = target.x;
  piece.y = target.y + (target.piece === 'I' ? 3 : target.piece === 'O' ? 1 : 2);
  const targetCells = cellKey(piece.absoluteBlocks);
  let startedAt = performance.now();
  let nodes = 0;
  let equivalentTrial = null;
  let hitFrameBudget = false;
  const frameStop = {};
  const timeStop = {};
  // Every trial restores the same public boundary into its own Engine; build that snapshot once per call.
  const prepared = {};
  const notFound = () => equivalentTrial ? result(equivalentTrial) : ({ status: 'not-found', reason:
    performance.now() - startedAt >= maxTimeMs ? 'time-budget' :
      nodes >= maxNodes ? 'node-budget' : hitFrameBudget ? 'frame-budget' : 'search-exhausted',
    nodes, elapsedMs: performance.now() - startedAt });

  const attempt = (actions, compact = compactInputs, replay = null, sameFrameFloor = true) => {
    if (nodes >= maxNodes || performance.now() - startedAt >= maxTimeMs) return null;
    nodes++;
    const engine = neutralEngine(decision, movement, timeProgression, naturalGravity, prepared);
    const observer = createInputRotationObserver(engine);
    let usedHold = false;
    const hold = engine.hold.bind(engine);
    engine.hold = (...args) => {
      const result = hold(...args);
      if (result) usedHold = true;
      return result;
    };
    // This tick's input and the hard drops it has run so far.
    let tickInput = [];
    let hardDrops = 0;
    const hardDrop = engine.hardDrop.bind(engine);
    engine.hardDrop = (...args) => {
      hardDrops++;
      return hardDrop(...args);
    };
    const events = [];
    let lock = null;
    const stop = {};
    const leftoverStop = {};
    engine.board.add = () => {
      // A lock must leave no key input of its tick to the next piece. A hard
      // drop's lock may be followed only by key releases. A natural lock (the
      // lock delay running out) happens while the Engine advances the piece,
      // either to a later input's subframe, which then has not run, or after
      // the tick's last input.
      let leftover;
      if (hardDrops > 0) {
        let seen = 0;
        const at = tickInput.findIndex(event => event.type === 'keydown' && event.data.key === 'hardDrop' && ++seen === hardDrops);
        leftover = at < 0 || tickInput.slice(at + 1).some(event => event.type === 'keydown');
      } else leftover = tickInput.some(event => event.data.subframe > engine.subframe);
      if (leftover) throw leftoverStop;
      // Predict the lock label the game engine will produce.
      clearStaleSpin(engine);
      observer.beforeMerge();
      lock = { cells: cellKey(engine.falling.absoluteBlocks), piece: engine.falling.symbol.toUpperCase(),
        rotation: engine.falling.rotation, spin: engine.lastSpin ?? 'none',
        evidence: observer.evidenceForLock(), frame: engine.frame,
        // Only a lock inside its frame (after a same-frame soft drop) records one.
        ...(engine.subframe > 0 ? { subframe: engine.subframe } : {}) };
      throw stop;
    };
    const tick = input => {
      if (performance.now() - startedAt >= maxTimeMs) throw timeStop;
      if (engine.frame - movement.frame >= maxFrames) { hitFrameBudget = true; throw frameStop; }
      observer.beforeTick(input);
      events.push(...input);
      tickInput = input;
      hardDrops = 0;
      engine.tick(input);
      observer.checkBoundary();
    };
    try {
      if (replay) {
        const offset = movement.frame - replay.startedAtFrame;
        for (let frame = replay.startedAtFrame; frame <= replay.lockedAtFrame; frame++) {
          tick(replay.events.filter(event => event.frame === frame)
            .map(event => ({ ...event, frame: event.frame + offset })));
        }
        return null;
      }
      let input = [];
      // The subframe of this frame's next compact input; every tick starts at 0.
      let subframe = 0;
      for (const action of actions) {
        if (action === 'floor' && compact && sameFrameFloor && subframe + FLOOR_SUBFRAME_STEP <= MAX_FLOOR_SUBFRAME) {
          input.push(key(engine.frame, 'softDrop', 'keydown', subframe));
          subframe += FLOOR_SUBFRAME_STEP;
          input.push(key(engine.frame, 'softDrop', 'keyup', subframe));
        } else if (action === 'floor') {
          tick([...input, key(engine.frame, 'softDrop', 'keydown', subframe)]);
          input = [];
          subframe = 0;
          tick([key(engine.frame, 'softDrop', 'keyup')]);
        } else if (action === 'noop') { tick(input); input = []; subframe = 0; }
        else {
          input.push(key(engine.frame, action, 'keydown', subframe), key(engine.frame, action, 'keyup', subframe));
          if (!compact) { tick(input); input = []; subframe = 0; }
        }
      }
      if (input.length) tick(input);
      return { pose: { x: engine.falling.x, y: engine.falling.y, rotation: engine.falling.rotation }, events, lock: null };
    } catch (error) {
      if (error === frameStop || error === timeStop) return null;
      // Input left to the next piece: a reused route is refused (the normal
      // search follows); a searched route retries with the two-frame soft drop,
      // whose inputs all precede its tick's own advance.
      if (error === leftoverStop) return replay === null && compact && sameFrameFloor ? attempt(actions, compact, null, false) : null;
      if (error !== stop) throw error;
      const expected = target.rotationEvidence;
      const sameOutcome = usedHold === target.usedHold && lock.cells === targetCells && lock.piece === target.piece && lock.rotation === rotation &&
        lock.spin === candidate.projection.spin;
      const matches = sameOutcome && (!expected.lastInputWasRotation ||
          JSON.stringify(lock.evidence) === JSON.stringify(expected));
      // Keep looking for the exact witness within the original budget. A static
      // witness may require stopping above the floor, while the Engine can reach
      // the same spin with a different kick. Preserve the observed evidence;
      // the resolver must re-project it before accepting this opt-in fallback.
      if (allowEquivalentSpinWitness && sameOutcome && !matches && equivalentTrial === null) {
        equivalentTrial = { lock, events, matches: true };
      }
      return { lock, events, matches };
    }
  };
  const result = trial => ({ status: 'planned', controller: INPUT_TARGET_CONTROLLER,
    startedAtFrame: movement.frame, lockedAtFrame: trial.lock.frame,
    lock: { ...trial.lock, usedHold: target.usedHold,
      holdAfter: target.usedHold ? decision.pieces.current : decision.pieces.hold },
    events: trial.events, nodes, elapsedMs: performance.now() - startedAt });

  // Re-execute a previously preferred route against today's public movement.
  // Never trust its old lock witness or shift its timestamps without replay.
  if (reusePlan?.status === 'planned' && Number.isSafeInteger(reusePlan.startedAtFrame) &&
      Number.isSafeInteger(reusePlan.lockedAtFrame) && reusePlan.lockedAtFrame >= reusePlan.startedAtFrame &&
      reusePlan.lockedAtFrame - reusePlan.startedAtFrame < maxFrames &&
      Array.isArray(reusePlan.events) && reusePlan.events.length <= 512 &&
      reusePlan.events.every((event, index, events) => Number.isSafeInteger(event.frame) &&
        event.frame >= reusePlan.startedAtFrame && event.frame <= reusePlan.lockedAtFrame &&
        ['keydown', 'keyup'].includes(event.type) && Number.isFinite(event.data?.subframe) &&
        event.data.subframe >= 0 && event.data.subframe <= MAX_FLOOR_SUBFRAME &&
        (index === 0 || events[index - 1].frame < event.frame ||
          (events[index - 1].frame === event.frame && events[index - 1].data.subframe <= event.data.subframe)) &&
        ['moveLeft', 'moveRight', 'softDrop', 'hardDrop', 'rotateCW', 'rotateCCW', 'rotate180', 'hold'].includes(event.data?.key))) {
    const trial = attempt([], compactInputs, reusePlan);
    const reusedTrial = trial?.matches ? trial : equivalentTrial;
    if (reusedTrial) return { ...result(reusedTrial), reused: true };
    // A rejected route must not change the normal search's node/time budget
    // or provide a different equivalent-witness fallback.
    nodes = 0;
    equivalentTrial = null;
    hitFrameBudget = false;
    startedAt = performance.now();
  }

  // Short direct routes first, before bounded target-directed prefix search.
  const hold = target.usedHold ? ['hold'] : [];
  const initial = attempt(hold);
  if (!initial) return notFound();
  if (initial.lock) return { ...notFound(), reason: 'initial-lock' };
  const turn = (rotation - initial.pose.rotation + 4) % 4;
  const turns = turn === 0 ? [] : [turn === 1 ? 'rotateCW' : turn === 2 ? 'rotate180' : 'rotateCCW'];
  // "00" is a no-kick sentinel, not a 0->0 rotation. Its source orientation
  // is unspecified; try all three possible predecessors without changing the
  // canonical evidence contract. Every trial still checks the exact witness.
  const witness = target.rotationEvidence;
  const predecessors = !witness.lastInputWasRotation || !Array.isArray(witness.kickOffset) ? [] :
    witness.kickId === '00' ? [1, 3, 2].map(delta => (rotation - delta + 4) % 4) :
      /^[0-3][0-3]$/.test(witness.kickId ?? '') && Number(witness.kickId[1]) === rotation &&
        Number(witness.kickId[0]) !== rotation ? [Number(witness.kickId[0])] : [];
  const rotationKey = delta => delta === 1 ? 'rotateCW' : delta === 2 ? 'rotate180' : 'rotateCCW';
  const shifts = distance => Array(Math.min(12, Math.abs(distance))).fill(distance < 0 ? 'moveLeft' : 'moveRight');
  const oriented = new Map([[initial.pose.rotation, { prefix: hold, at: initial }]]);
  const prepare = from => {
    if (!oriented.has(from)) {
      const beforeTurn = (from - initial.pose.rotation + 4) % 4;
      const prefix = [...hold, rotationKey(beforeTurn)];
      oriented.set(from, { prefix, at: attempt(prefix) });
    }
    return oriented.get(from);
  };
  for (const from of predecessors) {
    const { prefix, at } = prepare(from);
    if (at && !at.lock) {
      const predecessorX = target.x - witness.kickOffset[0];
      const finalKey = rotationKey((rotation - from + 4) % 4);
      const trial = attempt([...prefix, ...shifts(predecessorX - at.pose.x), 'floor', finalKey, 'hardDrop']);
      if (trial?.matches) return result(trial);
    }
  }
  // Instant soft drop cannot stop at an arbitrary airborne predecessor. Reach
  // it by real sideways inputs or a setup kick instead of assigning a height
  // or changing handling. The final rotation and lock remain Engine-verified.
  for (const from of predecessors) {
    const { prefix, at } = prepare(from);
    if (!at || at.lock) continue;
    const predecessorX = target.x - witness.kickOffset[0];
    const finalKey = rotationKey((rotation - from + 4) % 4);
    for (const offset of [1, -1, 2, -2]) {
      const trial = attempt([...prefix, ...shifts(predecessorX + offset - at.pose.x),
        'floor', ...shifts(-offset), finalKey, 'hardDrop']);
      if (trial?.matches) return result(trial);
    }
    const table = kickData[inputExecutionOptions({ seed: 0 }).kickset];
    for (const delta of [1, 3, 2]) {
      const setupFrom = (from - delta + 4) % 4;
      const setup = prepare(setupFrom);
      if (!setup.at || setup.at.lock) continue;
      const tests = (table[`${target.piece.toLowerCase()}_kicks`] ?? table.kicks)?.[`${setupFrom}${from}`] ?? [];
      // Invert only possible horizontal kick offsets to propose entry columns.
      // The Engine establishes the actual vertical kick and predecessor pose.
      for (const dx of new Set([0, ...tests.map(([x]) => x)])) {
        const trial = attempt([...setup.prefix, ...shifts(predecessorX - dx - setup.at.pose.x),
          'floor', rotationKey(delta), finalKey, 'hardDrop']);
        if (trial?.matches) return result(trial);
      }
    }
  }
  for (const floor of [false, true]) {
    for (const rotateFirst of [true, false]) {
      const prefix = [...hold, ...(rotateFirst ? turns : [])];
      // These prefixes were already simulated from the same public boundary.
      // Reuse their poses so a direct fallback takes at most three trials.
      const at = rotateFirst ? prepare(rotation).at : initial;
      if (!at || at.lock) continue;
      const distance = target.x - at.pose.x;
      const shift = Array(Math.min(12, Math.abs(distance))).fill(distance < 0 ? 'moveLeft' : 'moveRight');
      const actions = [...prefix, ...shift, ...(floor ? ['floor'] : []), ...(!rotateFirst ? turns : []), 'hardDrop'];
      const trial = attempt(actions);
      if (trial?.matches) return result(trial);
      if (compactInputs) {
        const paced = attempt(actions, false);
        if (paced?.matches) return result(paced);
      }
    }
  }
  // Plain tucks need lateral movement AFTER the drop. Approaching the target
  // column from above only lands on its roof. Try nearby entry columns before
  // spending the remaining budget on the general prefix search.
  if (!witness.lastInputWasRotation) {
    const prefix = [...hold, ...turns];
    const at = attempt(prefix);
    if (at && !at.lock) {
      for (const offset of [1, -1, 2, -2]) {
        const distance = target.x + offset - at.pose.x;
        const shift = Array(Math.min(12, Math.abs(distance))).fill(distance < 0 ? 'moveLeft' : 'moveRight');
        const slide = Array(Math.abs(offset)).fill(offset > 0 ? 'moveLeft' : 'moveRight');
        const trial = attempt([...prefix, ...shift, 'floor', ...slide, 'hardDrop']);
        if (trial?.matches) return result(trial);
      }
    }
  }
  // Kick staircases and multi-stop tucks are longer than the prefix search
  // below reaches. Search the pose graph this controller can produce instead:
  // single shifts, CW/CCW/180 with the profile's kicks and an instant soft
  // drop to the floor (soft drop factor 41), from the Engine's own pose after HOLD. The
  // graph is board-only; lock delay and reset limits stay with the Engine,
  // which verifies the one route found like any other trial.
  if (!initial.lock && performance.now() - startedAt < maxTimeMs) {
    const route = poseGraphRoute(decision, target, rotation, initial.pose, targetCells, witness.lastInputWasRotation === true,
      () => performance.now() - startedAt >= maxTimeMs);
    if (route) {
      const trial = attempt([...hold, ...route]);
      if (trial?.matches) return result(trial);
    }
  }
  const queue = [hold];
  let cursor = 0;
  while (cursor < queue.length && nodes < maxNodes) {
    if (performance.now() - startedAt >= maxTimeMs) break;
    const path = queue[cursor++];
    const probe = attempt([...path, 'hardDrop']);
    if (probe?.matches) return result(probe);
    if (path.length >= Math.min(16, maxFrames - 1)) continue;
    const at = attempt(path);
    if (!at || at.lock) continue;
    const preferred = target.x < at.pose.x ? 'moveLeft' : 'moveRight';
    for (const action of [preferred, 'rotateCW', 'rotateCCW', 'rotate180', 'floor', preferred === 'moveLeft' ? 'moveRight' : 'moveLeft']) {
      if (queue.length >= maxNodes) break;
      queue.push([...path, action]);
    }
  }
  return notFound();
}

const POSE_GRAPH_STATE_LIMIT = 4096;
const POSE_ROTATIONS = [[1, 'rotateCW'], [-1, 'rotateCCW'], [2, 'rotate180']];

/** Shortest input route (in inputs) to the target lock over the pose graph
 * above, or null. A goal pose rests on the floor, occupies the target cells in
 * the target rotation, and ends with a rotation exactly when the target's
 * witness does, so the closing hard drop keeps the spin. */
function poseGraphRoute(decision, target, targetRotation, start, targetCells, spinGoal, outOfTime) {
  if (!Number.isSafeInteger(start?.x) || !Number.isSafeInteger(start?.y) || !Number.isSafeInteger(start?.rotation)) return null;
  const board = Array.from({ length: 40 }, (_, y) => Array.from({ length: 10 }, (_, x) =>
    decision.board.cells[y * 10 + x] === '_' ? null : { mino: 'gb' }));
  const piece = new Tetromino({ symbol: target.piece.toLowerCase(), initialRotation: start.rotation, boardHeight: 20, boardWidth: 10 });
  const table = kickData[inputExecutionOptions({ seed: 0 }).kickset];
  const kicks = table[`${target.piece.toLowerCase()}_kicks`] ?? table.kicks;
  const blocks = pose => piece.absoluteAt({ x: pose.x, y: pose.y, rotation: pose.rotation });
  const fits = pose => blocks(pose).every(([x, y]) => x >= 0 && x < 10 && y >= 0 && y < 40) && legal(blocks(pose), board);
  if (!fits(start)) return null;
  const id = pose => `${pose.x}:${pose.y}:${pose.rotation}:${pose.rotated ? 1 : 0}`;
  const nodes = [{ pose: { x: start.x, y: start.y, rotation: start.rotation, rotated: false }, parent: -1, action: null }];
  const seen = new Set([id(nodes[0].pose)]);
  for (let cursor = 0; cursor < nodes.length; cursor++) {
    if (cursor % 256 === 0 && outOfTime()) return null;
    const { pose } = nodes[cursor];
    const resting = !fits({ ...pose, y: pose.y - 1 });
    if (resting && pose.rotation === targetRotation && pose.rotated === spinGoal && cellKey(blocks(pose)) === targetCells) {
      const actions = ['hardDrop'];
      for (let at = cursor; nodes[at].parent >= 0; at = nodes[at].parent) actions.unshift(nodes[at].action);
      return actions;
    }
    const push = (next, action) => {
      if (nodes.length >= POSE_GRAPH_STATE_LIMIT || seen.has(id(next))) return;
      seen.add(id(next));
      nodes.push({ pose: next, parent: cursor, action });
    };
    for (const [dx, action] of [[-1, 'moveLeft'], [1, 'moveRight']]) {
      const next = { ...pose, x: pose.x + dx, rotated: false };
      if (fits(next)) push(next, action);
    }
    if (!resting) {
      let y = pose.y;
      while (fits({ ...pose, y: y - 1 })) y--;
      push({ ...pose, y, rotated: false }, 'floor');
    }
    for (const [amount, action] of POSE_ROTATIONS) {
      const to = ((pose.rotation + amount) % 4 + 4) % 4;
      const direct = { ...pose, rotation: to, rotated: true };
      if (fits(direct)) { push(direct, action); continue; }
      for (const [dx, dy] of kicks?.[`${pose.rotation}${to}`] ?? []) {
        const kicked = { x: pose.x + dx, y: pose.y - dy, rotation: to, rotated: true };
        if (fits(kicked)) { push(kicked, action); break; }
      }
    }
  }
  return null;
}

function validateForecastBoundary(request, movement, frame, timeProgression, naturalGravity) {
  if (typeof timeProgression !== 'boolean') throw new Error('invalid input forecast time progression option');
  if (typeof naturalGravity !== 'boolean') throw new Error('invalid input forecast natural gravity option');
  assertInputDecisionRequest(request);
  validateInputPublicMovement(movement);
  if (!Number.isSafeInteger(movement.frame) || movement.frame < 0 || !Number.isSafeInteger(frame) ||
      frame < movement.frame || frame > movement.frame + 120 || frame > MAX_TTRM_FRAMES_PER_PLAYER ||
      request.decision.lockTime.logicalFrame !== movement.frame) throw new Error('invalid input forecast frame');
  const { board, pieces } = request.decision;
  if (board.width !== 10 || board.height !== 40 || board.visibleHeight !== 20 || !/^[IJLOSTZG_]{400}$/.test(board.cells) ||
      !Array.isArray(pieces.known) || pieces.known.length > INPUT_EXECUTION_PROFILE.publicNextMaximum || pieces.known.some(value => !/^[IJLOSTZ]$/.test(value)) ||
      pieces.current?.toLowerCase() !== movement.falling.symbol ||
      JSON.stringify(movement.handling) !== JSON.stringify(INPUT_EXECUTION_PROFILE.handling)) throw new Error('invalid input forecast profile');
}

function forecastBoundaryResult(request, engine, frame) {
  const decision = structuredClone(request.decision);
  decision.lockTime.logicalFrame = frame;
  return { request: { ...request, decision }, movement: projectInputPublicMovement(engine) };
}

/** Predict only idle movement to a future input boundary. A natural lock stops
 * before merge; no private garbage or future queue result can enter this job. */
export function forecastInputBoundary(request, movement, frame, { timeProgression = true, naturalGravity = true } = {}) {
  validateForecastBoundary(request, movement, frame, timeProgression, naturalGravity);
  const engine = neutralEngine(request.decision, movement, timeProgression, naturalGravity);
  engine.board.add = () => { throw new Error('input forecast crosses a natural lock'); };
  while (engine.frame < frame) engine.tick([]);
  return forecastBoundaryResult(request, engine, frame);
}

/** Predict idle movement to `frame`, clamping to the last safe frame before an
 * idle natural lock when that frame is at or after `minFrame`. Returns null if
 * idle movement locks naturally at or before `minFrame`. */
export function forecastInputBoundaryBeforeNaturalLock(request, movement, frame, {
  minFrame = movement.frame, timeProgression = true, naturalGravity = true,
} = {}) {
  validateForecastBoundary(request, movement, frame, timeProgression, naturalGravity);
  if (!Number.isSafeInteger(minFrame) || minFrame < movement.frame || minFrame > frame) {
    throw new Error('invalid input forecast minimum frame');
  }
  const engine = neutralEngine(request.decision, movement, timeProgression, naturalGravity);
  const naturalLock = {};
  engine.board.add = () => { throw naturalLock; };
  let prevFrame = engine.frame;
  try {
    while (engine.frame < frame) {
      prevFrame = engine.frame;
      engine.tick([]);
    }
    return { ...forecastBoundaryResult(request, engine, frame), clamped: false };
  } catch (error) {
    if (error !== naturalLock) throw error;
    if (prevFrame < minFrame) return null;
    return { ...forecastInputBoundary(request, movement, prevFrame, { timeProgression, naturalGravity }), clamped: true };
  }
}

/** Last safe frame before an idle natural lock at or before `frame`, or null if
 * idle movement stays unlocked through `frame`. Fast-paths away from the Engine
 * when gravity cannot reach the stack and complete lock delay in the window. */
export function lastSafeFrameBeforeNaturalLock(decision, movement, frame, {
  timeProgression = true, naturalGravity = true,
} = {}) {
  if (typeof timeProgression !== 'boolean') throw new Error('invalid input forecast time progression option');
  if (typeof naturalGravity !== 'boolean') throw new Error('invalid input forecast natural gravity option');
  validateInputPublicMovement(movement);
  if (!Number.isSafeInteger(movement.frame) || movement.frame < 0 || !Number.isSafeInteger(frame) ||
      frame < movement.frame || frame > movement.frame + 120 || frame > MAX_TTRM_FRAMES_PER_PLAYER) {
    throw new Error('invalid input forecast frame');
  }
  if (!naturalGravity || frame <= movement.frame) return null;
  const options = inputExecutionOptions({ seed: 0, timeProgression, naturalGravity });
  if (movement.falling.locking === 0 && movement.glock === 0) {
    const cells = decision.board.cells;
    let maxH = 0;
    for (let y = 39; y >= 0; y--) {
      const row = y * 10;
      for (let x = 0; x < 10; x++) {
        if (cells[row + x] !== '_') { maxH = y + 1; break; }
      }
      if (maxH > 0) break;
    }
    const maxG = dynamicValue({ base: options.g, increase: options.gincrease, marginFrames: options.gmargin }, frame);
    const fallFrames = Math.max(0, (frame - movement.frame) - options.locktime);
    if (movement.falling.location[1] - 4 - maxH > maxG * fallFrames + 1) return null;
  }
  const engine = neutralEngine(decision, movement, timeProgression, naturalGravity);
  const naturalLock = {};
  engine.board.add = () => { throw naturalLock; };
  let prevFrame = engine.frame;
  try {
    while (engine.frame < frame) {
      prevFrame = engine.frame;
      engine.tick([]);
    }
    return null;
  } catch (error) {
    if (error !== naturalLock) throw error;
    return prevFrame;
  }
}

/* The round's own gravity rule enters here: a neutral Engine that kept the
   observed rise while the round had switched time progression off, or kept the
   observed descent while the round had switched natural gravity off, would
   search routes under a different descent speed than the one the referee
   executes. */
// The Engine's own properties a planner trial replaces: its HOLD and hard-drop
// wrappers, and the rotation observer's rotate wrappers and `falling` accessor.
const TRIAL_WRAPPED = ['falling', 'hold', 'hardDrop', 'rotateCW', 'rotateCCW', 'rotate180'];

// The neutral Engine's options depend only on the two gravity flags (seed 0,
// default profile and handling), and neutralEngine only reads them:
// buildEngineConfig copies scalars, so no Engine keeps a reference. Each of the
// four combinations is built once and shared frozen. A non-boolean flag is
// never cached and still gets inputExecutionOptions' own validation error.
const neutralOptionsCache = new Map();

function neutralOptions(timeProgression, naturalGravity) {
  if (typeof timeProgression !== 'boolean' || typeof naturalGravity !== 'boolean') {
    return inputExecutionOptions({ seed: 0, timeProgression, naturalGravity });
  }
  const cacheKey = Number(timeProgression) * 2 + Number(naturalGravity);
  let options = neutralOptionsCache.get(cacheKey);
  if (!options) {
    options = inputExecutionOptions({ seed: 0, timeProgression, naturalGravity });
    Object.freeze(options.handling);
    neutralOptionsCache.set(cacheKey, Object.freeze(options));
  }
  return options;
}

// One neutral Engine per gravity-flag pair serves every forecast and planner
// trial of this module instance. They run one after another and synchronously
// (no trial starts while another one runs), and none keeps the Engine or a
// reference into it after it returns: forecasts copy the movement out
// (projectInputPublicMovement) and trials copy their poses, events and lock.
// Each use first puts back the properties the previous use wrapped (no
// wrapper or observer survives; uses add no event listener), drops own keys
// added since construction (board.add), then restores a snapshot, which
// rewrites every field play changes. `template` is the Engine's snapshot taken
// right after construction, without its board: each call starts from a copy
// of it, as it used to start from a newly built Engine's snapshot.
const neutralEngines = new Map();

function neutralEngineSlot(timeProgression, naturalGravity, options) {
  const slotKey = Number(timeProgression) * 2 + Number(naturalGravity);
  let slot = neutralEngines.get(slotKey);
  if (slot === undefined) {
    const engine = new Engine(buildEngineConfig(options, []));
    const { board: _emptyBoard, ...template } = engine.snapshot();
    slot = { engine, template, engineKeys: new Set(Object.keys(engine)), boardKeys: new Set(Object.keys(engine.board)),
      wrapped: TRIAL_WRAPPED.map(name => [name, Object.getOwnPropertyDescriptor(engine, name)]) };
    neutralEngines.set(slotKey, slot);
    return slot;
  }
  const { engine } = slot;
  for (const [name, descriptor] of slot.wrapped) Object.defineProperty(engine, name, descriptor);
  for (const name of Object.keys(engine)) if (!slot.engineKeys.has(name)) delete engine[name];
  for (const name of Object.keys(engine.board)) if (!slot.boardKeys.has(name)) delete engine.board[name];
  return slot;
}

// The public board as Engine board rows. Engine.fromSnapshot deep-copies the
// rows and nothing else reads or writes them, so the rows of the last board
// seen are shared by the next snapshot of the same board (the forecast and the
// plan of one job, and repeated jobs for one piece).
let lastSnapshotBoard = { cells: null, rows: null };

function snapshotBoardRows(cells) {
  if (lastSnapshotBoard.cells !== cells) {
    lastSnapshotBoard = { cells, rows: Array.from({ length: 40 }, (_, y) => Array.from({ length: 10 }, (_, x) => {
      const symbol = cells[y * 10 + x];
      return symbol === '_' ? null : { mino: symbol === 'G' ? 'gb' : symbol.toLowerCase() };
    })) };
  }
  return lastSnapshotBoard.rows;
}

function neutralEngine(decision, movement, timeProgression = true, naturalGravity = true, prepared = {}) {
  const options = neutralOptions(timeProgression, naturalGravity);
  // `prepared` lives for one planInputTarget call (same decision, movement and
  // options); its trials share the slot's Engine and one snapshot.
  const { engine, template } = neutralEngineSlot(timeProgression, naturalGravity, options);
  // This snapshot originates here with constant seeds and an empty queue of
  // garbage. It is never a referee snapshot or a public cache identity.
  // Engine.fromSnapshot copies every field this neutral snapshot carries
  // (IGE players are empty here), so later trials never see edits.
  if (!prepared.snapshot) {
    const snapshot = structuredClone(template);
    snapshot.board = snapshotBoardRows(decision.board.cells);
    snapshot.falling = structuredClone(movement.falling);
    snapshot.input = structuredClone(movement.input);
    for (const field of ['subframe', 'hold', 'holdLocked', 'lastSpin', 'lastWasClear', 'glock', 'state']) snapshot[field] = movement[field];
    snapshot.queue.value = decision.pieces.known.map(value => value.toLowerCase());
    snapshot.stats.combo = decision.chain.combo - 1;
    snapshot.stats.b2b = decision.chain.b2b - 1;
    snapshot.stats.pieces = decision.lockTime.piecesPlaced;
    prepared.snapshot = snapshot;
  }
  engine.fromSnapshot(prepared.snapshot);
  engine.frame = movement.frame;
  engine.dynamic.gravity.set(dynamicValue({ base: options.g, increase: options.gincrease,
    marginFrames: options.gmargin }, movement.frame));
  engine.dynamic.gravity.frame = movement.frame;
  // Attack/cap cannot affect a merge-boundary-only reachability result.
  return engine;
}
