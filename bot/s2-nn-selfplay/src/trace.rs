//! Replays to compare with the JS Simulator: `replay` plays saved moves, `random` plays random legal ones. Both
//! write one JSON line per side and round (the state before the lock, the legal moves, the move and its result). `positions` and
//! `rounds` start from given states: every move of one side, and one round of both.
use crate::env::{Deal, End, Game, LockResult, Rule, Side};
use crate::moves;
use cold_clear_2_s2::data::{Board, Piece, PieceLocation};
use cold_clear_2_s2::native_s2::{CanonicalSpin, Chain};
use cold_clear_2_s2::spike_stress::{GarbageQueue, Multiplier, Packet, Rng};
use serde_json::{json, Value};
use std::io::Write;

pub fn piece_from(c: char) -> Piece {
    moves::PIECES["IOTLJSZ".find(c).expect("piece letter")]
}
pub fn letter(p: Piece) -> char {
    b"IOTLJSZ"[p as usize] as char
}
pub fn spin_from(s: &str) -> CanonicalSpin {
    moves::SPINS[["none", "mini", "normal"].iter().position(|&n| n == s).expect("spin name")]
}
fn columns(b: &Board) -> Value {
    json!(b.cols.map(|c| format!("{c:x}")))
}

fn state(s: &Side) -> Value {
    let q = &s.core.garbage;
    json!({ "b": columns(&s.core.board), "g": columns(&s.core.g), "q": s.queue.iter().map(|&p| letter(p)).collect::<String>(),
        "h": s.hold.map(letter), "b2b": s.core.chain.b2b, "combo": s.core.chain.combo, "frame": s.core.frame, "pieces": s.core.pieces,
        "packets": q.packets.iter().map(|p| json!([p.amount, p.frame])).collect::<Vec<_>>(), "rng": q.rng.value,
        "column": q.last_column.map_or(-1, i32::from), "changed": q.has_changed_column, "sent": q.sent, "received": q.received })
}
/// `state`, and what only the rule `Spawn` asks for: whether the last lock cleared lines.
fn state_under(rule: Rule, s: &Side) -> Value {
    let mut v = state(s);
    if rule == Rule::Spawn { v["cleared"] = json!(s.core.cleared) }
    v
}
/// The side a `state` is of. What it does not say is as at the start of a game.
fn side_of(v: &Value) -> Side {
    let n = |k: &str| v[k].as_u64().unwrap();
    let columns = |k: &str| Board { cols: std::array::from_fn(|x| u64::from_str_radix(v[k][x].as_str().unwrap(), 16).unwrap()) };
    let [mut side, _] = Game::new(0).sides;
    side.core.board = columns("b");
    side.core.g = columns("g");
    side.core.chain = Chain { combo: n("combo") as u32, b2b: n("b2b") as u32 };
    side.core.frame = n("frame") as i64;
    side.core.pieces = n("pieces");
    side.core.cleared = v["cleared"] == true;
    side.core.garbage = GarbageQueue { packets: v["packets"].as_array().unwrap().iter()
            .map(|p| Packet { amount: p[0].as_u64().unwrap() as u32, frame: p[1].as_i64().unwrap() }).collect(),
        rng: Rng { value: n("rng") }, last_column: u8::try_from(v["column"].as_i64().unwrap()).ok(),
        has_changed_column: v["changed"].as_bool().unwrap(), sent: n("sent"), received: n("received") };
    side.queue = v["q"].as_str().unwrap().chars().map(piece_from).collect();
    side.hold = v["h"].as_str().map(|h| piece_from(h.chars().next().unwrap()));
    side
}
fn result(r: &LockResult) -> Value {
    json!({ "lines": r.clear.lines, "spin": moves::spin_index(r.clear.spin), "pc": r.clear.perfect_clear, "attack": r.attack,
        "sent": r.sent, "cancelled": r.cancelled, "holes": r.holes })
}

