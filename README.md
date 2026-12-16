# s2-bot-lab

ブラウザ内で動く S2 Simulator と bot GUI の公開スナップショットです。

## Hosted versions

- Stable (`main`): <https://61bi-234469.github.io/s2-bot-lab/>
- Development (`develop`): <https://61bi-234469.github.io/s2-bot-lab/preview/>

Each Pages deployment assembles both branches: the stable build occupies the site root and the
development build is published under `preview/`. The development URL is marked `noindex, nofollow`.

## What is included

- observed Season 2 ruleset simulator and canonical transition API
- browser-local bot-vs-bot and human-vs-bot play, including TTRM INPUT execution and `.ttrm` export
- `.ttrm` replay import and playback; uploaded files are processed locally
- deterministic browser-WASM Cold Clear 2: raw upstream, the chouhy fork, the S2 `F14` development
  snapshot, and the current S2 development champion (not release-qualified)

The bot selectors (single analysis and bot-vs-bot) offer the same fifteen bots as TTRM INPUT, plus You (1P)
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
- Sold Slear 1.5 — clear-aware next-piece speculation (current champion): Sold Slear 1.4's
  evaluation and search; in TTRM INPUT it also starts the next piece's search early when garbage
  is due at this lock and the chosen move clears lines; development-only, not release-qualified

The champion's defaults (2,048 selections with tree reuse, THINK TIME off, queue 14) are the
champion itself; SELECTION, THINK TIME, QUEUE DEPTH and PPS can be changed like the other bots.
THINK TIME runs without tree reuse.
MULTITHREAD (off by default, on the champion and the 2,048-selection former champions) expands the
search in batches of eight leaves on four threads. Batching changes how the search draws, so with
MULTITHREAD on the bot can choose a different move than with it off at the same SELECTION.
RG (EXPERIMENTAL) (off by default, on the current champion only, TTRM INPUT matches only) re-ranks
each move among the champion's near-equal candidates by a spike-stress search: after a large incoming
spike, the search scores each candidate by the final board height plus the garbage still pending (or a
failure value), and the bot switches to a candidate whose score is clearly lower, never to one with less
estimated attack. It is experimental: no strength claim is made for it. It waits for that search
on every move, so at a fast PPS the expected effect may not appear; there is no PPS limit. Each side
with it on starts three spike-search workers for the round and closes them when the round ends.
FRESH INCOMING (off by default, on the current champion only, TTRM INPUT matches only) drops a
planned move and decides the piece again when the announced incoming garbage changes before the piece
starts moving, while at least eight frames remain, at most eight times per piece. In development self-play
it did better than off at 1 PPS and showed no clear difference at 3 PPS; no strength comparison was run
above 3 PPS.
LOW PPS BOOST (off by default, on the current champion only, TTRM INPUT matches only) raises a smaller
SELECTION LIMIT to 4,096 when PPS LIMIT is 3 or below (THINK TIME, when on, can still stop the search
first); the PPS LIMIT setting stays the same, but a placement can be late when the search does not
finish in time. It does nothing above PPS LIMIT 3, with PPS or SELECTION off, or with MULTITHREAD,
FRESH INCOMING or RG (EXPERIMENTAL) on. It was measured in virtual-time self-play at 1 and 3 PPS.
The Pages build runs these Cold Clear 2 entries
in browser module workers. It bundles three
import-free WebAssembly engines (plus the import-free spike-stress search of RG (EXPERIMENTAL), loaded
only when a side turns it on) and the matching S2 configurations, so the browser entries do not
require a native executable or the local Node server. WebAssembly and module-worker support are
required in the browser.

Browser threads need a cross-origin isolated page, which GitHub Pages cannot provide through
response headers. When MULTITHREAD is turned on in the browser, the page asks once to reload and
registers a small service worker (`coi-sw.js`) that adds the isolation headers to the site's own
responses; the threaded S2 engine is then used. If the reload is declined or isolation is not
available, MULTITHREAD is turned back off. Nothing is registered and nothing reloads while
MULTITHREAD stays off.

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

To build the Pages artifact locally:

```powershell
npm run build-pages
```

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
the threaded S2 engine when built), the RG (EXPERIMENTAL) spike-stress WASM and its worker, the MULTITHREAD service worker, their configuration, and a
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
