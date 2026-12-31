use std::cmp::Ordering;
use std::collections::BinaryHeap;

type AHashMap<K, V> = std::collections::HashMap<K, V, crate::map::StateBuildHasher>;

/// Dense per-call map from a placement to a soft-drop count, replacing the
/// AHashMap that `find_moves_core` used for its frontier values and its
/// underground locks (decision-compatible speed work, 2026-10-18). One call
/// touches one piece; origins pass the collision map (x in 0..10, y below the
/// ceiling) and canonical forms shift them by at most one cell, so the dense
/// range below holds every key in practice. Any key outside it, or a value
/// that does not fit a byte, goes to an overflow map, so lookups and inserts
/// behave exactly like the map they replace. `keys` lists every inserted key
/// once, in insertion order, for the caller's own ordering.
const TABLE_X_MIN: i8 = -2;
const TABLE_X_LEN: usize = 14;
const TABLE_Y_MIN: i8 = -2;
const TABLE_Y_LEN: usize = 26;
const TABLE_LEN: usize = 4 * TABLE_X_LEN * TABLE_Y_LEN * 3;
const TABLE_EMPTY: u8 = u8::MAX;

struct PlacementTable {
    slots: [u8; TABLE_LEN],
    keys: Vec<Placement>,
    overflow: AHashMap<Placement, u32>,
}

impl PlacementTable {
    fn new() -> Self {
        PlacementTable { slots: [TABLE_EMPTY; TABLE_LEN], keys: Vec::with_capacity(64), overflow: AHashMap::default() }
    }

    #[inline]
    fn index(p: &Placement) -> Option<usize> {
        let x = (p.location.x - TABLE_X_MIN) as isize;
        let y = (p.location.y - TABLE_Y_MIN) as isize;
        if x < 0 || x >= TABLE_X_LEN as isize || y < 0 || y >= TABLE_Y_LEN as isize {
            return None;
        }
        Some((((p.location.rotation as usize) * TABLE_X_LEN + x as usize) * TABLE_Y_LEN + y as usize) * 3 + p.spin as usize)
    }

    #[inline]
    fn get(&self, p: &Placement) -> Option<u32> {
        if let Some(i) = Self::index(p) {
            let v = self.slots[i];
            if v != TABLE_EMPTY {
                return Some(u32::from(v));
            }
        }
        self.overflow.get(p).copied()
    }

    /// Empties the table for the next call: only the slots of listed keys
    /// were written, so only those are reset.
    fn clear(&mut self) {
        for key in &self.keys {
            if let Some(i) = Self::index(key) {
                self.slots[i] = TABLE_EMPTY;
            }
        }
        self.keys.clear();
        self.overflow.clear();
    }

    /// Stores `value` for `p`; a key that is new is appended to `keys`.
    #[inline]
    fn set(&mut self, p: Placement, value: u32) {
        match Self::index(&p) {
            Some(i) if value < u32::from(TABLE_EMPTY) && !self.overflow.contains_key(&p) => {
                if self.slots[i] == TABLE_EMPTY {
                    self.keys.push(p);
                }
                self.slots[i] = value as u8;
            }
            _ => {
                if let Some(i) = Self::index(&p) {
                    if self.slots[i] != TABLE_EMPTY {
                        // Move an in-table key to the overflow map; it is already listed in `keys`.
                        self.slots[i] = TABLE_EMPTY;
                        self.overflow.insert(p, value);
                        return;
                    }
                }
                if self.overflow.insert(p, value).is_none() {
                    self.keys.push(p);
                }
            }
        }
    }
}
use serde::Serialize;

use crate::data::*;
use crate::generated_direct_180_kicks::direct_180_transition;

/// A root frontier produced without any search, suggestion limit, or selector.
///
/// The generator has no truncation path: returning this value means every
/// enqueued root movement state has been exhausted.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct CompleteRootMoves {
    pub moves: Vec<(Placement, u32)>,
    pub queue_exhausted: bool,
}

