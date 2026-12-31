use std::cmp::Ordering;
use std::collections::BinaryHeap;

use ahash::AHashMap;

use crate::data::*;

/// The north origin row (from 0) where TETR.IO spawns a piece: its cells are on rows 21 and 22, the I on row 21.
const REAL_SPAWN_Y: i8 = 21;

/// `real_spawn_entry` (opt-in, not in the original): on a board too high for the fast mode the piece starts where
/// TETR.IO spawns it, with no other row to fall back to, and may use every row of the 40-row board. A lower board
/// gives the original list: every column is open above it. `false` is the original generator.
pub fn find_moves(board: &Board, piece: Piece, real_spawn_entry: bool) -> Vec<(Placement, u32)> {
    puffin::profile_function!();
    let mut queue = BinaryHeap::new();
    let mut values = AHashMap::new();
    let mut underground_locks = AHashMap::new();
    let mut locks = Vec::with_capacity(64);
    let fast_mode = board.cols.iter().all(|&c| c.leading_zeros() > 64 - 16);
    let real_spawn = real_spawn_entry && !fast_mode;
    let collision_map = if real_spawn {
        // Row 40 and above are walls.
        let walled = Board { cols: board.cols.map(|c| c | !0u64 << 40) };
        CollisionMaps::new(&walled, piece, 40)
    } else {
        CollisionMaps::new(board, piece, 20)
    };

    if fast_mode {
        for &rotation in &[
            Rotation::North,
            Rotation::East,
            Rotation::South,
            Rotation::West,
        ] {
            for x in 0..10 {
                let mut location = PieceLocation {
                    piece,
                    rotation,
                    x,
                    y: 19,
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
                    update_position(&mut queue, &mut values, fast_mode, board);

                if let Some(mv) = shift(location, &collision_map, -1) {
                    update_position(mv, distance as u32);
                }
                if let Some(mv) = shift(location, &collision_map, 1) {
                    update_position(mv, distance as u32);
                }
                if let Some(mv) = rotate_cw(location, &collision_map, board) {
                    update_position(mv, distance as u32);
                }
                if let Some(mv) = rotate_ccw(location, &collision_map, board) {
                    update_position(mv, distance as u32);
                }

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
            y: if real_spawn { REAL_SPAWN_Y } else { 19 },
        };
        if collision_map.obstructed(spawned) {
            spawned.y += 1;
            if real_spawn || collision_map.obstructed(spawned) {
                return vec![];
            }
        }
        let spawned = Placement {
            location: spawned,
            spin: Spin::None,
        };
        queue.push(Intermediate {
            soft_drops: 0,
            mv: spawned,
        });
        values.insert(spawned, 0);
    }

    while let Some(expand) = queue.pop() {
        if expand.soft_drops != values.get(&expand.mv).copied().unwrap_or(40) {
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

        let sds = underground_locks
            .entry(Placement {
                location: dropped.location.canonical_form(),
                ..dropped
            })
            .or_insert(expand.soft_drops);
        *sds = expand.soft_drops.min(*sds);

        let mut update_position = update_position(&mut queue, &mut values, fast_mode, board);

        update_position(dropped, expand.soft_drops + drop_dist as u32);

        if let Some(mv) = shift(expand.mv.location, &collision_map, -1) {
            update_position(mv, expand.soft_drops);
        }
        if let Some(mv) = shift(expand.mv.location, &collision_map, 1) {
            update_position(mv, expand.soft_drops);
        }
        if let Some(mv) = rotate_cw(expand.mv.location, &collision_map, board) {
            update_position(mv, expand.soft_drops);
        }
        if let Some(mv) = rotate_ccw(expand.mv.location, &collision_map, board) {
            update_position(mv, expand.soft_drops);
        }
    }

    let mut underground: Vec<_> = underground_locks.into_iter().collect();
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
    locks
}

fn update_position<'a>(
    queue: &'a mut BinaryHeap<Intermediate>,
    values: &'a mut AHashMap<Placement, u32>,
    fast_mode: bool,
    board: &'a Board,
) -> impl FnMut(Placement, u32) + 'a {
    move |target: Placement, soft_drops: u32| {
        if fast_mode && target.location.above_stack(board) {
            return;
        }
        let prev_sds = values.entry(target).or_insert(40);
        if soft_drops < *prev_sds {
            *prev_sds = soft_drops;
            queue.push(Intermediate {
                soft_drops,
                mv: target,
            });
        }
    }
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
            .copied(),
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
            .copied(),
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
    kicks: impl Iterator<Item = (i8, i8)>,
) -> Option<Placement> {
    for (i, (dx, dy)) in kicks.enumerate() {
        let target = PieceLocation {
            x: unkicked.x + dx,
            y: unkicked.y + dy,
            ..unkicked
        };
        if collision_map.obstructed(target) {
            continue;
        }

        let spin;
        if target.piece != Piece::T {
            let stuck: usize = [(1, 0), (-1, 0), (0, 1), (0, -1)]
                .iter()
                .filter(|&&(cx, cy)| 
                    collision_map.obstructed( PieceLocation {
                        x: target.x + cx,
                        y: target.y + cy,
                        ..target
                    })
                ).count();
            if stuck == 4 {
                spin = Spin::Mini;
            }
            else {
                spin = Spin::None;
            }
        } else {
            let corners: usize = [(-1, -1), (1, -1), (-1, 1), (1, 1)]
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
            } else if mini_corners == 2 || i == 4 {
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

#[derive(Clone, Copy, Debug, Eq)]
struct Intermediate {
    mv: Placement,
    soft_drops: u32,
}

impl PartialEq for Intermediate {
    fn eq(&self, other: &Intermediate) -> bool {
        self.soft_drops == other.soft_drops
    }
}

impl Ord for Intermediate {
    fn cmp(&self, other: &Intermediate) -> Ordering {
        self.soft_drops.cmp(&other.soft_drops)
    }
}

impl PartialOrd for Intermediate {
    fn partial_cmp(&self, other: &Intermediate) -> Option<Ordering> {
        Some(self.cmp(other))
    }
}

struct CollisionMaps {
    boards: [[u64; 10]; 4],
    /// The first row that no piece may have its origin on: 20 in the original.
    ceiling: i8,
}

impl CollisionMaps {
    fn new(board: &Board, piece: Piece, ceiling: i8) -> Self {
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
        CollisionMaps { boards, ceiling }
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

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashSet;

    const PIECES: [Piece; 7] = [Piece::I, Piece::O, Piece::T, Piece::L, Piece::J, Piece::S, Piece::Z];

    /// The final cells reachable from where TETR.IO spawns `piece`, by plain search with the cells themselves:
    /// one step left or right, one turn, or a drop to the ground, which are the moves of the generator.
    fn flood(board: &Board, piece: Piece) -> HashSet<PieceLocation> {
        let spawn = PieceLocation { piece, rotation: Rotation::North, x: 4, y: 21 };
        let mut locks = HashSet::new();
        if spawn.obstructed(board) {
            return locks;
        }
        let mut seen = HashSet::from([spawn]);
        let mut stack = vec![spawn];
        while let Some(at) = stack.pop() {
            let mut next = vec![];
            for dx in [-1, 1] {
                next.push(PieceLocation { x: at.x + dx, ..at });
            }
            if piece != Piece::O {
                for to in [at.rotation.cw(), at.rotation.ccw()] {
                    let turned = kicks(piece, at.rotation, to).iter()
                        .map(|&(dx, dy)| PieceLocation { rotation: to, x: at.x + dx, y: at.y + dy, ..at })
                        .find(|to| !to.obstructed(board));
                    next.extend(turned);
                }
            }
            let mut ground = at;
            while !(PieceLocation { y: ground.y - 1, ..ground }).obstructed(board) {
                ground.y -= 1;
            }
            locks.insert(ground.canonical_form());
            next.push(ground);
            for to in next {
                if !to.obstructed(board) && seen.insert(to) {
                    stack.push(to);
                }
            }
        }
        locks
    }

    /// Boards with holes and overhangs, most of them higher than row 15 and many higher than row 20.
    fn boards() -> Vec<Board> {
        let mut state = 0x9E37_79B9_7F4A_7C15_u64;
        let mut random = move |n: u64| {
            state ^= state << 13;
            state ^= state >> 7;
            state ^= state << 17;
            state % n
        };
        (0..400)
            .map(|_| {
                let (base, spread) = (random(12) + 8, random(8) + 1);
                let mut cols = [0u64; 10];
                for col in &mut cols {
                    let height = base + random(spread);
                    *col = (1 << height) - 1;
                    for _ in 0..random(4) {
                        *col &= !(1 << random(height));
                    }
                }
                Board { cols }
            })
            .collect()
    }

    fn high(board: &Board) -> bool {
        board.cols.iter().any(|c| c >> 15 != 0)
    }

    #[test]
    fn real_spawn_entry_reaches_what_a_plain_search_from_the_real_spawn_reaches() {
        let (mut compared, mut above_row_20) = (0, 0);
        for board in boards().iter().filter(|board| high(board)) {
            for piece in PIECES {
                let moves = find_moves(board, piece, true);
                let found: HashSet<_> = moves.iter().map(|(mv, _)| mv.location).collect();
                assert_eq!(found, flood(board, piece), "{:?} on {:?}", piece, board);
                compared += 1;
                above_row_20 += moves.iter().any(|(mv, _)| mv.location.cells().iter().any(|&(_, y)| y >= 20)) as usize;
            }
        }
        assert!(compared > 1000 && above_row_20 > 200, "{} lists, {} with a cell above row 20", compared, above_row_20);
    }

    #[test]
    fn a_low_board_gives_the_original_list_either_way() {
        let low: Vec<_> = boards().into_iter().filter(|board| !high(board)).collect();
        assert!(low.len() > 20, "{}", low.len());
        for board in low {
            for piece in PIECES {
                assert_eq!(find_moves(&board, piece, true), find_moves(&board, piece, false));
            }
        }
    }

    #[test]
    fn with_both_entries_free_the_lists_differ_in_the_soft_drop_distance_alone() {
        // Nothing above row 16: from either entry a piece reaches every column and turn, so the same final placements with the
        // same spins. A placement that needs a soft drop counts it from the entry, which is two rows higher.
        let clear: Vec<_> = boards().into_iter().filter(|board| high(board) && board.cols.iter().all(|c| c >> 17 == 0)).collect();
        assert!(clear.len() > 20, "{}", clear.len());
        let (mut soft, mut spins) = (0, 0);
        for board in clear {
            for piece in PIECES {
                let original = find_moves(&board, piece, false);
                let higher: Vec<_> = original.iter().map(|&(mv, drops)| (mv, if drops == 0 { 0 } else { drops + 2 })).collect();
                assert_eq!(find_moves(&board, piece, true), higher, "{:?} on {:?}", piece, board);
                soft += original.iter().filter(|(_, drops)| *drops > 0).count();
                spins += original.iter().filter(|(mv, _)| mv.spin != Spin::None).count();
            }
        }
        assert!(soft > 100 && spins > 20, "{} soft drops, {} spins", soft, spins);
    }

    #[test]
    fn the_entry_row_decides_whether_a_piece_has_a_move() {
        // Full up to `height` in every column but the first.
        let stack = |height: u32| {
            let mut cols = [(1u64 << height) - 1; 10];
            cols[0] = 0;
            Board { cols }
        };
        for piece in PIECES {
            // The original starts on row 19 only: no origin may be on row 20 or above.
            assert!(!find_moves(&stack(19), piece, false).is_empty());
            assert_eq!(find_moves(&stack(20), piece, false).is_empty(), true);
            assert!(find_moves(&stack(21), piece, false).is_empty());
            // The real spawn needs its own cells only: rows 21 and 22.
            assert!(!find_moves(&stack(21), piece, true).is_empty());
            assert!(find_moves(&stack(22), piece, true).is_empty());
        }
    }
}
