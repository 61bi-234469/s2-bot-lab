// RG-CB on the final-placement route: the matches outside TTRM INPUT of the static handlers (src-js/gui-request-handlers.mjs) and of the
// local server (scripts/cc2-gui-server.mjs). No Node imports.
//
// A side plays it with its own setting RG-CB (EXPERIMENTAL) (`rgCbEnabled`) ON, or because PPS BAND AUTO chose it: by default for the
// current champion since Sold Slear 1.7.1, with the PER-MOVE BUDGET keys since 1.7.2 (src-js/gui-input-match.mjs `ppsBandAutoParameters`). It is the form that was measured:
// the core is asked for its root child values, its answer is verified as
// always, and rule RG-CB may play another of the core's root moves. RG-CB sees the champion request alone (src-js/rg-input.mjs
// `rgStateFromRequest`: garbage as row counts).
// Measured in self-play with fixed selections, with and without the budget keys, where time costs nothing. So it
// works only where the time of a move does not count: between two bots, and in a turn match. A 1P match in real time ignores it.
import { applyChampionPlacement, isF14CoreType, resolveChampionDecision } from "./champion-parameters.mjs";
import { ppsBandAutoParameters, tallyPerMoveBudget } from "./gui-input-match.mjs";
import { askWithRootValues } from "./match-evaluation.mjs";
import { rgStateFromRequest } from "./rg-input.mjs";
import { createRgRule } from "./rg-spike-rerank.mjs";

const LABEL = "RG-CB (EXPERIMENTAL)";
const messageOf = (error) => (error instanceof Error ? error.message : String(error));

/** The sides of a match outside TTRM INPUT that play RG-CB: id -> "own" (the side's own setting) or "auto" (PPS BAND AUTO chose it).
 * `parameters` are the ones the match uses (FAIR COMPARISON has turned both off). */
export function matchRgCbSides({ types, parameters, humanSide, turnMatch }) {
  if (humanSide !== null && turnMatch?.enabled !== true) return {};
  return Object.fromEntries(["left", "right"].filter((id) => isF14CoreType(types[id])).flatMap((id) => {
    if (parameters[id]?.rgCbEnabled === true) return [[id, "own"]];
    return ppsBandAutoParameters(types[id], parameters[id], { untimed: true }).band === "rg-cb-untimed" ? [[id, "auto"]] : [];
  }));
}

/**
 * RG-CB of one match, or null when no side plays it. `types` and `parameters` are those of `matchRgCbSides`. `round(id)` gives a side's spike client with close() (src-js/rg-pool-keeper.mjs);
 * null on a host without one. `start()` opens every side's client. `release()` gives the clients back, and the next decision opens them
 * again (the local server's idle time, a failed step). `end()` does so for good.
 *
 * What does not work: on a side with its own setting ON the match is refused, or its decision fails. A side that PPS BAND AUTO chose plays
 * on without the form instead, from that move to the end of the match, as with PPS BAND AUTO OFF: the move keeps what the core answered, and
 * the next searches have the side's own parameters again. Its counts then say so (`auto`: "unavailable" from the start, "fallback" with
 * `fallback: { atTurn, reason }` later). A failure of the core is never taken for one of RG-CB.
 */
