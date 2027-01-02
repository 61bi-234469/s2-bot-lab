import { fullStateKey } from "./state-keys.mjs";
import { canonicalPlacementToGuiMove } from "../cc2-gui/analysis-proposal.mjs";
import { EVALUATION_SCORE_SEMANTICS, evaluatorModelIdentity, extractEvaluationFeatures, scoreEvaluationFeatures } from "./evaluation.mjs";
import { createGuiInputMatchHandlers } from './gui-input-match.mjs';
import { classifyGuiProposalError, noPlacementError, suggestionFailureOutcome, unansweredProposal } from './cc2-suggestion-failure.mjs';
import { assertHumanTopOut, commitHumanTopOut, commitMatchLocks, decisionAtLock, penaltyRowsOf } from './gui-match-locks.mjs';
import { guiStateToCanonical } from "./gui-state.mjs";
import { canonicalTransitionHttpResponse } from "./canonical-transition-api.mjs";
import { compareSimpleSamePositionCandidates } from "./comparison-contract.mjs";
import { analyzeSimpleS2FinalPlacements } from "./simple-s2-bot.mjs";
import {
  botMatchNextStep,
  botMatchToGuiState,
  createBotMatch,
  extendBotMatchQueue,
  externalLockFrameWindow,
} from "./bot-match-controller.mjs";
import { applyHumanFinalPlacementUnderObservedS2 } from "./human-s2-adapter.mjs";
import {
  HANDICAP_GARBAGE_ID,
  applyHandicapToLegacyStart,
  normalizeHandicapGarbage,
} from "./gui-1p-handicap-garbage.mjs";
import { canonicalStartPositions, extendStartQueue, normalizeStartPositions, placedBefore, startCounters, startPositionRecord } from "./match-start-position.mjs";
import { normalizeTurnMatch, turnMatchControllerOptions } from "./gui-turn-match.mjs";
import { guiStateToCc2NativeStart } from "./cc2-s2-native-start.mjs";
import { analysisCandidateCount, championAnalysisCandidates, decideWithRootChildValues } from "./champion-analysis-candidates.mjs";
import { PROFILE_B_PROFILE_ID, assertChampionParameters, createChampionProfile, createChampionRequest, f14CoreBaseProfile, f14CoreVersionName, isF14CoreType, resolveChampionDecision } from "./champion-parameters.mjs";
import { resolveGuiStaticSubmission as resolveQualifiedStaticCc2Submission } from "./gui-static-public-resolver.mjs";
import { createGuiStaticDecisionRequest as createS2AmountOnlyDecisionRequest, isGuiStaticType as isPublicInputQualifiedType } from "./s2-amount-only-decision-state.mjs";
import { applyTransition } from "./transition.mjs";
import { calculatePlayerMetrics } from "../cc2-gui/player-metrics.mjs";
import {
  createMatchRecording,
  finishMatchRecording,
} from "./replay/bot-match-recorder.mjs";
import { buildReplayIR, nowMs } from "./replay/ttrm-simulator.mjs";
import { MAX_TTRM_TEXT_LENGTH, TtrmError, parseTtrm } from "./replay/ttrm-parser.mjs";
import { BOT_PARAMETER_DEFINITIONS, botParameterCapability, defaultBotParameters, fairComparisonBotParameters, normalizeBotParameters, upstreamSpawnStart } from "./bot-parameters.mjs";
import { matchOutcome, normalizeBotMatchOptions, ppsForCc2Parameters } from "./bot-match-options.mjs";
import { realtimeCc2ThinkMs } from "./bot-match-options.mjs";
import { runBotProposals } from "./bot-proposal-runner.mjs";
import { createLiveMatchMutationQueue } from "./live-match-mutation.mjs";
import { askWithRootValues, createMatchEvaluations, searchScore } from "./match-evaluation.mjs";
import { createMatchRgCb, matchRgCbSides } from "./match-rg-cb.mjs";
import { createRgPoolKeeper } from "./rg-pool-keeper.mjs";
import { realtimeDeadlineDelayMs, realtimeScheduledLockFrame } from "./realtime-match-pacing.mjs";
import { RULESET_IDS, resolvePlacementRules } from "./ruleset-profiles.mjs";
import { NO_MOVE, SCREEN_NETWORK, placementOf, questionState, request as networkRequest } from "./nn-analysis-request.mjs";
import { placementGeometry } from "./triangle/placement-geometry.mjs";
import { lockedPieceCells, toS2GuiState, createGame,
  QUEUE_MODE_LEGACY_LCG } from "../cc2-gui/game.mjs";

const HUMAN_BOT = Object.freeze({ id: "human", available: true, ...botParameterCapability("human") });
// The GUI offers exactly the bots TTRM INPUT admits; the local server offers the same set.
const CC2_LABELS = Object.freeze(Object.fromEntries(["cc2-raw", "cc2-chouhy", "cc2-s2-f14",
  "cc2-s2-champion-legacy", "cc2-s2-champion-profile-b", "cc2-s2-champion-previous", "cc2-s2-champion-spsa-v1", "cc2-s2-champion-spsa-v2", "cc2-s2-champion-ren-gain", "cc2-s2-champion-backup", "cc2-s2-champion-tree-reuse", "cc2-s2-champion-spsa-v7", "cc2-s2-champion-spsa-v10", "cc2-s2-champion-spsa-v11", "cc2-s2-champion-clear-speculation", "cc2-s2-champion-pps-band-auto", "cc2-s2-champion"]
  .map((id) => [id, BOT_PARAMETER_DEFINITIONS[id].label])));
/**
 * Transport-neutral browser API. Native CC2 engines are deliberately absent;
 * callers get a stable capability response instead of an import-time failure.
 */
