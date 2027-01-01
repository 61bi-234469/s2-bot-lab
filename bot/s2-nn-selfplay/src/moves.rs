//! Every placement the match engine allows: from the engine's spawn pose, any sequence of shifts,
//! soft drops and SRS+ turns (180 included), then a lock on the ground. No gravity, lock delay or input speed.
//!
//! The search is a flood fill over (rotation, column) with one bit per pivot row, so a piece is followed through every
//! row it passes, not only from landing poses.
//!
//! A lock's identity is (HOLD used, the four cells, S2 spin). Its policy index uses one fixed pose for the cells: the
//! least rotation (North, West, South, East) that covers them, whichever pose the piece arrived in.
use crate::kicks::KICKS;
use cold_clear_2_s2::data::{Board, Piece, PieceLocation, Rotation};
use cold_clear_2_s2::native_s2::CanonicalSpin;

pub const PIECES: [Piece; 7] = [Piece::I, Piece::O, Piece::T, Piece::L, Piece::J, Piece::S, Piece::Z];
pub const ROTATIONS: [Rotation; 4] = [Rotation::North, Rotation::West, Rotation::South, Rotation::East];
pub const SPINS: [CanonicalSpin; 3] = [CanonicalSpin::None, CanonicalSpin::Mini, CanonicalSpin::Normal];
pub const POLICY: usize = 2 * 4 * 10 * 24 * 3;
const HOLD_STRIDE: usize = POLICY / 2;
/// Pivot rows with a policy index.
const POLICY_ROWS: usize = 24;
const ROWS: u32 = 40;
/// The engine spawns at y = 20 + 2.04: the pivot of every piece is column 4, row 21 (0-based), facing North.
const SPAWN: (usize, u32) = (4, 21);

fn up(mask: u64, dy: i8) -> u64 {
    if dy >= 0 { mask << dy } else { mask >> -dy }
}

pub fn spin_index(spin: CanonicalSpin) -> usize {
    match spin {
        CanonicalSpin::None => 0,
        CanonicalSpin::Mini => 1,
        CanonicalSpin::Normal => 2,
    }
}

/// The fixed pose for the cells `l` covers.
pub fn canonical(l: PieceLocation) -> PieceLocation {
    let sorted = |l: PieceLocation| {
        let mut c = l.cells();
        c.sort_unstable();
        c
    };
    let target = sorted(l);
    for rotation in ROTATIONS {
        let at = sorted(PieceLocation { piece: l.piece, rotation, x: 0, y: 0 });
        let (dx, dy) = (target[0].0 - at[0].0, target[0].1 - at[0].1);
        if at.iter().zip(target).all(|(a, t)| (a.0 + dx, a.1 + dy) == t) {
            return PieceLocation { piece: l.piece, rotation, x: dx, y: dy };
        }
    }
    unreachable!("a pose covers its own cells")
}

/// `canonical` as an offset per (piece, rotation): (rotation, dx, dy).
fn canonical_table() -> &'static [[(u8, i8, i8); 4]; 7] {
    static TABLE: std::sync::OnceLock<[[(u8, i8, i8); 4]; 7]> = std::sync::OnceLock::new();
    TABLE.get_or_init(|| {
        PIECES.map(|piece| {
            ROTATIONS.map(|rotation| {
                let c = canonical(PieceLocation { piece, rotation, x: 0, y: 0 });
                (c.rotation as u8, c.x, c.y)
            })
        })
    })
}

/// The number of a lock's fixed pose and spin, for pivot rows below `rows`.
fn pose_index_below(rows: usize, piece: Piece, rotation: usize, x: i32, y: i32, spin: usize) -> u16 {
    let (r, dx, dy) = canonical_table()[piece as usize][rotation];
    let (x, y) = (x + dx as i32, y + dy as i32);
    assert!((0..10).contains(&x) && (0..rows as i32).contains(&y), "lock outside the policy range: {piece:?} {rotation} {x} {y}");
    (((r as usize * 10 + x as usize) * rows + y as usize) * 3 + spin) as u16
}
/// Policy index of a lock without HOLD; a lock with HOLD adds `POLICY / 2`.
fn pose_index(piece: Piece, rotation: usize, x: i32, y: i32, spin: usize) -> u16 {
    pose_index_below(POLICY_ROWS, piece, rotation, x, y, spin)
}

pub fn policy_index(hold: bool, l: PieceLocation, spin: CanonicalSpin) -> u16 {
    pose_index(l.piece, l.rotation as usize, l.x as i32, l.y as i32, spin_index(spin)) + if hold { HOLD_STRIDE as u16 } else { 0 }
}

