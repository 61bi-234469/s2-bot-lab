//! PUCT over one side's own moves. A tree sees a `PublicView` and nothing else.
//!
//! `advance` runs visits until `Rules::leaves` of them need the network, or no more can be chosen without an answer, or the
//! search ends; `supply` hands the first of the waiting visits its answer. Nothing is chosen while any of them waits, so the
//! search is the same however the caller spreads them over batches.
use crate::env::{advance_pieces, legal, piece_of, playable, Core, Rule, FRAMES_PER_LOCK, MAX_LOCKS, SENT_HISTORY};
use crate::moves;
use crate::trace::Random;
use crate::view::{Input, PublicView};
use cold_clear_2_s2::data::Piece;
use cold_clear_2_s2::spike_stress::{GarbageQueue, Multiplier, Packet, Rng};
use std::collections::VecDeque;

pub const VISITS: u32 = 500;
/// Self-play only: this share of the root's policy is Dirichlet(`NOISE_ALPHA`) noise.
const NOISE_SHARE: f32 = 0.25;
const NOISE_ALPHA: f64 = 0.2;

/// The chance of one self-play move. Both streams come from the game's key and the lock's number, never from the referee.
#[derive(Clone, Debug)]
pub struct Chance {
    /// None: the policy as it is.
    pub noise: Option<Random>,
    pub pick: Random,
    /// Draw the move by its visits instead of playing the most visited one.
    pub sample: bool,
    /// Of a drawn move: only those with at least this share of the most visited one's visits.
    pub floor: f32,
}

/// How one side of a match thinks. One visit plays the policy's first choice.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Rules {
    pub visits: u32,
    pub c: f32,
    /// False: every live node is worth 0.5 wherever its value is used, so only results count.
    pub value: bool,
    /// What the opponent does while the search looks ahead. `chain`: its
    /// B2B goes on as an average side's (`later`), instead of standing still. `rain`: so many times the average rows
    /// arrive (`arriving`), instead of none.
    pub chain: bool,
    pub rain: f32,
    /// Positions one call of the network may answer. With more than 1, visits are chosen while others wait: those count as
    /// visits of the moves they went through and leave the mean as it is.
    pub leaves: u32,
}
pub const STAGE0: Rules = Rules { visits: VISITS, c: 1.5, value: true, chain: false, rain: 0.0, leaves: 1 };

/// What ends the game for a search. It is no part of `Rules`: a match has one end rule for both sides.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum Ahead {
    /// A match under `Rule::Row20`, and a search that reads it so.
    #[default]
    Row20,
    /// A match under `Rule::Spawn`, and a search that reads it so.
    Spawn,
    /// A match under `Rule::Spawn`, and a search that takes its own side for lost once a cell is left in row 20 or above. This
    /// is all that sets it apart from `Spawn`: the moves, where a piece spawns and what an answer means are the same.
    SpawnButRow20,
}
impl Ahead {
    /// The rule of the match.
    pub fn rule(self) -> Rule {
        match self { Ahead::Row20 => Rule::Row20, Ahead::Spawn | Ahead::SpawnButRow20 => Rule::Spawn }
    }
}

/// The B2B to expect `locks` later of any side that has `b2b` now: it goes to 10, 3% of the way a lock. The average of
/// self-play; it knows nothing of who the opponent is.
fn later(b2b: u32, locks: u64) -> u32 {
    (10.0 + (b2b as f32 - 10.0) * 0.97f32.powi(locks as i32)).round() as u32
}
/// A packet every so many locks, as in self-play on average.
const RAIN_EVERY: u64 = 4;
/// The rows of the packet that joins the queue after lock number `lock` (from 0): those self-play sends on average in the
/// locks since the last one, `rain` times.
fn arriving(lock: u64, rain: f32) -> u32 {
    let all = |locks: u64| {
        let t = locks as f32;
        (rain * (0.21 * t.min(14.0) + 0.58 * (t - 14.0).clamp(0.0, 26.0) + (t - 40.0).max(0.0))).round() as u32
    };
    let locks = lock + 1;
    if locks % RAIN_EVERY == 0 { all(locks) - all(locks - RAIN_EVERY) } else { 0 }
}
const LOSS: f32 = 0.0;
const DRAW: f32 = 0.5;
/// RG's public hole seed; the referee's generator never gets here.
const HOLE_SEED: u64 = 987_654_321;
const NONE: u16 = u16::MAX;

#[derive(Clone, Copy, Debug)]
struct Edge {
    index: u16,
    child: u16,
    n: u16,
    /// Visits through here that wait for the network.
    out: u16,
    p: f32,
    w: f32,
}

