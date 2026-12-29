//! The S2 match that the network was trained in: `advanceBotMatch` (src-js/bot-match-controller.mjs) in the
//! simultaneous mode, 60 frames per lock, no added garbage delay. The clear, attack, garbage queue, hole RNG and
//! multiplier are the bot's own ports; this file only puts them in the JS order. The JS Simulator
//! is the authority for every rule here.
use crate::moves;
use crate::trace::Random;
use cold_clear_2_s2::data::{Board, Piece, PieceLocation};
use cold_clear_2_s2::native_s2::{attack, CanonicalSpin, Chain, Clear};
use cold_clear_2_s2::spike_stress::{insert_garbage_row, GarbageQueue, Multiplier, Packet, Rng};

/// The seeds of the JS Simulator that are played here end before this one.
const SEED_END: u32 = 1_000_000;
pub const FRAMES_PER_LOCK: i64 = 60;
pub const MAX_LOCKS: usize = 500;
pub const VISIBLE_NEXT: usize = 14;
/// Locks of a side whose sent rows are part of the network input.
pub const SENT_HISTORY: usize = 8;
const GARBAGE_SPEED: i64 = 20;
const GARBAGE_CAP: u32 = 8;
const QUEUE_MIN: usize = 28;
const GARBAGE_SEED: u64 = 123_456_789;

/// Board, chain and garbage of one side.
#[derive(Clone, Debug, PartialEq)]
pub struct Core {
    pub board: Board,
    pub g: Board,
    pub chain: Chain,
    pub garbage: GarbageQueue,
    pub frame: i64,
    pub pieces: u64,
}

#[derive(Clone, Debug, PartialEq)]
pub struct LockResult {
    pub clear: Clear,
    pub attack: u32,
    pub sent: u32,
    pub cancelled: u32,
    /// Hole column of each row that rose, in order.
    pub holes: Vec<u8>,
}

impl Core {
    pub fn new(garbage: GarbageQueue) -> Self {
        let empty = Board { cols: [0; 10] };
        Self { board: empty, g: empty, chain: Chain { combo: 0, b2b: 0 }, garbage, frame: 0, pieces: 0 }
    }

    pub fn topped_out(&self) -> bool {
        self.board.cols.iter().any(|c| c >> 20 != 0)
    }

    /// Rows that rise if the next lock clears nothing: `GarbageQueue::tank` without its hole columns.
    pub fn due(&self) -> u32 {
        self.garbage.packets.iter().filter(|p| p.frame + GARBAGE_SPEED <= self.frame).map(|p| p.amount).sum::<u32>().min(GARBAGE_CAP)
    }

    /// One lock at the current frame, garbage included; the clock then moves to the next lock.
    pub fn lock(&mut self, l: PieceLocation, spin: CanonicalSpin, multiplier: f64) -> LockResult {
        debug_assert!(!l.obstructed(&self.board) && l.drop_distance(&self.board) == 0);
        self.board.place(l);
        let rows = self.board.line_clears();
        let cleared_any_g = self.g.cols.iter().any(|g| g & rows != 0);
        self.board.remove_lines(rows);
        self.g.remove_lines(rows);
        let clear = Clear { lines: rows.count_ones(), spin, perfect_clear: rows != 0 && self.board.cols == [0; 10], cleared_any_g };
        let (chain, a) = attack(self.chain, clear, multiplier).expect("attack in range");
        self.chain = Chain { combo: chain.combo_after, b2b: chain.b2b_after };
        let (mut sent, mut cancelled, mut rest) = (0, 0, a.outgoing_before_cancel);
        for chunk in a.surge_chunks.into_iter().chain([a.after_rounding, a.perfect_clear_bonus]).filter(|&n| n > 0) {
            let (left, c) = self.garbage.cancel(chunk, self.pieces);
            cancelled += c;
            rest -= chunk;
            if left > 0 {
                // The first chunk that gets through ends the cancelling; later chunks go out whole.
                sent = left + rest;
                break;
            }
        }
        let holes = if clear.lines == 0 { self.garbage.tank(self.frame) } else { Vec::new() };
        for &hole in &holes {
            insert_garbage_row(&mut self.board, &mut self.g, hole);
        }
        self.frame += FRAMES_PER_LOCK;
        self.pieces += 1;
        LockResult { clear, attack: a.outgoing_before_cancel, sent, cancelled, holes }
    }
}

