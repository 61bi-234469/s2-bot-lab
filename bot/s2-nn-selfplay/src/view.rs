//! The public view of one side: all the network and the search ever see of a match.
//!
//! `PublicView::of` is the only way from the referee's state to a decision. It copies the side's own confirmed public
//! state, the two row counts of its incoming garbage and the opponent's B2B count. Packet split,
//! hole columns, the hole RNG and everything else about the opponent have no field here. `PublicView::seeing` adds what
//! the opponent's screen shows, and `Screen::of` is the only way there; a game played elsewhere sends the
//! observation that shows the same (`convert::screen`).
use crate::env::{Side, SENT_HISTORY, VISIBLE_NEXT};
use cold_clear_2_s2::data::{Board, Piece};
use cold_clear_2_s2::native_s2::Chain;

/// Bytes of one network input: 10 columns x (24 occupied bits, 24 garbage bits), 16 pieces, HOLD available, 3 spare,
/// 15 little-endian f32.
pub const INPUT_BYTES: usize = 60 + 16 + 4 + SCALARS * 4;
pub const SCALARS: usize = 7 + SENT_HISTORY;
const NO_PIECE: u8 = 7;
/// Bytes of an input with the opponent's screen: the above, then its board as one's own, its current piece, HOLD and NEXT 5,
/// 1 spare, and 4 little-endian f32: its waiting rows, its combo, and of the side that looks, the locks and the rows it sent
/// since it saw that screen.
pub const WIDE_BYTES: usize = INPUT_BYTES + 60 + 8 + 16;
/// The rows and the NEXT of the opponent that its screen shows.
pub const SCREEN_ROWS: u32 = 23;
pub const SCREEN_NEXT: usize = 5;

/// The opponent's screen: nothing here that a screen does not show.
#[derive(Clone, Debug, PartialEq)]
pub struct Screen {
    pub board: Board,
    pub g: Board,
    pub current: Piece,
    pub hold: Option<Piece>,
    pub next: [Piece; SCREEN_NEXT],
    pub pending: u32,
    pub combo: u32,
}
impl Screen {
    pub fn of(side: &Side) -> Self {
        let shown = |b: &Board| Board { cols: b.cols.map(|c| c & ((1 << SCREEN_ROWS) - 1)) };
        Self { board: shown(&side.core.board), g: shown(&side.core.g), current: side.queue[0], hold: side.hold, next: std::array::from_fn(|i| side.queue[1 + i]),
            pending: side.core.garbage.size(), combo: side.core.chain.combo }
    }
}

#[derive(Clone, Debug, PartialEq)]
pub struct PublicView {
    pub board: Board,
    pub g: Board,
    /// Current piece, then the visible NEXT.
    pub queue: Vec<Piece>,
    pub hold: Option<Piece>,
    pub chain: Chain,
    pub pieces: u64,
    /// Whether the side's last lock cleared lines. It decides where the next piece may spawn (`moves::spawn_row`); the network is
    /// not told.
    pub cleared: bool,
    pub multiplier: f64,
    pub pending: u32,
    pub due: u32,
    pub opponent_b2b: u32,
    pub sent: [u32; SENT_HISTORY],
    /// None: nothing of the opponent but its B2B.
    pub screen: Option<Screen>,
}

impl PublicView {
    /// `of`, and the opponent's screen.
    pub fn seeing(side: &Side, opponent: &Side, multiplier: f64) -> Self {
        Self { screen: Some(Screen::of(opponent)), ..Self::of(side, opponent.core.chain.b2b, multiplier) }
    }

    /// `opponent_b2b` is the opponent's B2B after its last confirmed lock.
    pub fn of(side: &Side, opponent_b2b: u32, multiplier: f64) -> Self {
        let core = &side.core;
        Self {
            board: core.board,
            g: core.g,
            queue: side.queue[..=VISIBLE_NEXT].to_vec(),
            hold: side.hold,
            chain: core.chain,
            pieces: core.pieces,
            cleared: core.cleared,
            multiplier,
            pending: core.garbage.size(),
            due: core.due(),
            opponent_b2b,
            sent: side.sent,
            screen: None,
        }
    }
}

/// What one input is made of; a search leaf fills it from its own node and the root's view.
pub struct Input<'a> {
    pub board: &'a Board,
    pub g: &'a Board,
    /// Pieces left of the visible queue, the current one first.
    pub queue: &'a [Piece],
    pub hold: Option<Piece>,
    pub chain: Chain,
    pub pieces: u64,
    pub multiplier: f64,
    pub pending: u32,
    pub due: u32,
    pub opponent_b2b: u32,
    pub sent: &'a [u32; SENT_HISTORY],
    /// The opponent's screen, and the locks and the rows sent since it was seen.
    pub screen: Option<(&'a Screen, u32, u32)>,
}

