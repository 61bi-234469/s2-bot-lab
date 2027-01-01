const PPS_PARAMETER = Object.freeze({
  key: "pps",
  label: "PPS",
  type: "number",
  minimum: 0.1,
  maximum: 20,
  step: 0.1,
  defaultValue: 1,
  suffix: "pieces/s",
});

const CC2_PPS_ENABLED_PARAMETER = Object.freeze({
  key: "ppsEnabled",
  label: "PPS",
  group: "pace",
  type: "boolean",
  defaultValue: true,
  description: "ONにすると指定したPPSの間隔で置きます。OFFのときは探索が終わり次第すぐ置きます。",
});

/* `group` and `shortLabel` carry no validation meaning: they only tell the GUI
   which heading a parameter belongs under, and what to call a limit once its own
   toggle already names it. A limit keeps its full `label` for the collapsed
   summary, which has no card around it to supply that context.

   `inputOnly`: the setting does something of its own in TTRM INPUT only, so the
   GUI shows it only while that path is selected. It is no validation rule: a
   stored value stays, and is sent, on both paths. `yieldsTo` and `excludes`
   name the settings that keep this one from working, or that cannot be ON with
   it: the GUI says so where the other one is not shown. */
const CC2_PARAMETERS = Object.freeze([
  CC2_PPS_ENABLED_PARAMETER,
  Object.freeze({ ...PPS_PARAMETER, label: "PPS LIMIT", shortLabel: "LIMIT", group: "pace", controlledBy: "ppsEnabled" }),
  Object.freeze({ key: "selectionEnabled", label: "SELECTION", group: "budget", type: "boolean", defaultValue: true, description: "指定した探索数で打ち切ります。固定しておくと、同じ局面での探索量を揃えられます。" }),
  Object.freeze({ key: "selectionLimit", label: "SELECTION LIMIT", shortLabel: "LIMIT", group: "budget", type: "integer", minimum: 1, maximum: 10_000_000, step: 1, defaultValue: 512, suffix: "selections", controlledBy: "selectionEnabled" }),
  Object.freeze({ key: "thinkTimeEnabled", label: "THINK TIME", group: "budget", type: "boolean", defaultValue: false, description: "指定した時間で探索を打ち切ります。端末やブラウザの状態によって、探索量と選ぶ手が変わります。" }),
  Object.freeze({ key: "thinkMs", label: "THINK TIME LIMIT", shortLabel: "LIMIT", group: "budget", type: "integer", minimum: 10, maximum: 10_000, step: 10, defaultValue: 250, suffix: "ms", controlledBy: "thinkTimeEnabled" }),
  Object.freeze({ key: "queueDepth", label: "QUEUE DEPTH", group: "input", type: "integer", minimum: 1, maximum: 28, step: 1, defaultValue: 14, suffix: "pieces" }),
]);

// The F14 core runs at most 1,000,000 selections and needs a NEXT piece.
const F14_CORE_PARAMETERS = Object.freeze(CC2_PARAMETERS.map((parameter) =>
  parameter.key === "selectionLimit" ? Object.freeze({ ...parameter, maximum: 1_000_000 })
    : parameter.key === "queueDepth" ? Object.freeze({ ...parameter, minimum: 2 }) : parameter));

// The current champion and the former champions from the tree-reuse one on
// search 2,048 selections by default (with tree reuse); the older F14-core
// bots keep 512. The former champions up to Sold Slear 1.5 have MULTITHREAD
// only; the other settings below belong to the current champion and to Sold
// Slear 1.6, which has all of them but REAL SPAWN.
// MULTITHREAD (2026-10-23): batched expansion of 8 leaves on 4 threads. Off by default and left out of the
// parameters while off, so saved settings, requests and engine ids of the OFF bots stay as they were.
export const MULTITHREAD_PARAMETER = Object.freeze({
  key: "multithreadEnabled",
  label: "MULTITHREAD",
  group: "search-opt-in",
  type: "boolean",
  defaultValue: false,
  omitDefault: true,
  description: "ONにすると、探索する局面を8つずつまとめ、4つのスレッドで並べて展開します。まとめて探索するため、OFF と同じ SELECTION でも選ぶ手が変わることがあります。静的Web版では、cross-origin isolated なページでだけ使えます（そうでないページでは OFF に戻ります）。",
});
const CHAMPION_PARAMETERS = Object.freeze([...F14_CORE_PARAMETERS.map((parameter) =>
  parameter.key === "selectionLimit" ? Object.freeze({ ...parameter, defaultValue: 2048 }) : parameter), MULTITHREAD_PARAMETER]);
