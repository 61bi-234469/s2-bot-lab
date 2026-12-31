# Upstream provenance

- Source: https://github.com/chouhy/cold-clear-2
- Commit: `b20a92b0ed3230dd910d0674f7a09c552a34dd46`
- Tree: `0ca5e2d19cf8a32eae9b23652bd7441a9c47ca6a`
- Retrieved: 2026-08-30 from the preserved Git object pack

Maintained changes include the opt-in `Start.input_candidates` protocol field:
when true, suggestions return up to 16 existing ranked root candidates for the
consumed-input adapter. Absent/false preserves the legacy response. Search,
evaluation and kick rules are unchanged; the input owner verifies reachability
and may consume a later native-ranked candidate within its existing budget.

`Start.real_spawn_entry` is the second opt-in field, off when absent. When true, the search moves a piece from the cells where
TETR.IO spawns it (origin at row 21, counted from 0) and lets it use the rows above; when false it keeps the original entry,
row 19 alone. Only the move list changes, and only on a board with a column higher than
15; evaluation, search and kick rules stay the same. On such a board a soft-drop distance counts from the entry in use.
The `info` message names the field in `features`, and the WASM `start` answers `{"real_spawn_entry":true}` when it is on, so that a
host can refuse a build from before it (tests-js/upstream-real-spawn.test.mjs).

Other maintained changes are limited to deterministic seeded selection, exact selection budgets and telemetry, stable move
ordering, fixed build identity, native CLI overrides, target-specific `rand`, and the single-threaded JSON WASM ABI.
The fork's own all-spin evaluator remains unchanged; no S2 evaluator weights or candidate-reranker behavior are added.
