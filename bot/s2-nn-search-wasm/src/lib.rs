//! The search of bot/s2-nn-selfplay as an import-free WASM module, for the static GUI's experimental network bot. It has no
//! network: the caller takes the waiting leaves, answers them and hands the answers in, until the move is chosen
//! (src-js/nn-search-bridge.mjs).
//!
//! The ABI has the shape of bot/cc2-spike-wasm's: `search_alloc(length)`, `search_dealloc(pointer, length)`, and calls that
//! return a pointer to a little-endian u32 length and that many bytes (`search_dealloc` with length + 4). Numbers are
//! little-endian.
//!   search_start(pointer, length)   a request as JSON (`open`); null when the search has started. A request with `"live": true`
//!                                   may also get `{"cannotHandle": "..."}` (`cannot_handle`), and then no search has started
//!   search_leaves()                 u32 count, count rows of `WIDE_BYTES`, count u16 numbers of legal moves, then those moves,
//!                                   u16 each. Count 0: the move is chosen
//!   search_supply(pointer, length)  f32 each: the value of every leaf of `search_leaves`, then the logits of their legal moves,
//!                                   all in its order; the visits so far
//!   search_cut()                    ends the search with the visits it has, where no leaf waits (`cut`): `result`
//!   search_result()                 `result`
//!   search_answer(pointer, length)  checks only: rows in, `answer` out as the network gives it, all values and then all logits
//! `search_start`, `search_supply`, `search_cut` and `search_result` respond with JSON: `{"ok": true, "value": ...}` or `{"ok": false,
//! "error": "..."}`. A request that is malformed in another way than `open` names traps.
//!
//! The unit tests in the included files belong to the crate they come from; this crate's are in tests/.
#![cfg(not(test))]

// The sources of the self-play crate itself, not copies.
#[path = "../../s2-nn-selfplay/src/convert.rs"]
pub mod convert;
#[allow(dead_code)] // what only its tests use
#[path = "../../s2-nn-selfplay/src/env.rs"]
pub mod env;
#[path = "../../s2-nn-selfplay/src/kicks.rs"]
pub mod kicks;
#[path = "../../s2-nn-selfplay/src/moves.rs"]
pub mod moves;
#[path = "../../s2-nn-selfplay/src/search.rs"]
pub mod search;
#[path = "../../s2-nn-selfplay/src/trace.rs"]
pub mod trace;
#[path = "../../s2-nn-selfplay/src/view.rs"]
pub mod view;

use cold_clear_2_s2::spike_stress::Multiplier;
use search::{multipliers, Rules, Tree, STAGE0};
use serde_json::{json, Value};
use std::cell::RefCell;
use std::sync::OnceLock;
use view::{PublicView, WIDE_BYTES};

/// The rules of a request's search, within their bounds.
pub fn rules(r: &Value) -> Result<Rules, String> {
    let n = |k: &str, least: u64, most: u64| r[k].as_u64().filter(|n| (least..=most).contains(n)).map(|n| n as u32).ok_or(format!("{k}: a number from {least} to {most}"));
    let c = r["c"].as_f64().ok_or("c: a number")? as f32;
    Ok(Rules { visits: n("visits", 2, 60_000)?, c, leaves: n("leaves", 1, 64)?, ..STAGE0 })
}

/// What a request of src-js/nn-analysis-request.mjs shows. The network was trained with the opponent's screen, so a request
/// without a screen of the opponent that `convert::screen` takes is refused.
pub fn view_of(r: &Value) -> Result<PublicView, String> {
    let sent = std::array::from_fn(|i| r["sent"][i].as_u64().expect("sent") as u32);
    let mut view = convert::view(r, r["opponentB2b"].as_u64().expect("opponentB2b") as u32, sent, &mut Multiplier::new());
    view.screen = convert::screen(&r["opponent"], view.pieces * env::FRAMES_PER_LOCK as u64, view.opponent_b2b);
    if view.screen.is_none() {
        return Err("a request without a usable screen of the opponent".into());
    }
    Ok(view)
}