// RG (EXPERIMENTAL): the guarded spike re-rank RG on the current champion in TTRM INPUT
// (src-js/gui-input-match.mjs `championRgSpikeFactory`). Off by default and left out of the parameters while off, as
// MULTITHREAD. Experimental: no strength claim is made for it, and it waits for RG on every move.
export const RG_PARAMETER = Object.freeze({
  key: "rgEnabled",
  inputOnly: true,
  label: "RG (EXPERIMENTAL)",
  group: "experimental",
  type: "boolean",
  defaultValue: false,
  omitDefault: true,
  description: "実験的な機能です。既定は OFF で、TTRM INPUT の対局でのみ動きます。毎手、評価の近い候補手の中から、仮に大きなせり上がりを受けたときの探索で高さが低く見積もられる手に選び直します（spike re-rank RG）。その探索で見積もった火力が下がる手には切り替えません。強くなることは確かめていません。判断の待ち時間が増えるため、PPS が速いと期待した効果が得られないことがあります。PPS の制限はありません。",
});
// RG-CB (EXPERIMENTAL): RG followed by the 12-lock Balanced counter-attack beam (spike 0, objective "balanced")
// when RG does not intervene and at least one non-topping-out alternative has F <= sel.F. Off by default and left
// out while off. Mutually exclusive with RG (EXPERIMENTAL) on the same side. Besides TTRM INPUT it works in the other matches
// between two bots and in turn matches (src-js/match-rg-cb.mjs), where the time of a move does not count.
export const RG_CB_PARAMETER = Object.freeze({
  key: "rgCbEnabled",
  excludes: Object.freeze(["rgEnabled"]),
  label: "RG-CB (EXPERIMENTAL)",
  group: "experimental",
  type: "boolean",
  defaultValue: false,
  omitDefault: true,
  description: "実験的な機能です。既定は OFF です。実時間 .ttrm（TTRM INPUT）の対局のほか、固定探索 .json では bot 同士の対局とターン制の対局で動きます（固定探索 .json の、ターン制でない 1P の対局では動きません）。まず RG と同じ方法で受けに強い手を選び直し、RG が手を変えなかった局面で、20段せり上がり耐性が落ちない候補（F <= 基準手）を対象に、実戦の予告量（spike 0）で B2B と地形を保ちながら反撃火力を伸ばす 12 手ビーム探索（RG-CB）を行い、スコア差 +30 以上なら切り替えます。開発用の自己対戦では、1・3・10 PPS で RG なしの既定より強い結果でした。最高速では置く速さが落ちました。1 手の時間を数えない、探索数を固定した自己対戦でも、RG-CB なしより強い結果でした。RG (EXPERIMENTAL) との強さの比較はしていません。RG (EXPERIMENTAL) と同時には ON にできません。待ち時間が増えるため PPS が速いと遅延することがあります。",
});
// FRESH INCOMING (2026-11-12): in TTRM INPUT, a plan made before the incoming rows changed is decided again while
// at least 8 frames remain before its start (src-js/gui-input-match.mjs PRODUCT_FRESH_INCOMING). Off by default and
// left out of the parameters while off, as MULTITHREAD. Measured at 1 and 3 PPS: a gain at 1 PPS, no clear difference at 3; no strength comparison above 3 PPS.
export const FRESH_INCOMING_PARAMETER = Object.freeze({
  key: "freshIncomingEnabled",
  inputOnly: true,
  label: "FRESH INCOMING",
  group: "input-opt-in",
  type: "boolean",
  defaultValue: false,
  omitDefault: true,
  description: "既定は OFF で、TTRM INPUT の対局でのみ動きます。手を決めた後、置き始める前にせり上がりの予告の量が変わったら、その手を捨てて決め直します。置き始めまで 8 フレーム以上あるときだけ働き、1 つのミノにつき 8 回までです。開発用の自己対戦では、1 PPS で OFF より強い結果でした。3 PPS でははっきりした差は見られませんでした。3 PPS より速いときの強さの比較はしていません。",
});
// LOW PPS BOOST (2026-11-13): in TTRM INPUT, a side paced at PPS LIMIT 3 or below has a smaller SELECTION
// LIMIT raised to 4,096 (src-js/gui-input-match.mjs `lowPpsBoostedParameters`). Off by default and left out of
// the parameters while off, as MULTITHREAD. Measured in virtual-time self-play at 1 and 3 PPS only.
export const LOW_PPS_BOOST_PARAMETER = Object.freeze({
  key: "lowPpsBoostEnabled",
  inputOnly: true,
  label: "LOW PPS BOOST",
  group: "input-opt-in",
  type: "boolean",
  defaultValue: false,
  omitDefault: true,
  description: "既定は OFF で、TTRM INPUT の対局でのみ動きます。PPS が ON で PPS LIMIT が 3 以下のとき、SELECTION LIMIT が 4,096 より小さければ 4,096 に上げます（THINK TIME が ON なら、その時間で先に止まることがあります）。PPS LIMIT の設定は変わりませんが、探索が間に合わないと置くのが遅れることがあります。PPS LIMIT が 3 より大きいとき、PPS が OFF のとき、SELECTION が OFF のとき、MULTITHREAD・FRESH INCOMING・RG・RG-CB・PER-MOVE BUDGET のどれかが ON のときは何もしません。1 PPS と 3 PPS の、時間を仮想的に進める自己対戦で確かめた設定です。",
});
// PPS BAND AUTO (2026-12-06; RG-CB bands since 2026-12-17; on by default since 2026-12-19, which is what made the
// champion Sold Slear 1.6): in TTRM INPUT, a side with none of FRESH INCOMING, LOW PPS BOOST, RG, RG-CB,
// MULTITHREAD or PER-MOVE BUDGET on plays RG-CB and FRESH INCOMING at PPS LIMIT 1 or below and RG-CB above 1 up to 10
// (src-js/gui-input-match.mjs `ppsBandAutoParameters`). Always present in the parameters: a
// document saved before it became the default has no key or `true`, and both read as ON. The current champion's also covers the matches
// where the time of a move does not count (CURRENT_PPS_BAND_AUTO_PARAMETER below).
export const PPS_BAND_AUTO_PARAMETER = Object.freeze({
  key: "ppsBandAutoEnabled",
  inputOnly: true,
  label: "PPS BAND AUTO",
  group: "auto",
  type: "boolean",
  defaultValue: true,
  description: "既定は ON で、TTRM INPUT の対局でのみ動きます。対局の開始のときの PPS LIMIT で、使う形を選びます。PPS が ON で、PPS LIMIT が 1 以下なら RG-CB (EXPERIMENTAL) と FRESH INCOMING の両方を ON にしたとき、1 より大きく 10 以下なら RG-CB (EXPERIMENTAL) を ON にしたときと同じ動きになります（1 手ごとに少し計算の時間が増えます）。PPS LIMIT が 10 より大きいとき、PPS が OFF のとき、ターン制の対局、FRESH INCOMING・LOW PPS BOOST・RG・RG-CB・MULTITHREAD・PER-MOVE BUDGET のどれかが ON のときは何もせず、OFF のときと同じ動きになります。RG-CB の探索を起動できなかった対局も、OFF のときと同じ動きで続けます。開発用の自己対戦で RG-CB が勝ち越したのは 1・3・10 PPS、1 PPS では FRESH INCOMING を足すとさらに勝ち越しました。最高速では速さが落ちるため使いません。",
});
// CRISIS PACE (2026-12-17): in TTRM INPUT, a side paced at PPS LIMIT 3 or below banks up to one interval by locking
// slightly late on calm boards and spends it to lock early on high or lethal boards, so its own targets never run
// ahead of the PPS schedule; the natural-gravity safeguard may still lock earlier, as with it off
// (src-js/gui-input-match.mjs PRODUCT_CRISIS_PACE). Off by default and left out of the parameters while off, as
// MULTITHREAD.
export const CRISIS_PACE_PARAMETER = Object.freeze({
  key: "crisisPaceEnabled",
  inputOnly: true,
  label: "CRISIS PACE",
  group: "input-opt-in",
  type: "boolean",
  defaultValue: false,
  omitDefault: true,
  description: "既定は OFF で、TTRM INPUT の対局でのみ動きます。PPS が ON で PPS LIMIT が 3 以下のとき、危ない盤面では早めに置きます。危なくない盤面では PPS の間隔より 1 割ほど遅く置き、PPS の間隔 1 手分まで時間を貯めます。盤面の高さが 14 段以上のとき、または高さとせり上がりの予告（8 段まで）の合計が 16 段以上のときに、貯めた時間の分だけ早く置きます。この設定が PPS LIMIT の予定より先に置かせることはありません（自然落下で固まる前に置く動きは、OFF のときと同じく働きます）。前の手との間隔は、PPS の間隔のおよそ 4 分の 1（フレーム単位）より短くなりません。PPS LIMIT が 3 より大きいとき、PPS が OFF のとき、ターン制の対局では何もしません。開発用の自己対戦では、1 PPS で OFF とのはっきりした差は見られませんでした。1 PPS より速いときの強さの比較はしていません。",
});
// PER-MOVE BUDGET (EXPERIMENTAL, 2026-12-19): the opt-in per-move budget keys (`budget_gap_t4` / `budget_gap_t1`,
// BUDGET_GAP_CHAMPION_KEYS) on the current champion's selection-budgeted searches, in every path (analysis, legacy match,
// TTRM INPUT). With SELECTION LIMIT 4,096, MULTITHREAD, RG-CB (EXPERIMENTAL) and REAL SPAWN it has the settings of the native
// development champion (RG-CB with these keys and the spawn-rule keys). Off by default and left out
// of the parameters while off, as MULTITHREAD. The core admits the keys on a selection budget of 2 or more only, so it
// cannot be on together with THINK TIME and needs SELECTION LIMIT 2 or more.
export const PER_MOVE_BUDGET_PARAMETER = Object.freeze({
  key: "perMoveBudgetEnabled",
  label: "PER-MOVE BUDGET (EXPERIMENTAL)",
  group: "search-opt-in",
  type: "boolean",
  defaultValue: false,
  omitDefault: true,
  description: "実験的な機能です。既定は OFF で、解析・対局・TTRM INPUT のどれでも動きます。前の手から引き継いだ探索の分も数えて SELECTION LIMIT の半分まで探索したところで、評価がいちばん高い候補手と、それより低い中でいちばん高い候補手の差を見て、その手の探索数を決め直します。差が大きければ SELECTION LIMIT の半分で打ち切り（引き継いだ探索があるときは、新しい探索を最低限は行います）、小さければ 2 倍まで探索し、どちらでもなければ SELECTION LIMIT のままです。手ごとの考える時間がばらつきます。SELECTION LIMIT 4,096・MULTITHREAD・RG-CB (EXPERIMENTAL)・REAL SPAWN と一緒に ON にすると、開発用の champion と同じ設定になります（RG-CB は TTRM INPUT の対局と、1 手の時間を数えない対局で動きます）。開発用の探索数を揃えた自己対戦では勝ち越しましたが、Sold Slear 1.5 に足した形は、TTRM INPUT の最高速では置く速さが落ちて負け、1 PPS でははっきりした差は見られませんでした。THINK TIME と同時には ON にできず、SELECTION LIMIT が 2 以上のときだけ使えます。",
});
// REAL SPAWN (2026-12-30; on by default since the same day, which is what makes the current champion Sold Slear 1.7): the two
// spawn-rule keys of the core (SPAWN_RULE_CHAMPION_KEYS, src-js/champion-identity.mjs) on the current champion's searches: moves start
// at the real spawn cells, and a top-out is a blocked spawn instead of a cell above row 20, which is how every match of the GUI ends
// (src-js/match-terminal-rule.mjs). Always present in the current champion's parameters: a document saved while it was off by default
// has no key or `true`, and both read as ON.
export const REAL_SPAWN_PARAMETER = Object.freeze({
  key: "realSpawnEnabled",
  label: "REAL SPAWN",
  group: "search",
  type: "boolean",
  defaultValue: true,
  description: "既定は ON で、解析・対局・TTRM INPUT のどれでも動きます。探索がミノを実際の出現位置から動かします（OFF のときは、それより低い 20 段目から動かします）。負けるかどうかも、20 段を越えたかではなく、次のミノが出現できるかで見積もります。このため、盤面が 20 段を越えても、置ける手を探せます。ラインを消した直後に、ふさがった出現位置より上へずれて出現できる場合（clutch）は、まだ探索できません。OFF にすると探索が Sold Slear 1.6 と同じになり、盤面が 20 段を越えると置ける手がほとんど見つかりません。FAIR COMPARISON では、ここの設定にかかわらず ON で動きます。SINGLE ANALYSIS は既定の設定で計算するので、OFF にしても変わりません（そこでの通常の場面は 20 段を越えると終わるため、場面を終わらせる手が選ばれることがあります）。時間を仮想的に進める TTRM INPUT の自己対戦では、1 PPS で OFF より強い結果でした。3 PPS でも、参考の計測で同じ向きの結果でした。最高速、10 PPS、TTRM INPUT 以外の対局での強さの比較はしていません。",
});
// REAL SPAWN of Raw CC2 and the chouhy fork (user decision 2026-12-30): the opt-in start field `real_spawn_entry` of both forks
// (bot/cold-clear-2-upstream/src/movegen.rs `find_moves`). It moves the entry of a piece alone, not how the bot judges a loss, and is
// off by default, so both stay the original bots. Left out of the parameters while off, as MULTITHREAD.
const upstreamRealSpawnParameter = (originalEntry, compared) => Object.freeze({
  key: "realSpawnEnabled",
  label: "REAL SPAWN",
  group: "search-opt-in",
  type: "boolean",
  defaultValue: false,
  omitDefault: true,
  description: `既定は OFF で、対局と TTRM INPUT で動きます。ON にすると、探索がミノを TETR.IO の実際の出現位置（下から 22 段目）から動かすので、盤面が 20 段を越えても置ける手を探せます。OFF は元の bot のままで、ミノを ${originalEntry}から動かします。いまのミノも HOLD で出すミノもそこに出せないと、置ける手が見つからず、TTRM INPUT 以外の対局ではその bot の負けになります。変わるのはミノを動かし始める位置だけで、評価と探索の方法は元のままです。ラインを消した直後に、ふさがった出現位置より上へずれて出現できる場合（clutch）は探索できません。FAIR COMPARISON と SINGLE ANALYSIS では、ここの設定にかかわらず OFF で動きます。同じ探索量の自動対局（256 局）では、${compared}`,
});
const RAW_CC2_PARAMETERS = Object.freeze([...CC2_PARAMETERS,
  upstreamRealSpawnParameter("20 段目（ふさがっていれば 21 段目）", "ON は OFF に 136 勝 120 敗で、差があるとは言えません。")]);
