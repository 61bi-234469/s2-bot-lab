//! The search on made-up answers, driven here natively and without this crate's calls; tests-js/nn-search-bridge.test.mjs drives
//! the WASM through the page's own bridge. Both have to give the saved answers of each search the page makes: expected-32.jsonl
//! with 2,000 visits and 32 leaves, expected.jsonl with 500 and 8.
//! positions.jsonl holds 12 made-up requests, the last four with blocks in row 20 or above. `SAVE_EXPECTED=1 cargo test` writes the answers, only for a
//! change of the search that is meant.
use s2_nn_search_wasm::moves::{spawn_row, uses_hold};
use s2_nn_search_wasm::search::{Ahead, Rules, Tree, STAGE0};
use s2_nn_search_wasm::view::WIDE_BYTES;
use s2_nn_search_wasm::{answer, cut, open, result, rules, start, view_of};
use serde_json::{json, Value};

fn positions() -> Vec<Value> {
    asked(500, 8)
}
fn asked(visits: u32, leaves: u32) -> Vec<Value> {
    include_str!("positions.jsonl").lines().map(|line| {
        let mut r: Value = serde_json::from_str(line).unwrap();
        (r["visits"], r["c"], r["leaves"]) = (json!(visits), json!(0.7), json!(leaves));
        r
    }).collect()
}

/// One call of the network, for every leaf that waits.
fn answered(tree: &mut Tree) {
    let answers: Vec<(f32, Vec<f32>)> = (0..tree.leaves()).map(|leaf| {
        let mut row = [0; WIDE_BYTES];
        tree.input_of(leaf).write(&mut row);
        let (value, logits) = answer(&row);
        (value, tree.legal_of(leaf).iter().map(|&m| logits[m as usize]).collect())
    }).collect();
    for (value, logits) in answers {
        tree.supply(value, &logits);
    }
}
fn searched(r: &Value) -> Value {
    let mut tree = open(r).unwrap();
    while tree.advance() {
        answered(&mut tree);
    }
    result(&tree).unwrap()
}

#[test]
fn the_search_gives_the_saved_answers() {
    for (visits, leaves, file) in [(500, 8, "expected.jsonl"), (2000, 32, "expected-32.jsonl")] {
        let got: Vec<String> = asked(visits, leaves).iter().map(|r| searched(r).to_string()).collect();
        let path = format!("{}/tests/{file}", env!("CARGO_MANIFEST_DIR"));
        if std::env::var_os("SAVE_EXPECTED").is_some() {
            std::fs::write(path, got.join("\n") + "\n").unwrap();
            continue;
        }
        let saved = std::fs::read_to_string(path).unwrap();
        assert_eq!(got.len(), 12);
        assert_eq!(got, saved.lines().collect::<Vec<_>>(), "{file}");
    }
}

/// What `s:0.7:2000:32_spawn` and `s:0.7:500:8_spawn` mean, the searches that the page asks for.
#[test]
fn the_rules_are_those_of_the_matches() {
    let of = |visits: Value, c: Value, leaves: Value| rules(&json!({ "visits": visits, "c": c, "leaves": leaves }));
    let got = of(json!(500), json!(0.7), json!(8)).unwrap();
    assert_eq!(got, Rules { visits: 500, c: 0.7, value: true, chain: false, rain: 0.0, leaves: 8 });
    assert_eq!(got, Rules { visits: 500, c: 0.7, leaves: 8, ..STAGE0 });
    assert_eq!(of(json!(2000), json!(0.7), json!(32)).unwrap(), Rules { visits: 2000, c: 0.7, leaves: 32, ..STAGE0 });
    assert_eq!(open(&positions()[0]).unwrap().ahead, Ahead::Spawn);
    for (visits, c, leaves) in [(json!(1), json!(0.7), json!(8)), (json!(60_001), json!(0.7), json!(8)), (json!(500), json!("0.7"), json!(8)), (json!(500), json!(0.7), json!(65)), (json!(500), json!(0.7), Value::Null)] {
        assert!(of(visits, c, leaves).is_err());
    }
}

#[test]
fn a_request_without_a_usable_screen_is_refused() {
    for (at, bad) in [("/opponent", Value::Null), ("/opponent/frame", json!(60)), ("/opponent/hold", json!("?")), ("/opponent/next", json!(["I"])), ("/opponentB2b", json!(1))] {
        let mut r = positions().swap_remove(0);
        *r.pointer_mut(at).unwrap() = bad;
        assert_eq!(open(&r).err().as_deref(), Some("a request without a usable screen of the opponent"), "{at}");
    }
}