impl PublicView {
    pub fn input(&self) -> Input<'_> {
        Input { board: &self.board, g: &self.g, queue: &self.queue, hold: self.hold, chain: self.chain, pieces: self.pieces,
            multiplier: self.multiplier, pending: self.pending, due: self.due, opponent_b2b: self.opponent_b2b, sent: &self.sent,
            screen: self.screen.as_ref().map(|s| (s, 0, 0)) }
    }
}

impl Input<'_> {
    /// The length of `out` says whether the opponent's screen is part of it.
    pub fn write(&self, out: &mut [u8]) {
        let boards = |out: &mut [u8], board: &Board, g: &Board| for x in 0..10 {
            out[x * 6..x * 6 + 3].copy_from_slice(&board.cols[x].to_le_bytes()[..3]);
            out[x * 6 + 3..x * 6 + 6].copy_from_slice(&g.cols[x].to_le_bytes()[..3]);
        };
        let piece = |p: Option<&Piece>| p.map_or(NO_PIECE, |&p| p as u8);
        let (out, wide) = out.split_at_mut(INPUT_BYTES);
        if !wide.is_empty() {
            assert_eq!(wide.len(), WIDE_BYTES - INPUT_BYTES);
            let (s, age, given) = self.screen.expect("the opponent's screen");
            boards(wide, &s.board, &s.g);
            for (i, p) in [Some(&s.current), s.hold.as_ref()].into_iter().chain(s.next.iter().map(Some)).enumerate() {
                wide[60 + i] = piece(p);
            }
            wide[67] = 0;
            for (i, v) in [s.pending, s.combo, age, given].into_iter().enumerate() {
                wide[68 + i * 4..72 + i * 4].copy_from_slice(&(v as f32).to_le_bytes());
            }
        }
        boards(out, self.board, self.g);
        out[60] = piece(self.queue.first());
        out[61] = piece(self.hold.as_ref());
        for i in 0..VISIBLE_NEXT {
            out[62 + i] = piece(self.queue.get(i + 1));
        }
        out[76] = 1; // HOLD is available before every lock of this match
        out[77..80].fill(0);
        let scalars = [self.chain.b2b as f32, self.chain.combo as f32, self.pieces as f32, self.multiplier as f32, self.pending as f32,
            self.due as f32, self.opponent_b2b as f32];
        for (i, v) in scalars.into_iter().chain(self.sent.iter().map(|&s| s as f32)).enumerate() {
            out[80 + i * 4..84 + i * 4].copy_from_slice(&v.to_le_bytes());
        }
    }

    pub fn bytes(&self) -> Vec<u8> {
        let mut out = vec![0; INPUT_BYTES];
        self.write(&mut out);
        out
    }
}

#[cfg(test)]
pub mod tests {
    use super::*;
    use crate::env::Game;
    use crate::trace::Random;
    use cold_clear_2_s2::spike_stress::{Multiplier, Packet, Rng};

    /// Two referee states that differ only in what the bot may not see give the same bytes;
    /// a public row count changes its own field only; risen rows show up in the board fields.
    #[test]
    fn hidden_garbage_does_not_reach_the_input() {
        let (mut twins, mut rose) = (0, 0);
        for seed in 0..40u32 {
            let (mut game, mut multiplier, mut r) = (Game::new(702_400 + seed), Multiplier::new(), Random(seed as u64));
            loop {
                let mut moves = [0u16; 2];
                for s in 0..2 {
                    let mut legal = Vec::new();
                    game.sides[s].legal(&mut legal);
                    moves[s] = legal[r.below(legal.len())];
                    let frame = game.sides[s].core.frame;
                    // Random play sends little, so the test adds packets of its own.
                    if r.below(3) == 0 {
                        game.sides[s].core.garbage.packets.push(Packet { amount: 1 + r.below(6) as u32, frame });
                    }
                    let m = multiplier.at(frame);
                    let view = PublicView::of(&game.sides[s], game.sides[1 - s].core.chain.b2b, m);
                    let mut twin = game.sides[s].clone();
                    twin.bag.scramble(r.next());
                    for p in &mut twin.queue[VISIBLE_NEXT + 1..] {
                        *p = crate::moves::PIECES[r.below(7)];
                    }
                    let q = &mut twin.core.garbage;
                    q.rng = Rng::new(1 + r.next() % 1_000_000);
                    q.last_column = Some(r.below(10) as u8);
                    q.has_changed_column = !q.has_changed_column;
                    q.sent += 7;
                    q.received += 3;
                    q.packets = q.packets.iter().flat_map(|p| std::iter::repeat_n(Packet { amount: 1, ..*p }, p.amount as usize)).collect();
                    assert_eq!(PublicView::of(&twin, view.opponent_b2b, m).input().bytes(), view.input().bytes());
                    twins += usize::from(view.pending > 0);
                    twin.core.garbage.packets.push(Packet { amount: 2, frame });
                    let more = PublicView::of(&twin, view.opponent_b2b, m);
                    assert_eq!(more.pending, view.pending + 2);
                    assert_eq!(PublicView { pending: view.pending, due: view.due, ..more }, view);
                }
                let (results, end) = game.play(moves, &mut multiplier);
                for s in 0..2 {
                    let view = PublicView::of(&game.sides[s], 0, 1.0);
                    assert_eq!((view.board, view.g), (game.sides[s].core.board, game.sides[s].core.g));
                    rose += usize::from(!results[s].holes.is_empty());
                }
                if end.is_some() {
                    break;
                }
            }
        }
        assert!(twins > 300 && rose > 100, "{twins} twins with waiting rows, {rose} rises");
    }

