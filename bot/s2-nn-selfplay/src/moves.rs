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

/// Policy index of a lock without HOLD; a lock with HOLD adds `POLICY / 2`.
fn pose_index(piece: Piece, rotation: usize, x: i32, y: i32, spin: usize) -> u16 {
    let (r, dx, dy) = canonical_table()[piece as usize][rotation];
    let (x, y) = (x + dx as i32, y + dy as i32);
    assert!((0..10).contains(&x) && (0..24).contains(&y), "lock outside the policy range: {piece:?} {rotation} {x} {y}");
    (((r as usize * 10 + x as usize) * 24 + y as usize) * 3 + spin) as u16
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

/// Appends the policy indices (HOLD not used) of every lock of `piece` on `board`, ascending, each once.
pub fn locks(board: &Board, piece: Piece, out: &mut Vec<u16>) {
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
    let spawn = 1u64 << SPAWN.1;
    if free[0][SPAWN.0] & spawn == 0 {
        return;
    }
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
    let first = out.len();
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
            let mut emit = |mut bits: u64, spin: usize| {
                while bits != 0 {
                    let y = bits.trailing_zeros() as i32;
                    bits &= bits - 1;
                    out.push(pose_index(piece, r, x as i32, y, spin));
                }
            };
            emit(ground & moved, 0);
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
                        emit(bit, 2);
                    } else {
                        emit(bit & fin[r][x], 2);
                        emit(bit & turned[r][x], 1);
                    }
                }
            }
            emit(spun & stuck, 1);
            emit(spun & !stuck, 0);
        }
    }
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
}