/// Which game of this crate's own it is. Such a game uses no seed of the JS Simulator.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Deal {
    /// What the game is for: self-play, or one of the measurements.
    pub purpose: u32,
    pub generation: u32,
    /// The game, or the pair whose two games share pieces and holes on each side of the board.
    pub game: u32,
}
/// One random stream per kind, game and side; none can tell anything about another.
#[derive(Clone, Copy)]
pub enum Kind {
    Pieces = 1,
    Holes = 2,
    Noise = 3,
    Pick = 4,
    /// Which moves of a capped self-play side think in full, and which of those are drawn late.
    Cap = 5,
}
impl Deal {
    pub fn stream(&self, kind: Kind, side: usize) -> Random {
        Random([kind as u64, self.purpose as u64, self.generation as u64, self.game as u64, side as u64].iter()
            .fold(0x5332_4e4e, |h, &v| Random(h ^ v.wrapping_mul(0xd6e8_feb8_6659_fd93)).next()))
    }
}

/// The source of a side's pieces.
#[derive(Clone, Debug, PartialEq)]
pub(crate) enum Bag {
    /// `extendSeededQueue` of cc2-gui/game.mjs.
    Js(u32),
    Own(Random),
}
impl Bag {
    fn deal(&mut self, out: &mut Vec<Piece>) {
        let mut bag = moves::PIECES;
        match self {
            Bag::Js(seed) => {
                *seed = seed.wrapping_mul(1_664_525).wrapping_add(1_013_904_223);
                let mut v = *seed;
                for i in (1..bag.len()).rev() {
                    v ^= v << 13;
                    v ^= v >> 17;
                    v ^= v << 5;
                    bag.swap(i, v as usize % (i + 1));
                }
            }
            Bag::Own(random) => (1..bag.len()).rev().for_each(|i| bag.swap(i, random.below(i + 1))),
        }
        out.extend(bag);
    }
    /// Another state, for the tests of what a bot may not see.
    pub(crate) fn scramble(&mut self, by: u64) {
        match self {
            Bag::Js(seed) => *seed ^= by as u32,
            Bag::Own(random) => random.0 ^= by,
        }
    }
}

#[derive(Clone, Debug, PartialEq)]
pub struct Side {
    pub core: Core,
    pub queue: Vec<Piece>,
    pub hold: Option<Piece>,
    pub(crate) bag: Bag,
    /// Sent rows of the last `SENT_HISTORY` locks, newest first.
    pub sent: [u32; SENT_HISTORY],
}

impl Side {
    fn new(bag: Bag, holes: u64) -> Self {
        let mut side = Self {
            core: Core::new(GarbageQueue { packets: Vec::new(), rng: Rng::new(holes), last_column: None, has_changed_column: false, sent: 0, received: 0 }),
            queue: Vec::new(),
            hold: None,
            bag,
            sent: [0; SENT_HISTORY],
        };
        for _ in 0..12 {
            side.bag.deal(&mut side.queue);
        }
        side
    }

