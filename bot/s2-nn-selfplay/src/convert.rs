//! Turns saved positions into policy indices and network inputs: those of a request (`view`, `screen`), and the records of
//! whole games (`cc2-s2-position-log/1`), of which it counts what they cover. The games come as JSON lines
//! `{ group, file, games: [[left records], [right records]] }`; `left` is the side named so in the match.
use crate::env::{Game, SENT_HISTORY};
use crate::moves;
use crate::trace::{piece_from, spin_from};
use crate::view::{PublicView, Screen, SCREEN_ROWS};
use cold_clear_2_s2::data::{Board, Piece, PieceLocation};
use cold_clear_2_s2::native_s2::Chain;
use cold_clear_2_s2::spike_stress::Multiplier;
use serde_json::{json, Value};
use std::collections::BTreeMap;

pub fn pose(identity: &str) -> PieceLocation {
    let v: Value = serde_json::from_str(identity).expect("identity JSON");
    let l = &v["location"];
    let rotation = ["north", "west", "south", "east"].iter().position(|&r| r == l["orientation"]).expect("rotation");
    PieceLocation { piece: piece_from(l["type"].as_str().unwrap().chars().next().unwrap()), rotation: moves::ROTATIONS[rotation],
        x: l["x"].as_i64().unwrap() as i8, y: l["y"].as_i64().unwrap() as i8 }
}

/// The view a record gives by itself, with the opponent's B2B and the side's own sent rows from earlier records. A record that does
/// not say whether the last lock cleared lines (`lastWasClear`) counts as one that did not.
pub fn view(r: &Value, opponent_b2b: u32, sent: [u32; SENT_HISTORY], multiplier: &mut Multiplier) -> PublicView {
    let b = &r["before"];
    let (mut board, mut g) = (Board { cols: [0; 10] }, Board { cols: [0; 10] });
    for (i, c) in b["cells"].as_str().unwrap().bytes().enumerate() {
        if c != b'_' { board.cols[i % 10] |= 1 << (i / 10); }
        if c == b'G' { g.cols[i % 10] |= 1 << (i / 10); }
    }
    let n = |v: &Value| v.as_u64().expect("count") as u32;
    assert_eq!(b["holdAvailable"], true);
    let pieces = r["pieces"].as_u64().unwrap();
    PublicView { board, g, queue: b["queue"].as_str().unwrap().chars().map(piece_from).collect(),
        hold: b["hold"].as_str().map(|h| piece_from(h.chars().next().unwrap())), chain: Chain { combo: n(&b["combo"]), b2b: n(&b["b2b"]) },
        pieces, cleared: b["lastWasClear"] == true, multiplier: multiplier.at(pieces as i64 * 60), pending: n(&b["pendingRows"]), due: n(&b["dueThisLockRows"]), opponent_b2b, sent, screen: None }
}

/// The opponent's screen of a game played elsewhere: src-js/opponent-screen-observation.mjs, whose B2B is the view's. None
/// unless all that the network reads of it is there, well formed and of the request's own `frame`: it has learnt neither
/// a missing part nor an older screen, and a later one may not be read. `current.cells` it does not read, so they may be missing.
/// A HOLD of null is an empty one; only one that is not there at all is unknown.
pub fn screen(o: &Value, frame: u64, b2b: u32) -> Option<Screen> {
    if o["id"] != "s2-opponent-screen-observation/1" || o["frame"].as_u64() != Some(frame) || o["b2b"].as_u64() != Some(b2b.into()) { return None }
    let piece = |v: &Value| v.as_str().filter(|s| s.len() == 1 && "IOTLJSZ".contains(*s)).map(|s| piece_from(s.as_bytes()[0] as char));
    let n = |v: &Value| v.as_u64().and_then(|n| u32::try_from(n).ok());
    let (mut board, mut g) = (Board { cols: [0; 10] }, Board { cols: [0; 10] });
    for (y, row) in o["board"].as_array().filter(|rows| rows.len() <= SCREEN_ROWS as usize)?.iter().enumerate() {
        for (x, c) in row.as_str().filter(|r| r.len() == 10 && r.bytes().all(|c| b"_XG".contains(&c)))?.bytes().enumerate() {
            if c != b'_' { board.cols[x] |= 1 << y; }
            if c == b'G' { g.cols[x] |= 1 << y; }
        }
    }
    let hold = match o.get("hold")? { Value::Null => None, h => Some(piece(h)?) };
    let next = o["next"].as_array()?.iter().map(piece).collect::<Option<Vec<Piece>>>()?.try_into().ok()?;
    Some(Screen { board, g, current: piece(&o["current"]["piece"])?, hold, next, pending: n(&o["pendingRows"])?, combo: n(&o["combo"])? })
}