const CHOUHY_CC2_PARAMETERS = Object.freeze([...CC2_PARAMETERS,
  upstreamRealSpawnParameter("20 段目", "ON が OFF に 169 勝 87 敗でした。")]);
/** The start field of REAL SPAWN for a request to Raw CC2 or the chouhy fork: none while it is off, or for another bot. */
export function upstreamSpawnStart(botType, parameters) {
  return (botType === "cc2-raw" || botType === "cc2-chouhy") && parameters?.realSpawnEnabled === true ? { real_spawn_entry: true } : {};
}
const PPS_BAND_AUTO_CHAMPION_PARAMETERS = Object.freeze([...CHAMPION_PARAMETERS, FRESH_INCOMING_PARAMETER, LOW_PPS_BOOST_PARAMETER, PPS_BAND_AUTO_PARAMETER, RG_PARAMETER, RG_CB_PARAMETER, CRISIS_PACE_PARAMETER, PER_MOVE_BUDGET_PARAMETER]);
// The current champion's PPS BAND AUTO also chooses RG-CB (Sold Slear 1.7.1) with PER-MOVE BUDGET (1.7.2) where the time of a move does not count;
// Sold Slear 1.6 keeps its own, which works in TTRM INPUT only.
const CURRENT_PPS_BAND_AUTO_PARAMETER = Object.freeze({ ...PPS_BAND_AUTO_PARAMETER,
  inputOnly: false,
  yieldsTo: Object.freeze(["freshIncomingEnabled", "lowPpsBoostEnabled", "rgEnabled", "rgCbEnabled", "multithreadEnabled"]),
  description: "既定は ON です。対局の種類と PPS LIMIT で、使う形を選びます。(1) 1 手の時間を数えない対局（固定探索 .json の bot 同士の対局と、ターン制の対局）では、RG-CB (EXPERIMENTAL) と PER-MOVE BUDGET (EXPERIMENTAL) の両方を ON にしたときと同じ動きになります。THINK TIME が ON のときと SELECTION LIMIT が 1 のときは、RG-CB だけです。(2) 実時間 .ttrm（TTRM INPUT）の対局では、PPS が ON で、開始のときの PPS LIMIT が 1 以下なら RG-CB と FRESH INCOMING の両方を ON にしたとき、1 より大きく 10 以下なら RG-CB を ON にしたときと同じ動きになります。どの形も、使わないときより計算の時間が増えます。固定探索 .json の、ターン制でない 1P の対局、公平比較、解析、実時間の対局で PPS LIMIT が 10 より大きいときや PPS が OFF のとき、FRESH INCOMING・LOW PPS BOOST・RG・RG-CB・MULTITHREAD のどれかが ON のときは何もせず、OFF のときと同じ動きになります。実時間の対局では、PER-MOVE BUDGET が ON のときも同じです。RG-CB の探索を起動できなかった対局や、途中で失敗した対局も、OFF のときと同じ動きで続けます。開発用の自己対戦で RG-CB が勝ち越したのは、実時間では 1・3・10 PPS、時間を数えない対局では探索数を固定した bot 同士の対局です。その bot 同士の対局では、PER-MOVE BUDGET を加えた形が、RG-CB だけの形にさらに勝ち越しました。ターン制の対局での強さは比べていません。最高速では速さが落ちるため使いません。" });