    fn refill(&mut self) {
        while self.queue.len() < QUEUE_MIN {
            self.deal_more();
        }
    }
    pub fn deal_more(&mut self) {
        self.bag.deal(&mut self.queue);
    }
    /// Draws anew what the side itself does not see: the pieces behind its NEXT, those of a bag it sees in part first, and
    /// the columns of the rows that have not risen. A packet that rose in part keeps its column, which the board shows.
    fn redraw(&mut self, mut pieces: Random, holes: u64) {
        // The queue ends with a whole bag.
        let (seen, rest) = (VISIBLE_NEXT + 1, (self.queue.len() - VISIBLE_NEXT - 1) % 7);
        self.queue.truncate(seen + rest);
        (1..rest).rev().for_each(|i| self.queue.swap(seen + i, seen + pieces.below(i + 1)));
        self.bag = Bag::Own(pieces);
        self.refill();
        let garbage = &mut self.core.garbage;
        garbage.rng = Rng::new(holes);
        // The queue changes its column when a packet ends, and clears this mark when a row rises.
        if garbage.has_changed_column {
            garbage.last_column = Some((garbage.rng.next_float() * 10.0) as u8);
        }
    }

    /// The piece a move plays, or None when it is not available.
    pub fn piece(&self, hold: bool) -> Option<Piece> {
        piece_of(&self.queue, 0, self.hold, hold)
    }

    pub fn legal(&self, out: &mut Vec<u16>) {
        legal(&self.core.board, &self.queue, 0, self.hold, out);
    }

    /// The caller has checked that `index` is legal.
    pub fn play(&mut self, index: u16, multiplier: f64) -> LockResult {
        let hold = moves::uses_hold(index);
        let (l, spin) = moves::decode(index, self.piece(hold).expect("a piece to play"));
        let result = self.core.lock(l, spin, multiplier);
        let (used, held) = advance_pieces(&self.queue, 0, self.hold, hold);
        self.queue.drain(..used);
        self.hold = held;
        self.sent.rotate_right(1);
        self.sent[0] = result.sent;
        result
    }
}

pub fn piece_of(queue: &[Piece], at: usize, held: Option<Piece>, hold: bool) -> Option<Piece> {
    let current = queue.get(at).copied()?;
    if hold { held.or_else(|| queue.get(at + 1).copied()) } else { Some(current) }
}

/// (pieces taken from the queue, new HOLD) of a move.
pub fn advance_pieces(queue: &[Piece], at: usize, held: Option<Piece>, hold: bool) -> (usize, Option<Piece>) {
    match (hold, held) {
        (false, _) => (1, held),
        (true, Some(_)) => (1, Some(queue[at])),
        (true, None) => (2, Some(queue[at])),
    }
}

