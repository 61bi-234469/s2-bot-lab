//! The S2 match that the network was trained in: `advanceBotMatch` (src-js/bot-match-controller.mjs) in the
//! simultaneous mode, 60 frames per lock, no added garbage delay. The clear, attack, garbage queue, hole RNG and
//! multiplier are the bot's own ports; this file only puts them in the JS order. The JS Simulator
//! is the authority for every rule here. `Rule` names what ends a match, as src-js/match-terminal-rule.mjs does.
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

/// When a side is out. The names and what they mean are those of src-js/match-terminal-rule.mjs.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum Rule {
    /// A cell is left in row 20 or above after the round's locks and garbage.
    #[default]
    Row20,
    /// The side's next piece cannot spawn after them, or it has no move, or it chose a HOLD whose piece cannot spawn
    /// (`Game::before_locks`). After a lock that cleared lines a piece may rise until it fits.
    Spawn,
}
impl Rule {
    pub fn name(self) -> &'static str {
        match self { Rule::Row20 => "visible-row-20/1", Rule::Spawn => "spawn-blockout-clutch/2" }
    }
    pub fn named(name: &str) -> Self {
        [Rule::Row20, Rule::Spawn].into_iter().find(|r| r.name() == name).unwrap_or_else(|| panic!("no end rule {name} here"))
    }
}

/// Board, chain and garbage of one side.
#[derive(Clone, Debug, PartialEq)]
pub struct Core {
    pub board: Board,
    pub g: Board,
    pub chain: Chain,
    pub garbage: GarbageQueue,
    pub frame: i64,
    pub pieces: u64,
    /// The last lock cleared lines.
    pub cleared: bool,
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
        Self { board: empty, g: empty, chain: Chain { combo: 0, b2b: 0 }, garbage, frame: 0, pieces: 0, cleared: false }
    }

    /// A cell in row 20 or above.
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
        self.cleared = clear.lines > 0;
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

    /// The free function `playable` of this side.
    pub fn playable(&self, out: &mut Vec<u16>) -> u32 {
        playable(&self.core.board, self.core.cleared, &self.queue, 0, self.hold, out)
    }

    /// Whether the piece that is to be played next can spawn.
    pub fn spawns(&self) -> bool {
        moves::spawn_row(&self.core.board, self.queue[0], self.core.cleared).is_some()
    }

    /// Whether a HOLD now brings out a piece that cannot spawn. An exchange of two equal pieces is no HOLD here: that piece
    /// has spawned on this board.
    pub fn hold_blocked(&self) -> bool {
        self.hold != Some(self.queue[0]) && moves::spawn_row(&self.core.board, self.piece(true).expect("a dealt piece"), self.core.cleared).is_none()
    }

    /// Whether the search looks no further than this position under `Rule::Spawn` (`Tree::child` in search.rs): the piece that is
    /// next cannot spawn, no move has a policy index, or the match is at its lock cap.
    pub fn over(&self) -> bool {
        let mut moves = Vec::new();
        self.core.pieces >= MAX_LOCKS as u64 || !self.spawns() || { self.playable(&mut moves); moves.is_empty() }
    }

    /// The caller has checked that `index` is legal.
    pub fn play(&mut self, index: u16, multiplier: f64) -> LockResult {
        let hold = moves::uses_hold(index);
        let (l, spin) = moves::decode(index, self.piece(hold).expect("a piece to play"));
        self.play_at(hold, l, spin, multiplier)
    }
    fn play_at(&mut self, hold: bool, l: PieceLocation, spin: CanonicalSpin, multiplier: f64) -> LockResult {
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

/// `legal` on a board of any height under `Rule::Spawn`, where a lock may lie too high for a policy index: those are left out,
/// and their number is returned. `cleared` is `Core::cleared`. A HOLD whose piece cannot spawn gives no move.
pub fn playable(board: &Board, cleared: bool, queue: &[Piece], at: usize, held: Option<Piece>, out: &mut Vec<u16>) -> u32 {
    out.clear();
    let mut outside = 0;
    for hold in [false, true] {
        let Some(piece) = piece_of(queue, at, held, hold) else { continue };
        let first = out.len();
        outside += moves::playable(board, piece, cleared, out);
        if hold { out[first..].iter_mut().for_each(|index| *index += (moves::POLICY / 2) as u16) }
    }
    outside
}

/// The side in a variant is the winning one.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum End {
    /// Under `Rule::Row20`.
    TopOut(usize),
    DoubleTopOut,
    /// Under `Rule::Spawn`: after a round's locks the next piece cannot spawn.
    SpawnOut(usize),
    DoubleSpawnOut,
    /// Under `Rule::Spawn`, before the round's locks, none of which is made: a side has no move, or chose a HOLD whose piece
    /// cannot spawn.
    NoMove(usize),
    HoldOut(usize),
    DoubleHoldOut,
    LockCap,
}
impl End {
    /// None: a draw.
    pub fn winner(self) -> Option<usize> {
        match self {
            End::TopOut(side) | End::SpawnOut(side) | End::NoMove(side) | End::HoldOut(side) => Some(side),
            End::DoubleTopOut | End::DoubleSpawnOut | End::DoubleHoldOut | End::LockCap => None,
        }
    }
    /// Whether the end was `side`'s own: it is out, whatever the other side is.
    pub fn out(self, side: usize) -> bool {
        self != End::LockCap && self.winner() != Some(side)
    }
    /// Whether the last round ended before its locks (`Game::before_locks`): a side that is out did not die by a lock it made.
    pub fn before_locks(self) -> bool {
        matches!(self, End::NoMove(_) | End::HoldOut(_) | End::DoubleHoldOut)
    }
}

