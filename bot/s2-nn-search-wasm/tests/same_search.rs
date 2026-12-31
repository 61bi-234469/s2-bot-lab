//! The search on made-up answers, driven here natively and without this crate's calls; tests-js/nn-search-bridge.test.mjs drives
//! the WASM through the page's own bridge. Both have to give expected.jsonl.
//! positions.jsonl holds 8 made-up requests. `SAVE_EXPECTED=1 cargo test` writes expected.jsonl, only for a
//! change of the search that is meant.
use s2_nn_search_wasm::search::{Rules, Tree, STAGE0};
use s2_nn_search_wasm::view::WIDE_BYTES;
use s2_nn_search_wasm::{answer, cannot_handle, cut, open, result, rules, start, view_of};
use serde_json::{json, Value};

fn positions() -> Vec<Value> {
    include_str!("positions.jsonl").lines().map(|line| {
        let mut r: Value = serde_json::from_str(line).unwrap();
        (r["visits"], r["c"], r["leaves"]) = (json!(500), json!(0.7), json!(8));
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
    let got: Vec<String> = positions().iter().map(|r| searched(r).to_string()).collect();
    if std::env::var_os("SAVE_EXPECTED").is_some() {
        std::fs::write(concat!(env!("CARGO_MANIFEST_DIR"), "/tests/expected.jsonl"), got.join("\n") + "\n").unwrap();
        return;
    }
    let expected: Vec<&str> = include_str!("expected.jsonl").lines().collect();
    assert_eq!(got.len(), 8);
    assert_eq!(got, expected);
}

/// What `s:0.7:500:8` means, the search that the page asks for.
#[test]
fn the_rules_are_those_of_the_match_with_eight_leaves() {
    let of = |visits: Value, c: Value, leaves: Value| rules(&json!({ "visits": visits, "c": c, "leaves": leaves }));
    let got = of(json!(500), json!(0.7), json!(8)).unwrap();
    assert_eq!(got, Rules { visits: 500, c: 0.7, value: true, chain: false, rain: 0.0, leaves: 8 });
    assert_eq!(got, Rules { visits: 500, c: 0.7, leaves: 8, ..STAGE0 });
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
    for r in positions() {
        let mut cuts = 0;
        for calls in [2, 5, 6, 20, 41] {
            let mut tree = open(&r).unwrap();
            // Visits that end on a lost board need no call, so a search may be over before.
            for _ in 0..calls {
                if !tree.advance() { break }
                assert_eq!(cut(&mut tree).unwrap_err(), "leaves wait for their answers");
                answered(&mut tree);
            }
            if tree.visits >= 500 { continue }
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

/// Boards of a match that the search has no place for. An analysis is not asked about them and opens as it did.
#[test]
fn a_live_board_with_a_block_above_the_field_is_not_searched() {
    let with = |rows: &[(usize, &str)], live: bool| {
        let mut r = positions().swap_remove(0);
        let mut cells = vec![b'_'; 400];
        for (y, row) in rows {
            cells[y * 10..y * 10 + 10].copy_from_slice(row.as_bytes());
        }
        r["before"]["cells"] = json!(String::from_utf8(cells).unwrap());
        if live { r["live"] = json!(true); }
        r
    };
    let block = Some("a block in row 20 or above");
    // Beside an open spawn; in the spawn; on a stack whose top a lock would leave the policy's 24 rows from.
    for rows in [vec![(20, "L_________")], vec![(21, "____LL____")], vec![(23, "LLL____LLL")], vec![(19, "LLLL_LLLLL"), (22, "LLLL______")], vec![(39, "_________L")]] {
        let r = with(&rows, true);
        assert_eq!(cannot_handle(&view_of(&r).unwrap()), block, "{rows:?}");
        assert_eq!(start(&r).unwrap().err(), block, "{rows:?}");
    }
    // Up to row 19 every piece has moves, and all of them have an index.
    for rows in [vec![(19, "LLLLLLLLL_")], vec![(18, "LLLLLLLLL_"), (19, "___LLLL___")]] {
        let r = with(&rows, true);
        assert_eq!(cannot_handle(&view_of(&r).unwrap()), None, "{rows:?}");
        let mut tree = start(&r).unwrap().unwrap();
        while tree.advance() {
            answered(&mut tree);
        }
        assert!(result(&tree).is_some());
    }
    // The question is only put to a live request: an analysis is opened as before.
    assert!(start(&with(&[(20, "L_________")], false)).unwrap().is_ok());
}
