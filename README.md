# s2-bot-lab

ブラウザ内で動く S2 Simulator と bot GUI の公開スナップショットです。

## Hosted versions

- Stable (`main`): <https://s2-bot-lab.61bi.workers.dev/>
- Development (`develop`): <https://s2-bot-lab.61bi.workers.dev/preview/>

Each deployment assembles both branches: the stable build occupies the site root and the
development build is published under `preview/`. The development URL is marked `noindex, nofollow`.
The site is served by a Cloudflare Worker whose response headers make the pages cross-origin
isolated, so MULTITHREAD works without a reload. The former address
<https://61bi-234469.github.io/s2-bot-lab/> redirects there, after trying to remove the service worker
that earlier versions registered there for MULTITHREAD. GUI settings are
saved per site (the stable and development URLs of one site share them), so set MULTITHREAD, the
bots and the controls again on workers.dev.

## What is included

- observed Season 2 ruleset simulator and canonical transition API
- browser-local bot-vs-bot and human-vs-bot play, including TTRM INPUT execution and `.ttrm` export
- `.ttrm` replay import and playback; uploaded files are processed locally
- deterministic browser-WASM Cold Clear 2: raw upstream, the chouhy fork, the S2 `F14` development
  snapshot, and the current S2 development champion (not release-qualified)

The bot selectors (single analysis and bot-vs-bot) offer the same seventeen bots as TTRM INPUT, plus You (1P)
on the left; the local Node server offers the same list. The two upstream ports come first, then the
project's bots from oldest to newest, keeping past champions. Names describe each design; only the
parenthesis marks the current champion. Each bot's SETTINGS panel opens with its origin, what was
tuned and why, and how it plays.

- Raw CC2 — MinusKelvin upstream (deterministic port)
- CC2 — chouhy fork b20a92b (deterministic port)
- CC2 S2 — F14 post-tank rescue: CC2 S2 candidates re-ranked by the F14 amount-only post-tank
  solvency rescue
- CC2 S2 — F14 rescue + 180° rotation (former champion): the same rescue with 180° rotation and
  spawn-buffer entry, reproduced on the current S2 engine (not a restoration of the earlier binary)
- CC2 S2 — F14 core re-rank (former champion): the same F14 re-rank and rescue moved into the
  search's Rust core (profile-B)
- CC2 S2 — gated leaf-conversion κ0.25 (former champion): the F14 core keeps the CC2 search's rank
  order and only a root-rescue veto selects past rank 0; leaf conversion kappa=0.25 applies only up
  to height 8, default weights
- CC2 S2 — SPSA-tuned v1 (former champion): the same design with SPSA-tuned kappa=0.1164 and
  eight evaluation weights
- CC2 S2 — SPSA-tuned v2 (former champion): a second SPSA round on the v1 weights plus eight more
  (sixteen evaluation weights)
- CC2 S2 — REN attack gain gated leaf-conversion (former champion): the SPSA v2 weights, with the
  leaf conversion's REN (combo) bonuses counted from the pre-cancel attack so they can fire inside
  the search
- Sold Slear 1.0 — Legacy backup consistency (former champion): the REN attack gain design, with every
  search backup re-deriving the parent's value from its current best children so a demoted former
  best no longer leaves a stale value
- Sold Slear 1.1 — 2,048 selections with tree reuse (former champion): Sold Slear 1.0 searched at 2,048
  selections, continuing the previous move's search tree below the move actually played (tree
  reuse, at least 256 new selections per move)
- Sold Slear 1.2 — SPSA v7 APP-tuned weights (former champion): the tree-reuse design with ten
  evaluation weights (line clear types, the Quad well depth, B2B, combo attack, mini spin
  singles and wasted T) retuned by SPSA for attack per piece
- Sold Slear 1.3 — SPSA v10 guarded shape and height weights (former champion): the SPSA v7 design
  plus a top-out fallback (when the best move tops out and no move is safe, the first move that
  does not top out is played), with ten shape and height weights (holes, covered cells, row
  transitions, height, spin clears, freedom) retuned by SPSA for attack per piece and wins
- Sold Slear 1.4 — SPSA v11 guarded clear and B2B weights (former champion): the SPSA v10 design
  with the ten SPSA v7 weights retuned again for attack per piece and wins
- Sold Slear 1.5 — clear-aware next-piece speculation (former champion): Sold Slear 1.4's
  evaluation and search; in TTRM INPUT it also starts the next piece's search early when garbage
  is due at this lock and the chosen move clears lines
- Sold Slear 1.6 — PPS-band RG-CB re-rank (former champion): Sold Slear 1.5's evaluation and
  search with PPS BAND AUTO on by default; in TTRM INPUT at PPS LIMIT 10 or below it re-ranks the
  search's near-equal candidates with RG-CB (EXPERIMENTAL), and at 1 or below it also uses FRESH
  INCOMING. Above PPS LIMIT 10, with PPS off, in turn matches and in analysis it plays as Sold
  Slear 1.5