/// Diagnostic-only route provenance for one complete-frontier target.
///
/// This deliberately does not participate in `find_moves_complete`: production
/// dominance remains keyed by `Placement`, while this expanded state retains a
/// direct-180 bit and a deterministic predecessor solely for offline audits.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Direct180RouteSearch {
    pub queue_exhausted: bool,
    pub states_explored: usize,
    pub target_candidates: usize,
    pub witness: Option<Direct180RouteWitness>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Direct180RouteWitness {
    pub placement: Placement,
    pub soft_drops: u32,
    pub used_direct_180: bool,
    pub route_key: String,
    pub actions: Vec<DiagnosticRouteAction>,
    pub direct_180_transitions: Vec<DiagnosticDirect180Event>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DiagnosticRouteAction {
    pub kind: &'static str,
    pub from: Option<Placement>,
    pub to: Placement,
    pub soft_drops_before: u32,
    pub soft_drops_after: u32,
    pub drop_distance: Option<i8>,
    pub entry_rotation_index: Option<u8>,
    pub entry_x: Option<i8>,
    pub initial_lock_soft_drops: Option<u32>,
    pub kick_index: Option<usize>,
    pub native_offset: Option<[i8; 2]>,
    pub direct_180: Option<DiagnosticDirect180Event>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DiagnosticDirect180Event {
    pub from: PieceLocation,
    pub to: PieceLocation,
    pub source_transition: &'static str,
    pub source_table: &'static str,
    pub accepted_row_index: usize,
    pub source_row: Option<u8>,
    pub source_offset: [i8; 2],
    pub native_offset: [i8; 2],
}

/// Exhaustively collect one deterministic direct-180 route to an exact target.
/// The complete OFF/ON frontier remains owned by `find_moves_complete`.
pub fn find_direct_180_route_witness_complete(
    board: &Board,
    piece: Piece,
    target: Placement,
    target_soft_drops: u32,
) -> Direct180RouteSearch {
    let collision_map = CollisionMaps::new(board, piece);
    let fast_mode = board.cols.iter().all(|&c| c.leading_zeros() > 64 - 16);
    let mut states: AHashMap<(Placement, bool), DiagnosticState> = AHashMap::default();
    let mut queue = BinaryHeap::new();
    let mut best_witness: Option<Direct180RouteWitness> = None;
    let mut target_candidates = 0;

    if fast_mode {
        for (rotation_index, &rotation) in [
            Rotation::North,
            Rotation::East,
            Rotation::South,
            Rotation::West,
        ]
        .iter()
        .enumerate()
        {
            for x in 0..10 {
                let source = PieceLocation {
                    piece,
                    rotation,
                    x,
                    y: 19,
                };
                if collision_map.obstructed(source) {
                    continue;
                }
                let distance = source.drop_distance(board);
                let landed = PieceLocation {
                    y: source.y - distance,
                    ..source
                };
                let source_placement = Placement {
                    location: source,
                    spin: Spin::None,
                };
                let landed_placement = Placement {
                    location: landed,
                    spin: Spin::None,
                };
                let action = DiagnosticRouteAction {
                    kind: "fast-entry",
                    from: Some(source_placement),
                    to: landed_placement,
                    soft_drops_before: 0,
                    soft_drops_after: distance as u32,
                    drop_distance: Some(distance),
                    entry_rotation_index: Some(rotation_index as u8),
                    entry_x: Some(x),
                    initial_lock_soft_drops: Some(0),
                    kick_index: None,
                    native_offset: None,
                    direct_180: None,
                };
                update_diagnostic_state(
                    &mut states,
                    &mut queue,
                    DiagnosticState {
                        mv: landed_placement,
                        used_direct_180: false,
                        soft_drops: distance as u32,
                        actions: vec![action],
                    },
                    false,
                    board,
                );
            }
        }
    } else {
        let mut spawned = PieceLocation {
            piece,
            rotation: Rotation::North,
            x: 4,
            y: 19,
        };
        let mut corrected = false;
        if collision_map.obstructed(spawned) {
            spawned.y += 1;
            corrected = true;
            if collision_map.obstructed(spawned) {
                return Direct180RouteSearch {
                    queue_exhausted: true,
                    states_explored: 0,
                    target_candidates: 0,
                    witness: None,
                };
            }
        }
        let placement = Placement {
            location: spawned,
            spin: Spin::None,
        };
        update_diagnostic_state(
            &mut states,
            &mut queue,
            DiagnosticState {
                mv: placement,
                used_direct_180: false,
                soft_drops: 0,
                actions: vec![DiagnosticRouteAction {
                    kind: "spawn-entry",
                    from: None,
                    to: placement,
                    soft_drops_before: 0,
                    soft_drops_after: 0,
                    drop_distance: Some(if corrected { -1 } else { 0 }),
                    entry_rotation_index: Some(0),
                    entry_x: Some(4),
                    initial_lock_soft_drops: None,
                    kick_index: None,
                    native_offset: None,
                    direct_180: None,
                }],
            },
            fast_mode,
            board,
        );
    }

    let mut states_explored = 0;
    while let Some(entry) = queue.pop() {
        let key = (entry.mv, entry.used_direct_180);
        let Some(current) = states.get(&key).cloned() else {
            continue;
        };
        if diagnostic_rank(&current) != entry.rank {
            continue;
        }
        states_explored += 1;

        let drop_distance = current.mv.location.drop_distance(board);
        let dropped = Placement {
            location: PieceLocation {
                y: current.mv.location.y - drop_distance,
                ..current.mv.location
            }
            .canonical_form(),
            spin: if drop_distance == 0 {
                current.mv.spin
            } else {
                Spin::None
            },
        };
        if current.used_direct_180 && dropped == target && current.soft_drops == target_soft_drops {
            target_candidates += 1;
            let mut actions = current.actions.clone();
            actions.push(DiagnosticRouteAction {
                kind: "lock",
                from: Some(current.mv),
                to: dropped,
                soft_drops_before: current.soft_drops,
                soft_drops_after: current.soft_drops,
                drop_distance: Some(drop_distance),
                entry_rotation_index: None,
                entry_x: None,
                initial_lock_soft_drops: None,
                kick_index: None,
                native_offset: None,
                direct_180: None,
            });
            let route_key = diagnostic_route_key(&actions);
            let direct_180_transitions = actions
                .iter()
                .filter_map(|action| action.direct_180.clone())
                .collect();
            let candidate = Direct180RouteWitness {
                placement: dropped,
                soft_drops: current.soft_drops,
                used_direct_180: true,
                route_key,
                actions,
                direct_180_transitions,
            };
            if best_witness
                .as_ref()
                .map(|best| witness_rank(&candidate) < witness_rank(best))
                .unwrap_or(true)
            {
                best_witness = Some(candidate);
            }
        }

        let mut push = |mv: Placement,
                        soft_drops: u32,
                        kind: &'static str,
                        distance: Option<i8>,
                        kick_index: Option<usize>,
                        native_offset: Option<[i8; 2]>,
                        direct_180: Option<DiagnosticDirect180Event>| {
            let mut actions = current.actions.clone();
            actions.push(DiagnosticRouteAction {
                kind,
                from: Some(current.mv),
                to: mv,
                soft_drops_before: current.soft_drops,
                soft_drops_after: soft_drops,
                drop_distance: distance,
                entry_rotation_index: None,
                entry_x: None,
                initial_lock_soft_drops: None,
                kick_index,
                native_offset,
                direct_180: direct_180.clone(),
            });
            update_diagnostic_state(
                &mut states,
                &mut queue,
                DiagnosticState {
                    mv,
                    used_direct_180: current.used_direct_180 || direct_180.is_some(),
                    soft_drops,
                    actions,
                },
                fast_mode,
                board,
            );
        };

        let expanded_drop = Placement {
            location: PieceLocation {
                y: current.mv.location.y - drop_distance,
                ..current.mv.location
            },
            spin: if drop_distance == 0 {
                current.mv.spin
            } else {
                Spin::None
            },
        };
        push(
            expanded_drop,
            current.soft_drops + drop_distance as u32,
            "drop",
            Some(drop_distance),
            None,
            None,
            None,
        );
        if let Some(mv) = shift(current.mv.location, &collision_map, -1) {
            push(mv, current.soft_drops, "shift-left", None, None, None, None);
        }
        if let Some(mv) = shift(current.mv.location, &collision_map, 1) {
            push(
                mv,
                current.soft_drops,
                "shift-right",
                None,
                None,
                None,
                None,
            );
        }
        if let Some((mv, row, offset)) =
            diagnostic_rotate_90(current.mv.location, &collision_map, board, true)
        {
            push(
                mv,
                current.soft_drops,
                "rotate-cw",
                None,
                Some(row),
                Some(offset),
                None,
            );
        }
        if let Some((mv, row, offset)) =
            diagnostic_rotate_90(current.mv.location, &collision_map, board, false)
        {
            push(
                mv,
                current.soft_drops,
                "rotate-ccw",
                None,
                Some(row),
                Some(offset),
                None,
            );
        }
        if let Some((mv, event)) = diagnostic_rotate_180(current.mv.location, &collision_map, board)
        {
            let row = event.accepted_row_index;
            let offset = event.native_offset;
            push(
                mv,
                current.soft_drops,
                "rotate-180",
                None,
                Some(row),
                Some(offset),
                Some(event),
            );
        }
    }

    Direct180RouteSearch {
        queue_exhausted: true,
        states_explored,
        target_candidates,
        witness: best_witness,
    }
}

pub fn find_moves(board: &Board, piece: Piece, enable_direct_180: bool) -> Vec<(Placement, u32)> {
    find_moves_complete(board, piece, enable_direct_180).moves
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum RootEntry {
    Normal,
    SpawnBufferFallback,
    /// Every rotation and column dropped from the highest in-bounds row of the 40-row board, with no spawn
    /// ceiling: the reachability of the JS public placement list (`listS2AmountOnlyPublicReachablePlacements`).
    /// Only the spike-stress search (`crate::spike_stress`) uses it; the bot's own roots never do.
    Sky,
    /// `real_spawn_entry`: the spawn cells of the real game (`REAL_SPAWN_Y`), with no fallback when they are
    /// blocked and no pivot ceiling inside the 40-row board. A board low enough for the fast mode gives the
    /// list of `Normal`, order included: every column is open above it, so the real spawn is open as well.
    RealSpawn,
}

/// The north origin row (from 0) of a piece the game spawns: its cells are on rows 21 and 22, the I on row 21.
const REAL_SPAWN_Y: i8 = 21;

/// Where the real game spawns `piece`.
pub(crate) fn real_spawn(piece: Piece) -> PieceLocation {
    PieceLocation { piece, rotation: Rotation::North, x: 4, y: REAL_SPAWN_Y }
}

/// Whether the real game can spawn `piece` on `board`: exactly when `RootEntry::RealSpawn` lists a move.
pub(crate) fn real_spawn_open(board: &Board, piece: Piece) -> bool {
    !real_spawn(piece).obstructed(board)
}

pub fn find_moves_complete(
    board: &Board,
    piece: Piece,
    enable_direct_180: bool,
) -> CompleteRootMoves {
    find_moves_complete_with_entry(board, piece, enable_direct_180, RootEntry::Normal)
}

pub fn find_moves_complete_with_entry(
    board: &Board,
    piece: Piece,
    enable_direct_180: bool,
    entry: RootEntry,
) -> CompleteRootMoves {
    find_moves_core(board, piece, enable_direct_180, entry, None)
}

/// Last-input evidence emitted from reachable states of the existing generator.
/// Coordinates retain their actual orientation (no symmetry canonicalization).
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct NativeS2Move {
    #[serde(skip)]
    pub(crate) source_board: std::rc::Rc<Board>,
    pub(crate) location: PieceLocation,
    pub(crate) spin: crate::native_s2::CanonicalSpin,
    pub(crate) soft_drops: u32,
    pub(crate) rotation_from: Option<PieceLocation>,
    pub(crate) native_kick_index: Option<usize>,
    pub(crate) native_kick_offset: Option<(i8, i8)>,
}

type NativeWitnessSink = (std::rc::Rc<Board>, Vec<NativeS2Move>);

pub fn find_native_s2_moves(board: &Board, piece: Piece, entry: RootEntry) -> Vec<NativeS2Move> {
    let mut sink = (std::rc::Rc::new(*board), Vec::new());
    find_moves_core(board, piece, true, entry, Some(&mut sink));
    let mut witnesses = sink.1;
    // Stable, evidence-sensitive identity; keep the cheapest path to that identity.
    witnesses.sort_by_key(|w| {
        (
            w.location.piece as u8,
            w.location.rotation as u8,
            w.location.x,
            w.location.y,
            w.spin as u8,
            w.rotation_from.map(|p| (p.rotation as u8, p.x, p.y)),
            w.native_kick_index,
            w.soft_drops,
        )
    });
    witnesses.dedup_by(|a, b| {
        a.location == b.location
            && a.spin == b.spin
            && a.rotation_from == b.rotation_from
            && a.native_kick_index == b.native_kick_index
    });
    if entry == RootEntry::SpawnBufferFallback {
        witnesses.retain(|w| w.location.cells().iter().all(|&(_, y)| y < 20));
    }
    witnesses
}

fn record_s2_rotation(
    sink: &mut Option<&mut NativeWitnessSink>,
    board: &Board,
    from: PieceLocation,
    mut mv: Placement,
    soft_drops: u32,
) -> Placement {
    if let Some((source, sink)) = sink.as_deref_mut() {
        let offset = (mv.location.x - from.x, mv.location.y - from.y);
        let spin =
            crate::native_s2::spin_from_evidence(board, mv.location, true, from.rotation, offset);
        mv.spin = match spin {
            crate::native_s2::CanonicalSpin::None => Spin::None,
            crate::native_s2::CanonicalSpin::Mini => Spin::Mini,
            crate::native_s2::CanonicalSpin::Normal => Spin::Full,
        };
        if mv.location.drop_distance(board) == 0 {
            let index = if mv.location.rotation == from.rotation.flip() {
                let transition = direct_180_transition(from.piece, from.rotation);
                transition
                    .rows
                    .iter()
                    .take(transition.row_count as usize)
                    .position(|row| row.native_offset == offset)
            } else {
                kicks(from.piece, from.rotation, mv.location.rotation)
                    .iter()
                    .position(|o| *o == offset)
            };
            sink.push(NativeS2Move {
                source_board: source.clone(),
                location: mv.location,
                spin,
                soft_drops,
                rotation_from: Some(from),
                native_kick_index: index,
                native_kick_offset: Some(offset),
            });
        }
    }
    mv
}

fn record_s2_drop(
    sink: &mut Option<&mut NativeWitnessSink>,
    _board: &Board,
    mv: Placement,
    soft_drops: u32,
) {
    if mv.spin == Spin::None {
        if let Some((source, sink)) = sink.as_deref_mut() {
            sink.push(NativeS2Move {
                source_board: source.clone(),
                location: mv.location,
                spin: crate::native_s2::CanonicalSpin::None,
                soft_drops,
                rotation_from: None,
                native_kick_index: None,
                native_kick_offset: None,
            });
        }
    }
}

/// The frontier and the two placement tables of `find_moves_core`, kept per
/// thread and emptied after each call instead of being built, filled and freed
/// for every call (decision-compatible speed work, 2026-10-19). A call
/// starts from the same empty state either way.
struct MovegenWorkspace {
    queue: Frontier,
    values: PlacementTable,
    underground_locks: PlacementTable,
}

thread_local! {
    static MOVEGEN_WORKSPACE: std::cell::RefCell<Option<Box<MovegenWorkspace>>> = const { std::cell::RefCell::new(None) };
}

fn find_moves_core(
    board: &Board, piece: Piece, enable_direct_180: bool, entry: RootEntry,
    witnesses: Option<&mut NativeWitnessSink>,
) -> CompleteRootMoves {
    let mut workspace = MOVEGEN_WORKSPACE.with(|slot| slot.borrow_mut().take()).unwrap_or_else(|| {
        Box::new(MovegenWorkspace { queue: Frontier::new(), values: PlacementTable::new(), underground_locks: PlacementTable::new() })
    });
    let result = find_moves_in(&mut workspace, board, piece, enable_direct_180, entry, witnesses);
    workspace.queue.clear();
    workspace.values.clear();
    workspace.underground_locks.clear();
    MOVEGEN_WORKSPACE.with(|slot| *slot.borrow_mut() = Some(workspace));
    result
}

fn find_moves_in(
    workspace: &mut MovegenWorkspace,
    board: &Board, piece: Piece, enable_direct_180: bool, entry: RootEntry,
    mut witnesses: Option<&mut NativeWitnessSink>,
) -> CompleteRootMoves {
    puffin::profile_function!();
    let MovegenWorkspace { queue, values, underground_locks } = workspace;
    let heights = column_heights(board);
    let mut locks = Vec::with_capacity(64);
    let sky = entry == RootEntry::Sky;
    let shallow = board.cols.iter().all(|&c| c.leading_zeros() > 64 - 16);
    let real_spawn = entry == RootEntry::RealSpawn && !shallow;
    let mut collision_map = if sky || real_spawn {
        // Cells at row 40 and above are walls; the pivot bound then never binds.
        let walled = Board { cols: board.cols.map(|c| c | !0u64 << 40) };
        CollisionMaps::new(&walled, piece).with_ceiling(44)
    } else {
        CollisionMaps::new(board, piece).with_ceiling(
            if entry == RootEntry::SpawnBufferFallback { 21 } else { 20 },
        )
    };
    collision_map.canonical_rotation = witnesses.is_some();

    // Sky seeds every rotation and column from above the stack, as the shallow-board fast mode does.
    let fast_mode = sky || shallow;
    if entry == RootEntry::SpawnBufferFallback && fast_mode {
        debug_assert!(!fast_mode, "spawn buffer fallback requires a blocked normal root");
        return CompleteRootMoves { moves: Vec::new(), queue_exhausted: true };
    }
    if fast_mode {
        for &rotation in &[
            Rotation::North,
            Rotation::East,
            Rotation::South,
            Rotation::West,
        ] {
            for x in 0..10 {
                let top = rotation.rotate_cells(piece.cells()).iter().map(|&(_, dy)| dy).max().unwrap_or(0);
                let mut location = PieceLocation {
                    piece,
                    rotation,
                    x,
                    y: if sky { 39 - top } else { 19 },
                };
                if collision_map.obstructed(location) {
                    continue;
                }
                let distance = location.drop_distance(board);
                location.y -= distance;
                let mv = Placement {
                    location,
                    spin: Spin::None,
                };

                let mut update_position =
                    update_position(queue, values, fast_mode && !sky, &heights);

                if let Some(mv) = shift(location, &collision_map, -1) {
                    if witnesses.is_some() && mv.location.drop_distance(board)==0 { record_s2_drop(&mut witnesses,board,mv,distance as u32); }
                    update_position(mv, distance as u32);
                }
                if let Some(mv) = shift(location, &collision_map, 1) {
                    if witnesses.is_some() && mv.location.drop_distance(board)==0 { record_s2_drop(&mut witnesses,board,mv,distance as u32); }
                    update_position(mv, distance as u32);
                }
                if let Some(mv) = rotate_cw(location, &collision_map, board) {
                    let mv = record_s2_rotation(&mut witnesses, board, location, mv, distance as u32);
                    update_position(mv, distance as u32);
                }
                if let Some(mv) = rotate_ccw(location, &collision_map, board) {
                    let mv = record_s2_rotation(&mut witnesses, board, location, mv, distance as u32);
                    update_position(mv, distance as u32);
                }
                if enable_direct_180 {
                    if let Some(mv) = rotate_180(location, &collision_map, board) {
                        let mv = record_s2_rotation(&mut witnesses, board, location, mv, distance as u32);
                        update_position(mv, distance as u32);
                    }
                }

                record_s2_drop(&mut witnesses, board, mv, 0);
                if location.canonical_form() == location {
                    locks.push((mv, 0));
                }
            }
        }
    } else {
        let mut spawned = PieceLocation {
            piece,
            rotation: Rotation::North,
            x: 4,
            y: if entry == RootEntry::SpawnBufferFallback { 20 } else if real_spawn { REAL_SPAWN_Y } else { 19 },
        };
        if collision_map.obstructed(spawned) {
            if entry == RootEntry::Normal { spawned.y += 1; }
            if collision_map.obstructed(spawned) {
                return CompleteRootMoves {
                    moves: Vec::new(),
                    queue_exhausted: true,
                };
            }
        }
        let spawned = Placement {
            location: spawned,
            spin: Spin::None,
        };
        if witnesses.is_some() && spawned.location.drop_distance(board)==0 { record_s2_drop(&mut witnesses,board,spawned,0); }
        queue.push(0, spawned);
        values.set(spawned, 0);
    }

    while let Some(expand) = queue.pop() {
        if expand.soft_drops != values.get(&expand.mv).unwrap_or(40) {
            continue;
        }

        let drop_dist = expand.mv.location.drop_distance(board);
        let dropped = Placement {
            location: PieceLocation {
                y: expand.mv.location.y - drop_dist,
                ..expand.mv.location
            },
            spin: if drop_dist == 0 {
                expand.mv.spin
            } else {
                Spin::None
            },
        };

        if drop_dist>0 { record_s2_drop(&mut witnesses, board, dropped, expand.soft_drops); }
        let key = Placement {
            location: dropped.location.canonical_form(),
            ..dropped
        };
        let sds = underground_locks.get(&key).unwrap_or(expand.soft_drops);
        underground_locks.set(key, expand.soft_drops.min(sds));

        let mut update_position = update_position(queue, values, fast_mode && !sky, &heights);

        update_position(dropped, expand.soft_drops + drop_dist as u32);

        if let Some(mv) = shift(expand.mv.location, &collision_map, -1) {
            if witnesses.is_some() && mv.location.drop_distance(board)==0 { record_s2_drop(&mut witnesses,board,mv,expand.soft_drops); }
            update_position(mv, expand.soft_drops);
        }
        if let Some(mv) = shift(expand.mv.location, &collision_map, 1) {
            if witnesses.is_some() && mv.location.drop_distance(board)==0 { record_s2_drop(&mut witnesses,board,mv,expand.soft_drops); }
            update_position(mv, expand.soft_drops);
        }
        if let Some(mv) = rotate_cw(expand.mv.location, &collision_map, board) {
            let mv = record_s2_rotation(&mut witnesses, board, expand.mv.location, mv, expand.soft_drops);
            update_position(mv, expand.soft_drops);
        }
        if let Some(mv) = rotate_ccw(expand.mv.location, &collision_map, board) {
            let mv = record_s2_rotation(&mut witnesses, board, expand.mv.location, mv, expand.soft_drops);
            update_position(mv, expand.soft_drops);
        }
        if enable_direct_180 {
            if let Some(mv) = rotate_180(expand.mv.location, &collision_map, board) {
                let mv = record_s2_rotation(&mut witnesses, board, expand.mv.location, mv, expand.soft_drops);
                update_position(mv, expand.soft_drops);
            }
        }
    }

    // AHashMap iteration order depends on a per-process random hasher seed, so
    // draining it directly makes the returned move order differ between runs of
    // the same binary. The search picks children by index, so that alone makes a
    // fixed selection budget non-reproducible once underground locks exist.
    // Sorting only this tail leaves the order of every other lock untouched.
    let mut underground: Vec<_> = underground_locks
        .keys
        .iter()
        .map(|p| (*p, underground_locks.get(p).expect("listed underground key has a value")))
        .collect();
    underground.sort_unstable_by_key(|(placement, value)| {
        (
            placement.location.piece as u8,
            placement.location.rotation as u8,
            placement.location.x,
            placement.location.y,
            placement.spin as u8,
            *value,
        )
    });
    locks.extend(underground);
    if entry == RootEntry::SpawnBufferFallback {
        locks.retain(|(placement, _)| placement.location.cells().iter().all(|&(_, y)| y < 20));
    }
    CompleteRootMoves {
        moves: locks,
        queue_exhausted: true,
    }
}

fn update_position<'a>(
    queue: &'a mut Frontier,
    values: &'a mut PlacementTable,
    fast_mode: bool,
    heights: &'a [i8; 10],
) -> impl FnMut(Placement, u32) + 'a {
    move |target: Placement, soft_drops: u32| {
        if fast_mode && above_heights(&target.location, heights) {
            return;
        }
        // The replaced map inserted 40 for an absent key; every read treats an
        // absent key as 40 and nothing iterates the map, so it is not stored.
        let prev_sds = values.get(&target).unwrap_or(40);
        if soft_drops < prev_sds {
            values.set(target, soft_drops);
            queue.push(soft_drops, target);
        }
    }
}

/// Column heights as `PieceLocation::above_stack` computes them, once per call.
fn column_heights(board: &Board) -> [i8; 10] {
    let mut heights = [0i8; 10];
    for (h, &c) in heights.iter_mut().zip(board.cols.iter()) {
        *h = 64 - c.leading_zeros() as i8;
    }
    heights
}

/// `PieceLocation::above_stack` over precomputed column heights.
#[inline]
fn above_heights(location: &PieceLocation, heights: &[i8; 10]) -> bool {
    location.cells().iter().all(|&(x, y)| y >= heights[x as usize])
}

fn shift(mut location: PieceLocation, collision_map: &CollisionMaps, dx: i8) -> Option<Placement> {
    location.x += dx;
    if collision_map.obstructed(location) {
        return None;
    }
    Some(Placement {
        location,
        spin: Spin::None,
    })
}

fn rotate_cw(
    from: PieceLocation,
    collision_map: &CollisionMaps,
    board: &Board,
) -> Option<Placement> {
    if from.piece == Piece::O {
        return None;
    }
    const KICKS: [[[(i8, i8); 5]; 4]; 7] =
        piece_lut!(piece => rotation_lut!(rotation => kicks(piece, rotation, rotation.cw())));
    let unkicked = PieceLocation {
        rotation: from.rotation.cw(),
        ..from
    };
    rotate(
        unkicked,
        collision_map,
        board,
        KICKS[from.piece as usize][from.rotation as usize]
            .iter()
            .copied()
            .enumerate()
            .map(|(row_index, offset)| RotationAttempt {
                offset,
                fin_or_tst_override: legacy_native_90_full_override(row_index),
            }),
    )
}

fn rotate_ccw(
    from: PieceLocation,
    collision_map: &CollisionMaps,
    board: &Board,
) -> Option<Placement> {
    if from.piece == Piece::O {
        return None;
    }
    const KICKS: [[[(i8, i8); 5]; 4]; 7] =
        piece_lut!(piece => rotation_lut!(rotation => kicks(piece, rotation, rotation.ccw())));
    let unkicked = PieceLocation {
        rotation: from.rotation.ccw(),
        ..from
    };
    rotate(
        unkicked,
        collision_map,
        board,
        KICKS[from.piece as usize][from.rotation as usize]
            .iter()
            .copied()
            .enumerate()
            .map(|(row_index, offset)| RotationAttempt {
                offset,
                fin_or_tst_override: legacy_native_90_full_override(row_index),
            }),
    )
}

fn rotate_180(
    from: PieceLocation,
    collision_map: &CollisionMaps,
    board: &Board,
) -> Option<Placement> {
    let transition = direct_180_transition(from.piece, from.rotation);
    debug_assert_eq!(transition.to, from.rotation.flip());
    debug_assert!(transition.row_count as usize <= transition.rows.len());
    debug_assert!(transition
        .rows
        .iter()
        .take(transition.row_count as usize)
        .all(|row| !row.fin_or_tst_override));

    let unkicked = PieceLocation {
        rotation: from.rotation.flip(),
        ..from
    };
    rotate(
        unkicked,
        collision_map,
        board,
        transition
            .rows
            .iter()
            .take(transition.row_count as usize)
            .map(|row| RotationAttempt {
                offset: row.native_offset,
                fin_or_tst_override: row.fin_or_tst_override,
            }),
    )
}

const fn offsets(piece: Piece, rotation: Rotation) -> [(i8, i8); 5] {
    match piece {
        Piece::O => match rotation {
            Rotation::North => [(0, 0); 5],
            Rotation::East => [(0, -1); 5],
            Rotation::South => [(-1, -1); 5],
            Rotation::West => [(-1, 0); 5],
        },
        Piece::I => match rotation {
            Rotation::North => [(0, 0), (-1, 0), (2, 0), (-1, 0), (2, 0)],
            Rotation::East => [(-1, 0), (0, 0), (0, 0), (0, 1), (0, -2)],
            Rotation::South => [(-1, 1), (1, 1), (-2, 1), (1, 0), (-2, 0)],
            Rotation::West => [(0, 1), (0, 1), (0, 1), (0, -1), (0, 2)],
        },
        _ => match rotation {
            Rotation::North => [(0, 0); 5],
            Rotation::East => [(0, 0), (1, 0), (1, -1), (0, 2), (1, 2)],
            Rotation::South => [(0, 0); 5],
            Rotation::West => [(0, 0), (-1, 0), (-1, -1), (0, 2), (-1, 2)],
        },
    }
}

const fn kicks(piece: Piece, from: Rotation, to: Rotation) -> [(i8, i8); 5] {
    let mut kicks = [(0, 0); 5];
    let from = offsets(piece, from);
    let to = offsets(piece, to);
    let mut i = 0;
    while i < kicks.len() {
        kicks[i] = (from[i].0 - to[i].0, from[i].1 - to[i].1);
        i += 1;
    }
    kicks
}

fn rotate(
    unkicked: PieceLocation,
    collision_map: &CollisionMaps,
    board: &Board,
    attempts: impl Iterator<Item = RotationAttempt>,
) -> Option<Placement> {
    for attempt in attempts {
        let (dx, dy) = attempt.offset;
        let target = PieceLocation {
            x: unkicked.x + dx,
            y: unkicked.y + dy,
            ..unkicked
        };
        // An exploration ceiling is not a physical obstruction. Native S2
        // must stop at the first kick legal on the canonical 40-row board,
        // even if that kick cannot enter this bounded movement frontier.
        // Legacy/F14 retain their existing proposal generation semantics.
        if collision_map.canonical_rotation {
            if target.obstructed(board) {
                continue;
            }
            if collision_map.obstructed(target) {
                return None;
            }
        } else if collision_map.obstructed(target) {
            continue;
        }

        let spin;
        if target.piece != Piece::T {
            // TETR.IO S2 rewards all-spin locks. Keep CC2's compact movement
            // representation, but retain a rotation-earned non-T spin when the
            // final pose cannot translate in any cardinal direction. The
            // canonical S2 Simulator remains authoritative when reranking.
            let stuck = [(1, 0), (-1, 0), (0, 1), (0, -1)]
                .iter()
                .all(|&(cx, cy)| {
                    collision_map.obstructed(PieceLocation {
                        x: target.x + cx,
                        y: target.y + cy,
                        ..target
                    })
                });
            spin = if stuck { Spin::Mini } else { Spin::None };
        } else {
            let corners = [(-1, -1), (1, -1), (-1, 1), (1, 1)]
                .iter()
                .filter(|&&(cx, cy)| board.occupied((cx + target.x, cy + target.y)))
                .count();
            let mini_corners = [(-1, 1), (1, 1)]
                .iter()
                .map(|&c| target.rotation.rotate_cell(c))
                .filter(|&(cx, cy)| board.occupied((cx + target.x, cy + target.y)))
                .count();

            if corners < 3 {
                spin = Spin::None;
            } else if mini_corners == 2 || attempt.fin_or_tst_override {
                spin = Spin::Full;
            } else {
                spin = Spin::Mini;
            }
        }

        return Some(Placement {
            location: target,
            spin,
        });
    }

    None
}

#[derive(Clone, Copy, Debug)]
struct RotationAttempt {
    offset: (i8, i8),
    fin_or_tst_override: bool,
}

const fn legacy_native_90_full_override(row_index: usize) -> bool {
    // This is intentionally the exact pre-direct-180 CC2 proposal-metadata
    // behavior. Canonical S2 independently rechecks the accepted placement's
    // true Fin/TST status; changing this local row-4 label would contaminate the
    // disabled control frontier. Generated direct-180 rows never call this.
    row_index == 4
}

#[derive(Clone, Debug)]
struct DiagnosticState {
    mv: Placement,
    used_direct_180: bool,
    soft_drops: u32,
    actions: Vec<DiagnosticRouteAction>,
}

#[derive(Clone, Debug, Eq, PartialEq)]
struct DiagnosticIntermediate {
    mv: Placement,
    used_direct_180: bool,
    rank: (u32, usize, String),
}

impl Ord for DiagnosticIntermediate {
    fn cmp(&self, other: &Self) -> Ordering {
        other.rank.cmp(&self.rank)
    }
}

impl PartialOrd for DiagnosticIntermediate {
    fn partial_cmp(&self, other: &Self) -> Option<Ordering> {
        Some(self.cmp(other))
    }
}

fn diagnostic_route_key(actions: &[DiagnosticRouteAction]) -> String {
    // serde_json::Value objects use sorted keys without `preserve_order`, which
    // matches CS1 for this integer/string/null-only schema.
    serde_json::to_string(&serde_json::to_value(actions).unwrap()).unwrap()
}

fn diagnostic_rank(state: &DiagnosticState) -> (u32, usize, String) {
    (
        state.soft_drops,
        state.actions.len(),
        diagnostic_route_key(&state.actions),
    )
}

fn witness_rank(witness: &Direct180RouteWitness) -> (u32, usize, &str) {
    (
        witness.soft_drops,
        witness.actions.len(),
        witness.route_key.as_str(),
    )
}

fn update_diagnostic_state(
    states: &mut AHashMap<(Placement, bool), DiagnosticState>,
    queue: &mut BinaryHeap<DiagnosticIntermediate>,
    candidate: DiagnosticState,
    fast_mode: bool,
    board: &Board,
) {
    if fast_mode && candidate.mv.location.above_stack(board) {
        return;
    }
    let key = (candidate.mv, candidate.used_direct_180);
    let rank = diagnostic_rank(&candidate);
    if states
        .get(&key)
        .map(|previous| diagnostic_rank(previous) <= rank)
        .unwrap_or(false)
    {
        return;
    }
    states.insert(key, candidate);
    queue.push(DiagnosticIntermediate {
        mv: key.0,
        used_direct_180: key.1,
        rank,
    });
}

fn diagnostic_rotate_90(
    from: PieceLocation,
    collision_map: &CollisionMaps,
    board: &Board,
    clockwise: bool,
) -> Option<(Placement, usize, [i8; 2])> {
    if from.piece == Piece::O {
        return None;
    }
    let to = if clockwise {
        from.rotation.cw()
    } else {
        from.rotation.ccw()
    };
    let attempts = kicks(from.piece, from.rotation, to);
    let unkicked = PieceLocation {
        rotation: to,
        ..from
    };
    let placement = rotate(
        unkicked,
        collision_map,
        board,
        attempts
            .iter()
            .copied()
            .enumerate()
            .map(|(row_index, offset)| RotationAttempt {
                offset,
                fin_or_tst_override: legacy_native_90_full_override(row_index),
            }),
    )?;
    for (row_index, (dx, dy)) in attempts.iter().copied().enumerate() {
        let target = PieceLocation {
            x: unkicked.x + dx,
            y: unkicked.y + dy,
            ..unkicked
        };
        if !collision_map.obstructed(target) {
            debug_assert_eq!(target, placement.location);
            return Some((placement, row_index, [dx, dy]));
        }
    }
    unreachable!("successful native 90 rotation must have an accepted row")
}

fn diagnostic_rotate_180(
    from: PieceLocation,
    collision_map: &CollisionMaps,
    board: &Board,
) -> Option<(Placement, DiagnosticDirect180Event)> {
    let placement = rotate_180(from, collision_map, board)?;
    let transition = direct_180_transition(from.piece, from.rotation);
    let unkicked = PieceLocation {
        rotation: transition.to,
        ..from
    };
    for (accepted_row_index, row) in transition
        .rows
        .iter()
        .take(transition.row_count as usize)
        .enumerate()
    {
        let target = PieceLocation {
            x: unkicked.x + row.native_offset.0,
            y: unkicked.y + row.native_offset.1,
            ..unkicked
        };
        if !collision_map.obstructed(target) {
            debug_assert_eq!(target, placement.location);
            return Some((
                placement,
                DiagnosticDirect180Event {
                    from,
                    to: target,
                    source_transition: transition.source_transition,
                    source_table: transition.source_table,
                    accepted_row_index,
                    source_row: row.source_row,
                    source_offset: [row.source_offset.0, row.source_offset.1],
                    native_offset: [row.native_offset.0, row.native_offset.1],
                },
            ));
        }
    }
    unreachable!("successful native 180 rotation must have an accepted row")
}

#[derive(Clone, Copy, Debug)]
struct Intermediate {
    mv: Placement,
    soft_drops: u32,
}

/// Soft-drop buckets popped cheapest first (Dial's algorithm). It replaces a
/// max-heap that expanded the costliest state first and expanded a state
/// again whenever a cheaper path to it appeared (decision-compatible speed
/// work, 2026-10-19). Shifts and rotations cost 0 and a drop costs its
/// distance, so no pushed value is below the bucket being popped, and every
/// stored value is below the absent-key value 40. The generator keeps the
/// minimum soft-drop count per state and fixes or sorts every output order,
/// so its results do not depend on the expansion order.
const FRONTIER_BUCKETS: usize = 40;

struct Frontier {
    buckets: [Vec<Placement>; FRONTIER_BUCKETS],
    current: usize,
}

impl Frontier {
    fn new() -> Self {
        Frontier { buckets: std::array::from_fn(|_| Vec::new()), current: 0 }
    }

    #[inline]
    fn push(&mut self, soft_drops: u32, mv: Placement) {
        debug_assert!(soft_drops as usize >= self.current && (soft_drops as usize) < FRONTIER_BUCKETS);
        self.buckets[soft_drops as usize].push(mv);
    }

    fn clear(&mut self) {
        for bucket in &mut self.buckets {
            bucket.clear();
        }
        self.current = 0;
    }

    #[inline]
    fn pop(&mut self) -> Option<Intermediate> {
        while self.current < FRONTIER_BUCKETS {
            if let Some(mv) = self.buckets[self.current].pop() {
                return Some(Intermediate { mv, soft_drops: self.current as u32 });
            }
            self.current += 1;
        }
        None
    }
}

struct CollisionMaps {
    boards: [[u64; 10]; 4],
    ceiling: i8,
    canonical_rotation: bool,
}

impl CollisionMaps {
    fn new(board: &Board, piece: Piece) -> Self {
        let mut boards = [[0; 10]; 4];
        for rot in [
            Rotation::North,
            Rotation::West,
            Rotation::South,
            Rotation::East,
        ] {
            for (dx, dy) in rot.rotate_cells(piece.cells()) {
                for x in 0..10 {
                    let c = board.cols.get((x + dx) as usize).copied().unwrap_or(!0);
                    let c = match dy < 0 {
                        true => !(!c << -dy),
                        false => c >> dy,
                    };
                    boards[rot as usize][x as usize] |= c;
                }
            }
        }
        CollisionMaps { boards, ceiling: 20, canonical_rotation: false }
    }

    fn with_ceiling(mut self, ceiling: i8) -> Self {
        self.ceiling = ceiling;
        self
    }

    fn obstructed(&self, piece: PieceLocation) -> bool {
        if piece.y < 0 || piece.x < 0 || piece.x >= 10 || piece.y >= self.ceiling {
            return true;
        }
        let v = self.boards[piece.rotation as usize]
            .get(piece.x as usize)
            .map(|&c| c & 1 << piece.y != 0)
            .unwrap_or(true);
        v
    }
}

/// `find_native_s2_moves`'s witnesses before its sort and dedup, in generation order, for the spike-stress
/// search, which keeps one witness per lock (`crate::spike_stress::distinct_locks`). Placed after the generator
/// so no line above it moved; since 2026-11-20 only the tests' reference (`native_s2_sky_lock_set` serves the search).
#[cfg(test)]
pub(crate) fn native_s2_witnesses_unsorted(board: &Board, piece: Piece, entry: RootEntry) -> Vec<NativeS2Move> {
    let mut sink = (std::rc::Rc::new(*board), Vec::new());
    find_moves_core(board, piece, true, entry, Some(&mut sink));
    sink.1
}

#[cfg(test)]
mod tests {
    use super::{
        direct_180_transition, find_direct_180_route_witness_complete, find_moves,
        find_moves_complete, kicks, legacy_native_90_full_override, rotate, rotate_180,
        CollisionMaps, RotationAttempt,
    };
    use crate::data::{Board, Piece, PieceLocation, Placement, Rotation, Spin};
    use crate::generated_direct_180_kicks::DIRECT_180_MAX_ROWS;


    #[test]
    fn placement_table_matches_a_hash_map_including_overflow_keys_and_values() {
        use std::collections::HashMap;
        let mut table = super::PlacementTable::new();
        let mut map: HashMap<Placement, u32> = HashMap::new();
        let mut order: Vec<Placement> = Vec::new();
        let mut state = 0x9e37_79b9_7f4a_7c15u64;
        let mut next = |m: u64| { state = state.wrapping_mul(6364136223846793005).wrapping_add(1442695040888963407); (state >> 33) % m };
        let rotations = [Rotation::North, Rotation::West, Rotation::South, Rotation::East];
        let spins = [Spin::None, Spin::Mini, Spin::Full];
        for _ in 0..20_000 {
            let p = Placement {
                location: PieceLocation { piece: Piece::T, rotation: rotations[next(4) as usize], x: next(22) as i8 - 6, y: next(40) as i8 - 6 },
                spin: spins[next(3) as usize],
            };
            assert_eq!(table.get(&p), map.get(&p).copied());
            if next(2) == 0 {
                let value = if next(10) == 0 { 200 + next(300) as u32 } else { next(41) as u32 };
                if map.insert(p, value).is_none() { order.push(p); }
                table.set(p, value);
                assert_eq!(table.get(&p), Some(value));
            }
        }
        assert_eq!(table.keys, order);
        for p in &order { assert_eq!(table.get(p), map.get(p).copied()); }
    }

    fn a3_board() -> Board { Board { cols: [524287, 1048448, 1048191, 1048575, 1048575, 1048575, 262143, 196607, 511, 65535] } }
    #[test]
    fn spawn_buffer_recovers_a3_with_visible_deterministic_locks() {
        for piece in [Piece::L, Piece::Z] {
            let board = a3_board();
            assert!(find_moves(&board, piece, false).is_empty());
            let fallback = super::find_moves_complete_with_entry(&board, piece, false, super::RootEntry::SpawnBufferFallback);
            assert!(fallback.queue_exhausted);
            assert!(!fallback.moves.is_empty());
            assert!(fallback.moves.iter().all(|(p, _)| p.location.cells().iter().all(|&(_, y)| y < 20)));
            assert_eq!(fallback.moves, super::find_moves_complete_with_entry(&board, piece, false, super::RootEntry::SpawnBufferFallback).moves);
        }
    }
    #[test]
    fn native_s2_witness_frontier_preserves_spawn_buffer_capability() {
        let board=a3_board();
        for piece in [Piece::L,Piece::Z] {
            let witnesses=super::find_native_s2_moves(&board,piece,super::RootEntry::SpawnBufferFallback);
            assert!(!witnesses.is_empty());
            assert!(witnesses.iter().all(|w| w.location.cells().iter().all(|&(_,y)|y<20)));
            assert_eq!(witnesses,super::find_native_s2_moves(&board,piece,super::RootEntry::SpawnBufferFallback));
        }
    }
    #[test]
    fn spawn_buffer_fails_closed_when_hidden_origin_is_occupied() {
        let mut board = a3_board();
        for col in &mut board.cols { *col |= 1 << 20; }
        for piece in [Piece::L, Piece::Z] {
            assert!(super::find_moves_complete_with_entry(&board, piece, false, super::RootEntry::SpawnBufferFallback).moves.is_empty());
        }
    }
    #[test]
    fn normal_entry_keeps_the_legacy_ceiling() {
        let board = Board::default();
        for piece in NON_O_PIECES {
            let map = CollisionMaps::new(&board, piece);
            let location = PieceLocation { piece, rotation: Rotation::North, x: 4, y: 20 };
            assert!(map.obstructed(location));
            assert!(!map.with_ceiling(21).obstructed(location));
            assert_eq!(find_moves(&board, piece, false), super::find_moves_complete_with_entry(&board, piece, false, super::RootEntry::Normal).moves);
        }
    }

    /// The first `rows` rows full except column 9, plus `cells`.
    fn tall_board(rows: u32, cells: &[(usize, i8)]) -> Board {
        let mut board = Board::default();
        for col in &mut board.cols[..9] { *col = (1u64 << rows) - 1; }
        for &(x, y) in cells { board.cols[x] |= 1 << y; }
        board
    }

    fn real_spawn_moves(board: &Board, piece: Piece) -> Vec<(Placement, u32)> {
        super::find_moves_complete_with_entry(board, piece, true, super::RootEntry::RealSpawn).moves
    }

    #[test]
    fn real_spawn_blocks_out_exactly_on_the_spawn_cells_of_the_game() {
        // Rows from 0: the I on row 21 columns 3 to 6, the O on rows 21 and 22 columns 4 and 5, the others there
        // within columns 3 to 5.
        let cells = |piece| match piece {
            Piece::I => [(3, 21), (4, 21), (5, 21), (6, 21)],
            Piece::O => [(4, 21), (5, 21), (4, 22), (5, 22)],
            Piece::T => [(3, 21), (4, 21), (5, 21), (4, 22)],
            Piece::L => [(3, 21), (4, 21), (5, 21), (5, 22)],
            Piece::J => [(3, 21), (4, 21), (5, 21), (3, 22)],
            Piece::S => [(3, 21), (4, 21), (4, 22), (5, 22)],
            Piece::Z => [(3, 22), (4, 22), (4, 21), (5, 21)],
        };
        for piece in ALL_PIECES {
            for y in 20..=23 {
                for x in 0..10 {
                    let board = tall_board(16, &[(x, y)]);
                    let open = !cells(piece).contains(&(x as i8, y));
                    assert_eq!(super::real_spawn_open(&board, piece), open, "{piece:?} {x} {y}");
                    assert_eq!(!real_spawn_moves(&board, piece).is_empty(), open, "{piece:?} {x} {y}");
                }
            }
        }
    }

    #[test]
    fn real_spawn_enters_where_the_legacy_rows_are_blocked_and_has_no_ceiling() {
        // Row 20 full over columns 3 to 6: neither legacy row can hold a piece, the real spawn is free.
        let board = tall_board(20, &[(3, 20), (4, 20), (5, 20), (6, 20)]);
        for piece in ALL_PIECES {
            assert!(find_moves(&board, piece, true).is_empty(), "{piece:?}");
            let moves = real_spawn_moves(&board, piece);
            assert!(!moves.is_empty(), "{piece:?}");
            assert_eq!(moves, real_spawn_moves(&board, piece), "deterministic");
            for (placement, _) in &moves {
                assert!(!placement.location.obstructed(&board) && placement.location.drop_distance(&board) == 0, "{placement:?}");
            }
        }
        // The top of the stack is reachable, and a pivot above row 20 is not a wall.
        assert!(real_spawn_moves(&board, Piece::T).iter().any(|(p, _)| p.location.y >= 21));
        // Up to the 40-row board: a wall of 38 rows beside the spawn stays a wall, and nothing leaves the board.
        let mut chimney = tall_board(16, &[]);
        for x in [0, 1, 2, 7, 8] { chimney.cols[x] = (1 << 38) - 1; }
        for piece in ALL_PIECES {
            let moves = real_spawn_moves(&chimney, piece);
            assert!(!moves.is_empty() && moves.iter().all(|(p, _)| p.location.cells().iter().all(|&(x, y)| (3..7).contains(&x) && y < 40)), "{piece:?}");
        }
    }

    #[test]
    fn real_spawn_equals_the_normal_entry_on_every_fast_mode_board() {
        // Every column at most 15 rows: the entry change must not touch the list or its order.
        let mut seed = 0x9e37_79b9_7f4a_7c15u64;
        for case in 0..400 {
            let mut board = Board::default();
            for col in &mut board.cols {
                seed ^= seed << 13; seed ^= seed >> 7; seed ^= seed << 17;
                let height = (seed >> 40) % 16;
                *col = (seed >> 3) & ((1 << height) - 1);
            }
            for piece in ALL_PIECES {
                for direct_180 in [false, true] {
                    assert_eq!(super::find_moves_complete_with_entry(&board, piece, direct_180, super::RootEntry::RealSpawn).moves,
                        find_moves(&board, piece, direct_180), "case {case} {piece:?} {direct_180}");
                }
            }
        }
        // One row more leaves the fast mode: both entries are then single spawns of different rows.
        let board = tall_board(16, &[]);
        assert!(!find_moves(&board, Piece::T, true).is_empty() && !real_spawn_moves(&board, Piece::T).is_empty());
    }

    const ALL_PIECES: [Piece; 7] = [Piece::I, Piece::O, Piece::T, Piece::L, Piece::J, Piece::S, Piece::Z];

    #[test]
    fn native_s2_ceiling_cannot_skip_the_first_physical_kick() {
        // Two obstructions force the upward SRS kick at origin y21. A
        // legal downward kick must never replace that earlier attempt.
        let board = board_with_cells(&[(4, 19), (5, 19)]);
        for shift in 0..=2 {
            let board = Board { cols: board.cols.map(|c| c >> shift) };
            let from = PieceLocation { piece: Piece::L, rotation: Rotation::North, x: 4, y: 20-shift };
            let ceiling = if shift == 0 { 21 } else { 20 };
            let mut map = CollisionMaps::new(&board, Piece::L).with_ceiling(ceiling);
            let legacy = super::rotate_cw(from, &map, &board).unwrap();
            assert_eq!(legacy.location.y, if shift < 2 { 18-shift } else { 21-shift });
            map.canonical_rotation = true;
            let native = super::rotate_cw(from, &map, &board);
            if shift < 2 {
                assert!(native.is_none());
            } else {
                assert_eq!(native.unwrap().location, PieceLocation { x: 3, y: 19, rotation: Rotation::East, ..from });
            }
        }
        // If the earlier kick really collides, the later kick is still legal.
        let mut blocked = board;
        blocked.cols[3] |= 1 << 22;
        let from = PieceLocation { piece: Piece::L, rotation: Rotation::North, x: 4, y: 20 };
        let mut map = CollisionMaps::new(&blocked, Piece::L).with_ceiling(21);
        map.canonical_rotation = true;
        assert_eq!(super::rotate_cw(from, &map, &blocked).unwrap().location,
            PieceLocation { rotation: Rotation::East, x: 3, y: 18, ..from });
    }

    const ROTATIONS: [Rotation; 4] = [
        Rotation::North,
        Rotation::West,
        Rotation::South,
        Rotation::East,
    ];

    const NON_O_PIECES: [Piece; 6] = [Piece::I, Piece::T, Piece::L, Piece::J, Piece::S, Piece::Z];

    #[test]
    fn four_line_clear_cannot_be_reported_as_a_spin() {
        // A tetromino can complete four distinct full rows only when it has
        // exactly one cell in each row. Shape enumeration proves that the
        // only such shape is vertical I; the loop below then covers every
        // in-bounds I target at every wall/floor height. Each board is built
        // with exactly those four rows one cell short, so placing the target
        // necessarily produces a four-line clear.
        let pieces = [Piece::I, Piece::O, Piece::T, Piece::L, Piece::J, Piece::S, Piece::Z];
        let mut vertical_i_targets = Vec::new();
        for piece in pieces {
            for rotation in ROTATIONS {
                for x in 0..10i8 {
                    for y in 0..40i8 {
                        let target = PieceLocation { piece, rotation, x, y };
                        let cells = target.cells();
                        if cells.iter().any(|&(cx, cy)| !(0..10).contains(&cx) || !(0..40).contains(&cy)) {
                            continue;
                        }
                        let mut rows = [0u8; 40];
                        for &(_, cy) in &cells {
                            rows[cy as usize] += 1;
                        }
                        let occupied_rows: Vec<_> = rows
                            .iter()
                            .enumerate()
                            .filter_map(|(row, count)| (*count > 0).then_some(row))
                            .collect();
                        if occupied_rows.len() == 4 && occupied_rows.iter().all(|&row| rows[row] == 1) {
                            assert_eq!(piece, Piece::I, "only vertical I can fill four distinct rows");
                            vertical_i_targets.push(target);
                        }
                    }
                }
            }
        }
        assert!(!vertical_i_targets.is_empty());

        // Both root-entry modes and both 90/direct-180 routes are production
        // paths. Enumerating all targets above therefore covers the complete
        // kick table, wall/floor positions, and the spawn-buffer fallback.
        for target in vertical_i_targets {
            let cells = target.cells();
            let min_row = cells.iter().map(|&(_, row)| row).min().unwrap();
            let max_row = cells.iter().map(|&(_, row)| row).max().unwrap();
            // The final non-T Mini predicate reads only the four cardinal
            // neighbors of the accepted pose. Target rows already block both
            // horizontal neighbors; enumerate both vertical neighbors. Any
            // other outside cell can only remove edges from this complete
            // frontier, so the minimal board below is the maximal-reachability
            // representative for each final Mini classification.
            for below_blocked in [false, true] {
                for above_blocked in [false, true] {
                    let mut board = Board::default();
                    for &(_, row) in &cells {
                        for col in 0..10i8 {
                            if !cells.contains(&(col, row)) {
                                board.cols[col as usize] |= 1_u64 << row as u32;
                            }
                        }
                    }
                    if below_blocked && min_row > 0 {
                        board.cols[target.x as usize] |= 1_u64 << (min_row - 1) as u32;
                    }
                    if above_blocked && max_row < 39 {
                        board.cols[target.x as usize] |= 1_u64 << (max_row + 1) as u32;
                    }
                    for enable_direct_180 in [false, true] {
                        let normal = super::find_moves_complete_with_entry(
                            &board,
                            Piece::I,
                            enable_direct_180,
                            super::RootEntry::Normal,
                        );
                        assert!(normal.queue_exhausted);
                        for (placement, _) in &normal.moves {
                            let mut after = board;
                            after.place(placement.location);
                            if after.line_clears().count_ones() == 4 {
                                assert!(!matches!(placement.spin, Spin::Mini | Spin::Full),
                                    "4-line spin generated for target {target:?}, below {below_blocked}, above {above_blocked}, entry Normal, direct180 {enable_direct_180}: {placement:?}");
                            }
                        }
                        if normal.moves.is_empty() {
                            let fallback = super::find_moves_complete_with_entry(
                                &board,
                                Piece::I,
                                enable_direct_180,
                                super::RootEntry::SpawnBufferFallback,
                            );
                            assert!(fallback.queue_exhausted);
                            for (placement, _) in &fallback.moves {
                                let mut after = board;
                                after.place(placement.location);
                                if after.line_clears().count_ones() == 4 {
                                    assert!(!matches!(placement.spin, Spin::Mini | Spin::Full),
                                        "4-line spin generated for target {target:?}, below {below_blocked}, above {above_blocked}, entry SpawnBufferFallback, direct180 {enable_direct_180}: {placement:?}");
                                }
                            }
                        }
                    }
                }
            }
        }
    }
    #[test]
    fn diagnostic_expanded_state_retains_j_double_route_and_first_legal_row() {
        let mut board = Board::default();
        for &(x, y) in &[
            (0, 0),
            (1, 0),
            (3, 0),
            (4, 0),
            (5, 0),
            (6, 0),
            (7, 0),
            (8, 0),
            (9, 0),
            (3, 1),
            (4, 1),
            (5, 1),
            (6, 1),
            (7, 1),
            (8, 1),
            (9, 1),
            (0, 2),
            (3, 2),
            (4, 2),
            (5, 2),
            (6, 2),
            (8, 2),
            (9, 2),
            (1, 3),
            (3, 3),
            (4, 3),
            (7, 3),
            (8, 3),
            (9, 3),
        ] {
            board.cols[x] |= 1 << y;
        }
        let target = Placement {
            location: PieceLocation {
                piece: Piece::J,
                rotation: Rotation::South,
                x: 1,
                y: 1,
            },
            spin: Spin::Mini,
        };
        let search = find_direct_180_route_witness_complete(&board, Piece::J, target, 17);
        assert!(search.queue_exhausted);
        let witness = search
            .witness
            .expect("JSD must retain the frozen cost-17 route");
        assert_eq!(witness.placement, target);
        assert_eq!(witness.soft_drops, 17);
        assert!(witness.used_direct_180);
        assert!(!witness.direct_180_transitions.is_empty());
        for event in witness.direct_180_transitions {
            let transition = direct_180_transition(Piece::J, event.from.rotation);
            assert_eq!(event.source_transition, transition.source_transition);
            assert_eq!(
                event.native_offset,
                [
                    transition.rows[event.accepted_row_index].native_offset.0,
                    transition.rows[event.accepted_row_index].native_offset.1
                ]
            );
            let collision = CollisionMaps::new(&board, Piece::J);
            for row in transition.rows.iter().take(event.accepted_row_index) {
                let attempted = PieceLocation {
                    rotation: transition.to,
                    x: event.from.x + row.native_offset.0,
                    y: event.from.y + row.native_offset.1,
                    ..event.from
                };
                assert!(collision.obstructed(attempted));
            }
            assert!(!collision.obstructed(event.to));
        }
    }

    fn direct_target(from: PieceLocation, offset: (i8, i8)) -> PieceLocation {
        PieceLocation {
            rotation: from.rotation.flip(),
            x: from.x + offset.0,
            y: from.y + offset.1,
            ..from
        }
    }

    fn collision_map_blocking(targets: impl IntoIterator<Item = PieceLocation>) -> CollisionMaps {
        let mut collision_map = CollisionMaps {
            boards: [[0; 10]; 4], ceiling: 20, canonical_rotation: false,
        };
        for target in targets {
            assert!((0..10).contains(&target.x));
            assert!((0..20).contains(&target.y));
            collision_map.boards[target.rotation as usize][target.x as usize] |=
                1_u64 << target.y as u32;
        }
        collision_map
    }

    fn board_with_cells(cells: &[(i8, i8)]) -> Board {
        let mut board = Board::default();
        for &(x, y) in cells {
            assert!((0..10).contains(&x));
            assert!((0..40).contains(&y));
            board.cols[x as usize] |= 1_u64 << y as u32;
        }
        board
    }

    fn sorted_cells(location: PieceLocation) -> [(i8, i8); 4] {
        let mut cells = location.cells();
        cells.sort_unstable();
        cells
    }

    fn translated_t_corners(target: PieceLocation) -> ([(i8, i8); 2], [(i8, i8); 2]) {
        let front = [(-1, 1), (1, 1)].map(|corner| {
            let (x, y) = target.rotation.rotate_cell(corner);
            (target.x + x, target.y + y)
        });
        let all = [(-1, -1), (1, -1), (-1, 1), (1, 1)].map(|(x, y)| (target.x + x, target.y + y));
        let back: Vec<_> = all
            .into_iter()
            .filter(|corner| !front.contains(corner))
            .collect();
        (front, [back[0], back[1]])
    }

    fn spin_for_single_t_attempt(
        from: PieceLocation,
        offset: (i8, i8),
        fin_or_tst_override: bool,
        occupied_corners: &[(i8, i8)],
    ) -> Spin {
        let board = board_with_cells(occupied_corners);
        let collision_map = CollisionMaps::new(&board, Piece::T);
        let unkicked = PieceLocation {
            rotation: from.rotation.flip(),
            ..from
        };
        rotate(
            unkicked,
            &collision_map,
            &board,
            std::iter::once(RotationAttempt {
                offset,
                fin_or_tst_override,
            }),
        )
        .expect("corner fixtures must leave the T target unobstructed")
        .spin
    }

    #[test]
    fn disabled_root_api_preserves_the_ordinary_move_list() {
        let board = Board::default();
        assert_eq!(
            find_moves(&board, Piece::T, false),
            find_moves_complete(&board, Piece::T, false).moves
        );
    }

    #[test]
    fn generated_direct_rows_are_complete_bounded_and_never_fin_overrides() {
        for piece in [
            Piece::I,
            Piece::O,
            Piece::T,
            Piece::L,
            Piece::J,
            Piece::S,
            Piece::Z,
        ] {
            for rotation in [
                Rotation::North,
                Rotation::West,
                Rotation::South,
                Rotation::East,
            ] {
                let transition = direct_180_transition(piece, rotation);
                assert_eq!(transition.to, rotation.flip());
                assert!(transition.row_count as usize <= DIRECT_180_MAX_ROWS);
                assert!(transition.rows[0].initial);
                assert!(transition
                    .rows
                    .iter()
                    .take(transition.row_count as usize)
                    .all(|row| !row.fin_or_tst_override));
                assert!(transition
                    .rows
                    .iter()
                    .skip(transition.row_count as usize)
                    .all(|row| !row.initial && row.source_row.is_none()));
            }
        }
    }

    #[test]
    fn every_non_o_direct_kick_row_is_reached_when_all_prior_rows_are_obstructed() {
        let board = Board::default();
        for piece in NON_O_PIECES {
            for rotation in ROTATIONS {
                let from = PieceLocation {
                    piece,
                    rotation,
                    x: 4,
                    y: 8,
                };
                let transition = direct_180_transition(piece, rotation);

                // Row zero is the initial test.  Every later configured row must
                // be observable in source order once all earlier target poses fail.
                for row_index in 1..transition.row_count as usize {
                    let prior_targets = transition.rows[..row_index]
                        .iter()
                        .map(|row| direct_target(from, row.native_offset));
                    let collision_map = collision_map_blocking(prior_targets);
                    let result = rotate_180(from, &collision_map, &board)
                        .expect("the requested direct-180 row must remain reachable");
                    assert_eq!(
                        result.location,
                        direct_target(from, transition.rows[row_index].native_offset),
                        "wrong accepted row for {piece:?} {rotation:?} at row {row_index}"
                    );
                }
            }
        }
    }

    #[test]
    fn direct_rotation_fails_when_every_configured_row_is_obstructed() {
        let board = Board::default();
        for piece in [
            Piece::I,
            Piece::O,
            Piece::T,
            Piece::L,
            Piece::J,
            Piece::S,
            Piece::Z,
        ] {
            for rotation in ROTATIONS {
                let from = PieceLocation {
                    piece,
                    rotation,
                    x: 4,
                    y: 8,
                };
                let transition = direct_180_transition(piece, rotation);
                let targets = transition.rows[..transition.row_count as usize]
                    .iter()
                    .map(|row| direct_target(from, row.native_offset));
                let collision_map = collision_map_blocking(targets);
                assert_eq!(
                    rotate_180(from, &collision_map, &board),
                    None,
                    "all blocked direct-180 rows must fail for {piece:?} {rotation:?}"
                );
            }
        }
    }

    #[test]
    fn direct_rows_respect_real_wall_and_floor_collisions_in_source_order() {
        let board = Board::default();
        let mut wall_kick_rescues = 0;
        let mut floor_kick_rescues = 0;
        for piece in [
            Piece::I,
            Piece::O,
            Piece::T,
            Piece::L,
            Piece::J,
            Piece::S,
            Piece::Z,
        ] {
            let collision_map = CollisionMaps::new(&board, piece);
            for rotation in ROTATIONS {
                let transition = direct_180_transition(piece, rotation);
                for (x, y, boundary) in [
                    (0, 8, "wall"),
                    (1, 8, "wall"),
                    (8, 8, "wall"),
                    (9, 8, "wall"),
                    (4, 0, "floor"),
                    (4, 1, "floor"),
                    (4, 2, "floor"),
                ] {
                    let from = PieceLocation {
                        piece,
                        rotation,
                        x,
                        y,
                    };
                    if collision_map.obstructed(from) {
                        continue;
                    }
                    let expected = transition.rows[..transition.row_count as usize]
                        .iter()
                        .enumerate()
                        .find_map(|(row_index, row)| {
                            let target = direct_target(from, row.native_offset);
                            (!collision_map.obstructed(target)).then_some((row_index, target))
                        });
                    let actual = rotate_180(from, &collision_map, &board);
                    assert_eq!(
                        actual.map(|placement| placement.location),
                        expected.map(|(_, target)| target),
                        "boundary row mismatch for {piece:?} {rotation:?} at ({x},{y})"
                    );
                    if let Some((row_index, _)) = expected {
                        if row_index > 0 && boundary == "wall" {
                            wall_kick_rescues += 1;
                        }
                        if row_index > 0 && boundary == "floor" {
                            floor_kick_rescues += 1;
                        }
                    }
                }
            }
        }
        assert!(
            wall_kick_rescues > 0,
            "fixture matrix must exercise a wall kick"
        );
        assert!(
            floor_kick_rescues > 0,
            "fixture matrix must exercise a floor kick"
        );
    }

    #[test]
    fn every_legal_o_direct_rotation_uses_the_cell_preserving_initial_row() {
        let board = Board::default();
        let collision_map = CollisionMaps::new(&board, Piece::O);
        for rotation in ROTATIONS {
            let from = PieceLocation {
                piece: Piece::O,
                rotation,
                x: 4,
                y: 8,
            };
            let transition = direct_180_transition(Piece::O, rotation);
            let configured_rows = &transition.rows[..transition.row_count as usize];

            // The open-board fixture makes every configured target legal.  The
            // returned pose must nevertheless be row zero, proving that the
            // cell-preserving initial test shadows every later generic O row.
            assert!(configured_rows
                .iter()
                .all(|row| { !collision_map.obstructed(direct_target(from, row.native_offset)) }));
            let expected = direct_target(from, configured_rows[0].native_offset);
            let result = rotate_180(from, &collision_map, &board).unwrap();
            assert_eq!(
                result.location, expected,
                "O {rotation:?} must accept its initial direct-180 row first"
            );
            assert_eq!(sorted_cells(result.location), sorted_cells(from));
            assert_eq!(result.location.canonical_form(), from.canonical_form());
            assert!(configured_rows[1..]
                .iter()
                .map(|row| direct_target(from, row.native_offset))
                .all(|later| sorted_cells(later) != sorted_cells(from)));
        }
    }

    #[test]
    fn stuck_direct_o_spin_survives_frontier_canonicalization_only_when_enabled() {
        // The O drops from North (4,19) into North (4,18).  Its direct-180
        // initial row is the same physical cells at South (5,19).  The board
        // blocks down/left/right and the native y=20 boundary blocks up, so
        // that rotation earns Mini without making the spawn or drop illegal.
        let board = board_with_cells(&[(4, 17), (5, 17), (3, 18), (6, 18)]);
        let from = PieceLocation {
            piece: Piece::O,
            rotation: Rotation::North,
            x: 4,
            y: 18,
        };
        let initial_row = direct_180_transition(Piece::O, from.rotation).rows[0];
        let direct_target = direct_target(from, initial_row.native_offset);
        let collision_map = CollisionMaps::new(&board, Piece::O);
        let direct = rotate_180(from, &collision_map, &board).unwrap();
        assert_eq!(direct.location, direct_target);
        assert_eq!(sorted_cells(direct.location), sorted_cells(from));
        assert_eq!(direct.spin, Spin::Mini);

        let canonical_location = from.canonical_form();
        assert_eq!(direct.location.canonical_form(), canonical_location);
        let ordinary_lock = Placement {
            location: canonical_location,
            spin: Spin::None,
        };
        let direct_spin_lock = Placement {
            location: canonical_location,
            spin: Spin::Mini,
        };

        let disabled = find_moves_complete(&board, Piece::O, false);
        let enabled = find_moves_complete(&board, Piece::O, true);
        assert!(disabled.queue_exhausted && enabled.queue_exhausted);
        assert!(disabled
            .moves
            .iter()
            .any(|&(placement, _)| placement == ordinary_lock));
        assert!(enabled
            .moves
            .iter()
            .any(|&(placement, _)| placement == ordinary_lock));
        assert!(!disabled
            .moves
            .iter()
            .any(|&(placement, _)| placement == direct_spin_lock));
        assert_eq!(
            enabled
                .moves
                .iter()
                .filter(|&&(placement, _)| placement == direct_spin_lock)
                .count(),
            1,
            "the spin-distinct canonical O lock must survive exactly once"
        );
    }

    #[test]
    fn every_direct_t_row_preserves_the_none_mini_full_corner_boundary() {
        for rotation in ROTATIONS {
            let from = PieceLocation {
                piece: Piece::T,
                rotation,
                x: 4,
                y: 8,
            };
            let transition = direct_180_transition(Piece::T, rotation);
            for (row_index, row) in transition.rows[..transition.row_count as usize]
                .iter()
                .enumerate()
            {
                let target = direct_target(from, row.native_offset);
                let (front, back) = translated_t_corners(target);

                assert_eq!(
                    spin_for_single_t_attempt(
                        from,
                        row.native_offset,
                        row.fin_or_tst_override,
                        &[front[0], back[0]],
                    ),
                    Spin::None,
                    "two corners must not spin for {rotation:?} row {row_index}"
                );
                assert_eq!(
                    spin_for_single_t_attempt(
                        from,
                        row.native_offset,
                        row.fin_or_tst_override,
                        &[front[0], back[0], back[1]],
                    ),
                    Spin::Mini,
                    "a direct row must not upgrade three corners with one front for {rotation:?} row {row_index}"
                );
                assert_eq!(
                    spin_for_single_t_attempt(
                        from,
                        row.native_offset,
                        row.fin_or_tst_override,
                        &[front[0], front[1], back[0]],
                    ),
                    Spin::Full,
                    "two front corners must remain full for {rotation:?} row {row_index}"
                );
            }
        }
    }

    #[test]
    fn legacy_native_90_full_override_matches_every_preexisting_row_index() {
        for from in ROTATIONS {
            for to in [from.cw(), from.ccw()] {
                for (row_index, offset) in kicks(Piece::T, from, to).into_iter().enumerate() {
                    let expected = row_index == 4;
                    assert_eq!(
                        legacy_native_90_full_override(row_index),
                        expected,
                        "legacy native 90-degree metadata mismatch for {from:?}->{to:?} row {row_index} offset {offset:?}"
                    );
                }
            }
        }
    }
}

/// The (location, spin) pairs of `native_s2_witnesses_unsorted(board, piece, RootEntry::Sky)`, each once, for the
/// spike-stress search: its lock reads a witness's location and spin only, so the rotation source, kick index and
/// soft-drop count of each witness, and the root lock list the champion reads, are not built. The search is
/// `find_moves_in` with the Sky entry, the direct 180 and witnesses on, step for step: the same seeds, frontier,
/// soft-drop values (40 and above never stored), moves and recording conditions. Appended after the test module so
/// no line above it moved; compiled where `spike_stress` is.
#[cfg(any(not(target_arch = "wasm32"), feature = "spike-wasm"))]
pub(crate) fn native_s2_sky_lock_set(board: &Board, piece: Piece, out: &mut Vec<(PieceLocation, crate::native_s2::CanonicalSpin)>) {
    use crate::native_s2::CanonicalSpin;
    // Seen (location, spin): a table over rotation, x -4..=13, y -4..=43 (the lock's bounds) and spin, kept
    // between calls and cleared through the slots used.
    const SLOTS: usize = 4 * 18 * 48 * 3;
    thread_local! { static SEEN: std::cell::RefCell<Vec<bool>> = std::cell::RefCell::new(vec![false; SLOTS]); }
    let mut seen = SEEN.with(|t| std::mem::take(&mut *t.borrow_mut()));
    if seen.len() != SLOTS {
        seen = vec![false; SLOTS];
    }
    out.clear();
    let mut record = |location: PieceLocation, spin: CanonicalSpin| {
        assert!(location.piece == piece && (-4..=13).contains(&location.x) && (-4..=43).contains(&location.y),
            "lock outside the lock bounds");
        let s = ((location.rotation as usize * 18 + (location.x + 4) as usize) * 48 + (location.y + 4) as usize) * 3 + spin as usize;
        if !seen[s] {
            seen[s] = true;
            out.push((location, spin));
        }
    };
    let heights = column_heights(board);
    let walled = Board { cols: board.cols.map(|c| c | !0u64 << 40) };
    let mut collision_map = CollisionMaps::new(&walled, piece).with_ceiling(44);
    collision_map.canonical_rotation = true;
    // `PieceLocation::drop_distance(board)` from the collision map: a location the search holds is unobstructed, so
    // its cells lie below the walled row 40, where the walled board is the board; the map's bit y at column x is set
    // when the piece at (x, y) overlaps it or the floor (pivot y below 0 always does).
    let drop_distance = |l: PieceLocation| -> i8 {
        let below = collision_map.boards[l.rotation as usize][l.x as usize] & ((1u64 << l.y) - 1);
        let d = if below == 0 { l.y } else { l.y - 1 - (63 - below.leading_zeros() as i8) };
        #[cfg(test)]
        assert_eq!(d, l.drop_distance(board), "{l:?}");
        d
    };
    // `record_s2_rotation` with a sink: the move takes the evidence's spin, and a grounded one is recorded.
    let rotated = |record: &mut dyn FnMut(PieceLocation, CanonicalSpin), from: PieceLocation, mut mv: Placement| -> Placement {
        let offset = (mv.location.x - from.x, mv.location.y - from.y);
        let spin = sky_spin_from_evidence(&collision_map, board, mv.location, from.rotation, offset);
        mv.spin = match spin {
            CanonicalSpin::None => Spin::None,
            CanonicalSpin::Mini => Spin::Mini,
            CanonicalSpin::Normal => Spin::Full,
        };
        if drop_distance(mv.location) == 0 {
            record(mv.location, spin);
        }
        mv
    };
    let mut workspace = MOVEGEN_WORKSPACE.with(|slot| slot.borrow_mut().take()).unwrap_or_else(|| {
        Box::new(MovegenWorkspace { queue: Frontier::new(), values: PlacementTable::new(), underground_locks: PlacementTable::new() })
    });
    {
        let MovegenWorkspace { queue, values, .. } = &mut *workspace;
        for &rotation in &[Rotation::North, Rotation::East, Rotation::South, Rotation::West] {
            for x in 0..10 {
                let top = rotation.rotate_cells(piece.cells()).iter().map(|&(_, dy)| dy).max().unwrap_or(0);
                let mut location = PieceLocation { piece, rotation, x, y: 39 - top };
                if collision_map.obstructed(location) {
                    continue;
                }
                let distance = drop_distance(location);
                location.y -= distance;
                let mut update_position = update_position(queue, values, false, &heights);
                if let Some(mv) = shift(location, &collision_map, -1) {
                    if drop_distance(mv.location) == 0 { record(mv.location, CanonicalSpin::None); }
                    update_position(mv, distance as u32);
                }
                if let Some(mv) = shift(location, &collision_map, 1) {
                    if drop_distance(mv.location) == 0 { record(mv.location, CanonicalSpin::None); }
                    update_position(mv, distance as u32);
                }
                if let Some(mv) = sky_rotate(location, SkyTurn::Cw, &collision_map, board) {
                    let mv = rotated(&mut record, location, mv);
                    update_position(mv, distance as u32);
                }
                if let Some(mv) = sky_rotate(location, SkyTurn::Ccw, &collision_map, board) {
                    let mv = rotated(&mut record, location, mv);
                    update_position(mv, distance as u32);
                }
                if let Some(mv) = sky_rotate(location, SkyTurn::Half, &collision_map, board) {
                    let mv = rotated(&mut record, location, mv);
                    update_position(mv, distance as u32);
                }
                record(location, CanonicalSpin::None);
            }
        }
        while let Some(expand) = queue.pop() {
            if expand.soft_drops != values.get(&expand.mv).unwrap_or(40) {
                continue;
            }
            let drop_dist = drop_distance(expand.mv.location);
            let dropped = Placement {
                location: PieceLocation { y: expand.mv.location.y - drop_dist, ..expand.mv.location },
                spin: if drop_dist == 0 { expand.mv.spin } else { Spin::None },
            };
            if drop_dist > 0 {
                record(dropped.location, CanonicalSpin::None);
            }
            let mut update_position = update_position(queue, values, false, &heights);
            update_position(dropped, expand.soft_drops + drop_dist as u32);
            if let Some(mv) = shift(expand.mv.location, &collision_map, -1) {
                if drop_distance(mv.location) == 0 { record(mv.location, CanonicalSpin::None); }
                update_position(mv, expand.soft_drops);
            }
            if let Some(mv) = shift(expand.mv.location, &collision_map, 1) {
                if drop_distance(mv.location) == 0 { record(mv.location, CanonicalSpin::None); }
                update_position(mv, expand.soft_drops);
            }
            if let Some(mv) = sky_rotate(expand.mv.location, SkyTurn::Cw, &collision_map, board) {
                let mv = rotated(&mut record, expand.mv.location, mv);
                update_position(mv, expand.soft_drops);
            }
            if let Some(mv) = sky_rotate(expand.mv.location, SkyTurn::Ccw, &collision_map, board) {
                let mv = rotated(&mut record, expand.mv.location, mv);
                update_position(mv, expand.soft_drops);
            }
            if let Some(mv) = sky_rotate(expand.mv.location, SkyTurn::Half, &collision_map, board) {
                let mv = rotated(&mut record, expand.mv.location, mv);
                update_position(mv, expand.soft_drops);
            }
        }
        queue.clear();
        values.clear();
    }
    MOVEGEN_WORKSPACE.with(|slot| *slot.borrow_mut() = Some(workspace));
    for (location, spin) in out.iter() {
        seen[((location.rotation as usize * 18 + (location.x + 4) as usize) * 48 + (location.y + 4) as usize) * 3 + *spin as usize] = false;
    }
    SEEN.with(|t| *t.borrow_mut() = seen);
}

/// A turn of `native_s2_sky_lock_set`.
#[cfg(any(not(target_arch = "wasm32"), feature = "spike-wasm"))]
#[derive(Clone, Copy)]
enum SkyTurn {
    Cw,
    Ccw,
    Half,
}

/// `rotate_cw` / `rotate_ccw` / `rotate_180` for `native_s2_sky_lock_set` (decision-compatible speed work,
/// 2026-11-20). Its map is the Sky one: the board walled from row 40 with ceiling 44, and `canonical_rotation` on.
/// There a location is obstructed on the map exactly when it is obstructed on the board (`Board::occupied` treats
/// rows 40 and above, columns outside 0..10 and rows below 0 as filled, and every piece holds its pivot cell, so a
/// pivot at row 40 or above is obstructed both ways), so `rotate`'s two checks agree and the first kick free on the
/// map is the one taken. The move's spin is left `Spin::None`: the caller replaces it with the evidence's spin.
/// A test build checks each answer's location against the shared function.
#[cfg(any(not(target_arch = "wasm32"), feature = "spike-wasm"))]
fn sky_rotate(from: PieceLocation, turn: SkyTurn, collision_map: &CollisionMaps, board: &Board) -> Option<Placement> {
    let found = (|| {
        let target_rotation = match turn {
            SkyTurn::Cw => from.rotation.cw(),
            SkyTurn::Ccw => from.rotation.ccw(),
            SkyTurn::Half => from.rotation.flip(),
        };
        let attempt = |(dx, dy): (i8, i8)| {
            let target = PieceLocation { rotation: target_rotation, x: from.x + dx, y: from.y + dy, ..from };
            (!collision_map.obstructed(target)).then_some(target)
        };
        match turn {
            SkyTurn::Half => {
                let transition = direct_180_transition(from.piece, from.rotation);
                transition.rows.iter().take(transition.row_count as usize).find_map(|row| attempt(row.native_offset))
            }
            _ if from.piece == Piece::O => None,
            _ => kicks(from.piece, from.rotation, target_rotation).iter().find_map(|&offset| attempt(offset)),
        }
    })();
    #[cfg(test)]
    {
        let shared = match turn {
            SkyTurn::Cw => rotate_cw(from, collision_map, board),
            SkyTurn::Ccw => rotate_ccw(from, collision_map, board),
            SkyTurn::Half => rotate_180(from, collision_map, board),
        };
        assert_eq!(found, shared.map(|p| p.location), "{from:?}");
    }
    let _ = board;
    found.map(|location| Placement { location, spin: Spin::None })
}

/// `crate::native_s2::spin_from_evidence(board, target, true, from_rotation, kick_offset)` with the Sky map for the
/// stuck test (the map and the board agree on every location, see `sky_rotate`). A test build checks each answer.
#[cfg(any(not(target_arch = "wasm32"), feature = "spike-wasm"))]
fn sky_spin_from_evidence(collision_map: &CollisionMaps, board: &Board, target: PieceLocation, from_rotation: Rotation,
    kick_offset: (i8, i8)) -> crate::native_s2::CanonicalSpin {
    use crate::native_s2::CanonicalSpin;
    let spin = (|| {
        let stuck = [(1, 0), (-1, 0), (0, 1), (0, -1)]
            .iter()
            .all(|&(dx, dy)| collision_map.obstructed(PieceLocation { x: target.x + dx, y: target.y + dy, ..target }));
        if target.piece == Piece::T {
            let count = [(-1, -1), (1, -1), (-1, 1), (1, 1)]
                .iter()
                .filter(|&&(x, y)| board.occupied((target.x + x, target.y + y)))
                .count();
            if count >= 3 {
                let front = [(-1, 1), (1, 1)]
                    .iter()
                    .filter(|&&cell| {
                        let (x, y) = target.rotation.rotate_cell(cell);
                        board.occupied((target.x + x, target.y + y))
                    })
                    .count();
                let fin = matches!(from_rotation, Rotation::North | Rotation::South)
                    && ((target.rotation == Rotation::West && kick_offset == (1, -2))
                        || (target.rotation == Rotation::East && kick_offset == (-1, -2)));
                return if front == 2 || fin { CanonicalSpin::Normal } else { CanonicalSpin::Mini };
            }
        }
        if stuck { CanonicalSpin::Mini } else { CanonicalSpin::None }
    })();
    #[cfg(test)]
    assert_eq!(spin, crate::native_s2::spin_from_evidence(board, target, true, from_rotation, kick_offset), "{target:?}");
    spin
}