    /// What the opponent's screen does not show changes no byte, each thing it shows does, and an input without the
    /// screen is the one from before.
    #[test]
    fn only_the_opponents_screen_reaches_the_input() {
        let wide = |me: &Side, other: &Side| { let mut out = vec![0; WIDE_BYTES]; PublicView::seeing(me, other, 1.0).input().write(&mut out); out };
        let (mut waited, mut r) = (0, Random(5));
        for n in 0..40u32 {
            let (mut game, mut multiplier) = (Game::new(703_100 + n), Multiplier::new());
            loop {
                let mut moves = [0u16; 2];
                for s in 0..2 {
                    let mut legal = Vec::new();
                    game.sides[s].legal(&mut legal);
                    moves[s] = legal[r.below(legal.len())];
                    let frame = game.sides[s].core.frame;
                    if r.below(3) == 0 { game.sides[s].core.garbage.packets.push(Packet { amount: 1 + r.below(6) as u32, frame }) }
                }
                let [me, other] = [&game.sides[0], &game.sides[1]];
                let bytes = wide(me, other);
                assert_eq!(bytes[..INPUT_BYTES], PublicView::of(me, other.core.chain.b2b, 1.0).input().bytes());
                waited += usize::from(other.core.garbage.size() > 1);
                assert_eq!(wide(me, &hidden(other, &mut r)), bytes);
                // Everything that it shows, one at a time.
                let changes: [&dyn Fn(&mut Side); 10] = [&|s| s.core.board.cols[3] ^= 1 << 22, &|s| s.core.g.cols[9] ^= 1, &|s| s.queue[0] = next(s.queue[0]), &|s| s.queue[1] = next(s.queue[1]),
                    &|s| s.queue[5] = next(s.queue[5]), &|s| s.hold = Some(s.hold.map_or(Piece::I, next)), &|s| s.hold = if s.hold.is_some() { None } else { Some(Piece::T) }, &|s| s.core.chain.combo += 1, &|s| s.core.chain.b2b += 1,
                    &|s| { let frame = s.core.frame; s.core.garbage.packets.push(Packet { amount: 1, frame }) }];
                for (k, change) in changes.iter().enumerate() {
                    let mut other = other.clone();
                    change(&mut other);
                    let now = wide(me, &other);
                    assert_ne!(now, bytes, "change {k}");
                    // Its B2B has had a place among the side's own bytes from the start; the rest lies behind them.
                    assert_eq!(now[..INPUT_BYTES] != bytes[..INPUT_BYTES], k == 8);
                }
                if game.play(moves, &mut multiplier).1.is_some() { break }
            }
        }
        assert!(waited > 100, "{waited} with waiting rows");
    }
    /// The same opponent in everything its screen shows, and another one in everything it does not.
    pub fn hidden(other: &Side, r: &mut Random) -> Side {
        let mut twin = other.clone();
        twin.bag.scramble(r.next());
        for p in &mut twin.queue[SCREEN_NEXT + 1..] { *p = crate::moves::PIECES[r.below(7)] }
        for b in [&mut twin.core.board, &mut twin.core.g] { b.cols.iter_mut().for_each(|c| *c ^= r.next() << SCREEN_ROWS) }
        twin.sent = twin.sent.map(|s| s + r.below(9) as u32);
        (twin.core.frame, twin.core.pieces) = (twin.core.frame + 60, twin.core.pieces + 1);
        let q = &mut twin.core.garbage;
        (q.rng, q.last_column, q.has_changed_column) = (Rng::new(1 + r.next() % 1_000_000), Some(r.below(10) as u8), !q.has_changed_column);
        (q.sent, q.received) = (q.sent + 7, q.received + 3);
        q.packets = q.packets.iter().flat_map(|p| std::iter::repeat_n(Packet { amount: 1, frame: p.frame - 60 }, p.amount as usize)).collect();
        twin
    }
    fn next(p: Piece) -> Piece {
        crate::moves::PIECES[(crate::moves::PIECES.iter().position(|&q| q == p).unwrap() + 1) % 7]
    }
}