- Sold Slear 1.7.2 — real spawn entry, RG-CB + per-move budget in untimed matches (current champion):
  Sold Slear 1.7 with RG-CB (1.7.1) and the PER-MOVE BUDGET search (1.7.2) where the time of a move
  does not count, in fixed-search matches between two bots and in turn matches (chosen by PPS BAND
  AUTO, on by default). In self-play with fixed selections the form of 1.7.1 won 374 games and lost
  296 against that of 1.7, at about 1.6 times the time per move, and the form of 1.7.2 won 742 and lost
  640 against that of 1.7.1, at about the same mean time per move and about 1.5 times for the slow
  moves; in neither were games of 180 locks or more separated, and turn matches were not compared.
  Sold Slear 1.7 is Sold Slear 1.6's evaluation and settings with REAL SPAWN on by default: the search brings each piece in at the
  game's real spawn position instead of row 20, and counts a loss when the next piece cannot spawn,
  as the matches do, instead of when a cell is above row 20, so it still finds moves on boards above
  row 20. With REAL SPAWN off it plays as Sold Slear 1.6. In virtual-time TTRM INPUT self-play it did
  better than Sold Slear 1.6 at 1 PPS (at 3 PPS a reference measurement pointed the same way); max
  speed, 10 PPS and matches outside TTRM INPUT were not compared; development-only, not
  release-qualified

The champion's defaults (2,048 selections with tree reuse, THINK TIME off, queue 14, REAL SPAWN and
PPS BAND AUTO on) are the champion itself; SELECTION, THINK TIME, QUEUE DEPTH and PPS can be changed like the other bots.
THINK TIME runs without tree reuse.
REAL SPAWN (on by default on the current champion, in analysis and in every match) moves each
piece from the position where the game spawns it instead of row 20, and counts a loss when the next
piece cannot spawn instead of when a cell is above row 20, so the search can still find moves on boards
above row 20. It does not yet search the spawn that rises past a blocked position right after a line
clear (clutch). FAIR COMPARISON keeps it on. With it off the champion plays as Sold Slear 1.6. In
virtual-time TTRM INPUT self-play it did better than off at 1 PPS, and a reference measurement at 3 PPS
pointed the same way; no strength comparison was run at max speed, at 10 PPS or in matches outside
TTRM INPUT.
Raw CC2 and the chouhy fork have a REAL SPAWN of their own, off by default, for matches and TTRM INPUT:
with it on their search moves each piece from the position where the game spawns it instead of around
row 20; evaluation and search stay as they are. Off is the original bot. FAIR COMPARISON and analysis
keep it off, and no strength comparison was run.
MULTITHREAD (off by default, on the champion and the 2,048-selection former champions) expands the
search in batches of eight leaves on four threads. Batching changes how the search draws, so with
MULTITHREAD on the bot can choose a different move than with it off at the same SELECTION.
RG (EXPERIMENTAL) (off by default, on Sold Slear 1.6 and 1.7 only, TTRM INPUT matches only) re-ranks
each move among the bot's near-equal candidates by a spike-stress search: after a large incoming
spike, the search scores each candidate by the final board height plus the garbage still pending (or a
failure value), and the bot switches to a candidate whose score is clearly lower, never to one with less
estimated attack. It is experimental: no strength claim is made for it. It waits for that search
on every move, so at a fast PPS the expected effect may not appear; there is no PPS limit. Each side
with it on starts three spike-search workers for the round and closes them when the round ends.
FRESH INCOMING (off by default, on Sold Slear 1.6 and 1.7 only, TTRM INPUT matches only) drops a
planned move and decides the piece again when the announced incoming garbage changes before the piece
starts moving, while at least eight frames remain, at most eight times per piece. In development self-play
it did better than off at 1 PPS and showed no clear difference at 3 PPS; no strength comparison was run
above 3 PPS.
LOW PPS BOOST (off by default, on Sold Slear 1.6 and 1.7 only, TTRM INPUT matches only) raises a smaller
SELECTION LIMIT to 4,096 when PPS LIMIT is 3 or below (THINK TIME, when on, can still stop the search
first); the PPS LIMIT setting stays the same, but a placement can be late when the search does not
finish in time. It does nothing above PPS LIMIT 3, with PPS or SELECTION off, or with MULTITHREAD,
FRESH INCOMING, RG (EXPERIMENTAL), RG-CB (EXPERIMENTAL) or PER-MOVE BUDGET on. It was measured in virtual-time self-play at 1 and 3 PPS.
PPS BAND AUTO (on by default, on Sold Slear 1.6 and the current champion only) picks a form. In TTRM
INPUT it goes by PPS LIMIT at the start of the round: at 1 or below the side plays as with RG-CB (EXPERIMENTAL)
and FRESH INCOMING on, above 1 up to 10 as with RG-CB on. It does nothing above PPS LIMIT 10, with
PPS off, in turn matches, under FAIR COMPARISON, or when FRESH INCOMING, LOW PPS BOOST, RG, RG-CB,
MULTITHREAD or PER-MOVE BUDGET is already on. If the RG-CB search cannot start, the round plays
without the band; if it fails during the round, that side plays on without the band from that move.
With it off and no other opt-in on, Sold Slear 1.6 plays as Sold Slear 1.5. On the current champion it
also chooses RG-CB, together with the PER-MOVE BUDGET search where SELECTION LIMIT is 2 or more and THINK
TIME is off, where the time of a move does not count: in fixed-search matches between two bots and in
turn matches. There a spike search that cannot start or fails does not stop the match: the side
plays on without RG-CB, and the tooltip and the match status say so.
PER-MOVE BUDGET (EXPERIMENTAL) (off by default, on Sold Slear 1.6 and 1.7 only) searches half of
SELECTION LIMIT, counting search inherited from the previous move, then sets that move's limit from
the gap between the best candidate's value and the next strictly lower one: half of SELECTION LIMIT
when the gap is large (with inherited search, still at least the minimum new search of tree reuse),
twice it when small, otherwise unchanged, so thinking time varies per move. It cannot be on with THINK TIME and needs SELECTION LIMIT 2 or more.
The Pages build runs these Cold Clear 2 entries
in browser module workers. It bundles three
import-free WebAssembly engines (plus the import-free spike-stress search of RG (EXPERIMENTAL), loaded
only when a side turns it on) and the matching S2 configurations, so the browser entries do not
require a native executable or the local Node server. WebAssembly and module-worker support are
required in the browser.