const CURRENT_CHAMPION_PARAMETERS = Object.freeze([...PPS_BAND_AUTO_CHAMPION_PARAMETERS.map((parameter) =>
  (parameter === PPS_BAND_AUTO_PARAMETER ? CURRENT_PPS_BAND_AUTO_PARAMETER : parameter)), REAL_SPAWN_PARAMETER]);

/* Each GUI bot's display name and settings introduction, shared by both hosts.
   The project bots run oldest to newest; names describe the design, and only
   the parenthesis marks which one is the current champion. Descriptions give
   where the bot comes from, what was tuned and why, and how it plays. */
export const BOT_PARAMETER_DEFINITIONS = Object.freeze({
  "cc2-raw": Object.freeze({
    label: "Raw CC2 — MinusKelvin upstream (deterministic port)",
    description: [
      "由来：MinusKelvin 氏の Cold Clear 2（upstream ed8b193）を、同じ局面・同じ設定なら同じ手を返すように移植したものです。",
      "調整・意図：S2 向けの変更は加えていません。ほかの Bot と比べるときの出発点です。",
      "特徴：S2 以外の通常ルール向けの評価で探索し、S2 固有の火力・B2B チャージ・せり上がりの規則は考慮しません。",
    ].join("\n"),
    parameters: RAW_CC2_PARAMETERS,
  }),
  "cc2-chouhy": Object.freeze({
    label: "CC2 — chouhy fork b20a92b (deterministic port)",
    description: [
      "由来：chouhy 氏による Cold Clear 2 のフォーク（b20a92b）を、同じ局面・同じ設定なら同じ手を返すように移植したものです。",
      "調整・意図：作者が S2 向けに調整した外部の Bot です。このプロジェクトでは強さの目安にする対戦相手として使っています。",
      "特徴：このプロジェクトの S2 実装や開発 Bot とは独立に動きます。",
    ].join("\n"),
    parameters: CHOUHY_CC2_PARAMETERS,
  }),
  "cc2-s2-f14": Object.freeze({
    label: "CC2 S2 — F14 post-tank rescue",
    description: [
      "由来：このプロジェクトの初期の開発 Bot です（2026年8月）。S2 のルールに合わせた Cold Clear 2（CC2 S2）が候補手を出し、F14 選別が最終手を選びます。",
      "調整・意図：CC2 S2 の上位 16 手を、S2 の火力（相殺後）・B2B・せり上がり・高さ・穴を数えた評価で CC2 の順位を補正して並べ替えます。その先頭が、届くせり上がりを受けたあと持ちこたえられない（余力がない）ときは、余力の残る最上位の候補に切り替えます。相手のせり上がりは段数だけを参照します。",
      "特徴：CC2 の順位を重く見ながら、S2 の実際の火力と守りで最終手を決める構成です。180° 回転とスポーン位置より上からの差し込みは使いません。",
    ].join("\n"),
    parameters: CC2_PARAMETERS,
  }),
  "cc2-s2-champion-legacy": Object.freeze({
    label: "CC2 S2 — F14 rescue + 180° rotation (former champion)",
    description: [
      "由来：2026年9月3日にチャンピオンになった構成です。9月23日に F14 コアへ切り替わるまで、TTRM INPUT の判断もこの経路でした。",
      "調整・意図：F14 post-tank rescue と同じ並べ替えと余力による救済選別に、180° 回転とスポーン位置より上からの差し込みを使える候補生成を組み合わせました。",
      "特徴：現在の CC2 S2 実行ファイルで当時の経路を再現した比較用で、当時のバイナリそのものではありません。",
    ].join("\n"),
    parameters: CC2_PARAMETERS,
  }),
  "cc2-s2-champion-profile-b": Object.freeze({
    label: "CC2 S2 — F14 core re-rank (former champion)",
    description: [
      "由来：2026年9月16日〜25日のチャンピオン（F14 コア profile-B）です。9月23日からは TTRM INPUT の判断もこのコアで行いました。",
      "調整・意図：F14 の並べ替えと余力による救済選別を、JavaScript 側から CC2 S2 の探索と同じ Rust のコア（F14 コア）の中へ移しました。並べ替えは F14 と同じく、上位候補を S2 の火力・守りの評価で CC2 の順位を補正して決め、その先頭に救済を適用します。",
      "特徴：180° 回転とスポーン位置より上からの差し込みを使います。探索の先の盤面を火力への変えやすさで評価する項（leaf conversion）はまだありません。",
    ].join("\n"),
    parameters: F14_CORE_PARAMETERS,
  }),
  "cc2-s2-champion-previous": Object.freeze({
    label: "CC2 S2 — gated leaf-conversion κ0.25 (former champion)",
    description: [
      "由来：2026年9月25日〜26日のチャンピオンです。救済選別を CC2 S2 の探索の中（F14 コア）に移した構成です。",
      "調整・意図：探索の先の盤面に「スピンや B2B で火力に変えやすい形」の評価を加えました（leaf conversion、係数 κ=0.25）。高く積んだ局面で守りを崩さないよう、盤面の高さが 8 段以下のときだけ加えます（gated、H=8）。",
      "特徴：最終手は CC2 の順位どおりで、最上位手が余力を失うときだけ、余力の残る最上位の候補に切り替えます（root rescue）。評価の重みは CC2 S2 の既定値です。",
    ].join("\n"),
    parameters: F14_CORE_PARAMETERS,
  }),
  "cc2-s2-champion-spsa-v1": Object.freeze({
    label: "CC2 S2 — SPSA-tuned v1 (former champion)",
    description: [
      "由来：2026年9月26日のチャンピオンです（SPSA 1 回目）。gated leaf-conversion κ0.25 を土台にしています。",
      "調整・意図：κ と、高さ・穴・B2B・スピン・コンボなどの評価の重み 8 個を、自己対戦による自動調整（SPSA）で決め直しました（kappa=0.1164, H=8）。",
      "特徴：判断の仕組み（F14 コア、CC2 の順位どおり、root rescue）は κ0.25 版と同じで、κ と評価の重みだけが違います。SPSA 2 回目以降のチャンピオンとの比較用です。",
    ].join("\n"),
    parameters: F14_CORE_PARAMETERS,
  }),
  "cc2-s2-champion-spsa-v2": Object.freeze({
    label: "CC2 S2 — SPSA-tuned v2 (former champion)",
    description: [
      "由来：2026年9月26日〜27日のチャンピオンです（SPSA 2 回目）。SPSA 1 回目のチャンピオンを土台にしています。",
      "調整・意図：1 回目の重み 8 個に、B2B の消去・ブロックの覆いかぶさり・上段 1/4 の高さ・スピン消去・Quad・T の無駄などの重み 8 個を加えた 16 個を、自己対戦による自動調整（SPSA）で決め直しました（kappa=0.1164, H=8）。",
      "特徴：判断の仕組み（F14 コア、CC2 の順位どおり、root rescue）は SPSA 1 回目と同じです。探索の中の REN 追加火力はいつも 0 のままで、REN attack gain 版との比較用です。",
    ].join("\n"),
    parameters: F14_CORE_PARAMETERS,
  }),
  "cc2-s2-champion-ren-gain": Object.freeze({
    label: "CC2 S2 — REN attack gain gated leaf-conversion (former champion)",
    description: [
      "由来：2026年9月27日〜30日のチャンピオンです。SPSA 2 回目のチャンピオン（gated leaf-conversion）を土台にしています。",
      "調整・意図：探索の中では受信量を 0 とみなすため、REN（コンボ）による追加火力がいつも 0 になっていました。相殺前の攻撃量で数えるように直し、REN と Quad・TSD をつなぐ加点と高 REN の加点が働くようにしました。評価の重みは SPSA 2 回目のままです（kappa=0.1164, H=8, 評価重み 16 個 + REN 追加火力）。",
      "特徴：判断の仕組み（F14 コア、CC2 の順位どおり、root rescue）は SPSA 2 回目と同じで、探索の先の盤面を火力に変える評価だけが違います。探索木の値の更新は古いままで、Legacy backup consistency 版との比較用です。",
    ].join("\n"),
    parameters: F14_CORE_PARAMETERS,
  }),
  "cc2-s2-champion-backup": Object.freeze({
    label: "Sold Slear 1.0 — Legacy backup consistency (former champion)",
    description: [
      "由来：2026年9月30日〜10月3日のチャンピオンで、この時点の固定版を Sold Slear 1.0 と名付けました。REN attack gain 版のチャンピオンを土台にしています。",
      "調整・意図：探索木で、いちばん良かった手の値が下がっても親の値に反映されず、古い値が残ることがありました。値を更新するたびに親の値を子から計算し直し、古い値が残らないように直しました。評価の重みは REN attack gain 版のままです（kappa=0.1164, H=8, 評価重み 16 個 + REN 追加火力）。",
      "特徴：判断の仕組みと評価は REN attack gain 版と同じで、探索の値の更新だけが正しくなっています。開発版で、正式な評価（release-qualified）は受けていません。",
    ].join("\n"),
    parameters: F14_CORE_PARAMETERS,
  }),
  "cc2-s2-champion-tree-reuse": Object.freeze({
    label: "Sold Slear 1.1 — 2,048 selections with tree reuse (former champion)",
    description: [
      "由来：2026年10月3日〜10日のチャンピオンです。Sold Slear 1.0（Legacy backup consistency）を土台にしています。",
      "調整・意図：評価はそのままで、探索数を 512 から 2,048 に増やしました。前の手で探索した木のうち、実際に指した手の先を次の手に引き継ぎます（tree reuse、新しい探索は最低 256）。引き継ぎの条件に合う局面では、新しく探索する量を減らせます。評価の重みは Sold Slear 1.0 と同じです（REN attack gain 版の kappa=0.1164, H=8, 評価重み 16 個 + REN 追加火力）。",
      "特徴：探索の予算を増やした構成です。探索量は SELECTION で、置く間隔は PPS で調整できます。開発版で、正式な評価（release-qualified）は受けていません。",
    ].join("\n"),
    parameters: CHAMPION_PARAMETERS,
  }),
  "cc2-s2-champion-spsa-v7": Object.freeze({
    label: "Sold Slear 1.2 — SPSA v7 APP-tuned weights (former champion)",
    description: [
      "由来：2026年10月10日〜20日のチャンピオンです。2,048 selections with tree reuse 版を土台にしています。",
      "調整・意図：1 手あたりの火力（APP）を目的にした自己対戦による自動調整（SPSA v7）で、ライン消去の種類ごとの重み（1〜4 ライン）、Quad 用の縦穴の深さ、B2B の維持と継続、コンボ火力、ミニスピンの 1 ライン消去、T の無駄の 10 個を決め直しました。1 ラインだけの通常消去は加点から小さな減点に変わりました。探索の設定（2,048 selections、tree reuse）は土台と同じです。",
      "特徴：判断の仕組みと探索は土台と同じで、評価の重み 10 個だけが違います。探索量は SELECTION で、置く間隔は PPS で調整できます。開発版で、正式な評価（release-qualified）は受けていません。",
    ].join("\n"),
    parameters: CHAMPION_PARAMETERS,
  }),
  "cc2-s2-champion-spsa-v10": Object.freeze({
    label: "Sold Slear 1.3 — SPSA v10 guarded shape and height weights (former champion)",
    description: [
      "由来：開発用の評価で 2026年10月19日〜20日のチャンピオンです（GUI には 10月20日に追加）。SPSA v7 版に、詰む局面での救済（rescue top-out fallback）を加えたものを土台にしています。",
      "調整・意図：救済は、いちばん良い手がその場で詰み、安全な候補も無いときだけ、その場で詰まない候補に切り替えます。そのうえで、v7 が触れなかった評価の重み 10 個（穴とその上のブロック、行の切れ目、高さ 3 段階、スピン消去 1〜3 ライン、自由度）を、APP に勝敗の項を加えた自動調整（SPSA v10）で決め直しました。",
      "特徴：探索の設定（2,048 selections、tree reuse）は v7 版と同じで、盤面の形と高さの評価が違います。探索量は SELECTION で、置く間隔は PPS で調整できます。開発版で、正式な評価（release-qualified）は受けていません。",
    ].join("\n"),
    parameters: CHAMPION_PARAMETERS,
  }),
  "cc2-s2-champion-spsa-v11": Object.freeze({
    label: "Sold Slear 1.4 — SPSA v11 guarded clear and B2B weights (former champion)",
    description: [
      "由来：2026年10月20日〜12月16日のチャンピオンです。SPSA v10 版を土台にしています。",
      "調整・意図：v7 が APP だけを目的に決めた重み 10 個（ライン消去の種類ごとの重み 1〜4 ライン、Quad 用の縦穴の深さ、B2B の維持と継続、コンボ火力、ミニスピンの 1 ライン消去、T の無駄）を、APP に勝敗の項を加えた自動調整（SPSA v11）で決め直しました。1 ラインだけの通常消去は小さな減点からほぼ 0 に戻り、B2B の維持の加点はやや下がり、T の無駄の減点は強くなりました。",
      "特徴：判断の仕組み・救済・探索の設定（2,048 selections、tree reuse）は v10 版と同じで、評価の重み 10 個だけが違います。TTRM INPUT では、PPS の期限までに落ちるおじゃまを数えて判断します（チャンピオンだったときと同じ）。探索量は SELECTION で、置く間隔は PPS で調整できます。開発版で、正式な評価（release-qualified）は受けていません。",
    ].join("\n"),
    parameters: CHAMPION_PARAMETERS,
  }),
  "cc2-s2-champion-clear-speculation": Object.freeze({
    label: "Sold Slear 1.5 — clear-aware next-piece speculation (former champion)",
    description: [
      "由来：2026年12月16日〜19日のチャンピオンです。SPSA v11 版（Sold Slear 1.4）を土台にしています。",
      "調整・意図：TTRM INPUT では、いまの駒を動かしている間に次の駒の探索を先に始めます（先読み）。1.4 は、このロックで届いているおじゃまがせり上がる場面では先読みしませんでした。1.5 は、選んだ手がラインを消すならおじゃまはせり上がらないので、その場面でも先読みします。",
      "特徴：評価の重み・救済・探索の設定（2,048 selections、tree reuse）は 1.4 と同じで、違いは TTRM INPUT で次の探索を始める時機だけです。探索量は SELECTION で、置く間隔は PPS で調整できます。開発版で、正式な評価（release-qualified）は受けていません。",
    ].join("\n"),
    parameters: CHAMPION_PARAMETERS,
  }),
  "cc2-s2-champion-pps-band-auto": Object.freeze({
    label: "Sold Slear 1.6 — PPS-band RG-CB re-rank (former champion)",
    description: [
      "由来：2026年12月19日〜30日のチャンピオンです。Sold Slear 1.5 を土台にしています。",
      "調整・意図：TTRM INPUT で PPS を制限して置くときは、1 手ごとの時間に余裕があります。その余裕を、探索が選んだ手の選び直しに使います（PPS BAND AUTO、既定で ON）。PPS LIMIT が 10 以下なら、評価の近い候補手を、大きなせり上がりへの耐性と反撃の火力で選び直します（RG-CB）。1 以下なら、置き始める前にせり上がりの予告が変わったときの決め直し（FRESH INCOMING）も使います。",
      "特徴：評価の重み・救済・探索の設定（2,048 selections、tree reuse）は 1.5 と同じです。PPS LIMIT が 10 より大きいとき、PPS が OFF のとき、ターン制の対局、FAIR COMPARISON、解析では 1.5 と同じ動きです。PPS BAND AUTO を OFF にしても 1.5 と同じ動きになります。開発版で、正式な評価（release-qualified）は受けていません。",
    ].join("\n"),
    parameters: PPS_BAND_AUTO_CHAMPION_PARAMETERS,
  }),
  "cc2-s2-champion": Object.freeze({
    label: "Sold Slear 1.7.2 — real spawn entry, RG-CB + per-move budget in untimed matches (current champion)",
    description: [
      "由来：現チャンピオンです。Sold Slear 1.6 を土台にした 1.7（2026年12月30日）に、1.7.1 で RG-CB の使いどころを、1.7.2 で 1 手ごとの探索数の配分を足しました。",
      "調整・意図：1.6 までの探索は、ミノを 20 段目から動かし、20 段を越えたら負けと見積もっていました。実際の対局では、ミノはそれより上に出現し、次のミノが出現できなくなったときに負けます。1.7 は、ミノを実際の出現位置から動かし、負けるかどうかも次のミノが出現できるかで見積もります（REAL SPAWN、既定で ON）。盤面が 20 段を越えても、置ける手を探せます。1.7.1 は、1 手の時間を数えない対局（固定探索 .json の bot 同士の対局と、ターン制の対局）でも、受けの強さと反撃の火力で手を選び直します（RG-CB）。1.7.2 は、同じ対局で、候補手の評価の差が大きい手の探索数を約半分に、小さい手の探索数を約 2 倍にします（PER-MOVE BUDGET）。探索数の合計はほぼ同じです。どちらも PPS BAND AUTO が選びます。",
      "特徴：評価の重み・救済・探索の設定（2,048 selections、tree reuse）は 1.6 と同じです。実時間の対局と解析では 1.7 と同じ動きです。PPS BAND AUTO を OFF にすると、自分で ON にしない限り、RG-CB も PER-MOVE BUDGET も使いません。FAIR COMPARISON では REAL SPAWN が ON のままで、ほかは FAIR COMPARISON の 1.6 と同じです。時間を仮想的に進める TTRM INPUT の自己対戦では、1 PPS で 1.6 より強い結果でした（3 PPS は参考の計測で同じ向きの結果）。探索数を固定した自己対戦では、1.7.1 の形が 1.7 の形に 374 勝 296 敗（1 手の時間は約 1.6 倍）、1.7.2 の形が 1.7.1 の形に 742 勝 640 敗でした（1 手の時間の平均はほぼ同じで、長くかかる手は約 1.5 倍）。どちらも、180 手以上の長い対局だけでは差があるとは言えません（135 勝 116 敗、326 勝 282 敗）。ターン制の対局、最高速、10 PPS での強さは比べていません。開発版で、正式な評価（release-qualified）は受けていません。",
    ].join("\n"),
    parameters: CURRENT_CHAMPION_PARAMETERS,
  }),
  "s2-simple": Object.freeze({
    label: "S2 placement bot",
    description: "S2のルールだけで置き場所を決める、比較の基準になるBotです。HOLDを候補に入れるかを設定します。",
    parameters: Object.freeze([
      PPS_PARAMETER,
      Object.freeze({ key: "allowHold", label: "ALLOW HOLD", type: "boolean", defaultValue: true }),
    ]),
  }),
  // A human player has no server-side search to configure, and their placement
  // rate is whatever they actually play at rather than a configured PPS. DAS,
  // ARR, DCD, SDF and the key bindings only ever affect the browser's own input
  // handling, so they stay entirely on the front end instead of being validated
  // here as if the match depended on them.
  human: Object.freeze({
    label: "You (1P)",
    description: "自分でプレイします。操作設定（DAS・ARR・DCD・SDF とキー割り当て）はこのブラウザにだけ保存され、手番はハードドロップした時点で進みます。",
    parameters: Object.freeze([]),
  }),
});