pub fn uses_hold(index: u16) -> bool {
    index as usize >= HOLD_STRIDE
}

pub fn decode(index: u16, piece: Piece) -> (PieceLocation, CanonicalSpin) {
    let i = index as usize % HOLD_STRIDE;
    let l = PieceLocation { piece, rotation: ROTATIONS[i / 720], x: (i / 72 % 10) as i8, y: (i / 3 % 24) as i8 };
    (l, SPINS[i % 3])
}

/// The pivot row `piece` spawns in, or None when it cannot. If the lock before it `cleared` lines, a piece whose spawn pose
/// is blocked rises to the first row where it fits (clutch).
pub fn spawn_row(board: &Board, piece: Piece, cleared: bool) -> Option<u32> {
    let cells = PieceLocation { piece, rotation: Rotation::North, x: SPAWN.0 as i8, y: 0 }.cells();
    let free = cells.iter().fold(u64::MAX, |m, &(x, dy)| m & up(!board.cols[x as usize] & ((1u64 << ROWS) - 1), -dy)) >> SPAWN.1;
    (free & 1 != 0 || cleared && free != 0).then(|| SPAWN.1 + free.trailing_zeros())
}

/// Whether `piece` spawns in its usual row, without rising.
pub fn spawns_as_usual(board: &Board, piece: Piece) -> bool {
    spawn_row(board, piece, false).is_some()
}

/// Appends the policy indices (HOLD not used) of every lock of `piece` on `board`, ascending, each once. For boards without a
/// cell in row 20 or above: higher up a lock may have no index, and that panics (`playable`).
pub fn locks(board: &Board, piece: Piece, out: &mut Vec<u16>) {
    let Some(spawn) = spawn_row(board, piece, false) else { return };
    let first = out.len();
    flood(board, piece, spawn, |r, x, y, spin| out.push(pose_index(piece, r, x, y, spin)));
    sort_from(out, first);
}

/// Every lock of `piece` on a board of any height, whether or not it has a policy index: appends the numbers of
/// `decode_tall`, ascending, each once. False when the piece cannot spawn (`spawn_row`).
pub fn every_lock(board: &Board, piece: Piece, cleared: bool, out: &mut Vec<u16>) -> bool {
    let Some(spawn) = spawn_row(board, piece, cleared) else { return false };
    let first = out.len();
    flood(board, piece, spawn, |r, x, y, spin| out.push(pose_index_below(ROWS as usize, piece, r, x, y, spin)));
    sort_from(out, first);
    true
}
/// `decode` for the numbers of `every_lock`.
pub fn decode_tall(index: u16, piece: Piece) -> (PieceLocation, CanonicalSpin) {
    let (i, rows) = (index as usize, ROWS as usize);
    (PieceLocation { piece, rotation: ROTATIONS[i / (30 * rows)], x: (i / (3 * rows) % 10) as i8, y: (i / 3 % rows) as i8 }, SPINS[i % 3])
}

/// `locks` on a board of any height, from the row `spawn_row` gives: appends the policy indices of the locks that have one,
/// and returns how many have none because their pivot is too high.
pub fn playable(board: &Board, piece: Piece, cleared: bool, out: &mut Vec<u16>) -> u32 {
    if board.cols.iter().all(|c| c >> 20 == 0) {
        // Nothing blocks the spawn, and a lock on such a board lies low enough.
        locks(board, piece, out);
        return 0;
    }
    let mut all = Vec::new();
    every_lock(board, piece, cleared, &mut all);
    let mut outside = 0;
    for index in all {
        let (l, spin) = decode_tall(index, piece);
        if (l.y as usize) < POLICY_ROWS { out.push(policy_index(false, l, spin)) } else { outside += 1 }
    }
    outside
}

fn sort_from(out: &mut Vec<u16>, first: usize) {
    out[first..].sort_unstable();
    let mut kept = first;
    for i in first..out.len() {
        if i == first || out[i] != out[kept - 1] {
            out[kept] = out[i];
            kept += 1;
        }
    }
    out.truncate(kept);
}