#[derive(Clone, Debug, PartialEq)]
pub struct Game {
    pub rule: Rule,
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
        Self { rule: Rule::Row20, seed, sides: [Side::new(Bag::Js(seed), holes(0)), Side::new(Bag::Js(seed ^ 0x9e37_79b9), holes(1))], round: 0 }
    }

    /// A game of this crate's own.
    pub fn dealt(deal: Deal) -> Self {
        let side = |s| Side::new(Bag::Own(deal.stream(Kind::Pieces, s)), deal.stream(Kind::Holes, s).next());
        Self { rule: Rule::Row20, seed: deal.game, sides: [side(0), side(1)], round: 0 }
    }

    /// The same game under this rule. Every game begins under `Rule::Row20`.
    pub fn under(self, rule: Rule) -> Self {
        Self { rule, ..self }
    }

    /// The same position for both sides' eyes, with a future of `deal`'s own.
    pub fn forked(mut self, deal: Deal) -> Self {
        for (s, side) in self.sides.iter_mut().enumerate() {
            side.redraw(deal.stream(Kind::Pieces, s), deal.stream(Kind::Holes, s).next());
        }
        self
    }

    /// The moves of a side under the game's rule, and how many locks it has that no policy index names.
    pub fn legal(&self, side: usize, out: &mut Vec<u16>) -> u32 {
        match self.rule {
            Rule::Row20 => { self.sides[side].legal(out); 0 }
            Rule::Spawn => self.sides[side].playable(out),
        }
    }

    /// How the round ends before either side locks, if it does: then both choices are thrown away, and nothing of the game
    /// changes. `uses_hold` is whether each side's choice uses HOLD, or None for a side that has no move. No move comes before a
    /// blocked HOLD, whichever side has which. This follows `playNativeGame`: it asks the left side for its move first, and a side
    /// without one loses there and then, so with neither side having a move the left one loses. Two blocked HOLDs are a draw.
    pub fn before_locks(&self, uses_hold: [Option<bool>; 2]) -> Option<End> {
        if self.rule == Rule::Row20 {
            assert!(uses_hold.iter().all(Option::is_some), "no legal move on a live board");
            return None;
        }
        let blocked = [0, 1].map(|s| uses_hold[s] == Some(true) && self.sides[s].hold_blocked());
        match (uses_hold.map(|h| h.is_none()), blocked) {
            ([true, _], _) => Some(End::NoMove(1)),
            ([false, true], _) => Some(End::NoMove(0)),
            (_, [true, true]) => Some(End::DoubleHoldOut),
            (_, [true, false]) => Some(End::HoldOut(1)),
            (_, [false, true]) => Some(End::HoldOut(0)),
            _ => None,
        }
    }

    /// One round of legal moves that `before_locks` lets through; anything else is a bug in the caller and panics.
    pub fn play(&mut self, moves: [u16; 2], multiplier: &mut Multiplier) -> ([LockResult; 2], Option<End>) {
        let mut legal = Vec::new();
        for (side, index) in moves.into_iter().enumerate() {
            self.legal(side, &mut legal);
            assert!(legal.binary_search(&index).is_ok(), "illegal move {index} (seed {}, round {})", self.seed, self.round);
        }
        self.play_saved(moves, multiplier)
    }

    /// `play` without the legality check, for saved bot games only: a few of their moves have no input sequence in the
    /// engine (`convert` counts them), and the match adapter that recorded them checked the final pose alone.
    ///
    /// Both sides lock, then what each sent joins the other's queue. A finished match deals no more pieces.
    pub fn play_saved(&mut self, moves: [u16; 2], multiplier: &mut Multiplier) -> ([LockResult; 2], Option<End>) {
        self.play_poses([0, 1].map(|s| {
            let hold = moves::uses_hold(moves[s]);
            let (l, spin) = moves::decode(moves[s], self.sides[s].piece(hold).expect("a piece to play"));
            (hold, l, spin)
        }), multiplier)
    }

    /// `play_saved` of moves given as HOLD use, pose and spin, which need no policy index.
    pub fn play_poses(&mut self, moves: [(bool, PieceLocation, CanonicalSpin); 2], multiplier: &mut Multiplier) -> ([LockResult; 2], Option<End>) {
        assert!(self.before_locks(moves.map(|m| Some(m.0))).is_none(), "the round ends before its locks");
        let m = multiplier.at(self.sides[0].core.frame);
        let results = [0, 1].map(|s| self.sides[s].play_at(moves[s].0, moves[s].1, moves[s].2, m));
        for (i, r) in results.iter().enumerate() {
            if r.sent > 0 {
                let target = &mut self.sides[1 - i].core;
                let frame = target.frame;
                target.garbage.packets.push(Packet { amount: r.sent, frame });
            }
        }
        self.round += 1;
        // What a side was just sent waits in its queue: it cannot decide this round.
        let out = [0, 1].map(|s| match self.rule { Rule::Row20 => self.sides[s].core.topped_out(), Rule::Spawn => !self.sides[s].spawns() });
        let end = match (out, self.rule) {
            ([true, true], Rule::Row20) => Some(End::DoubleTopOut),
            ([true, false], Rule::Row20) => Some(End::TopOut(1)),
            ([false, true], Rule::Row20) => Some(End::TopOut(0)),
            ([true, true], Rule::Spawn) => Some(End::DoubleSpawnOut),
            ([true, false], Rule::Spawn) => Some(End::SpawnOut(1)),
            ([false, true], Rule::Spawn) => Some(End::SpawnOut(0)),
            ([false, false], _) if self.round >= MAX_LOCKS => Some(End::LockCap),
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
pub(crate) mod tests {
    use super::*;
    use crate::moves::{policy_index, ROTATIONS};
    use std::collections::{HashMap, HashSet};

    /// A position of one side whose next lock can be checked by hand, all of it before a lock that cleared nothing.
    #[derive(Clone, Copy, Debug, PartialEq, Eq)]
    pub enum Stand {
        /// An empty board.
        Free,
        /// The I that is next spawns under a cell that keeps the O out, which a HOLD brings from HOLD or from NEXT.
        Blocked,
        BlockedNext,
        /// Nothing spawns.
        Shut,
        /// After a clear every piece rises to row 24, and can lock nowhere lower.
        High,
        /// The O that is next can lie down where it spawns, and then nothing else spawns; or it completes a row there, and
        /// what is left of it makes the next piece rise.
        Edge,
        Clutch,
    }
    impl Stand {
        pub fn put(self, side: &mut Side) {
            let mut board = Board { cols: [0; 10] };
            let first = match self {
                Stand::Free => [Piece::T, Piece::S],
                Stand::Blocked | Stand::BlockedNext => { board.cols[5] = 1 << 22; [Piece::I, Piece::O] }
                Stand::Shut => { board.cols[4] = (1 << 24) - 1; [Piece::I, Piece::O] }
                Stand::High => { (0..10).for_each(|x| board.cols[x] = ((1 << 24) - 1) & !(0x11_1111 << (x % 4))); [Piece::T, Piece::S] }
                Stand::Edge | Stand::Clutch => {
                    board.cols[4] = (1 << 21) - 1;
                    if self == Stand::Clutch { (0..10).filter(|x| ![4, 5].contains(x)).for_each(|x| board.cols[x] = 1 << 21) }
                    [Piece::O, Piece::T]
                }
            };
            side.queue[..2].copy_from_slice(&first);
            side.hold = if self == Stand::BlockedNext { None } else { Some(Piece::O) };
            (side.core.board, side.core.g, side.core.cleared) = (board, Board { cols: [0; 10] }, self == Stand::High);
        }
        /// The index of the move that this position is about.
        pub fn index(self) -> u16 {
            let hold = matches!(self, Stand::Blocked | Stand::BlockedNext);
            let (piece, y) = match self { Stand::Free => (Piece::T, 0), _ => (Piece::O, 21) };
            policy_index(hold, PieceLocation { piece, rotation: ROTATIONS[0], x: 4, y }, CanonicalSpin::None)
        }
        fn has_move(self) -> bool {
            ![Stand::Shut, Stand::High].contains(&self)
        }
    }

    /// The order of the ends under `Rule::Spawn`: no move, a blocked HOLD, then what the locks bring, and the lock cap last.
    #[test]
    fn a_round_may_end_before_its_locks() {
        use Stand::*;
        let game = |stands: [Stand; 2], rule: Rule| {
            let mut game = Game::dealt(Deal { purpose: 9, generation: 1, game: 1 }).under(rule);
            (0..2).for_each(|s| stands[s].put(&mut game.sides[s]));
            game
        };
        let mut legal = Vec::new();
        for (stands, end) in [([Shut, Shut], Some(End::NoMove(1))), ([High, High], Some(End::NoMove(1))), ([Shut, High], Some(End::NoMove(1))),
            ([Shut, Free], Some(End::NoMove(1))), ([Free, High], Some(End::NoMove(0))), ([Edge, Shut], Some(End::NoMove(0))),
            ([Shut, Blocked], Some(End::NoMove(1))), ([Blocked, Shut], Some(End::NoMove(0))), ([BlockedNext, High], Some(End::NoMove(0))),
            ([Blocked, Blocked], Some(End::DoubleHoldOut)), ([Blocked, BlockedNext], Some(End::DoubleHoldOut)),
            ([Blocked, Free], Some(End::HoldOut(1))), ([Free, BlockedNext], Some(End::HoldOut(0))),
            // The other side's lock would have ended the game for it, or for both.
            ([Blocked, Edge], Some(End::HoldOut(1))), ([Edge, BlockedNext], Some(End::HoldOut(0))),
            ([Free, Free], None), ([Edge, Free], None), ([Clutch, Edge], None)] {
            for round in [40, MAX_LOCKS - 1] {
                let mut game = game(stands, Rule::Spawn);
                game.round = round;
                let outside = [0, 1].map(|s| { let n = game.legal(s, &mut legal); assert_eq!(!legal.is_empty(), stands[s].has_move(), "{stands:?}"); n });
                assert!((0..2).all(|s| (stands[s] == High) == (outside[s] > 0) || stands[s].has_move()), "{outside:?}");
                let choice = [0, 1].map(|s| stands[s].has_move().then(|| moves::uses_hold(stands[s].index())));
                assert_eq!(game.before_locks(choice), end, "{stands:?}");
                // A round that ends so makes no lock, whatever is asked of it.
                if end.is_some() && !choice.contains(&None) {
                    let mut again = game.clone();
                    assert!(std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| again.play_saved(stands.map(Stand::index), &mut Multiplier::new()))).is_err());
                    assert_eq!(again, game);
                }
            }
        }
        // Where the search ends by itself: a side without a move, whether its piece spawns or not, and any side at the lock cap.
        for stand in [Free, Blocked, BlockedNext, Shut, High, Edge, Clutch] {
            let mut side = game([stand, Free], Rule::Spawn).sides[0].clone();
            assert_eq!((side.over(), side.spawns()), (!stand.has_move(), stand != Shut), "{stand:?}");
            side.core.pieces = MAX_LOCKS as u64 - 1;
            assert_eq!(side.over(), !stand.has_move());
            side.core.pieces += 1;
            assert!(side.over());
        }
        // A blocked HOLD is no legal move, so no search chooses it; and without a HOLD the round goes on.
        for stand in [Blocked, BlockedNext] {
            let mut game = game([stand, Free], Rule::Spawn);
            game.legal(0, &mut legal);
            assert!(!legal.is_empty() && !legal.iter().any(|&m| moves::uses_hold(m)) && game.sides[0].hold_blocked());
            assert_eq!(game.before_locks([Some(false); 2]), None);
            // After a clear the piece rises instead, and an exchange of two equal pieces is no HOLD.
            game.sides[0].core.cleared = true;
            assert!(!game.sides[0].hold_blocked());
            game.sides[0].core.cleared = false;
            (game.sides[0].queue[0], game.sides[0].hold) = (Piece::O, Some(Piece::O));
            assert!(!game.sides[0].hold_blocked());
        }
        // The old rule knows none of this.
        assert_eq!(game([Blocked, Blocked], Rule::Row20).before_locks([Some(true); 2]), None);
        assert!(std::panic::catch_unwind(|| game([Shut, Free], Rule::Row20).before_locks([None, Some(false)])).is_err());
    }

    /// After the locks: a next piece that cannot spawn, one that rises after a clear, and the lock cap, which is last.
    #[test]
    fn a_round_ends_when_the_next_piece_cannot_spawn() {
        use Stand::*;
        for (stands, spawn, row20) in [([Free, Free], None, None), ([Edge, Free], Some(End::SpawnOut(1)), Some(End::TopOut(1))), ([Clutch, Edge], Some(End::SpawnOut(0)), Some(End::DoubleTopOut)),
            ([Edge, Edge], Some(End::DoubleSpawnOut), Some(End::DoubleTopOut)), ([Free, Clutch], None, Some(End::TopOut(0)))] {
            for round in [40, MAX_LOCKS - 1] {
                for (rule, end) in [(Rule::Spawn, spawn), (Rule::Row20, row20)] {
                    let mut game = Game::dealt(Deal { purpose: 9, generation: 1, game: 1 }).under(rule);
                    (0..2).for_each(|s| stands[s].put(&mut game.sides[s]));
                    game.round = round;
                    let (results, ended) = game.play_saved(stands.map(Stand::index), &mut Multiplier::new());
                    assert_eq!(ended, end.or((round == MAX_LOCKS - 1).then_some(End::LockCap)), "{stands:?} {rule:?}");
                    assert_eq!([0, 1].map(|s| (game.sides[s].core.cleared, results[s].clear.lines)), stands.map(|s| (s == Clutch, u32::from(s == Clutch))));
                    for s in 0..2 { if stands[s] == Clutch { assert_eq!(moves::spawn_row(&game.sides[s].core.board, game.sides[s].queue[0], true), Some(22)) } }
                }
            }
        }
        let all = [End::TopOut(1), End::SpawnOut(1), End::NoMove(1), End::HoldOut(1), End::DoubleTopOut, End::DoubleSpawnOut, End::DoubleHoldOut, End::LockCap];
        assert_eq!(all.map(|e| (e.winner(), e.out(0), e.out(1))), [(Some(1), true, false); 4].into_iter().chain([(None, true, true); 3]).chain([(None, false, false)]).collect::<Vec<_>>()[..]);
        assert_eq!([Rule::Row20, Rule::Spawn].map(|r| Rule::named(r.name())), [Rule::Row20, Rule::Spawn]);
    }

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