Browser threads need a cross-origin isolated page. The Cloudflare site sends the isolation headers
itself, so its pages are isolated from the first load: a side with MULTITHREAD on uses the threaded
S2 engine, and a side with it off keeps the single-thread engine. On a page that is not isolated
(another static host, or the GUI embedded in another page), MULTITHREAD is turned back off with a
notice, and so it is when the threaded engine fails to start. The GUI registers no service worker.

The S2-labeled entries are development snapshots for inspection and comparison. Their presence in
the demo is not release qualification or a strength claim. The public snapshot does not include
private experiment runners or evidence.

## Local development

```powershell
npm ci
npm start
```

Open <http://localhost:4173/>. The local Node server can also use native engines; provide paths through
`CC2_RAW_BINARY`, `CC2_CHOUHY_BINARY`, or `CC2_S2_BINARY`; no machine-specific
path is used as a fallback. RG (EXPERIMENTAL) reads the spike-stress WASM from its build output
(below), or from `--spike-wasm=<path>` / `CC2_SPIKE_WASM`; without it the server refuses that setting.

To build the page build (`_site/`) locally:

```powershell
npm run build-pages
```

The deploy workflow assembles the hosted site from the stable and development builds with
`scripts/assemble-site.mjs`, and the GitHub Pages redirect copy from it with
`scripts/build-pages-redirect.mjs`.

The spike-stress WASM of RG (EXPERIMENTAL) is required by `build-pages`:

```powershell
cargo build --release --target wasm32-unknown-unknown --manifest-path bot/cc2-spike-wasm/Cargo.toml --lib
```

The threaded S2 engine for MULTITHREAD is optional and built separately, before `build-pages`:

```powershell
rustup target add wasm32-wasip1-threads
node scripts/build-wasm-threads.mjs
```

Search benchmark reports redact OS, CPU, memory, Node version, and architecture
by default. Pass `--include-environment` only when those host details are
intentionally part of a local report.

The generated `_site/` directory contains the browser bundle, the three WebAssembly engines (plus
the threaded S2 engine when built), the RG (EXPERIMENTAL) spike-stress WASM and its worker, their configuration, and a
matching third-party notice file. The browser bundle has no Node built-in
dependency.

## Naming and compatibility

Human-facing names use `s2-bot-lab`. Internal schema IDs, fixture `$schema`
values, preference keys, and the Rust crate name remain unchanged because they
are part of the byte-level compatibility contract.

The root project code is provided under MIT. The bundled
`bot/cold-clear-2-s2` copy retains the upstream MIT/Apache-2.0 license files;
this public snapshot redistributes that copy under the selected MIT terms.
Third-party source and bundle notices are listed in
[`THIRD_PARTY_LICENSES.md`](THIRD_PARTY_LICENSES.md).

This project is an independent, unofficial implementation. It has no
affiliation, endorsement, sponsorship, or approval relationship with TETR.IO
or The Tetris Company. The observed ruleset profile is not an official
specification.