export function createMatchRgCb({ sides, types, parameters, round, placedBefore = {}, now = () => performance.now() }) {
  const ids = Object.keys(sides);
  if (ids.length === 0) return null;
  const played = Object.fromEntries(ids.map((id) => [id, sides[id] === "auto" ? ppsBandAutoParameters(types[id], parameters[id], { untimed: true }).parameters : parameters[id]]));
  const counts = Object.fromEntries(ids.map((id) => [id, { mode: "rg-cb", ...(sides[id] === "auto" ? { auto: "rg-cb-untimed" } : {}),
    decisions: 0, applicable: 0, changed: 0, cbInvoked: 0, cbChanged: 0, ms: 0,
    ...(played[id].perMoveBudgetEnabled === true ? { perMoveBudget: { half: 0, same: 0, double: 0 } } : {}) }]));
  const open = new Map(), without = new Set();
  let ended = false;
  const client = (id) => {
    if (ended) throw new Error(`${LABEL}: the match has ended`);
    if (typeof round !== "function") throw new Error(`${LABEL} is unavailable on this host`);
    if (!open.has(id)) {
      const opening = Promise.resolve().then(() => round(id)).then((spike) => ({ spike, rule: createRgRule(spike, { balanced: true }) }),
        (error) => { if (open.get(id) === opening) open.delete(id); throw new Error(`${LABEL} could not start: ${messageOf(error)}`); });
      open.set(id, opening);
    }
    return open.get(id);
  };
  const close = async (opened) => { await Promise.allSettled(opened.map(async (opening) => (await opening).spike.close())); };
  function release() {
    const opened = [...open.values()];
    open.clear();
    return close(opened);
  }
  /** Whether side `id` plays on without RG-CB after `error`; false when its own setting asked for it, or the match is over. */
  function playsOn(id, error, atTurn) {
    if (sides[id] !== "auto" || ended) return false;
    without.add(id);
    Object.assign(counts[id], atTurn === null ? { auto: "unavailable" } : { auto: "fallback", fallback: { atTurn, reason: messageOf(error) } });
    const opening = open.get(id);
    open.delete(id);
    if (opening !== undefined) void close([opening]);
    return true;
  }
  return Object.freeze({
    /** Whether side `id` has RG-CB in this match, also after it was given up. */
    has: (id) => Object.hasOwn(counts, id),
    /** Whether side `id` still asks its core for the root child values. */
    asks: (id) => Object.hasOwn(counts, id) && !without.has(id),
    counts: (id) => (Object.hasOwn(counts, id) ? structuredClone(counts[id]) : null),
    /** The parameters side `id` searches its next move with; null on a side without RG-CB. */
    parameters: (id) => (!Object.hasOwn(counts, id) ? null : without.has(id) ? parameters[id] : played[id]),
    async start() {
      const opened = await Promise.allSettled(ids.map(async (id) => client(id)));
      let refused = null;
      opened.forEach(({ status, reason }, k) => { if (status === "rejected" && !playsOn(ids[k], reason, null)) refused ??= reason; });
      if (refused !== null) { await release(); throw refused; }
    },
    release,
    end() { ended = true; return release(); },
    /** The decision of side `id`: `ask(request)` asks the core. `response` is the core's own answer, `resolved` the move played, and
     * `rootChildValues` what the core reported of its root moves: null once RG-CB is given up, unless `graph` (match-evaluation.mjs
     * `asking`) has them asked for. */
    async decide(id, { state, gui, request, parameters, type, ask: askCore, graph = null }) {
      const ask = async (sent) => {
        const response = await askCore(sent);
        tallyPerMoveBudget(counts[id].perMoveBudget, sent, response);
        return response;
      };
      const verified = (response) => ({ response, resolved: resolveChampionDecision({ state, gui, request, response, parameters, type }) });
      const withoutRgCb = async () => {
        const { response, rootChildValues } = graph === null ? { response: await ask(request), rootChildValues: null } : await askWithRootValues(ask, request, graph);
        return { ...verified(response), rootChildValues };
      };
      if (without.has(id)) return withoutRgCb();
      // Of this match: a state that goes on from a start position has counted the pieces before it.
      const atTurn = state.time.piecesPlaced - (placedBefore[id] ?? 0);
      let opening;
      try { opening = client(id); } catch (error) {
        if (!playsOn(id, error, atTurn)) throw error;
        return withoutRgCb();
      }
      // Handled here as well, so a pool that cannot start is no unhandled rejection while the core is still thinking.
      opening.catch(() => {});
      const asked = await ask({ ...request, diagnostics: { rootChildValues: true } });
      const { rootChildValues = null, ...diagnostics } = asked?.diagnostics ?? {};
      const own = { ...verified(asked?.diagnostics === undefined ? asked : { ...asked, diagnostics }), rootChildValues };
      const count = counts[id];
      let result, ms;
      try {
        if (rootChildValues === null) throw new Error(`${LABEL} needs a core that reports its root child values`);
        const { rule } = await opening, startedAt = now();
        try { result = await rule.ruleRG(rgStateFromRequest(request), request, asked); }
        catch (error) { throw new Error(`${LABEL} failed: ${messageOf(error)}`); }
        if (result.choice !== null && !result.resolvedChoice) throw new Error(`${LABEL} failed: its move ${result.choice} has no placement`);
        ms = Math.max(0, now() - startedAt);
      } catch (error) {
        if (!playsOn(id, error, atTurn)) throw error;
        return own;
      }
      count.decisions += 1;
      count.ms += ms;
      if (result.applicable) count.applicable += 1;
      if (result.cbInvoked) count.cbInvoked += 1;
      if (result.choice === null) return own;
      count.changed += 1;
      if (result.cbTriggered) count.cbChanged += 1;
      return { ...own, resolved: applyChampionPlacement({ state, request, response: own.response, placement: result.resolvedChoice.placement, witness: "rg-cb-placement" }) };
    },
  });
}