/**
 * The experimental bots of src-js/input-bot-contract.mjs, apart from the definitions above: a list made from those does not
 * hold them. VISITS is the number of positions the network's search looks at, as SELECTION is for the other bots.
 * `groupNotes` stand in the settings dialog in place of its own notes, which name SELECTION.
 */
export const EXPERIMENTAL_BOT_PARAMETER_DEFINITIONS = Object.freeze({
  "nn-screen-o": Object.freeze({
    label: "Nold Nlear 1.3.1（実験）",
    description: [
      "由来：このプロジェクトで、自己対戦だけから学習したニューラルネットワークの bot です。",
      "調整・意図：相手の画面も見て、訪問数（VISITS）ぶんの先読みで手を選びます。",
      "特徴：実験用です。ブラウザの中で網を計算するので、速さは端末によって変わります。強さは未確認です。",
    ].join("\n"),
    groupNotes: Object.freeze({
      pace: "PPSをOFFにすると、先読みが終わった時点で配置します。",
      budget: "VISITS と THINK TIME は、先に達した方で先読みを終えます。THINK TIME を OFF にすると、端末の速さによっては PPS に遅れます。",
    }),
    parameters: Object.freeze([
      ...CC2_PARAMETERS.filter(({ key }) => key === "ppsEnabled" || key === "pps"),
      Object.freeze({ key: "visits", label: "VISITS", group: "budget", type: "integer", minimum: 50, maximum: 2000, step: 10, defaultValue: 2000, suffix: "visits",
        description: "先読みで調べる局面の数の上限です。THINK TIME が ON のときは、時間が先に尽きれば、そこまでに調べた分で手を選びます。" }),
      ...CC2_PARAMETERS.filter(({ key }) => key === "thinkTimeEnabled" || key === "thinkMs").map((parameter) => Object.freeze({ ...parameter,
        defaultValue: parameter.key === "thinkMs" ? 500 : true })),
      // Not `queueDepth`, which counts the current piece too. 14 is what its requests always had, and is left out of the parameters.
      Object.freeze({ key: "nextPieces", label: "NEXT", group: "input", type: "integer", minimum: 5, maximum: 14, step: 1, defaultValue: 14, omitDefault: true, suffix: "pieces",
        description: "対戦の先読みに使う、自分の NEXT の数です。操作中のミノと HOLD は数えません。既定は 14 です。14 より短くしたときの強さは未確認です。" }),
    ]),
  }),
});