export function createGuiRequestHandlers({ cc2 = null, proposeCc2 = null, now = () => performance.now(), wait = defaultWait,
  rgSpikePool = null, nnAnalysis = null, networkBot = null } = {}) {
  const cc2Runtime = cc2 ?? (proposeCc2 === null ? null : {
    propose: proposeCc2,
    closeSessions: async () => {},
  });
  let session = null;
  let sessionGeneration = 0;
  let publicRequestSequence = 0;
  // `rgSpikePool()` starts the spike worker pool of RG (EXPERIMENTAL) for one INPUT side (the Pages host's Web Workers).
  // The matches outside INPUT keep pools of their own from it, for RG-CB (EXPERIMENTAL) (src-js/match-rg-cb.mjs).
  // `nnAnalysis` is the experimental network bot where the host has it: `{ bot, arm, ask(request) }`. `networkBot` is the
  // same bot for real-time INPUT matches (src-js/gui-input-match.mjs), and for no other kind of match.
  const matchRgPools = rgSpikePool === null ? null : createRgPoolKeeper((id) => rgSpikePool(id));
  const inputMatches = createGuiInputMatchHandlers({ runtime: cc2Runtime, now, championRgSpikeFactory: rgSpikePool, networkBot });

  return Object.freeze({
    async handle({ method, path, body = null }) {
      if (path.startsWith('/api/input-match/')) return inputMatches.handle({ method, path, body });
      if (method === "GET" && path === "/api/bots") return ok({
        runtime: { mode: "static-wasm", defaultSelectionLimit: 512, searchSeed: "5994928009864282113", timeBudget: "worker-clock-chunked" },
        ruleset: { id: RULESET_IDS.s2Observed, b2bCharging: resolvePlacementRules(RULESET_IDS.s2Observed).b2bCharging },
        bots: [
          ...Object.entries(CC2_LABELS).map(([id, label]) => cc2Runtime === null ? unavailable(id, label) : ({ id, label, available: true, ...staticCc2Capability(id) })),
          HUMAN_BOT,
          // The experimental network bot of a build that carries its parts. `analysisOnly`: in none of the page's lists of match
          // bots; with `inputMatch` the page offers it in real-time matches as well, in a group of its own.
          ...(nnAnalysis === null ? [] : [{ ...nnAnalysis.bot, analysisOnly: true, experimental: true, available: true, reason: null, parameters: [],
            ...(networkBot === null ? {} : { ...botParameterCapability(networkBot.type), inputMatch: true }) }]),
        ],
      });
      if (method === "GET" && path === "/api/placement-geometry") return ok({
        rulesetId: RULESET_IDS.s2Observed,
        ...placementGeometry(resolvePlacementRules(RULESET_IDS.s2Observed)),
      });
      if (method === "POST" && path === "/api/simple-s2") {
        return ok(analyzeSimpleS2FinalPlacements(guiStateToCanonical(body.state), { topN: body.n ?? 5 }));
      }
      if (method === "POST" && path === "/api/suggest") {
        if (nnAnalysis !== null && body.engine === nnAnalysis.bot.id) return suggestNetworkMove(body);
        if (cc2Runtime === null) return fail(503, { error: "CC2 WASM is unavailable" });
        const engine = requireCc2Type(body.engine ?? "cc2-raw");
        if (!isPublicInputQualifiedType(engine)) return fail(422, { error: "public-input-qualified resolver required" });
        try {
          const parameters = normalizeBotParameters(engine, body.parameters);
          if (isF14CoreType(engine)) {
            assertChampionParameters(parameters);
            const state = guiStateToCanonical(body.state);
            // Each analysis starts from a new core session, as the local host's
            // analysis does, so a retained search tree never carries over.
            await cc2Runtime.closeSessions?.({ sessionKeys: ["analysis"] });
            const candidates = analysisCandidateCount(body.candidates);
            const decision = await decideChampion("analysis", state, body.state, parameters, engine,
              { rootChildValues: candidates !== null, closeBetween: true });
            return ok({
              engine: publicEngine(engine),
              info: { name: "Cold Clear 2 S2", version: `${f14CoreVersionName(decision.request.execution)} WASM` },
              suggestion: { moves: [decision.response.selectedMove] },
              nativeDecision: decision.response,
              verification: { ...decision.resolved.verification, move: decision.response.selectedMove },
              ...(candidates === null ? {} : championAnalysisCandidates(state, decision, candidates)),
            });
          }
          return ok({ ...(await cc2Runtime.propose({
            sessionKey: "analysis",
            engine,
            state: { ...guiStateToCc2NativeStart(body.state, { queueLimit: parameters.queueDepth }), ...upstreamSpawnStart(engine, parameters) },
            ...cc2SearchBudget(parameters),
          })), info: { version: staticWasmVersion(parameters) }, engine: publicEngine(engine) });
        }
        catch (error) { return fail(422, { error: messageOf(error) }); }
      }
      if (method === "POST" && path === "/api/apply-s2") {
        if (body.engine === "s2-simple") return ok(applyHumanFinalPlacementUnderObservedS2(guiStateToCanonical(body.state), body.move));
        if (isF14CoreType(body.engine)) return fail(422, { error: "F14 native compatibility publishes a verified final decision through /api/suggest; external reranking is unsupported" });
        try {
          const engine = requireCc2Type(body.engine);
          return applyQualifiedCc2Suggestion({ type: engine, engine: publicEngine(engine),
            state: guiStateToCanonical(body.state), moves: body.moves ?? [body.move] });
        } catch (error) { return fail(422, { error: messageOf(error) }); }
      }
      if (method === "POST" && path === "/api/s2/transition") {
        const result = canonicalTransitionHttpResponse(body);
        return { status: result.statusCode, body: result.body };
      }
      if (method === "POST" && path === "/api/compare-simple") {
        try { return ok(compareSimpleSamePositionCandidates(body.baseline, body.challenger)); }
        catch (error) { return fail(422, { error: messageOf(error) }); }
      }
      if (method === "POST" && path === "/api/match/start") return startMatch(body);
      if (method === "POST" && path === "/api/match/step") return stepMatch(body);
      if (method === "POST" && path === "/api/match/human-lock") return humanLock(body);
      if (method === "POST" && path === "/api/match/human-topout") return humanTopOut(body);
      if (method === "POST" && path === "/api/match/close") return closeMatch();
      if (method === "GET" && path === "/api/match/round") return round();
      if (method === "GET" && path === "/api/match/ttrm") return fail(409, {
        stage: "input-required", message: "Use an input-mode match to save .ttrm",
      });
      if (method === "POST" && path === "/api/replay/import") return importReplay(String(body ?? ""));
      return fail(404, { error: "not-found" });
    },
    // Ends what the matches keep between rounds (the RG spike pools); the Pages host calls it on pagehide.
    dispose: () => Promise.all([inputMatches.dispose?.(), matchRgPools?.dispose()]),
  });

  /** The network bot's move, in the shape the local server's analysis extension answers in. `nnAnalysis.ask` is handed the
   * request alone: what of the position and of the opponent's screen the bot may know (nn-analysis-request.mjs). */
  async function suggestNetworkMove(body) {
    try {
      const engineId = nnAnalysis.bot.id, state = questionState(body.state);
      const { request, refusal, assumed } = networkRequest({ state, assumeOpponent: true, opponentScreen: body.opponentScreen ?? null, decisionFrame: body.decisionFrame ?? null, arm: nnAnalysis.arm });
      if (refusal !== null) return fail(422, { error: "渡された相手の画面がこの局面のものと確かめられないため、計算しませんでした" });
      const answer = await nnAnalysis.ask(request);
      if (answer.cannotHandle) return fail(422, { error: NO_MOVE });
      const verified = verifiedAnalysisPlacement({ engineId, state, placement: placementOf(answer.move, state) });
      if (verified.status !== 200) return verified;
      return ok({ engine: { botType: engineId, engineId },
        info: { name: "s2-nn-search-wasm", version: `網 ${SCREEN_NETWORK}（${assumed ? "相手は空の盤面と仮定" : "相手の画面あり"}）· ${answer.visits.toLocaleString("en-US")} 訪問 · ${answer.backend}`,
          network: SCREEN_NETWORK, visits: answer.visits, evaluations: answer.evaluations, backend: answer.backend, experimental: true },
        suggestion: { moves: [verified.body.move] }, verification: verified.body });
    } catch (error) { return fail(422, { error: messageOf(error) }); }
  }

  async function startMatch(body) {
    let rgCb = null;
    try {
      if (body.ttrmCompatible === true) throw new Error('Use /api/input-match/start for .ttrm input execution');
      const left = staticBotType(body.left ?? "s2-simple");
      const right = staticBotType(body.right ?? "s2-simple");
      for (const type of [left, right]) {
        if (type in CC2_LABELS && !isPublicInputQualifiedType(type)) {
          throw new Error("public-input-qualified resolver required");
        }
      }
      if (right === "human") throw new Error("You (1P) is available only on the left side");
      if (left === "human" && right === "human") throw new Error("only one side can be played by a human");
      const humanSide = left === "human" ? "left" : null;
      const config = normalizeBotMatchOptions(body);
      if (humanSide !== null && config.fairComparison) throw new Error("fair comparison cannot include a human player");
      const startPositions = normalizeStartPositions(body.startPositions, { types: { left, right } });
      const handicap = normalizeHandicapGarbage(startPositions?.[humanSide] ? null : body.handicap, { humanSide });
      const turnMatch = normalizeTurnMatch(body.turnMatch, { humanSide });
      const botParameters = {
        left: config.fairComparison
          ? fairComparisonBotParameters(left, body.leftParameters)
          : normalizeBotParameters(left, body.leftParameters),
        right: config.fairComparison
          ? fairComparisonBotParameters(right, body.rightParameters)
          : normalizeBotParameters(right, body.rightParameters),
      };
      for (const [side, type] of [["left", left], ["right", right]]) {
        if (!isF14CoreType(type)) continue;
        try {
          assertChampionParameters(botParameters[side]);
        } catch (error) {
          return fail(422, { error: messageOf(error) });
        }
      }
      const previousSession = session;
      const generation = ++sessionGeneration;
      if (previousSession !== null) previousSession.invalidated = true;
      session = null;
      await Promise.all([cc2Runtime?.closeSessions({ sessionKeys: ["left", "right"] }), previousSession?.rgCb?.end()]);
      if (generation !== sessionGeneration) return fail(409, { error: "match-replaced" });
      const types = { left, right }, before = { left: placedBefore(startPositions, "left"), right: placedBefore(startPositions, "right") };
      rgCb = createMatchRgCb({ placedBefore: before, sides: matchRgCbSides({ types, parameters: botParameters, humanSide, turnMatch }), types, parameters: botParameters, round: matchRgPools?.round ?? null, now });
      if (rgCb !== null) {
        await rgCb.start();
        if (generation !== sessionGeneration) { await rgCb.end(); return fail(409, { error: "match-replaced" }); }
      }
      const ttrmCompatible = false;
      const queueModel = QUEUE_MODE_LEGACY_LCG;
      const scenario = createGame(config.seed, { queueModel });
      const initial = guiStateToCanonical(toS2GuiState(scenario));
      // The 1P handicap changes only the human side's start position. The
      // opposing bot keeps the ordinary empty board.
      const handicapStart = handicap.enabled
        ? applyHandicapToLegacyStart(initial, { seed: config.seed, appliedTo: humanSide })
        : null;
      const start = canonicalStartPositions(startPositions, { initial, seed: config.seed, bagSeed: scenario.bagSeed });
      const startState = (botId) => (handicapStart !== null && botId === humanSide ? structuredClone(handicapStart.state) : start.states[botId]);
      const turnOptions = turnMatchControllerOptions(turnMatch, humanSide);
      const match = createBotMatch({
        bots: [
          { id: "left", gameId: 1, state: startState("left") },
          { id: "right", gameId: 2, state: startState("right") },
        ],
        nextPacketId: start.nextPacketId,
        // A turn match has no rate for either side: the controller's own
        // alternating/simultaneous schedule owns every lock frame.
        ...(turnOptions ?? {
          mode: "paced",
          ppsByBotId: {
            left: left === "human" ? null : staticPacedRate(left, botParameters.left, config.fairComparison, humanSide !== null),
            right: right === "human" ? null : staticPacedRate(right, botParameters.right, config.fairComparison, humanSide !== null),
          },
        }),
      });
      session = {
        types: { left, right }, humanSide, botParameters, config, rgCb, evaluations: createMatchEvaluations({ types, graph: body.evaluationGraph === true }), ttrmCompatible, queueModel, invalidated: false, turnMatch, toppedOut: [],
        handicap: handicapStart?.record ?? { id: HANDICAP_GARBAGE_ID, enabled: false },
        mutations: createLiveMatchMutationQueue(), inFlightStep: null,
        startPosition: startPositionRecord(startPositions), placedBefore: before,
        queues: start.queues, match, recording: createMatchRecording({
          match, handicap: handicapStart?.record ?? null, startPosition: startPositions === null ? null : startPositionRecord(startPositions), startCounters: startCounters(startPositions),
          meta: { origin: "s2-bot-match/1", users: [{ id: "left", username: `LEFT · ${BOT_PARAMETER_DEFINITIONS[left].label}` }, { id: "right", username: `RIGHT · ${BOT_PARAMETER_DEFINITIONS[right].label}` }],
            gamemode: "s2-bot-match", ts: new Date().toISOString(), version: 1, parseMs: 0,
            match: { seed: config.seed, fairComparison: config.fairComparison, terminalRule: config.terminalRule,
              maxTurns: config.maxTurns, firstTo: 1, ttrmCompatible, queueModel,
              declaredPpsByBotId: match.pace === null ? null : structuredClone(match.pace.ppsByBotId),
              turnMatch: { id: turnMatch.id, enabled: turnMatch.enabled, order: turnMatch.order },
              // Series-level meta keeps only what every game shares. The
              // per-game seed and terrain live in each round record.
              handicap: { id: HANDICAP_GARBAGE_ID, enabled: handicap.enabled },
              bots: { left: { type: left, parameters: botParameters.left }, right: { type: right, parameters: botParameters.right } }, rulesetId: match.rulesetId } },
        }), finishedRound: null, lastSubmissions: [],
      };
      return ok(matchView(session));
    } catch (error) { void rgCb?.end(); return fail(400, { error: messageOf(error) }); }
  }

  async function stepMatch(body = {}, humanTurn = null) {
    if (session === null) return fail(409, { error: "match-not-started" });
    // A simultaneous turn is carried by the 1P lock. Joining an in-flight turn
    // would drop that placement silently, so the second one is refused instead.
    if (session.inFlightStep !== null) {
      return humanTurn === null ? session.inFlightStep : fail(409, { error: "turn-in-progress" });
    }
    const activeSession = session;
    const work = runStepMatch(activeSession, body, humanTurn).finally(() => {
      if (activeSession.inFlightStep === work) activeSession.inFlightStep = null;
    });
    activeSession.inFlightStep = work;
    return work;
  }

  /** `humanTurn` is the person's half of a simultaneous turn: `{ placement, penalty }`, or `{ heldOut: true }` when the piece
   * of their HOLD cannot spawn. */
  async function runStepMatch(activeSession, body, humanTurn = null) {
    const prepared = await activeSession.mutations.run(() => {
      if (session !== activeSession || activeSession.invalidated) return null;
      const view = matchView(activeSession);
      if (view.outcome.complete) return { complete: view.outcome };
      refillQueues(activeSession);
      const nextStep = botMatchNextStep(activeSession.match);
      return {
        match: activeSession.match,
        nextStep,
        bots: activeSession.match.bots.filter((bot) => nextStep.botIds.includes(bot.id)),
      };
    });
    if (prepared === null) return fail(409, { error: "match-replaced" });
    if (prepared.complete !== undefined) return fail(409, { error: "match-complete", outcome: prepared.complete });
    // In a paced round a 1P side is externally paced and is never due here. A
    // turn match schedules both sides, so the person's own half of the turn
    // arrives as `humanTurn` and its absence is what stops the turn.
    if (prepared.bots.some((bot) => activeSession.types[bot.id] === "human") && humanTurn === null) {
      return fail(409, { error: "human-lock-required" });
    }

    // A turn match has no wall clock to be late against: every lock frame comes
    // from the controller's own turn schedule.
    const requestedWallFrame = activeSession.humanSide === null || activeSession.turnMatch.enabled
      ? null
      : validWallFrame(body?.lockFrame, activeSession.match.clock.logicalFrame);
    const startedAt = now();
    let proposals;
    try {
      proposals = await runBotProposals(
        prepared.bots.filter((bot) => activeSession.types[bot.id] !== "human"),
        (bot) => proposeStaticBot(activeSession, prepared.match, bot, prepared.bots.length),
        { serial: activeSession.config.fairComparison },
      );
    } catch (error) {
      if (session !== activeSession || activeSession.invalidated) return fail(409, { error: "match-replaced" });
      await Promise.all([cc2Runtime?.closeSessions({ sessionKeys: ["left", "right"] }), activeSession.rgCb?.release()]);
      return fail(422, { error: messageOf(error) });
    }

    if (requestedWallFrame !== null) {
      const elapsedMs = now() - startedAt;
      const delayMs = realtimeDeadlineDelayMs({
        scheduledFrame: prepared.nextStep.logicalFrame,
        requestWallFrame: requestedWallFrame,
        elapsedMs,
      });
      if (delayMs > 0) await wait(delayMs);
    }

    // Keep the static/WASM transport on the same fail-closed boundary as the
    // native server. A received, searched empty answer after a played lock is
    // one game's bot loss; a first-lock, malformed, or otherwise failed
    // response remains a series-stopping proposal failure. Handle this before
    // human optimistic resolution because a no-move proposal has no placement
    // to resolve.
    const failed = proposals.find((proposal) => proposal.proposalResult?.status === "failure");
    if (failed !== undefined) {
      return await activeSession.mutations.run(async () => {
        if (session !== activeSession || activeSession.invalidated) return fail(409, { error: "match-replaced" });
        const currentView = matchView(activeSession);
        if (currentView.outcome.complete) return fail(409, { error: "match-complete", outcome: currentView.outcome });
        if (prepared.match !== activeSession.match) return ok(currentView);
        await Promise.all([cc2Runtime?.closeSessions({ sessionKeys: ["left", "right"] }), activeSession.rgCb?.release()]);
        return fail(422, { error: failed.proposalResult.failure.message });
      });
    }
    const forfeited = proposals.find((proposal) => proposal.type === "forfeit");
    if (forfeited !== undefined) {
      return await activeSession.mutations.run(() => {
        if (session !== activeSession || activeSession.invalidated) return fail(409, { error: "match-replaced" });
        const currentView = matchView(activeSession);
        if (currentView.outcome.complete) return fail(409, { error: "match-complete", outcome: currentView.outcome });
        if (prepared.match !== activeSession.match) return ok(currentView);
        return forfeit(activeSession, forfeited);
      });
    }

    try {
      let optimisticMatch = null;
      let optimisticSubmissions = null;
      if (activeSession.humanSide !== null && !activeSession.turnMatch.enabled) {
        const captured = await activeSession.mutations.run(() => {
          if (session !== activeSession || activeSession.invalidated) {
            return { response: fail(409, { error: "match-replaced" }) };
          }
          const currentView = matchView(activeSession);
          if (currentView.outcome.complete) {
            return { response: fail(409, { error: "match-complete", outcome: currentView.outcome }) };
          }
          refillQueues(activeSession);
          return { match: activeSession.match };
        });
        if (captured.response !== undefined) return captured.response;
        optimisticMatch = captured.match;
        optimisticSubmissions = await Promise.allSettled(proposals.map((proposal) =>
          resolveStaticProposal(activeSession, optimisticMatch, proposal)));
      }

      return await activeSession.mutations.run(async () => {
        if (session !== activeSession || activeSession.invalidated) return fail(409, { error: "match-replaced" });
        const currentView = matchView(activeSession);
        if (currentView.outcome.complete) return fail(409, { error: "match-complete", outcome: currentView.outcome });
        const before = activeSession.match;
        let submissions;
        if (optimisticMatch === before) {
          const rejected = optimisticSubmissions.find((result) => result.status === "rejected");
          if (rejected !== undefined) throw rejected.reason;
          submissions = optimisticSubmissions.map((result) => result.value);
        } else {
          // A human lock committed while pure bot resolution was running. Drop
          // the entire stale batch and resolve every due bot from one current
          // snapshot while holding the final mutation boundary.
          const forceLocal = optimisticSubmissions?.some((result) => result.status === "rejected") ?? false;
          submissions = await Promise.all(proposals.map((proposal) =>
            resolveStaticProposal(activeSession, before, proposal, { forceLocal })));
        }
        if (session !== activeSession || activeSession.invalidated) return fail(409, { error: "match-replaced" });
        const resolvedView = matchView(activeSession);
        if (resolvedView.outcome.complete) return fail(409, { error: "match-complete", outcome: resolvedView.outcome });
        const unanswered = submissions.find((submission) => submission.type === "forfeit");
        if (unanswered !== undefined) return forfeit(activeSession, unanswered);
        // The person's half of a simultaneous turn is evaluated against the
        // same snapshot the bot searched from, inside the boundary that
        // commits both, so neither side saw the other's placement.
        if (humanTurn?.placement !== undefined) submissions = [...submissions, humanTurnSubmission(activeSession, before, humanTurn.placement)];
        const scheduledLockFrame = requestedWallFrame === null ? null : realtimeScheduledLockFrame({
          scheduledFrame: botMatchNextStep(before).logicalFrame,
          requestWallFrame: requestedWallFrame,
          elapsedMs: now() - startedAt,
          currentLogicalFrame: before.clock.logicalFrame,
        });
        commitMatchLocks(activeSession, submissions, { advance: { scheduledLockFrame },
          penalty: humanTurn?.penalty ?? null, heldOut: humanTurn?.heldOut === true ? activeSession.humanSide : null });
        const locked = activeSession.match !== before;
        if (locked) {
          activeSession.lastSubmissions = submissions;
          for (const { botId, evaluation } of proposals) activeSession.evaluations.put(botId, evaluation);
        }
        finalize(activeSession);
        const view = matchView(activeSession, locked ? before : null);
        if (view.outcome.complete) cc2Runtime?.closeSessions({ sessionKeys: ["left", "right"] });
        return ok(view);
      });
    } catch (error) {
      if (session !== activeSession || activeSession.invalidated) return fail(409, { error: "match-replaced" });
      await Promise.all([cc2Runtime?.closeSessions({ sessionKeys: ["left", "right"] }), activeSession.rgCb?.release()]);
      return fail(422, { error: messageOf(error) });
    }
  }

  async function humanLock(body) {
    if (session === null) return fail(409, { error: "match-not-started" });
    const activeSession = session;
    if (activeSession.humanSide === null) return fail(409, { error: "no-human-player" });
    if (activeSession.turnMatch.enabled) return turnMatchHumanLock(activeSession, body);
    if (!Number.isSafeInteger(body.lockFrame) || body.lockFrame < 0) return fail(400, { error: "lockFrame must be a non-negative safe integer" });
    try {
      return await activeSession.mutations.run(() => {
      if (session !== activeSession || activeSession.invalidated) return fail(409, { error: "match-replaced" });
      const currentView = matchView(activeSession);
      if (currentView.outcome.complete) return fail(409, { error: "match-complete", outcome: currentView.outcome });
      refillQueues(activeSession);
      const window = externalLockFrameWindow(activeSession.match, activeSession.humanSide, { allowScheduledOverrun: true });
      const lockFrame = Math.max(body.lockFrame, window.earliest);
      const bot = activeSession.match.bots.find((candidate) => candidate.id === activeSession.humanSide);
      const gui = botMatchToGuiState(activeSession.match, bot.id);
      const result = applyHumanFinalPlacementUnderObservedS2(bot.state, body.placement);
      if (result.transition === null) return fail(422, { error: result.reasons.join(", ") });
      const before = activeSession.match;
      const submission = submissionFor(before, bot, result.comparison.witness.placement, result.transition, result.comparison.score);
      commitMatchLocks(activeSession, [submission], {
        advance: { externalLockFrame: lockFrame, allowScheduledOverrun: true }, penalty: penaltyRowsOf(body),
      });
      if (activeSession.match !== before) activeSession.lastSubmissions = [submission];
      finalize(activeSession);
      const view = matchView(activeSession);
      if (view.outcome.complete) cc2Runtime?.closeSessions({ sessionKeys: ["left", "right"] });
      return ok(view);
      });
    } catch (error) {
      return fail(422, { error: messageOf(error) });
    }
  }

  /**
   * The 1P half of one turn. A turn match ignores the browser's wall frame: the
   * controller's own turn schedule owns every lock frame, and a placement
   * offered outside the person's turn is refused rather than reordered.
   *
   * A simultaneous turn cannot be committed alone, so it is carried through the
   * ordinary step pipeline, which searches the opponent from the same snapshot
   * and commits both halves inside one mutation boundary.
   */
  async function turnMatchHumanLock(activeSession, body) {
    const dueBotIds = botMatchNextStep(activeSession.match).botIds;
    if (!dueBotIds.includes(activeSession.humanSide)) return fail(409, { error: "not-your-turn" });
    try {
      const penalty = penaltyRowsOf(body);
      if (dueBotIds.length > 1) return await stepMatch({}, { placement: body.placement, penalty });
      return await activeSession.mutations.run(() => {
        if (session !== activeSession || activeSession.invalidated) return fail(409, { error: "match-replaced" });
        const currentView = matchView(activeSession);
        if (currentView.outcome.complete) return fail(409, { error: "match-complete", outcome: currentView.outcome });
        refillQueues(activeSession);
        const before = activeSession.match;
        const submission = humanTurnSubmission(activeSession, before, body.placement);
        commitMatchLocks(activeSession, [submission], { penalty });
        if (activeSession.match !== before) activeSession.lastSubmissions = [submission];
        finalize(activeSession);
        const view = matchView(activeSession);
        if (view.outcome.complete) cc2Runtime?.closeSessions({ sessionKeys: ["left", "right"] });
        return ok(view);
      });
    } catch (error) {
      return fail(422, { error: messageOf(error) });
    }
  }

  /** The person's placement, re-evaluated by the referee against `match`. */
  function humanTurnSubmission(activeSession, match, placement) {
    const bot = match.bots.find((candidate) => candidate.id === activeSession.humanSide);
    const result = applyHumanFinalPlacementUnderObservedS2(bot.state, placement);
    if (result.transition === null) throw new Error(result.reasons.join(", "));
    return submissionFor(match, bot, result.comparison.witness.placement, result.transition, result.comparison.score);
  }

  /** The 1P side says that it cannot play on (src-js/gui-match-locks.mjs `assertHumanTopOut`). */
  async function humanTopOut(body) {
    if (session === null) return fail(409, { error: "match-not-started" });
    const activeSession = session;
    if (activeSession.humanSide === null) return fail(409, { error: "no-human-player" });
    try {
      const claim = { rows: penaltyRowsOf(body).rows, usedHold: body.usedHold === true };
      if (activeSession.turnMatch.enabled && !matchView(activeSession).outcome.complete) {
        const dueBotIds = botMatchNextStep(activeSession.match).botIds;
        if (!dueBotIds.includes(activeSession.humanSide)) return fail(409, { error: "not-your-turn" });
        // The HOLD of a simultaneous turn is weighed with the opponent's half of it.
        if (claim.usedHold && dueBotIds.length > 1) {
          assertHumanTopOut(activeSession, claim);
          return await stepMatch({}, { heldOut: true });
        }
      }
      return await activeSession.mutations.run(() => {
        if (session !== activeSession || activeSession.invalidated) return fail(409, { error: "match-replaced" });
        const currentView = matchView(activeSession);
        if (currentView.outcome.complete) return fail(409, { error: "match-complete", outcome: currentView.outcome });
        commitHumanTopOut(activeSession, claim);
        const view = matchView(activeSession);
        finalize(activeSession);
        void cc2Runtime?.closeSessions({ sessionKeys: ["left", "right"] });
        return ok(view);
      });
    } catch (error) {
      return fail(422, { error: messageOf(error) });
    }
  }

  async function closeMatch() {
    const activeSession = session;
    sessionGeneration += 1;
    if (activeSession !== null) activeSession.invalidated = true;
    session = null;
    await Promise.all([cc2Runtime?.closeSessions({ sessionKeys: ["left", "right"] }), activeSession?.rgCb?.end()]);
    return ok({ closed: true });
  }

  async function proposeStaticBot(activeSession, preparedMatch, bot, dueCount) {
    const type = activeSession.types[bot.id];
    if (type === "s2-simple") return { botId: bot.id, type };
    if (cc2Runtime === null) throw new Error("CC2 WASM is unavailable");
    const parameters = activeSession.botParameters[bot.id];
    const gui = botMatchToGuiState(preparedMatch, bot.id);
    const state = { ...guiStateToCc2NativeStart(gui, { queueLimit: parameters.queueDepth }), ...upstreamSpawnStart(type, parameters) };
    const canonicalState = guiStateToCanonical(gui);
    const startedAt = now();
    let proposal;
    try {
      if (isF14CoreType(type)) {
        const decision = await decideChampion(bot.id, canonicalState, gui,
          championMatchParameters(activeSession, bot.id, dueCount), type, { rgCb: activeSession.rgCb, graph: activeSession.evaluations.asking(bot.id) });
        return { botId: bot.id, type, moves: [decision.response.selectedMove], publicDecision: decision, searchedState: bot.state,
          evaluation: { turn: bot.stats.turns + 1, frame: preparedMatch.clock.logicalFrame, value: searchScore(decision.rootChildValues) } };
      }
      proposal = await cc2Runtime.propose({ sessionKey: bot.id, engine: type, state,
        ...cc2MatchSearchBudget(activeSession, bot.id, dueCount) });
    } catch (error) {
      const classification = classifyGuiProposalError({
        error,
        locksPlayed: bot.stats.turns,
        latencyMs: now() - startedAt,
        diagnostics: { botId: bot.id, engineType: type },
        engineType: type,
      });
      return unansweredProposal(bot.id, classification);
    }
    return { botId: bot.id, type, moves: proposal.suggestion.moves };
  }

  /** The placement of one proposal on the match as it is now, or the forfeit of a bot that has none there. */
  async function resolveStaticProposal(activeSession, match, proposal, options) {
    try {
      return await resolveStaticPlacement(activeSession, match, proposal, options);
    } catch (error) {
      const bot = match.bots.find((candidate) => candidate.id === proposal.botId);
      const type = activeSession.types[bot.id];
      const classification = classifyGuiProposalError({
        error,
        locksPlayed: bot.stats.turns,
        diagnostics: { botId: bot.id, engineType: type },
        engineType: type,
      });
      if (classification.status !== "terminal") throw error;
      return unansweredProposal(bot.id, classification);
    }
  }

  async function resolveStaticPlacement(activeSession, match, proposal, { forceLocal = false } = {}) {
    const bot = match.bots.find((candidate) => candidate.id === proposal.botId);
    const type = activeSession.types[bot.id];
    if (type === "s2-simple") {
      const analysis = analyzeSimpleS2FinalPlacements(bot.state, {
        topN: 1,
        allowHold: activeSession.botParameters[bot.id].allowHold,
      });
      const best = analysis.moves[0];
      if (!best) throw noPlacementError(bot.id);
      return submissionFor(match, bot, best.placement, best.transition, best.score);
    }
    if (isF14CoreType(type)) {
      // As on the local server: the person may have locked since the search, and a decision that is stale otherwise is refused.
      const resolved = decisionAtLock(proposal.publicDecision.resolved, proposal.searchedState, bot.state);
      return submissionFor(match, bot, resolved.placement, resolved.transition, resolved.score, resolved.positionFingerprint);
    }
    const engine = publicEngine(type);
    if (!isPublicInputQualifiedType(type)) throw new Error("public-input-qualified resolver required");
    const request = createS2AmountOnlyDecisionRequest({
      sessionKey: bot.id, state: bot.state, moves: proposal.moves, type, engine,
    });
    const resolved = !forceLocal && typeof cc2Runtime?.resolve === "function"
      ? await cc2Runtime.resolve(request)
      : resolveQualifiedStaticCc2Submission(request);
    const currentRequest = createS2AmountOnlyDecisionRequest({
      sessionKey: bot.id, state: bot.state, moves: proposal.moves, type, engine,
    });
    const expected = resolveQualifiedStaticCc2Submission(currentRequest);
    if (resolved?.decisionFingerprint !== expected.decisionFingerprint ||
        JSON.stringify(resolved?.placement) !== JSON.stringify(expected.placement)) {
      throw new Error(`${bot.id} CC2 resolver returned a stale transition`);
    }
    const transition = applyTransition(
      structuredClone(bot.state),
      { kind: "placement", placement: resolved.placement },
      bot.state.rulesetId,
    );
    if (transition.legality?.legal !== true || transition.nextState === null) {
      throw new Error(`${bot.id} CC2 resolver returned an illegal placement`);
    }
    return submissionFor(
      match,
      bot,
      resolved.placement,
      transition,
      resolved.score,
      fullStateKey(bot.state),
    );
  }

  async function decideChampion(sessionKey, state, gui, parameters, type, { rootChildValues = false, closeBetween = false, rgCb = null, graph = null } = {}) {
    if (typeof cc2Runtime?.decideF14 !== "function") throw new Error("CC2 F14 WASM decision is unavailable");
    const request = createChampionRequest(state, parameters, {
      requestId: `f14-wasm-${++publicRequestSequence}`,
      generation: 1,
      type,
    });
    let asked = 0;
    const decide = async (sent) => {
      // A retried analysis decision starts from a new core session too.
      if (closeBetween && asked++ > 0) await cc2Runtime.closeSessions?.({ sessionKeys: [sessionKey] });
      return cc2Runtime.decideF14({ sessionKey, type, engine: publicEngine(type), request: sent, profile: request.execution });
    };
    if (rgCb?.has(sessionKey) === true) {
      return { request, ...await rgCb.decide(sessionKey, { state, gui, request, parameters, type, ask: decide, graph }) };
    }
    const decided = rootChildValues
      ? await decideWithRootChildValues(decide, request)
      : graph !== null ? await askWithRootValues(decide, request, graph) : { response: await decide(request), rootChildValues: null };
    const resolved = resolveChampionDecision({ state, gui, request, response: decided.response, parameters, type });
    return { request, response: decided.response, resolved, rootChildValues: decided.rootChildValues };
  }

  function cc2MatchSearchBudget(activeSession, botId, dueCount) {
    const parameters = activeSession.botParameters[botId];
    const budget = cc2SearchBudget(parameters);
    // PPS-on caps THINK TIME to the bot's own lock cadence, also against a human (as TTRM INPUT does). A turn match has no PPS.
    if (parameters.ppsEnabled === false || !parameters.thinkTimeEnabled || activeSession.match.pace === null) return budget;
    return {
      ...budget,
      thinkMs: realtimeCc2ThinkMs({
        thinkMs: parameters.thinkMs,
        stepFrames: 60 / activeSession.match.pace.ppsByBotId[botId],
        serialProposalCount: activeSession.config.fairComparison ? dueCount : 1,
      }),
    };
  }

  /* F14-core bots take the same per-lock think-time cap as the other CC2 bots:
     their configured THINK TIME (up to seconds) would otherwise be waited out
     for every lock of a fast PPS, stalling the round at COMPUTE LIMITED. */
  function championMatchParameters(activeSession, botId, dueCount) {
    const parameters = activeSession.rgCb?.parameters(botId) ?? activeSession.botParameters[botId];
    const { thinkMs } = cc2MatchSearchBudget(activeSession, botId, dueCount);
    return thinkMs === null || thinkMs === parameters.thinkMs ? parameters : { ...parameters, thinkMs };
  }

  /** Ends the match as the loss of a bot that has no move. */
  function forfeit(activeSession, forfeited) {
    activeSession.forcedOutcome = {
      ...suggestionFailureOutcome(activeSession.match.bots, forfeited.botId, forfeited.reason),
      proposalResult: structuredClone(forfeited.proposalResult),
    };
    const view = matchView(activeSession);
    finalize(activeSession);
    void cc2Runtime?.closeSessions({ sessionKeys: ["left", "right"] });
    return ok(view);
  }

  function round() {
    if (session === null) return fail(409, { error: "match-not-started" });
    const activeSession = session;
    finalize(activeSession);
    return ok(activeSession.finishedRound ?? finishMatchRecording(activeSession.recording, {
      outcome: matchView(activeSession).outcome,
      match: activeSession.match,
    }));
  }

  function importReplay(text) {
    if (text.length > MAX_TTRM_TEXT_LENGTH) return fail(413, { stage: "size", message: "file is too large" });
    try { return ok({ ir: buildReplayIR(parseTtrm(text), nowMs()) }); }
    catch (error) { return fail(error instanceof TtrmError ? 422 : 500, { stage: error.stage ?? "simulate", message: messageOf(error) }); }
  }

  function submissionFor(match, bot, move, transition, score, positionFingerprint = fullStateKey(bot.state)) {
    const gui = botMatchToGuiState(match, bot.id);
    return { botId: bot.id, positionFingerprint, result: { transition }, move,
      score, lastPlaced: lockedPieceCells(gui.board, transition, move.piece) };
  }

  function refillQueues(activeSession) {
    for (const bot of activeSession.match.bots) {
      const current = botMatchToGuiState(activeSession.match, bot.id).queue;
      const extended = extendStartQueue(current, activeSession.queues[bot.id], 28);
      activeSession.queues[bot.id].bagSeed = extended.bagSeed;
      if (extended.queue.length !== current.length) {
        activeSession.match = extendBotMatchQueue(activeSession.match, bot.id, extended.queue);
      }
    }
  }

  function matchView(activeSession, preLockMatch = null) {
    const submitted = new Map(activeSession.lastSubmissions.map((entry) => [entry.botId, entry]));
    const bots = activeSession.match.bots.map((bot) => {
      const gui = botMatchToGuiState(activeSession.match, bot.id);
      const last = submitted.get(bot.id);
      const preLockBot = preLockMatch?.bots.find((candidate) => candidate.id === bot.id) ?? null;
      const preLockGui = preLockBot === null ? null : botMatchToGuiState(preLockMatch, bot.id);
      return { id: bot.id, type: activeSession.types[bot.id], board: gui.board, lastPlaced: last?.lastPlaced ?? [],
        preLockPreview: preLockGui === null || last === undefined || activeSession.types[bot.id] === "human"
          ? null
          : preLockPreview(preLockGui, last),
        current: gui.queue[0] ?? null, next: gui.queue.slice(1, 7), hold: gui.hold, holdAvailable: bot.state.pieces.holdAvailable,
        garbage: { pending: gui.s2.garbage.packets.reduce((total, packet) => total + packet.amount, 0), packets: gui.s2.garbage.packets },
        combo: gui.combo, b2b: gui.s2.b2b, piecesPlaced: gui.s2.time.piecesPlaced - activeSession.placedBefore[bot.id],
        lines: last?.result?.transition?.lockResult?.lines ?? 0, lastClear: last?.result?.transition?.lockResult ?? null,
        outgoing: last?.result?.transition?.cancelResult?.outgoingAfterCancel ?? 0, score: last?.score ?? null, move: last?.move ?? null,
        stats: bot.stats, metrics: calculatePlayerMetrics({ pieces: bot.stats.turns, attack: bot.stats.attack, garbageCleared: bot.stats.garbageCleared, elapsedFrames: activeSession.match.clock.logicalFrame }),
        lastWasClear: bot.state.movement.lastWasClear, toppedOut: activeSession.toppedOut.includes(bot.id),
        evaluation: activeSession.evaluations.view(bot.id, { asked: activeSession.rgCb?.asks(bot.id) === true }),
        ...(activeSession.rgCb?.has(bot.id) ? { rg: activeSession.rgCb.counts(bot.id) } : {}) };
    });
    const outcome = activeSession.forcedOutcome ??
      matchOutcome(bots, activeSession.match.turnNumber, activeSession.config.maxTurns);
    const nextStep = outcome.complete ? null : botMatchNextStep(activeSession.match);
    return { status: outcome.complete ? "complete" : "active", turnNumber: activeSession.match.turnNumber, humanSide: activeSession.humanSide,
      mode: activeSession.match.mode, clock: activeSession.match.clock, config: activeSession.config, botParameters: activeSession.botParameters, outcome,
      handicap: structuredClone(activeSession.handicap), startPosition: structuredClone(activeSession.startPosition), turnMatch: structuredClone(activeSession.turnMatch),
      pacing: { authority: activeSession.humanSide === null ? "synthetic" : activeSession.turnMatch.enabled ? "turn" : "realtime-1p",
        declaredPpsByBotId: activeSession.match.pace === null ? null : structuredClone(activeSession.match.pace.ppsByBotId) },
      deliveries: activeSession.match.lastStep?.deliveries ?? [], metricElapsedMs: activeSession.match.clock.logicalFrame * 1000 / 60,
      // Which side owes the next placement. A turn match is driven from it: the
      // browser steps the opponent only while the person is not the due side.
      dueBotIds: nextStep === null ? [] : [...nextStep.botIds],
      nextStepFrames: nextStep?.frames ?? null, bots, replayMeta: activeSession.recording?.meta ?? null };
  }

  function finalize(activeSession) {
    if (activeSession.finishedRound !== null) return;
    const outcome = matchView(activeSession).outcome;
    if (outcome.complete) {
      void activeSession.rgCb?.end();
      activeSession.finishedRound = finishMatchRecording(activeSession.recording, {
        outcome,
        match: activeSession.match,
      });
    }
  }
}