#[derive(Clone, Debug)]
struct Node {
    core: Core,
    at: u8,
    hold: Option<Piece>,
    sent: [u32; SENT_HISTORY],
    /// Rows sent since the root.
    given: u32,
    /// Own value: the network's, or the result of a terminal.
    value: f32,
    /// A terminal, or a node past the visible pieces once evaluated: visits stop here with `value`.
    closed: bool,
    /// Of a node that is lost because every lock there is too high for a policy index: how many those are. Else 0.
    stuck: u32,
    visits: u32,
    /// Visits through here that wait for the network.
    out: u32,
    first: u32,
    count: u32,
}

/// A visit that waits for the network: the node it reached, the (node, edge) pairs to it, and the legal moves there.
#[derive(Default)]
struct Leaf {
    node: u32,
    path: Vec<(u32, u32)>,
    legal: Vec<u16>,
}

/// Garbage multiplier of every lock number a search can reach.
pub fn multipliers() -> Vec<f64> {
    let mut m = Multiplier::new();
    (0..=MAX_LOCKS as i64 + 20).map(|lock| m.at(lock * FRAMES_PER_LOCK)).collect()
}

pub struct Tree<'a> {
    pub rules: Rules,
    /// Set before `start`, as `rules` is.
    pub ahead: Ahead,
    multipliers: &'a [f64],
    view: Option<PublicView>,
    nodes: Vec<Node>,
    edges: Vec<Edge>,
    /// In the order they were chosen, which is the order of their answers.
    pending: VecDeque<Leaf>,
    /// Used up leaves, for their memory.
    spare: Vec<Leaf>,
    /// Visits with their value.
    pub visits: u32,
    /// Network answers used.
    pub evaluations: u32,
    /// Times that leaves were handed out: the network's calls, when each answers all that wait.
    pub calls: u32,
    pub chosen: Option<u16>,
    /// The side has no move at all, so nothing was searched and `chosen` stays None. Never under `Ahead::Row20`.
    pub no_move: bool,
    /// Locks without a policy index that were left out of the moves: at the root, and at the positions the search came to. Like
    /// `stuck` and `unknown`, the second counts each position below the root once, when a visit first reaches it; the look at
    /// every root move in `supply`, for a root where all of them lose at once, is no visit and counts nothing.
    pub outside: [u32; 2],
    /// Positions that the search took for lost because nothing but such locks was left there.
    pub stuck: u32,
    /// Positions where the next piece had nothing else left either, but the piece that a HOLD would bring out is not visible: the
    /// network's value stands there.
    pub unknown: u32,
    chance: Option<Chance>,
    /// The moves of each visit from the root, when asked for.
    pub log: Option<Vec<Vec<u16>>>,
}

impl<'a> Tree<'a> {
    pub fn new(multipliers: &'a [f64]) -> Self {
        Self { rules: STAGE0, ahead: Ahead::default(), multipliers, view: None, nodes: Vec::new(), edges: Vec::new(), pending: VecDeque::new(), spare: Vec::new(),
            visits: 0, evaluations: 0, calls: 0, chosen: None, no_move: false, outside: [0; 2], stuck: 0, unknown: 0, chance: None, log: None }
    }

    /// An empty slot: no search, no network calls.
    pub fn clear(&mut self) {
        self.view = None;
        self.nodes.clear();
        self.edges.clear();
        self.pending.clear();
        self.chosen = None;
        (self.no_move, self.outside, self.stuck, self.unknown) = (false, [0; 2], 0, 0);
        self.chance = None;
        self.visits = 0;
        self.evaluations = 0;
        self.calls = 0;
    }

    pub fn start(&mut self, view: PublicView) {
        self.clear();
        assert_eq!(view.multiplier, self.multipliers[view.pieces as usize]);
        let frame = view.pieces as i64 * FRAMES_PER_LOCK;
        // RG's public packets: the rows due now, and the rest from the next lock on.
        let packets = [(view.due, frame - 600), (view.pending - view.due, frame + 40)].into_iter().filter(|p| p.0 > 0)
            .map(|(amount, frame)| Packet { amount, frame }).collect();
        let garbage = GarbageQueue { packets, rng: Rng::new(HOLE_SEED), last_column: None, has_changed_column: false, sent: 0, received: 0 };
        let core = Core { board: view.board, g: view.g, chain: view.chain, garbage, frame, pieces: view.pieces, cleared: view.cleared };
        self.nodes.push(Node { core, at: 0, hold: view.hold, sent: view.sent, given: 0, value: 0.0, closed: false, stuck: 0, visits: 0, out: 0, first: 0, count: 0 });
        let mut leaf = self.spare.pop().unwrap_or_default();
        leaf.node = 0;
        leaf.path.clear();
        self.outside[0] = self.moves(&self.nodes[0], &view.queue, &mut leaf.legal);
        assert!(!leaf.legal.is_empty() || self.ahead != Ahead::Row20, "no legal move on a live board");
        if leaf.legal.is_empty() {
            self.no_move = true;
            self.spare.push(leaf);
        } else if leaf.legal.len() == 1 {
            self.chosen = Some(leaf.legal[0]);
        } else {
            self.pending.push_back(leaf);
            self.calls = 1;
        }
        self.view = Some(view);
    }