/// Legal index with HOLD use, cells and the strongest spin the engine gives there.
pub fn strongest(legal: &[u16], hold: bool, l: PieceLocation) -> Option<u16> {
    moves::SPINS.iter().rev().map(|&s| moves::policy_index(hold, l, s)).find(|i| legal.binary_search(i).is_ok())
}

pub fn convert(input: &str) -> Value {
    let mut count: BTreeMap<String, u64> = BTreeMap::new();
    let mut first: BTreeMap<String, Value> = BTreeMap::new();
    let mut multiplier = Multiplier::new();
    for line in std::fs::read_to_string(input).expect("records").lines() {
        let v: Value = serde_json::from_str(line).unwrap();
        let group = v["group"].as_str().unwrap();
        for game in v["games"].as_array().unwrap() {
            let sides: [&Vec<Value>; 2] = [0, 1].map(|s| game["sides"][s].as_array().unwrap());
            let mut replay = Game::new(game["seed"].as_u64().unwrap() as u32);
            let rounds = sides[0].iter().filter(|r| r["committed"] == true).count();
            let mut sent = [[0u32; SENT_HISTORY]; 2];
            for round in 0..sides[0].len().max(sides[1].len()) {
                let mut played = [0u16; 2];
                for s in 0..2 {
                    let Some(r) = sides[s].get(round) else { continue };
                    let role = r["role"].as_str().unwrap();
                    let mut add = |name: &str, n: u64| *count.entry(format!("{group} {role}: {name}")).or_default() += n;
                    let mut example = |name: &str, what: Value| { first.entry(format!("{group} {role}: {name}")).or_insert(what); };
                    let place = json!({ "file": v["file"], "seed": game["seed"], "side": s, "pieces": round });
                    assert_eq!(r["pieces"].as_u64().unwrap() as usize, round);
                    let opponent = if round == 0 { 0 } else { sides[1 - s][round - 1]["lock"]["b2b"].as_u64().unwrap() as u32 };
                    let own = view(r, opponent, sent[s], &mut multiplier);
                    // The same input from the replayed match.
                    if round == replay.round {
                        let m = multiplier.at(replay.sides[s].core.frame);
                        let referee = PublicView::of(&replay.sides[s], replay.sides[1 - s].core.chain.b2b, m);
                        add("inputs", 1);
                        if referee.input().bytes() != own.input().bytes() {
                            add("inputs that differ from the replay", 1);
                            example("inputs that differ from the replay", place.clone());
                        }
                    }
                    let current: Piece = own.queue[0];
                    let mut legal = Vec::new();
                    crate::env::legal(&own.board, &own.queue, 0, own.hold, &mut legal);
                    if r["committed"] == true {
                        let l = pose(r["played"].as_str().unwrap());
                        played[s] = moves::policy_index(l.piece != current, l, spin_from(r["lock"]["spin"].as_str().unwrap()));
                        add("played moves", 1);
                        if r["played"] != r["selected"] { add("played moves other than the search's first", 1); }
                        if legal.binary_search(&played[s]).is_err() {
                            add("played moves the engine cannot reach", 1);
                            example("played moves the engine cannot reach", json!({ "at": place.clone(), "played": r["played"], "spin": r["lock"]["spin"] }));
                        }
                        sent[s].rotate_right(1);
                        sent[s][0] = r["lock"]["sent"].as_u64().unwrap() as u32;
                    } else {
                        add("uncommitted records", 1);
                    }
                    match r["root"].as_array() {
                        None => add("records without root candidates", 1),
                        Some(root) => {
                            add("records with root candidates", 1);
                            if root.len() < 8 {
                                add("records with fewer than 8 candidates", 1);
                                if r["rootChildren"].as_u64() == Some(root.len() as u64) { add("records with fewer than 8 candidates, all of them saved", 1); }
                            }
                            let mut indices = BTreeMap::new();
                            for c in root {
                                add("root candidates", 1);
                                let l = pose(c["identity"].as_str().unwrap());
                                match strongest(&legal, l.piece != current, l) {
                                    Some(i) => if indices.insert(i, ()).is_some() { add("root candidates merged into an earlier one", 1); },
                                    None => {
                                        add("root candidates the engine cannot reach", 1);
                                        example("root candidates the engine cannot reach", json!({ "at": place.clone(), "candidate": c["identity"] }));
                                    }
                                }
                            }
                            if indices.is_empty() { add("records whose candidates are all unreachable", 1); }
                        }
                    }
                }
                if round < rounds {
                    replay.play_saved(played, &mut multiplier);
                }
            }
            *count.entry(format!("{group}: games")).or_default() += 1;
        }
    }
    json!({ "count": count, "first": first })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::trace::Random;
    use crate::view::SCREEN_NEXT;

    /// The observation that the JS referee makes of a side gives the screen that `match` gives of it.
    #[test]
    fn an_observation_gives_the_same_screen() {
        let name = |p: Piece| format!("{p:?}");
        let (mut multiplier, mut r, mut held) = (Multiplier::new(), Random(9), 0);
        for seed in 0..20u32 {
            let mut game = Game::new(703_200 + seed);
            loop {
                let moves = [0, 1].map(|s| { let mut legal = Vec::new(); game.sides[s].legal(&mut legal); legal[r.below(legal.len())] });
                for side in &game.sides {
                    let cell = |x: usize, y: usize| match (side.core.board.cols[x] >> y & 1, side.core.g.cols[x] >> y & 1) { (0, _) => '_', (_, 0) => 'X', _ => 'G' };
                    let mut board: Vec<String> = (0..SCREEN_ROWS as usize).map(|y| (0..10).map(|x| cell(x, y)).collect()).collect();
                    while board.last().is_some_and(|row| row == "__________") { board.pop(); }
                    let seen = json!({ "id": "s2-opponent-screen-observation/1", "frame": 60, "board": board, "current": { "piece": name(side.queue[0]), "cells": [] }, "hold": side.hold.map(name),
                        "next": side.queue[1..=SCREEN_NEXT].iter().map(|&p| name(p)).collect::<Vec<_>>(), "pendingRows": side.core.garbage.size(), "b2b": side.core.chain.b2b, "combo": side.core.chain.combo });
                    let b2b = side.core.chain.b2b;
                    assert_eq!(screen(&seen, 60, b2b), Some(Screen::of(side)));
                    // What a host cannot tell takes the screen away, and never the program.
                    for k in ["board", "current", "next", "pendingRows", "b2b", "combo"] {
                        let mut less = seen.clone();
                        less[k] = Value::Null;
                        assert_eq!(screen(&less, 60, b2b), None, "{k}");
                    }
                    for k in ["board", "current", "hold", "next", "pendingRows", "b2b", "combo"] {
                        let mut less = seen.clone();
                        less.as_object_mut().unwrap().remove(k);
                        assert_eq!(screen(&less, 60, b2b), None, "no {k}");
                    }
                    let mut cells = seen.clone();
                    cells["current"].as_object_mut().unwrap().remove("cells");
                    assert_eq!(screen(&cells, 60, b2b), Some(Screen::of(side)), "the falling piece's cells are not read");
                    // Nor is a screen made of what is not of the schema, of another frame, or of another B2B than the view's.
                    for (at, bad) in [("/id", json!("s2-opponent-screen-observation/2")), ("/frame", json!(0)), ("/frame", json!(120)), ("/frame", Value::Null), ("/b2b", json!(b2b + 1)),
                        ("/board", json!(["_".repeat(9)])), ("/board", json!(["_".repeat(11)])), ("/board", json!(["_________?"])), ("/board", json!([null])), ("/board", json!(vec!["X_________"; SCREEN_ROWS as usize + 1])), ("/board", json!("")),
                        ("/current/piece", json!("")), ("/current/piece", json!("TT")), ("/current/piece", json!("t")), ("/hold", json!("")), ("/hold", json!("Q")), ("/hold", json!(1)),
                        ("/next", json!(["I", "O", "T", "L"])), ("/next", json!(["I", "O", "T", "L", "J", "S"])), ("/next", json!(["I", "O", null, "L", "J"])), ("/next/4", json!("SZ")),
                        ("/pendingRows", json!(-1)), ("/pendingRows", json!(1u64 << 32)), ("/combo", json!("3")), ("/combo", json!(1.5))] {
                        let mut other = seen.clone();
                        *other.pointer_mut(at).unwrap() = bad.clone();
                        assert_eq!(screen(&other, 60, b2b), None, "{at} {bad}");
                    }
                    held += usize::from(side.hold.is_some());
                }
                if game.play(moves, &mut multiplier).1.is_some() { break }
            }
        }
        assert!(held > 100, "{held} with a HOLD");
        assert_eq!(screen(&Value::Null, 60, 0), None);
        assert_eq!(screen(&json!([]), 60, 0), None);
    }
}