/// The search of a request, with `visits`, `c` and `leaves` beside its own fields (the bridge adds them).
pub fn open(r: &Value) -> Result<Tree<'static>, String> {
    Ok(searching(view_of(r)?, rules(r)?))
}
fn searching(view: PublicView, rules: Rules) -> Tree<'static> {
    static TABLE: OnceLock<Vec<f64>> = OnceLock::new();
    let mut tree = Tree::new(TABLE.get_or_init(multipliers));
    tree.rules = rules;
    tree.start(view);
    tree
}

/// Why a piece that is still in play in a real-time match is none the search can be asked about; the referee there keeps a side
/// alive in positions that are lost (`env::Core::topped_out`), and never searched, in the games the network was trained on. A
/// block in row 20 or above comes first: listing the moves of such a board can reach a lock above row 23, which has no policy index and traps. Below
/// that every lock fits. A board without any move has nothing to search.
pub fn cannot_handle(view: &PublicView) -> Option<&'static str> {
    if view.board.cols.iter().any(|column| column >> 20 != 0) {
        return Some("a block in row 20 or above");
    }
    let mut legal = Vec::new();
    env::legal(&view.board, &view.queue, 0, view.hold, &mut legal);
    legal.is_empty().then_some("no legal move")
}
/// `search_start`: the search, or for a live request why there is none. No other request is looked at for that.
pub fn start(r: &Value) -> Result<Result<Tree<'static>, &'static str>, String> {
    let (view, rules) = (view_of(r)?, rules(r)?);
    let refused = if r["live"] == true { cannot_handle(&view) } else { None };
    Ok(match refused {
        Some(why) => Err(why),
        None => Ok(searching(view, rules)),
    })
}

/// Ends a search that no leaf keeps waiting with the visits it has: the move is then the one a search of exactly that many visits
/// chooses. A move that the search had chosen already stays.
pub fn cut(tree: &mut Tree) -> Result<Value, String> {
    if tree.waiting() {
        return Err("leaves wait for their answers".into());
    }
    if tree.chosen.is_none() {
        if tree.visits < 2 {
            return Err("no visit below the root yet".into());
        }
        tree.rules.visits = tree.visits;
        tree.advance();
    }
    result(tree).ok_or("the move is not chosen yet".into())
}

/// The chosen move and how the search came to it, `ranking` as `Tree::ranking` gives it; None before the move is chosen.
pub fn result(tree: &Tree) -> Option<Value> {
    tree.chosen.map(|index| json!({ "move": index, "visits": tree.visits, "evaluations": tree.evaluations, "calls": tree.calls, "ranking": tree.ranking() }))
}

/// Stands in for the network in checks: the bytes of a row, and the number of a move, decide the value and each logit.
/// `f32::exp` rounds its last bit otherwise in WASM than natively, and the ranking sums sigmoids: the values are eighths from
/// -1 to 3, whose sigmoids come out the same in both. A last bit of the policy matters only where two moves all but tie.
pub fn answer(row: &[u8]) -> (f32, Vec<f32>) {
    let h = row.iter().fold(0xcbf2_9ce4_8422_2325u64, |h, &b| (h ^ b as u64).wrapping_mul(0x100_0000_01b3));
    let number = |salt: u64| (trace::Random(h ^ salt.wrapping_mul(0x9e37_79b9_7f4a_7c15)).next() >> 40) as f32 / (1u64 << 24) as f32;
    ((number(9999) * 33.0).floor() / 8.0 - 1.0, (0..moves::POLICY as u64).map(|i| number(i) * 3.0).collect())
}

fn supply(tree: &mut Tree, numbers: &[f32]) -> Result<Value, String> {
    let leaves = tree.leaves();
    let wanted = leaves + (0..leaves).map(|i| tree.legal_of(i).len()).sum::<usize>();
    if leaves == 0 || numbers.len() != wanted {
        return Err(format!("{} numbers for {leaves} leaves that take {wanted}", numbers.len()));
    }
    if !numbers.iter().all(|n| n.is_finite()) {
        return Err("the network gave a value that is not finite".into());
    }
    let (values, mut logits) = numbers.split_at(leaves);
    for &value in values {
        let (mine, rest) = logits.split_at(tree.leaf_legal().len());
        tree.supply(value, mine);
        logits = rest;
    }
    Ok(json!(tree.visits))
}