    /// `start` for a self-play move.
    pub fn start_with(&mut self, view: PublicView, chance: Option<Chance>) {
        self.start(view);
        self.chance = chance;
    }
    pub fn root(&self) -> &PublicView {
        self.view.as_ref().expect("a started search")
    }
    /// Visits of every legal root move, in index order; none when the only move was played without a search.
    pub fn root_visits(&self) -> impl Iterator<Item = (u16, u16)> + '_ {
        let edges = if self.nodes.is_empty() { &[] } else { self.edges(0) };
        edges.iter().map(|e| (e.index, e.n))
    }

    /// What the search made of every legal root move, in index order: index, visits, mean value of those visits, the policy's
    /// share, and the first look at the position it leads to (the network's, or 0 for a top out). The values are None for a
    /// move that was never visited. Empty when the only move was played without a search.
    pub fn root_moves(&self) -> Vec<(u16, u16, Option<f32>, f32, Option<f32>)> {
        if self.nodes.is_empty() {
            return Vec::new();
        }
        self.edges(0).iter().map(|e| (e.index, e.n, (e.n > 0).then(|| e.w / e.n as f32), e.p, (e.child != NONE).then(|| self.nodes[e.child as usize].value))).collect()
    }

    /// The mean value of the search's visits, the network's own first look included; None without a search.
    pub fn root_value(&self) -> Option<f32> {
        let root = self.nodes.first().filter(|n| n.count > 0)?;
        let edges = self.edges(0);
        Some((root.value + edges.iter().map(|e| e.w).sum::<f32>()) / (1 + edges.iter().map(|e| e.n as u32).sum::<u32>()) as f32)
    }

    /// True when the network has to answer for `leaf_input` / `leaf_legal`.
    pub fn waiting(&self) -> bool {
        !self.pending.is_empty()
    }
    /// How many leaves wait. `supply` answers number 0, and the others move up.
    pub fn leaves(&self) -> usize {
        self.pending.len()
    }
    pub fn leaf_legal(&self) -> &[u16] {
        self.legal_of(0)
    }
    pub fn leaf_input(&self) -> Input<'_> {
        self.input_of(0)
    }
    pub fn legal_of(&self, leaf: usize) -> &[u16] {
        &self.pending[leaf].legal
    }
    pub fn input_of(&self, leaf: usize) -> Input<'_> {
        let (node, view) = (&self.nodes[self.pending[leaf].node as usize], self.view.as_ref().unwrap());
        let opponent_b2b = if self.rules.chain { later(view.opponent_b2b, node.core.pieces - view.pieces) } else { view.opponent_b2b };
        Input { board: &node.core.board, g: &node.core.g, queue: &view.queue[node.at as usize..], hold: node.hold, chain: node.core.chain,
            pieces: node.core.pieces, multiplier: self.multipliers[node.core.pieces as usize], pending: node.core.garbage.size(),
            due: node.core.due(), opponent_b2b, sent: &node.sent, screen: view.screen.as_ref().map(|s| (s, (node.core.pieces - view.pieces) as u32, node.given)) }
    }

    /// The moves at a node into `out`; returns how many locks were left out.
    fn moves(&self, node: &Node, queue: &[Piece], out: &mut Vec<u16>) -> u32 {
        match self.ahead.rule() {
            Rule::Row20 => { legal(&node.core.board, queue, node.at as usize, node.hold, out); 0 }
            Rule::Spawn => playable(&node.core.board, node.core.cleared, queue, node.at as usize, node.hold, out),
        }
    }
    /// Whether the visible pieces tell both pieces that the side can play at `at`: the next one, and the one a HOLD brings out.
    fn both_known(queue: &[Piece], at: usize, hold: Option<Piece>) -> bool {
        at < queue.len() && (hold.is_some() || at + 1 < queue.len())
    }

    /// The node a move leads to. A terminal comes back closed.
    fn child(&self, parent: &Node, index: u16) -> Node {
        let queue = &self.view.as_ref().unwrap().queue;
        let hold = moves::uses_hold(index);
        let (l, spin) = moves::decode(index, piece_of(queue, parent.at as usize, parent.hold, hold).expect("a visible piece"));
        let mut core = parent.core.clone();
        let result = core.lock(l, spin, self.multipliers[parent.core.pieces as usize]);
        // As in `Game::play_saved`: what the other side sends joins the queue after the lock.
        let amount = arriving(parent.core.pieces, self.rules.rain);
        if amount > 0 {
            let frame = core.frame;
            core.garbage.packets.push(Packet { amount, frame });
        }
        let (used, held) = advance_pieces(queue, parent.at as usize, parent.hold, hold);
        let mut sent = parent.sent;
        sent.rotate_right(1);
        sent[0] = result.sent;
        let at = parent.at + used as u8;
        let lost = match self.ahead {
            Ahead::Row20 | Ahead::SpawnButRow20 => core.topped_out(),
            // Past the visible pieces nobody knows what is to spawn.
            Ahead::Spawn => queue.get(at as usize).is_some_and(|&next| moves::spawn_row(&core.board, next, core.cleared).is_none()),
        };
        // At the match's lock cap a live side draws: whether the opponent dies on that lock is not known.
        let end = if lost { Some(LOSS) } else if core.pieces >= MAX_LOCKS as u64 { Some(DRAW) } else { None };
        let mut node = Node { core, at, hold: held, sent, given: parent.given + result.sent, value: end.unwrap_or(0.0), closed: end.is_some(), stuck: 0, visits: 0, out: 0, first: 0, count: 0 };
        // Only on a board as high as this can every lock be too high. The next round begins with the loss of a side without a move.
        if !node.closed && self.ahead != Ahead::Row20 && node.core.topped_out() && Self::both_known(queue, at as usize, held) {
            let mut moves = Vec::new();
            let outside = self.moves(&node, queue, &mut moves);
            if moves.is_empty() { (node.stuck, node.value, node.closed) = (outside, LOSS, true) }
        }
        node
    }

    fn edges(&self, node: usize) -> &[Edge] {
        let n = &self.nodes[node];
        &self.edges[n.first as usize..(n.first + n.count) as usize]
    }

    fn back_up(&mut self, path: &[(u32, u32)], value: f32) {
        if let Some(log) = &mut self.log {
            log.push(path.iter().map(|&(_, e)| self.edges[e as usize].index).collect());
        }
        for &(node, edge) in path {
            self.nodes[node as usize].visits += 1;
            let e = &mut self.edges[edge as usize];
            e.n += 1;
            e.w += value;
        }
        self.visits += 1;
    }

    /// `value` and `logits` are the network's raw outputs for the first waiting leaf, `logits` in the order of `leaf_legal`.
    pub fn supply(&mut self, value: f32, logits: &[f32]) {
        let leaf = self.pending.pop_front().expect("a waiting leaf");
        assert!(logits.len() == leaf.legal.len());
        assert!(value.is_finite() && logits.iter().all(|l| l.is_finite()), "the network gave a value that is not finite");
        let first = self.edges.len();
        let top = logits.iter().copied().fold(f32::NEG_INFINITY, f32::max);
        self.edges.extend(leaf.legal.iter().zip(logits).map(|(&index, &l)| Edge { index, child: NONE, n: 0, out: 0, p: (l - top).exp(), w: 0.0 }));
        let sum: f32 = self.edges[first..].iter().map(|e| e.p).sum();
        for e in &mut self.edges[first..] {
            e.p /= sum;
        }
        if let (1, Some(random)) = (self.nodes.len(), self.chance.as_mut().and_then(|c| c.noise.as_mut())) {
            let noise: Vec<f64> = (first..self.edges.len()).map(|_| random.gamma(NOISE_ALPHA)).collect();
            let sum: f64 = noise.iter().sum();
            for (e, n) in self.edges[first..].iter_mut().zip(noise) {
                e.p = (1.0 - NOISE_SHARE) * e.p + NOISE_SHARE * (n / sum) as f32;
            }
        }
        let value = if self.rules.value { 1.0 / (1.0 + (-value).exp()) } else { 0.5 };
        let node = &mut self.nodes[leaf.node as usize];
        node.first = first as u32;
        node.count = leaf.legal.len() as u32;
        node.value = value;
        node.closed = leaf.legal.is_empty();
        self.evaluations += 1;
        for &(node, edge) in &leaf.path {
            self.nodes[node as usize].out -= 1;
            self.edges[edge as usize].out -= 1;
        }
        self.back_up(&leaf.path, value);
        self.spare.push(leaf);
        if self.nodes.len() == 1 && (self.rules.visits == 1 || self.edges.iter().all(|e| { let c = self.child(&self.nodes[0], e.index); c.closed && c.value == LOSS })) {
            // Every move loses at once, or there is no search: play the network's first choice.
            self.chosen = Some(self.edges.iter().fold(self.edges[0], |a, &b| if b.p > a.p { b } else { a }).index);
        }
    }

    /// Runs visits until the network has to answer (true) or the move is chosen (false). False too when there is no move.
    pub fn advance(&mut self) -> bool {
        if self.waiting() || self.chosen.is_some() || self.no_move || self.view.is_none() {
            return self.waiting();
        }
        while self.pending.len() < self.rules.leaves as usize && self.visits + (self.pending.len() as u32) < self.rules.visits {
            if !self.visit() { break }
        }
        if self.waiting() {
            self.calls += 1;
            return true;
        }
        self.chosen = Some(match &mut self.chance {
            Some(chance) if chance.sample => {
                let edges = &self.edges[..self.nodes[0].count as usize];
                let least = edges.iter().map(|e| e.n).max().unwrap() as f32 * chance.floor;
                let mut left = chance.pick.below(edges.iter().filter(|e| e.n as f32 >= least).map(|e| e.n as usize).sum());
                edges.iter().filter(|e| e.n as f32 >= least).find(|e| { let here = left < e.n as usize; left = left.saturating_sub(e.n as usize); here }).expect("a visited move").index
            }
            _ => self.ranking()[0].0,
        });
        false
    }

    /// Chooses one visit, and backs it up or leaves it waiting. False, with nothing changed, when it came to a leaf that
    /// waits already: the search cannot tell more before the answers.
    fn visit(&mut self) -> bool {
        let mut leaf = self.spare.pop().unwrap_or_default();
        leaf.path.clear();
        let mut at = 0;
        loop {
            let node = &self.nodes[at];
            if node.closed {
                let value = node.value;
                self.back_up(&leaf.path, value);
                self.spare.push(leaf);
                return true;
            }
            if node.count == 0 {
                self.spare.push(leaf);
                return false;
            }
            let k = self.rules.c * ((node.visits + node.out).max(1) as f32).sqrt();
            let (mut best, mut score) = (0, f32::NEG_INFINITY);
            for (i, e) in self.edges(at).iter().enumerate() {
                let q = if e.n == 0 { node.value } else { e.w / e.n as f32 };
                let s = q + k * e.p / (1 + e.n + e.out) as f32;
                if s > score {
                    (best, score) = (i, s);
                }
            }
            let edge = node.first as usize + best;
            leaf.path.push((at as u32, edge as u32));
            let e = self.edges[edge];
            if e.child != NONE {
                at = e.child as usize;
                continue;
            }
            let child = self.child(&self.nodes[at], e.index);
            self.edges[edge].child = self.nodes.len() as u16;
            at = self.nodes.len();
            let closed = child.closed;
            if child.stuck > 0 {
                self.stuck += 1;
                self.outside[1] += child.stuck;
            }
            self.nodes.push(child);
            if !closed {
                let (n, queue) = (&self.nodes[at], &self.view.as_ref().unwrap().queue);
                let outside = self.moves(n, queue, &mut leaf.legal);
                // With a piece unknown that the side could play, the network's value stands, as past the visible pieces.
                let unknown = leaf.legal.is_empty() && (n.at as usize) < queue.len();
                assert!(!unknown || (self.ahead != Ahead::Row20 && !Self::both_known(queue, n.at as usize, n.hold)), "no legal move on a live board");
                self.outside[1] += outside;
                self.unknown += u32::from(unknown);
                leaf.node = at as u32;
                for &(node, edge) in &leaf.path {
                    self.nodes[node as usize].out += 1;
                    self.edges[edge as usize].out += 1;
                }
                self.pending.push_back(leaf);
                return true;
            }
        }
    }

    /// Root moves by visits, then Q, then policy index: (index, visits, sum of values).
    pub fn ranking(&self) -> Vec<(u16, u16, f32)> {
        if self.nodes.is_empty() {
            return Vec::new();
        }
        let mut r: Vec<(u16, u16, f32)> = self.edges(0).iter().map(|e| (e.index, e.n, e.w)).collect();
        let q = |e: &(u16, u16, f32)| if e.1 == 0 { f32::NEG_INFINITY } else { e.2 / e.1 as f32 };
        r.sort_by(|a, b| b.1.cmp(&a.1).then(q(b).total_cmp(&q(a))).then(a.0.cmp(&b.0)));
        r
    }
}

#[cfg(test)]
#[path = "search_tests.rs"]
mod tests;