/// Hands `emit` every lock that `piece` reaches from its spawn pose in row `spawn`, as (rotation, column, row, spin) of the pose
/// it ends in. The same lock may come more than once.
fn flood(board: &Board, piece: Piece, spawn: u32, mut emit: impl FnMut(usize, i32, i32, usize)) {
    let open = board.cols.map(|c| !c & ((1u64 << ROWS) - 1));
    let mut free = [[0u64; 10]; 4];
    for (r, columns) in free.iter_mut().enumerate() {
        let cells = PieceLocation { piece, rotation: ROTATIONS[r], x: 0, y: 0 }.cells();
        for (x, f) in columns.iter_mut().enumerate() {
            *f = cells.iter().fold(u64::MAX, |m, &(dx, dy)| match open.get((x as i32 + dx as i32) as usize) {
                Some(&o) => m & up(o, -dy),
                None => 0,
            });
        }
    }
    let spawn = 1u64 << spawn;
    let mut reach = [[0u64; 10]; 4];
    let mut fresh = [[0u64; 10]; 4];
    // Poses a turn ends in. The Fin / TST kicks of T, which make a full spin, are kept apart in `fin`.
    let mut turned = [[0u64; 10]; 4];
    let mut fin = [[0u64; 10]; 4];
    reach[0][SPAWN.0] = spawn;
    fresh[0][SPAWN.0] = spawn;
    let mut work = true;
    while work {
        work = false;
        for r in 0..4 {
            for x in 0..10 {
                let mut n = std::mem::take(&mut fresh[r][x]);
                if n == 0 {
                    continue;
                }
                work = true;
                let mut falling = n;
                loop {
                    falling = (falling >> 1) & free[r][x] & !reach[r][x];
                    if falling == 0 {
                        break;
                    }
                    reach[r][x] |= falling;
                    n |= falling;
                }
                for x2 in [x.wrapping_sub(1), x + 1] {
                    if x2 < 10 {
                        let m = n & free[r][x2] & !reach[r][x2];
                        reach[r][x2] |= m;
                        fresh[r][x2] |= m;
                    }
                }
                for r2 in 0..4 {
                    let mut rest = n;
                    for &(dx, dy) in KICKS[piece as usize][r][r2] {
                        let x2 = (x as i32 + dx as i32) as usize;
                        if x2 >= 10 {
                            continue;
                        }
                        let to = up(rest, dy) & free[r2][x2];
                        rest &= !up(to, -dy);
                        // Engine kicks 23/03 by (1, -2) and 21/01 by (-1, -2).
                        let is_fin = piece == Piece::T && dy == -2 && (r == 0 || r == 2) && ((r2 == 1 && dx == 1) || (r2 == 3 && dx == -1));
                        if is_fin { fin[r2][x2] |= to } else { turned[r2][x2] |= to }
                        let m = to & !reach[r2][x2];
                        reach[r2][x2] |= m;
                        fresh[r2][x2] |= m;
                        if rest == 0 {
                            break;
                        }
                    }
                }
            }
        }
    }
    for r in 0..4 {
        for x in 0..10 {
            let f = free[r][x];
            let ground = reach[r][x] & !(f << 1);
            if ground == 0 {
                continue;
            }
            let side = |m: &[[u64; 10]; 4], x: usize| m[r].get(x).copied().unwrap_or(0);
            let moved = (reach[r][x] >> 1) | side(&reach, x.wrapping_sub(1)) | side(&reach, x + 1)
                | if r == 0 && x == SPAWN.0 { spawn } else { 0 };
            let stuck = !(side(&free, x.wrapping_sub(1)) | side(&free, x + 1) | (f >> 1));
            let mut each = |mut bits: u64, spin: usize| {
                while bits != 0 {
                    let y = bits.trailing_zeros() as i32;
                    bits &= bits - 1;
                    emit(r, x as i32, y, spin);
                }
            };
            each(ground & moved, 0);
            let mut spun = ground & (turned[r][x] | fin[r][x]);
            if piece == Piece::T {
                let mut rest = spun;
                while rest != 0 {
                    let y = rest.trailing_zeros() as i8;
                    let bit = rest & rest.wrapping_neg();
                    rest ^= bit;
                    let at = |c: (i8, i8)| board.occupied((x as i8 + c.0, y + c.1));
                    if [(-1, -1), (1, -1), (-1, 1), (1, 1)].iter().filter(|&&c| at(c)).count() < 3 {
                        continue;
                    }
                    spun ^= bit;
                    if [(-1, 1), (1, 1)].iter().all(|&c| at(ROTATIONS[r].rotate_cell(c))) {
                        each(bit, 2);
                    } else {
                        each(bit & fin[r][x], 2);
                        each(bit & turned[r][x], 1);
                    }
                }
            }
            each(spun & stuck, 1);
            each(spun & !stuck, 0);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn every_pose_shares_one_index_with_the_poses_of_the_same_cells() {
        for piece in PIECES {
            for rotation in ROTATIONS {
                let l = PieceLocation { piece, rotation, x: 4, y: 5 };
                let index = policy_index(true, l, CanonicalSpin::Mini);
                let (back, spin) = decode(index, piece);
                assert!(uses_hold(index) && spin == CanonicalSpin::Mini && back == canonical(l));
                let sorted = |l: PieceLocation| { let mut c = l.cells(); c.sort_unstable(); c };
                assert_eq!(sorted(back), sorted(l));
            }
        }
    }

    #[test]
    fn a_piece_is_followed_through_the_rows_it_falls_past() {
        // A shelf over columns 0..3 at row 5: the slot below it opens to the right only, above the floor of column 3.
        let mut board = Board { cols: [0; 10] };
        for x in 0..3 {
            board.cols[x] = 1 << 5 | 0b11;
        }
        let mut out = Vec::new();
        locks(&board, Piece::I, &mut out);
        let under = policy_index(false, PieceLocation { piece: Piece::I, rotation: Rotation::North, x: 1, y: 2 }, CanonicalSpin::None);
        assert!(out.contains(&under));
    }

    /// A pile of random cells up to a random height; rows are not full.
    fn pile(r: &mut crate::trace::Random, height: usize) -> Board {
        let mut board = Board { cols: [0; 10] };
        for y in 0..height {
            for x in 0..10 { if r.below(5) > 0 { board.cols[x] |= 1 << y } }
            board.cols[r.below(10)] &= !(1 << y);
        }
        board
    }

    #[test]
    fn a_low_board_has_the_same_locks_by_both_ways() {
        let mut r = crate::trace::Random(21);
        for n in 0..600 {
            let board = pile(&mut r, n % 21);
            for piece in PIECES {
                let (mut low, mut all, mut any) = (Vec::new(), Vec::new(), Vec::new());
                locks(&board, piece, &mut low);
                assert!(every_lock(&board, piece, n % 2 == 0, &mut all));
                let from_all: Vec<u16> = all.iter().map(|&i| { let (l, spin) = decode_tall(i, piece); assert!(l.y < 24 && l == canonical(l)); policy_index(false, l, spin) }).collect();
                assert_eq!((playable(&board, piece, n % 2 == 0, &mut any), &from_all, &any), (0, &low, &low));
            }
        }
    }

    #[test]
    fn a_blocked_spawn_rises_only_after_a_clear() {
        let mut board = Board { cols: [0; 10] };
        assert_eq!(PIECES.map(|p| spawn_row(&board, p, false)), [Some(21); 7]);
        // Every piece spawns with a cell in column 4, row 21.
        board.cols[4] = (1 << 22) - 1;
        assert_eq!(PIECES.map(|p| spawn_row(&board, p, false)), [None; 7]);
        assert_eq!(PIECES.map(|p| spawn_row(&board, p, true)), [Some(22); 7]);
        // A roof over it: the first row where the piece fits is above that.
        board.cols[4] |= 1 << 23;
        assert_eq!([Piece::I, Piece::T, Piece::O].map(|p| spawn_row(&board, p, true)), [Some(22), Some(24), Some(24)]);
        // And there may be none.
        board.cols[4] = (1 << 40) - 1;
        assert_eq!(PIECES.map(|p| spawn_row(&board, p, true)), [None; 7]);
        let mut out = Vec::new();
        assert!(!every_lock(&board, Piece::T, true, &mut out) && playable(&board, Piece::T, true, &mut out) == 0 && out.is_empty());
    }

    #[test]
    fn locks_too_high_for_an_index_are_left_out_and_counted() {
        let (mut r, mut seen) = (crate::trace::Random(22), [0; 3]);
        for n in 0..900 {
            let mut board = pile(&mut r, 18 + n % 12);
            // Room to spawn in, over most of them.
            if n % 4 > 0 { for x in 3..7 { board.cols[x] &= !(0b1111 << 20) } }
            let cleared = n % 8 < 4;
            for piece in PIECES {
                let (mut all, mut out) = (Vec::new(), vec![7]);
                let spawned = every_lock(&board, piece, cleared, &mut all);
                let outside = playable(&board, piece, cleared, &mut out);
                assert_eq!((spawned, out[0]), (spawn_row(&board, piece, cleared).is_some(), 7));
                assert_eq!(out.len() - 1 + outside as usize, all.len());
                assert!(out[1..].windows(2).all(|w| w[0] < w[1]) && all.windows(2).all(|w| w[0] < w[1]));
                assert!(spawned != all.is_empty(), "a piece that spawns can lock");
                seen[0] += usize::from(!spawned);
                seen[1] += usize::from(outside > 0 && out.len() > 1);
                seen[2] += usize::from(outside > 0 && out.len() == 1);
            }
        }
        assert!(seen.iter().all(|&n| n > 50), "{seen:?}");
    }
}