export function botParameterCapability(botType) {
  return structuredClone(definitionFor(botType));
}

export function defaultBotParameters(botType) {
  const definition = definitionFor(botType);
  return Object.freeze(Object.fromEntries(
    definition.parameters.filter((parameter) => parameter.omitDefault !== true)
      .map((parameter) => [parameter.key, parameter.defaultValue]),
  ));
}

export function normalizeBotParameters(botType, input = {}) {
  const definition = definitionFor(botType);
  if (input === null || typeof input !== "object" || Array.isArray(input)) {
    throw new Error(`${botType} parameters must be an object`);
  }
  // Older saved champion settings carried an ENGINE selector. Its value no
  // longer changes the route, so silently discard that key during migration.
  if (botType === "cc2-s2-champion" && Object.hasOwn(input, "engineProfile")) {
    input = { ...input };
    delete input.engineProfile;
  }
  const known = new Set(definition.parameters.map((parameter) => parameter.key));
  const unknown = Object.keys(input).find((key) => !known.has(key));
  if (unknown !== undefined) throw new Error(`unsupported ${botType} parameter ${unknown}`);

  const normalized = Object.fromEntries(definition.parameters.map((parameter) => {
    const value = input[parameter.key] ?? parameter.defaultValue;
    if (parameter.type === "boolean") {
      if (typeof value !== "boolean") throw new Error(`${parameter.key} must be a boolean`);
      return [parameter.key, value];
    }
    if (parameter.type === "enum") {
      const allowed = parameter.options?.map(({ value: option }) => option) ?? [];
      if (typeof value !== "string" || !allowed.includes(value)) {
        throw new Error(`${parameter.key} must be one of ${allowed.join(", ")}`);
      }
      return [parameter.key, value];
    }
    if (parameter.type === "number") {
      if (!Number.isFinite(value) || value < parameter.minimum || value > parameter.maximum) {
        throw new Error(`${parameter.key} must be a number from ${parameter.minimum} to ${parameter.maximum}`);
      }
      return [parameter.key, value];
    }
    if (!Number.isSafeInteger(value) || value < parameter.minimum || value > parameter.maximum) {
      throw new Error(`${parameter.key} must be an integer from ${parameter.minimum} to ${parameter.maximum}`);
    }
    return [parameter.key, value];
  }));
  for (const parameter of definition.parameters) {
    if (parameter.omitDefault === true && normalized[parameter.key] === parameter.defaultValue) {
      delete normalized[parameter.key];
    }
  }
  if ("selectionEnabled" in normalized && !normalized.selectionEnabled && !normalized.thinkTimeEnabled) {
    throw new Error("SELECTION and THINK TIME cannot both be disabled");
  }
  if (normalized.rgEnabled === true && normalized.rgCbEnabled === true) {
    throw new Error("RG (EXPERIMENTAL) and RG-CB (EXPERIMENTAL) cannot both be enabled");
  }
  if (normalized.perMoveBudgetEnabled === true && normalized.thinkTimeEnabled === true) {
    throw new Error("PER-MOVE BUDGET (EXPERIMENTAL) and THINK TIME cannot both be enabled");
  }
  if (normalized.perMoveBudgetEnabled === true && normalized.selectionLimit < 2) {
    throw new Error("PER-MOVE BUDGET (EXPERIMENTAL) needs SELECTION LIMIT 2 or more");
  }
  return Object.freeze(normalized);
}