thread_local! {
    static SEARCH: RefCell<Option<Tree<'static>>> = const { RefCell::new(None) };
}
fn started<T>(f: impl FnOnce(&mut Tree<'static>) -> T) -> T {
    SEARCH.with(|s| f(s.borrow_mut().as_mut().expect("a started search")))
}

fn respond(payload: &[u8]) -> *mut u8 {
    let mut out = Vec::with_capacity(payload.len() + 4);
    out.extend((payload.len() as u32).to_le_bytes());
    out.extend(payload);
    Box::into_raw(out.into_boxed_slice()) as *mut u8
}
fn respond_json(value: Result<Value, String>) -> *mut u8 {
    respond(match value { Ok(value) => json!({ "ok": true, "value": value }), Err(error) => json!({ "ok": false, "error": error }) }.to_string().as_bytes())
}

#[no_mangle]
pub extern "C" fn search_alloc(length: usize) -> *mut u8 {
    Box::into_raw(vec![0_u8; length].into_boxed_slice()) as *mut u8
}

/// # Safety
/// `pointer` and `length` must be an allocation of this module (`search_alloc`, or a response with length + 4).
#[no_mangle]
pub unsafe extern "C" fn search_dealloc(pointer: *mut u8, length: usize) {
    drop(Box::from_raw(std::ptr::slice_from_raw_parts_mut(pointer, length)));
}

/// # Safety
/// `pointer` must come from `search_alloc(length)`, as for every call here that takes one.
#[no_mangle]
pub unsafe extern "C" fn search_start(pointer: *const u8, length: usize) -> *mut u8 {
    let request = serde_json::from_slice(std::slice::from_raw_parts(pointer, length)).map_err(|_| "request JSON".to_string());
    respond_json(request.and_then(|r| start(&r)).map(|started| {
        let (tree, said) = match started { Ok(tree) => (Some(tree), Value::Null), Err(why) => (None, json!({ "cannotHandle": why })) };
        SEARCH.with(|s| *s.borrow_mut() = tree);
        said
    }))
}

#[no_mangle]
pub extern "C" fn search_leaves() -> *mut u8 {
    started(|tree| {
        tree.advance();
        let leaves = tree.leaves();
        let mut out = (leaves as u32).to_le_bytes().to_vec();
        out.resize(4 + leaves * WIDE_BYTES, 0);
        for (i, row) in out[4..].chunks_exact_mut(WIDE_BYTES).enumerate() {
            tree.input_of(i).write(row);
        }
        out.extend((0..leaves).flat_map(|i| (tree.legal_of(i).len() as u16).to_le_bytes()));
        out.extend((0..leaves).flat_map(|i| tree.legal_of(i)).flat_map(|m| m.to_le_bytes()));
        respond(&out)
    })
}

/// # Safety
/// As for `search_start`.
#[no_mangle]
pub unsafe extern "C" fn search_supply(pointer: *const u8, length: usize) -> *mut u8 {
    let numbers: Vec<f32> = std::slice::from_raw_parts(pointer, length).chunks_exact(4).map(|b| f32::from_le_bytes(b.try_into().unwrap())).collect();
    respond_json(started(|tree| supply(tree, &numbers)))
}

#[no_mangle]
pub extern "C" fn search_cut() -> *mut u8 {
    respond_json(started(cut))
}

#[no_mangle]
pub extern "C" fn search_result() -> *mut u8 {
    respond_json(started(|tree| result(tree).ok_or("the move is not chosen yet".into())))
}

/// # Safety
/// As for `search_start`.
#[no_mangle]
pub unsafe extern "C" fn search_answer(pointer: *const u8, length: usize) -> *mut u8 {
    let (values, logits): (Vec<f32>, Vec<Vec<f32>>) = std::slice::from_raw_parts(pointer, length).chunks_exact(WIDE_BYTES).map(answer).unzip();
    respond(&values.iter().chain(logits.iter().flatten()).flat_map(|n| n.to_le_bytes()).collect::<Vec<u8>>())
}
