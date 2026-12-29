//! The search on made-up answers, driven here natively and without this crate's calls; tests-js/nn-search-bridge.test.mjs drives
//! the WASM through the page's own bridge. Both have to give expected.jsonl.
//! positions.jsonl holds 8 made-up requests. `SAVE_EXPECTED=1 cargo test` writes expected.jsonl, only for a
//! change of the search that is meant.
use s2_nn_search_wasm::search::{Rules, STAGE0};
use s2_nn_search_wasm::view::WIDE_BYTES;
use s2_nn_search_wasm::{answer, open, result, rules};
use serde_json::{json, Value};

fn positions() -> Vec<Value> {
    include_str!("positions.jsonl").lines().map(|line| {
        let mut r: Value = serde_json::from_str(line).unwrap();
        (r["visits"], r["c"], r["leaves"]) = (json!(500), json!(0.7), json!(8));
        r
    }).collect()
}

#[test]
fn the_search_gives_the_saved_answers() {
    let got: Vec<String> = positions().iter().map(|r| {
        let mut tree = open(r).unwrap();
        while tree.advance() {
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
        result(&tree).unwrap().to_string()
    }).collect();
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