function preLockPreview(gui, submission) {
  const placement = submission.result?.comparison?.witness?.placement ?? submission.move;
  if (!isCanonicalPlacement(placement)) return null;
  return { board: gui.board, placement: structuredClone(placement) };
}

function isCanonicalPlacement(placement) {
  return placement !== null && typeof placement === "object" &&
    ["I", "O", "T", "L", "J", "S", "Z"].includes(placement.piece) &&
    ["spawn", "right", "reverse", "left"].includes(placement.rotation) &&
    Number.isSafeInteger(placement.x) && Number.isSafeInteger(placement.y);
}

/**
 * Verifies one CC2 analysis suggestion through the qualified amount-only
 * resolver. Both hosts answer `/api/apply-s2` with this one function.
 */
export function applyQualifiedCc2Suggestion({ type, engine, state, moves }) {
  if (!isPublicInputQualifiedType(type)) throw new Error("public-input-qualified resolver required");
  const resolved = resolveQualifiedStaticCc2Submission(createS2AmountOnlyDecisionRequest({
    sessionKey: "analysis", state, moves, type, engine,
  }));
  return verifiedAnalysisPlacement({ engineId: type, state, placement: resolved.placement });
}

/**
 * What the analysis deck needs of one decided placement: the Simulator's
 * transition, the move in the GUI's shape, and the referee's evaluation of it.
 * A host-only analysis extension answers `/api/suggest` with this as well.
 */