/// `choose` gives each side's move, None for a side without one; or None to stop here.
fn run(id: usize, seed: u32, rule: Rule, saved: bool, out: &mut impl Write, mut choose: impl FnMut(&Game, [&[u16]; 2]) -> Option<[Option<u16>; 2]>) {
    let (mut game, mut multiplier) = (Game::new(seed).under(rule), Multiplier::new());
    let mut end = None;
    loop {
        let before = [0, 1].map(|s| state_under(rule, &game.sides[s]));
        let (mut legal, mut outside) = ([Vec::new(), Vec::new()], [0; 2]);
        if end.is_none() || end == Some(End::LockCap) {
            for s in 0..2 {
                outside[s] = game.legal(s, &mut legal[s]);
            }
        }
        let mut picked = if end.is_none() { choose(&game, [&legal[0], &legal[1]]) } else { None };
        if let Some(moves) = picked {
            end = game.before_locks(moves.map(|m| m.map(moves::uses_hold)));
            if end.is_some() { picked = None }
        }
        let Some(picked) = picked else {
            let mut last = json!({ "id": id, "seed": seed, "round": game.round, "final": before, "end": end.map(|e| format!("{e:?}")),
                "legal": legal });
            if rule == Rule::Spawn { last["outside"] = json!(outside) }
            writeln!(out, "{last}").unwrap();
            return;
        };
        let picked = picked.map(|m| m.expect("a move"));
        let round = game.round;
        let (results, e) = if saved { game.play_saved(picked, &mut multiplier) } else { game.play(picked, &mut multiplier) };
        end = e;
        for s in 0..2 {
            let mut line = json!({ "id": id, "seed": seed, "round": round, "side": s, "before": before[s], "legal": legal[s],
                "move": picked[s], "result": result(&results[s]) });
            if rule == Rule::Spawn { line["outside"] = json!(outside[s]) }
            writeln!(out, "{line}").unwrap();
        }
    }
}

/// Input: `[{ id, seed, moves: [[[hold, piece, rotation, x, y, spin], ...left], [...right]] }]`, bot coordinates.
fn moves_file(input: &str) -> Vec<(usize, u32, [Vec<u16>; 2])> {
    let games: Vec<Value> = serde_json::from_str(&std::fs::read_to_string(input).expect("moves file")).expect("moves JSON");
    games.iter().map(|g| {
        let sides: [Vec<u16>; 2] = [0, 1].map(|s| {
            g["moves"][s].as_array().unwrap().iter().map(|m| {
                let rotation = ["north", "west", "south", "east"].iter().position(|&r| r == m[2]).expect("rotation name");
                let l = PieceLocation { piece: piece_from(m[1].as_str().unwrap().chars().next().unwrap()), rotation: moves::ROTATIONS[rotation],
                    x: m[3].as_i64().unwrap() as i8, y: m[4].as_i64().unwrap() as i8 };
                moves::policy_index(m[0].as_bool().unwrap(), l, spin_from(m[5].as_str().unwrap()))
            }).collect()
        });
        (g["id"].as_u64().unwrap() as usize, g["seed"].as_u64().unwrap() as u32, sides)
    }).collect()
}

/// (seed, moves of both sides) of every game in the file, cut to the rounds both sides locked.
pub fn saved_games(input: &str) -> Vec<(u32, [Vec<u16>; 2])> {
    moves_file(input).into_iter().map(|(_, seed, mut m)| {
        let rounds = m[0].len().min(m[1].len());
        m.iter_mut().for_each(|s| s.truncate(rounds));
        (seed, m)
    }).collect()
}

pub fn replay(input: &str, out: &mut impl Write) {
    for (id, seed, sides) in moves_file(input) {
        run(id, seed, Rule::Row20, true, out, |game, _| Some([Some(*sides[0].get(game.round)?), Some(*sides[1].get(game.round)?)]));
    }
}

/// SplitMix64, the crate's only source of random choices.
#[derive(Clone, Debug, PartialEq)]
pub struct Random(pub u64);
impl Random {
    pub fn next(&mut self) -> u64 {
        self.0 = self.0.wrapping_add(0x9e37_79b9_7f4a_7c15);
        let mut z = self.0;
        z = (z ^ (z >> 30)).wrapping_mul(0xbf58_476d_1ce4_e5b9);
        z = (z ^ (z >> 27)).wrapping_mul(0x94d0_49bb_1331_11eb);
        z ^ (z >> 31)
    }
    pub fn below(&mut self, n: usize) -> usize {
        (self.next() % n as u64) as usize
    }
    /// In (0, 1).
    pub fn unit(&mut self) -> f64 {
        ((self.next() >> 11) as f64 + 0.5) / (1u64 << 53) as f64
    }
    /// Gamma(shape) for a shape below 1, by Marsaglia and Tsang.
    pub fn gamma(&mut self, shape: f64) -> f64 {
        let d = shape + 1.0 - 1.0 / 3.0;
        let c = 1.0 / (9.0 * d).sqrt();
        loop {
            let normal = (-2.0 * self.unit().ln()).sqrt() * (std::f64::consts::TAU * self.unit()).cos();
            let v = (1.0 + c * normal).powi(3);
            if v > 0.0 && self.unit().ln() < 0.5 * normal * normal + d - d * v + d * v.ln() {
                return d * v * self.unit().powf(1.0 / shape);
            }
        }
    }
}

