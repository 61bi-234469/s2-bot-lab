// RG-CB (EXPERIMENTAL) (`rgCbEnabled`, src-js/bot-parameters.mjs) on the final-placement route: the matches outside TTRM INPUT of
// the static handlers (src-js/gui-request-handlers.mjs) and of the local server (scripts/cc2-gui-server.mjs). No Node imports.
//
// A side with it ON plays the form that was measured: the core is asked
// for its root child values, its answer is verified as always, and rule RG-CB may play another of the core's root moves. RG-CB sees
// the champion request alone (src-js/rg-input.mjs `rgStateFromRequest`: garbage as row counts).
// Measured in self-play with fixed selections, where time costs nothing. So it
// works only where the time of a move does not count: between two bots, and in a turn match. A 1P match in real time ignores it.
import { applyChampionPlacement, isF14CoreType, resolveChampionDecision } from "./champion-parameters.mjs";
import { rgStateFromRequest } from "./rg-input.mjs";
import { createRgRule } from "./rg-spike-rerank.mjs";

const LABEL = "RG-CB (EXPERIMENTAL)";
const messageOf = (error) => (error instanceof Error ? error.message : String(error));

/** The sides of a match outside TTRM INPUT that play RG-CB. `parameters` are the ones the match uses (FAIR COMPARISON has turned it off). */
export function matchRgCbSides({ types, parameters, humanSide, turnMatch }) {
  if (humanSide !== null && turnMatch?.enabled !== true) return [];
  return ["left", "right"].filter((id) => isF14CoreType(types[id]) && parameters[id]?.rgCbEnabled === true);
}

/**
 * RG-CB of one match, or null when no side plays it. `round(id)` gives a side's spike client with close() (src-js/rg-pool-keeper.mjs);
 * null on a host without one. `start()` opens every side's client and refuses the match when one cannot start. `release()` gives the
 * clients back, and the next decision opens them again (the local server's idle time, a failed step). `end()` does so for good.
 */
export function createMatchRgCb({ sides, round, now = () => performance.now() }) {
  if (sides.length === 0) return null;
  const counts = Object.fromEntries(sides.map((id) => [id, { mode: "rg-cb", decisions: 0, applicable: 0, changed: 0, cbInvoked: 0, cbChanged: 0, ms: 0 }]));
  const open = new Map();
  let ended = false;
  const client = (id) => {
    if (ended) throw new Error(`${LABEL}: the match has ended`);
    if (typeof round !== "function") throw new Error(`${LABEL} is unavailable on this host`);
    if (!open.has(id)) {
      const opening = Promise.resolve(round(id)).then((spike) => ({ spike, rule: createRgRule(spike, { balanced: true }) }),
        (error) => { if (open.get(id) === opening) open.delete(id); throw new Error(`${LABEL} could not start: ${messageOf(error)}`); });
      open.set(id, opening);
    }
    return open.get(id);
  };
  async function release() {
    const opened = [...open.values()];
    open.clear();
    await Promise.allSettled(opened.map(async (opening) => (await opening).spike.close()));
  }
  return Object.freeze({
    has: (id) => Object.hasOwn(counts, id),
    counts: (id) => (Object.hasOwn(counts, id) ? { ...counts[id] } : null),
    async start() {
      const opened = await Promise.allSettled(sides.map(async (id) => client(id)));
      const failed = opened.find(({ status }) => status === "rejected");
      if (failed !== undefined) { await release(); throw failed.reason; }
    },
    release,
    end() { ended = true; return release(); },
    /** The decision of side `id`: `ask(request)` asks the core. `response` is the core's own answer, `resolved` the move played. */
    async decide(id, { state, gui, request, parameters, type, ask }) {
      const opening = client(id);
      // Handled here as well, so a pool that cannot start is no unhandled rejection while the core is still thinking.
      opening.catch(() => {});
      const asked = await ask({ ...request, diagnostics: { rootChildValues: true } });
      const { rootChildValues = null, ...diagnostics } = asked?.diagnostics ?? {};
      const response = asked?.diagnostics === undefined ? asked : { ...asked, diagnostics };
      const resolved = resolveChampionDecision({ state, gui, request, response, parameters, type });
      if (rootChildValues === null) throw new Error(`${LABEL} needs a core that reports its root child values`);
      const { rule } = await opening, startedAt = now(), count = counts[id];
      let result;
      try { result = await rule.ruleRG(rgStateFromRequest(request), request, asked); }
      catch (error) { throw new Error(`${LABEL} failed: ${messageOf(error)}`); }
      count.decisions += 1;
      count.ms += Math.max(0, now() - startedAt);
      if (result.applicable) count.applicable += 1;
      if (result.cbInvoked) count.cbInvoked += 1;
      if (result.choice === null) return { response, resolved };
      if (!result.resolvedChoice) throw new Error(`${LABEL} failed: its move ${result.choice} has no placement`);
      count.changed += 1;
      if (result.cbTriggered) count.cbChanged += 1;
      return { response, resolved: applyChampionPlacement({ state, request, response, placement: result.resolvedChoice.placement, witness: "rg-cb-placement" }) };
    },
  });
}