/// Policy indices of every legal move, ascending.
pub fn legal(board: &Board, queue: &[Piece], at: usize, held: Option<Piece>, out: &mut Vec<u16>) {
    out.clear();
    if let Some(piece) = piece_of(queue, at, held, false) {
        moves::locks(board, piece, out);
    }
    if let Some(piece) = piece_of(queue, at, held, true) {
        let first = out.len();
        moves::locks(board, piece, out);
        for index in &mut out[first..] {
            *index += (moves::POLICY / 2) as u16;
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum End {
    /// The winning side.
    TopOut(usize),
    DoubleTopOut,
    LockCap,
}

#[derive(Clone, Debug, PartialEq)]
pub struct Game {
    pub seed: u32,
    pub sides: [Side; 2],
    pub round: usize,
}

impl Game {
    pub fn new(seed: u32) -> Self {
        Self::with_holes(seed, [false; 2])
    }

    /// Every game of the JS Simulator draws both sides' hole columns from one fixed seed, so a network can learn the
    /// columns by heart. A side marked `fresh` gets a stream of its own instead, set by the game's seed and the side.
    pub fn with_holes(seed: u32, fresh: [bool; 2]) -> Self {
        assert!(seed < SEED_END, "seed {seed} is past the last one played here");
        let holes = |side: usize| {
            if !fresh[side] { return GARBAGE_SEED }
            // SplitMix64, so that neighbouring seeds give unrelated streams.
            let mut z = ((seed as u64) << 1 | side as u64).wrapping_add(1).wrapping_mul(0x9e37_79b9_7f4a_7c15);
            z = (z ^ z >> 30).wrapping_mul(0xbf58_476d_1ce4_e5b9);
            z = (z ^ z >> 27).wrapping_mul(0x94d0_49bb_1331_11eb);
            z ^ z >> 31
        };
        Self { seed, sides: [Side::new(Bag::Js(seed), holes(0)), Side::new(Bag::Js(seed ^ 0x9e37_79b9), holes(1))], round: 0 }
    }

    /// A game of this crate's own.
    pub fn dealt(deal: Deal) -> Self {
        let side = |s| Side::new(Bag::Own(deal.stream(Kind::Pieces, s)), deal.stream(Kind::Holes, s).next());
        Self { seed: deal.game, sides: [side(0), side(1)], round: 0 }
    }

    /// The same position for both sides' eyes, with a future of `deal`'s own.
    pub fn forked(mut self, deal: Deal) -> Self {
        for (s, side) in self.sides.iter_mut().enumerate() {
            side.redraw(deal.stream(Kind::Pieces, s), deal.stream(Kind::Holes, s).next());
        }
        self
    }

    /// One round of legal moves; anything else is a bug in the caller and panics.
    pub fn play(&mut self, moves: [u16; 2], multiplier: &mut Multiplier) -> ([LockResult; 2], Option<End>) {
        let mut legal = Vec::new();
        for (side, index) in self.sides.iter().zip(moves) {
            side.legal(&mut legal);
            assert!(legal.binary_search(&index).is_ok(), "illegal move {index} (seed {}, round {})", self.seed, self.round);
        }
        self.play_saved(moves, multiplier)
    }

    /// `play` without the legality check, for saved bot games only: a few of their moves have no input sequence in the
    /// engine (`convert` counts them), and the match adapter that recorded them checked the final pose alone.
    ///
    /// Both sides lock, then what each sent joins the other's queue. A finished match deals no more pieces.
    pub fn play_saved(&mut self, moves: [u16; 2], multiplier: &mut Multiplier) -> ([LockResult; 2], Option<End>) {
        let m = multiplier.at(self.sides[0].core.frame);
        let results = [self.sides[0].play(moves[0], m), self.sides[1].play(moves[1], m)];
        for (i, r) in results.iter().enumerate() {
            if r.sent > 0 {
                let target = &mut self.sides[1 - i].core;
                let frame = target.frame;
                target.garbage.packets.push(Packet { amount: r.sent, frame });
            }
        }
        self.round += 1;
        let end = match (self.sides[0].core.topped_out(), self.sides[1].core.topped_out()) {
            (true, true) => Some(End::DoubleTopOut),
            (true, false) => Some(End::TopOut(1)),
            (false, true) => Some(End::TopOut(0)),
            (false, false) if self.round >= MAX_LOCKS => Some(End::LockCap),
            _ => None,
        };
        if end.is_none() {
            for side in &mut self.sides {
                side.refill();
            }
        }
        (results, end)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::{HashMap, HashSet};

    /// The deals of this crate's own games are fair, and no two games share one.
    #[test]
    fn own_deals_are_fair_and_apart() {
        let deal = |purpose, generation, game| Deal { purpose, generation, game };
        assert_eq!(Game::dealt(deal(1, 1, 5)), Game::dealt(deal(1, 1, 5)));
        // Every key and side has pieces and holes of its own.
        let (mut queues, mut holes, mut n) = (HashSet::new(), HashSet::new(), 0);
        for purpose in 1..4 {
            for generation in 0..4 {
                for game in 0..500 {
                    for side in Game::dealt(deal(purpose, generation, game)).sides {
                        assert!(side.queue.chunks(7).all(|bag| bag.iter().map(|&p| p as u8).collect::<HashSet<_>>().len() == 7));
                        queues.insert(side.queue.iter().map(|&p| p as u8).collect::<Vec<_>>());
                        holes.insert(side.core.garbage.rng.value);
                        n += 1;
                    }
                }
            }
        }
        assert_eq!(queues.len(), n);
        assert!(holes.len() > n - 5, "{} hole streams of {n}", holes.len());
        // A million bags over the 5,040 orders: chi-square has mean 5,039 and standard deviation 100.
        let mut count: HashMap<Vec<u8>, f64> = HashMap::new();
        for game in 0..100_000 {
            let (mut bag, mut out) = (Bag::Own(deal(9, 9, game).stream(Kind::Pieces, 0)), Vec::new());
            (0..10).for_each(|_| bag.deal(&mut out));
            for b in out.chunks(7) {
                *count.entry(b.iter().map(|&p| p as u8).collect()).or_default() += 1.0;
            }
        }
        let expected = 1e6 / 5040.0;
        let chi: f64 = count.values().map(|c| (c - expected).powi(2) / expected).sum();
        assert!(count.len() == 5040 && (chi - 5039.0).abs() < 400.0, "chi-square {chi}");
    }

    /// A fork changes nothing that either side sees, deals whole bags, and gives every deal a future of its own.
    #[test]
    fn a_fork_keeps_what_is_seen() {
        use crate::view::PublicView;
        let (mut multiplier, mut r, mut partly, mut waiting, mut ends, mut half, mut columns) = (Multiplier::new(), Random(3), HashSet::new(), 0, HashSet::new(), 0, HashSet::new());
        for n in 0..60 {
            let mut game = Game::dealt(Deal { purpose: 9, generation: 8, game: n });
            for _ in 0..n {
                let mut legal = Vec::new();
                let moves = [0, 1].map(|s: usize| { game.sides[s].legal(&mut legal); legal[r.below(legal.len())] });
                let before = game.clone();
                if game.play(moves, &mut multiplier).1.is_some() { game = before; break }
                // Random play sends little. A packet of more than 8 rows rises in parts.
                let frame = game.sides[0].core.frame;
                if r.below(3) == 0 { game.sides[0].core.garbage.packets.push(Packet { amount: 1 + r.below(if n % 2 == 0 { 6 } else { 20 }) as u32, frame }) }
            }
            let see = |g: &Game| [0, 1].map(|s| PublicView::of(&g.sides[s], g.sides[1 - s].core.chain.b2b, 1.0));
            let known = |g: &Game| [0, 1].map(|s| { let c = &g.sides[s].core; (c.frame, c.garbage.packets.clone(), c.garbage.last_column.is_some(), c.garbage.has_changed_column, c.garbage.sent, c.garbage.received) });
            // The column of a packet that rose in part.
            let shown = |g: &Game| [0, 1].map(|s| { let q = &g.sides[s].core.garbage; q.last_column.filter(|_| !q.has_changed_column) });
            for k in 0..20 {
                let fork = game.clone().forked(Deal { purpose: 9, generation: 7, game: 100 * n + k });
                assert_eq!((see(&fork), known(&fork), shown(&fork), fork.round), (see(&game), known(&game), shown(&game), game.round));
                half += shown(&fork).iter().flatten().count();
                columns.extend(fork.sides.iter().filter(|s| s.core.garbage.has_changed_column).map(|s| s.core.garbage.last_column));
                for (side, old) in fork.sides.iter().zip(&game.sides) {
                    let whole = |q: &[Piece]| q.iter().map(|&p| p as u8).collect::<HashSet<_>>().len() == 7;
                    assert!(side.queue.rchunks_exact(7).all(whole) && side.queue.len() >= QUEUE_MIN);
                    partly.insert((old.queue.len() - VISIBLE_NEXT - 1) % 7);
                    ends.insert((side.queue[VISIBLE_NEXT + 1..].iter().map(|&p| p as u8).collect::<Vec<_>>(), side.core.garbage.rng.value));
                }
                waiting += usize::from(game.sides[0].core.garbage.size() > 0);
            }
        }
        assert!(partly.len() == 7 && waiting > 100 && ends.len() == 2 * 60 * 20 && half > 0 && columns.len() == 10, "{partly:?} {waiting} {} {half} {columns:?}", ends.len());
    }
}