/// Pieces and first hole states of a game of this crate's own, for checks.
pub fn deal(deal: Deal, bags: usize) -> Value {
    let game = Game::dealt(deal);
    json!(game.sides.map(|mut s| {
        while s.queue.len() < bags * 7 {
            s.deal_more();
        }
        json!({ "queue": s.queue.iter().map(|&p| letter(p)).collect::<String>(), "holes": s.core.garbage.rng.value })
    }))
}

pub fn random(first_seed: u32, games: usize, rule: Rule, out: &mut impl Write) {
    for id in 0..games {
        let seed = first_seed + id as u32;
        let mut r = Random(seed as u64);
        run(id, seed, rule, false, out, |_, legal| {
            assert!(rule != Rule::Row20 || legal.iter().all(|l| !l.is_empty()), "no legal move on a live board (seed {seed})");
            Some(legal.map(|l| (!l.is_empty()).then(|| l[r.below(l.len())])))
        });
    }
}

/// Made-up positions, one JSON object per line in the shape of `state`: writes the legal moves of each and, for every
/// one of them, the lock result and the state after it. Under the rule `Spawn` a state may also say `cleared`, the moves are
/// those with a policy index, and each lock says as a third value whether a search ends after it (`Side::over`).
pub fn positions(input: &str, rule: Rule, out: &mut impl Write) {
    let mut multiplier = Multiplier::new();
    for line in std::fs::read_to_string(input).expect("positions").lines() {
        let side = side_of(&serde_json::from_str(line).unwrap());
        let mut legal = Vec::new();
        if rule == Rule::Spawn { side.playable(&mut legal); } else { side.legal(&mut legal) }
        let m = multiplier.at(side.core.frame);
        let locks: Vec<Value> = legal.iter().map(|&i| {
            let mut next = side.clone();
            let r = next.play(i, m);
            let mut lock = vec![result(&r), state_under(rule, &next)];
            if rule == Rule::Spawn { lock.push(json!(next.over())) }
            json!(lock)
        }).collect();
        writeln!(out, "{}", json!({ "legal": legal, "locks": locks })).unwrap();
    }
}

/// One round under the rule `Spawn` from given states, for each line `{ round, sides: [state, state], moves }`. A state may also say
/// `cleared`; a move is `[HOLD used, number of moves::every_lock]`, or null for a side without one. Writes for each side: every
/// lock of the current piece and of the one a HOLD brings out (`all`, null where that piece cannot spawn), their spawn rows, the
/// moves with a policy index and how many locks have none. Then how the round ends before its locks; or, if it does not, the lock
/// results, the states after them and the end.
pub fn rounds(input: &str, out: &mut impl Write) {
    let mut multiplier = Multiplier::new();
    for line in std::fs::read_to_string(input).expect("rounds").lines() {
        let v: Value = serde_json::from_str(line).unwrap();
        let mut game = Game::new(0).under(Rule::Spawn);
        (game.sides, game.round) = ([0, 1].map(|s| side_of(&v["sides"][s])), v["round"].as_u64().unwrap() as usize);
        let sides = [0, 1].map(|s| {
            let (side, mut legal) = (&game.sides[s], Vec::new());
            let outside = game.legal(s, &mut legal);
            let pieces = [false, true].map(|hold| side.piece(hold).expect("a dealt piece"));
            let all = pieces.map(|p| { let mut all = Vec::new(); moves::every_lock(&side.core.board, p, side.core.cleared, &mut all).then_some(all) });
            json!({ "all": all, "spawn": pieces.map(|p| moves::spawn_row(&side.core.board, p, side.core.cleared)), "legal": legal, "outside": outside })
        });
        let moves = [0, 1].map(|s| v["moves"][s].as_array().map(|m| {
            let hold = m[0].as_bool().unwrap();
            let (l, spin) = moves::decode_tall(m[1].as_u64().unwrap() as u16, game.sides[s].piece(hold).expect("a dealt piece"));
            (hold, l, spin)
        }));
        let name = |end: Option<End>| end.map(|e| format!("{e:?}"));
        let mut answer = json!({ "sides": sides });
        let before = game.clone();
        let end = game.before_locks(moves.map(|m| m.map(|m| m.0)));
        if end.is_some() {
            assert!(game == before, "a round that ends before its locks changed the game");
            answer["before"] = json!(name(end));
        } else {
            let (results, end) = game.play_poses(moves.map(|m| m.expect("a move")), &mut multiplier);
            (answer["end"], answer["results"]) = (json!(name(end)), json!(results.each_ref().map(result)));
            answer["after"] = json!([0, 1].map(|s| state_under(Rule::Spawn, &game.sides[s])));
        }
        writeln!(out, "{answer}").unwrap();
    }
}