/// A search that is cut answers as one that was told that many visits from the start, wherever it is cut; and not while a leaf waits.
#[test]
fn a_cut_search_is_the_search_of_that_many_visits() {
    for (most, r) in [(500, 8), (2000, 32)].into_iter().flat_map(|(visits, leaves)| asked(visits, leaves).into_iter().map(move |r| (visits, r))) {
        let mut cuts = 0;
        for calls in [2, 5, 6, 20, 41] {
            let mut tree = open(&r).unwrap();
            // Visits that end on a lost board need no call, so a search may be over before.
            for _ in 0..calls {
                if !tree.advance() { break }
                assert_eq!(cut(&mut tree).unwrap_err(), "leaves wait for their answers");
                answered(&mut tree);
            }
            if tree.visits >= most { continue }
            assert!(tree.chosen.is_none());
            let got = cut(&mut tree).unwrap();
            let mut short = r.clone();
            short["visits"] = json!(got["visits"]);
            assert_eq!(got.to_string(), searched(&short).to_string());
            assert_eq!(got["move"], got["ranking"][0][0]);
            assert!(!tree.advance(), "a cut search is over");
            cuts += 1;
        }
        assert!(cuts >= 4, "{cuts} cuts");
        // A move that is chosen already stays, with all its visits.
        let mut whole = open(&r).unwrap();
        while whole.advance() {
            answered(&mut whole);
        }
        assert_eq!(cut(&mut whole).unwrap().to_string(), searched(&r).to_string());
        // The first call looks at the position itself: no move has been looked at yet.
        let mut first = open(&r).unwrap();
        assert!(first.advance());
        answered(&mut first);
        assert!(cut(&mut first).is_err());
    }
}

/// The board of the first request with these rows in it, and whether the last lock cleared lines.
fn with(rows: &[(usize, &str)], cleared: bool) -> Value {
    let mut r = positions().swap_remove(0);
    let mut cells = vec![b'_'; 400];
    for (y, row) in rows {
        cells[y * 10..y * 10 + 10].copy_from_slice(row.as_bytes());
    }
    (r["before"]["cells"], r["before"]["lastWasClear"]) = (json!(String::from_utf8(cells).unwrap()), json!(cleared));
    r
}

/// Row 20 and above are part of the board: what ends a side is a piece that cannot spawn, or no lock that the policy can name.
#[test]
fn a_board_above_the_visible_field_is_searched() {
    // The four high positions of the file: beside an open spawn; risen; a HOLD that cannot spawn; risen over a deep column.
    let high = positions().split_off(8);
    let trees: Vec<Tree> = high.iter().map(|r| open(r).unwrap()).collect();
    for (r, tree) in high.iter().zip(&trees) {
        let view = view_of(r).unwrap();
        assert!(view.board.cols.iter().any(|c| c >> 20 != 0) && tree.waiting() && !tree.leaf_legal().is_empty());
        assert_eq!(view.cleared, r["before"]["lastWasClear"] == true);
    }
    let spawn = |i: usize, cleared: bool| { let v = view_of(&high[i]).unwrap(); spawn_row(&v.board, v.queue[0], cleared) };
    assert_eq!([spawn(0, false), spawn(1, false), spawn(1, true), spawn(2, false)], [Some(21), None, Some(22), Some(21)]);
    assert_eq!(trees.iter().map(|t| t.leaf_legal().iter().any(|&m| uses_hold(m))).collect::<Vec<_>>(), [true, true, false, true]);
    assert_eq!(trees.iter().map(|t| t.outside[0] > 0).collect::<Vec<_>>(), [true, false, false, true], "locks too high for the policy");
    // A block over an open spawn; columns beside it; a stack from which a lock can lie above row 23.
    for rows in [vec![(20, "L_________")], vec![(23, "LLL____LLL")], vec![(19, "LLLL_LLLLL"), (22, "LLLL______")], vec![(39, "_________L")], vec![(19, "LLLLLLLLL_")]] {
        let mut tree = start(&with(&rows, false)).unwrap().unwrap();
        while tree.advance() {
            answered(&mut tree);
        }
        assert!(result(&tree).is_some(), "{rows:?}");
    }
}

/// Nothing can be asked about a side without a move, in a match or in an analysis.
#[test]
fn a_side_without_a_move_is_not_searched() {
    let wall = |to: usize| (0..to).map(|y| (y, "LLLLLLLLL_")).collect::<Vec<_>>();
    // The spawn is taken: only after a clear a piece rises over it.
    assert_eq!(start(&with(&[(21, "____LL____")], false)).unwrap().err(), Some("no legal move"));
    assert!(start(&with(&[(21, "____LL____")], true)).unwrap().is_ok());
    assert!(start(&with(&wall(23), true)).unwrap().is_ok());
    // It rises, and every lock lies too high: a lid is on the one deep column.
    let mut lid = wall(24);
    lid.push((24, "_________L"));
    assert_eq!(start(&with(&lid, true)).unwrap().err(), Some("no legal move"));
    // Which it is has to be said.
    for said in [Value::Null, json!("true")] {
        let mut r = with(&[], false);
        r["before"]["lastWasClear"] = said;
        assert_eq!(start(&r).err().as_deref(), Some("a request that does not say whether the last lock cleared lines"));
    }
}