/** Applies the reproducible CC2 comparison preset without mutating the saved
 * per-bot settings. FAIR owns the 1 PPS scheduler separately, so the bot's PPS
 * limiter is represented as OFF here. */
export function fairComparisonBotParameters(botType, input = {}) {
  const normalizedType = botType === "cc2" ? "cc2-raw" : botType;
  // Any other bot keeps its settings but for those that are left out at their default: they go back to it, as the opt-ins below.
  if (!normalizedType.startsWith("cc2-")) return normalizeBotParameters(botType, { ...input,
    ...Object.fromEntries(definitionFor(normalizedType).parameters.filter(({ omitDefault }) => omitDefault === true).map(({ key, defaultValue }) => [key, defaultValue])) });
  // FAIR keeps the single-thread search: MULTITHREAD changes how the search draws (batches of 8).
  const multithread = definitionFor(normalizedType).parameters.some((parameter) => parameter.key === MULTITHREAD_PARAMETER.key)
    ? { [MULTITHREAD_PARAMETER.key]: false } : {};
  // FAIR runs the plain search: RG (EXPERIMENTAL) is TTRM INPUT only, and RG-CB (EXPERIMENTAL) replaces the search's move.
  const rg = definitionFor(normalizedType).parameters.some((parameter) => parameter.key === RG_PARAMETER.key)
    ? { [RG_PARAMETER.key]: false } : {};
  const rgCb = definitionFor(normalizedType).parameters.some((parameter) => parameter.key === RG_CB_PARAMETER.key)
    ? { [RG_CB_PARAMETER.key]: false } : {};
  // FRESH INCOMING is TTRM INPUT only as well.
  const fresh = definitionFor(normalizedType).parameters.some((parameter) => parameter.key === FRESH_INCOMING_PARAMETER.key)
    ? { [FRESH_INCOMING_PARAMETER.key]: false } : {};
  // LOW PPS BOOST is TTRM INPUT only as well.
  const boost = definitionFor(normalizedType).parameters.some((parameter) => parameter.key === LOW_PPS_BOOST_PARAMETER.key)
    ? { [LOW_PPS_BOOST_PARAMETER.key]: false } : {};
  // PPS BAND AUTO is TTRM INPUT only as well.
  const band = definitionFor(normalizedType).parameters.some((parameter) => parameter.key === PPS_BAND_AUTO_PARAMETER.key)
    ? { [PPS_BAND_AUTO_PARAMETER.key]: false } : {};
  // CRISIS PACE is TTRM INPUT only as well (FAIR owns the pace).
  const crisis = definitionFor(normalizedType).parameters.some((parameter) => parameter.key === CRISIS_PACE_PARAMETER.key)
    ? { [CRISIS_PACE_PARAMETER.key]: false } : {};
  // FAIR keeps the plain 512-selection search: PER-MOVE BUDGET changes each move's selection count.
  const perMove = definitionFor(normalizedType).parameters.some((parameter) => parameter.key === PER_MOVE_BUDGET_PARAMETER.key)
    ? { [PER_MOVE_BUDGET_PARAMETER.key]: false } : {};
  // REAL SPAWN is always the bot's default: ON for the current champion, so that its search counts a loss as the match does, and OFF
  // for Raw CC2 and the chouhy fork, which play as the original bots here. A saved value does not count.
  const realSpawnParameter = definitionFor(normalizedType).parameters.find((parameter) => parameter.key === REAL_SPAWN_PARAMETER.key);
  const realSpawn = realSpawnParameter ? { [REAL_SPAWN_PARAMETER.key]: realSpawnParameter.defaultValue } : {};
  return normalizeBotParameters(botType, {
    ...input,
    ppsEnabled: false,
    selectionEnabled: true,
    selectionLimit: 512,
    thinkTimeEnabled: false,
    ...multithread,
    ...rg,
    ...rgCb,
    ...fresh,
    ...boost,
    ...band,
    ...crisis,
    ...perMove,
    ...realSpawn,
  });
}

function definitionFor(botType) {
  // Read old saved documents and callers without exposing the historical
  // ambiguous `cc2` id as a selectable bot in the current GUI.
  const normalizedType = botType === "cc2" ? "cc2-raw" : botType;
  const definition = BOT_PARAMETER_DEFINITIONS[normalizedType] ?? EXPERIMENTAL_BOT_PARAMETER_DEFINITIONS[normalizedType];
  if (definition === undefined) throw new Error(`unsupported bot type ${botType}`);
  return definition;
}