export function verifiedAnalysisPlacement({ engineId, state, placement }) {
  const transition = applyTransition(state, { kind: "placement", placement }, state.rulesetId);
  if (transition.legality?.legal !== true) {
    return fail(422, { status: "unsupported", reasons: [transition.legality?.reason ?? "illegal"], transition: null });
  }
  // Referee-only evaluation after selection: never feed the canonical
  // transition or its score back into the amount-only resolver.
  const features = extractEvaluationFeatures(transition);
  return ok({ status: "degraded", transition,
    move: canonicalPlacementToGuiMove(placement, transition.lockResult.spin),
    comparison: {
      status: "degraded", reasons: ["movement-model-unavailable"],
      engineId, positionFingerprint: fullStateKey(state), rulesetId: state.rulesetId,
      evaluator: evaluatorModelIdentity(), scoreSemantics: EVALUATION_SCORE_SEMANTICS,
      features, score: scoreEvaluationFeatures(features),
      witness: { placement },
    } });
}

function ok(body) { return { status: 200, body }; }
function fail(status, body) { return { status, body }; }
function messageOf(error) { return error instanceof Error ? error.message : String(error); }
function validWallFrame(value, fallback) { return Number.isSafeInteger(value) && value >= 0 ? value : fallback; }
function defaultWait(ms) { return new Promise((resolve) => setTimeout(resolve, ms)); }
function unavailable(id, label) { return { id, label, available: false, reason: "requires the local server", parameters: [] }; }
function staticCc2Capability(id) {
  const capability = botParameterCapability(id);
  if (isF14CoreType(id)) {
    capability.fixedDecision = true;
    capability.execution = createChampionProfile(defaultBotParameters(id), id);
  }
  return capability;
}
function cc2SearchBudget(parameters) { return {
  selectionLimit: parameters.selectionEnabled ? parameters.selectionLimit : null,
  thinkMs: parameters.thinkTimeEnabled ? parameters.thinkMs : null,
}; }
function staticPacedRate(botType, parameters, fairComparison, realtime) {
  if (fairComparison) return 1;
  return botType.startsWith("cc2-") ? ppsForCc2Parameters(parameters, { realtime }) : parameters.pps;
}
function staticWasmVersion(parameters) {
  if (parameters.selectionEnabled && !parameters.thinkTimeEnabled) return `deterministic-wasm-${parameters.selectionLimit}`;
  return "time-budgeted-wasm";
}
function staticBotType(value) {
  if (value.startsWith("cc2-") && !(value in CC2_LABELS)) throw new Error(`unsupported CC2 engine ${value}`);
  if (value !== "s2-simple" && value !== "human" && !(value in CC2_LABELS)) throw new Error(`unsupported static bot ${value}`);
  return value;
}
function requireCc2Type(value) { if (!(value in CC2_LABELS)) throw new Error(`unsupported CC2 engine ${value}`); return value; }
function publicEngine(id) { return { botType: id, engineId: id, label: CC2_LABELS[id], repository: id === "cc2-raw" ? "https://github.com/MinusKelvin/cold-clear-2" : id === "cc2-chouhy" ? "https://github.com/chouhy/cold-clear-2" : "https://github.com/61bi-234469/s2-bot-lab", commit: id === "cc2-raw" ? "ed8b19327b6bd1410ddd873d8611485bd45d8fae" : id === "cc2-chouhy" ? "b20a92b0ed3230dd910d0674f7a09c552a34dd46" : isF14CoreType(id) ? f14CoreBaseProfile(id).profileId.replace(/\/1$/u, "") : "ed8b193+local-s2-reranker", comparisonSource: isF14CoreType(id) ? `${id}-${f14CoreBaseProfile(id).profileId === PROFILE_B_PROFILE_ID ? "profile-b" : "gated"}-final-placement` : `${id}-final-placement` }; }
