use std::ops::Add;

use enum_map::EnumMap;
use enumset::EnumSet;
use ordered_float::OrderedFloat;
use parking_lot::Mutex;
use rand::{rngs::StdRng, SeedableRng};
use serde::{Deserialize, Serialize};

use super::evaluation_features::{
    cell_coveredness_from, row_transitions, tetris_well_depth_from, well_known_tslot,
};
#[cfg(test)]
use super::evaluation_features::{well_known_tslot_left, well_known_tslot_right};
use super::{BotOptions, Mode, ModeSwitch, Statistics};
use crate::dag::{ChildData, Dag, Evaluation, LegacyRootSnapshot};
use crate::data::*;
use crate::f14_compat::{
    advance_f14_amount_only_with_spin, advance_f14_chain, classify_conversion_for_policy,
    select::{PublicRootLockContext, RootObjectiveSession},
    CompatError, F14Incoming, PostSpinPolicy, ADJUSTMENT_SCALE, F12_MIN_B2B_BEFORE,
    F12_MIN_RELEASE_VALUE,
};
#[cfg(test)]
use crate::f14_compat::{advance_f14_amount_only, F14LockPublic};
use crate::movegen::{find_moves_complete_with_entry, RootEntry};

type ComputedChildren = Result<(EnumMap<Piece, Vec<ChildData<Eval>>>, Statistics), CompatError>;

/// The two move lists behind the children of `next`, in expansion order: `next`'s own, then the reserve's
/// (nothing twice when both are the same piece).
///
/// Under `enable_real_spawn_entry` the list of a piece that cannot spawn is empty, so one rule is left to apply:
/// the controlled piece spawns before HOLD can swap it out, so when it is blocked neither list may be played. The
/// controlled piece is `next`, except at a root whose HOLD is empty (`BotOptions::root_hold_empty`).
fn child_moves<'m>(
    options: &BotOptions, input: &ExpansionInput, next: Piece, moves: &'m EnumMap<Piece, Vec<(Placement, u32)>>,
) -> (&'m [(Placement, u32)], &'m [(Placement, u32)]) {
    let reserve = input.state.reserve;
    let own = &moves[next][..];
    let reserved = if next == reserve { &[][..] } else { &moves[reserve][..] };
    if options.config.enable_real_spawn_entry {
        let controlled = if input.root_edge && options.root_hold_empty { reserve } else { next };
        if moves[controlled].is_empty() {
            return (&[], &[]);
        }
    }
    (own, reserved)
}

/// The inputs of one leaf expansion (see `Freestyle::compute_children`).
#[derive(Clone, Copy)]
struct ExpansionInput {
    state: GameState,
    next: Option<Piece>,
    root_edge: bool,
}

pub struct Freestyle {
    dag: Dag<Eval>,
    rng: Mutex<StdRng>,
}

impl Freestyle {
    pub fn new(options: &BotOptions, root: GameState, queue: &[Piece]) -> Self {
        let mut dag = Dag::new(root, queue);
        dag.set_legacy_backup_consistency(options.config.enable_legacy_backup_consistency);
        Freestyle {
            dag,
            rng: Mutex::new(StdRng::seed_from_u64(options.config.search_seed)),
        }
    }
}

impl Mode for Freestyle {
    fn advance(&mut self, _options: &BotOptions, mv: Placement) -> Option<ModeSwitch> {
        puffin::profile_function!();
        self.dag.advance_with_surge(mv, _options.config.enable_s2_b2b_surge);
        None
    }

    fn new_piece(&mut self, _options: &BotOptions, piece: Piece) {
        puffin::profile_function!();
        self.dag.add_piece(piece);
    }

    fn suggest(&self, options: &BotOptions) -> Vec<(Placement, f32)> {
        puffin::profile_function!();
        self.dag
            .suggest(options.config.suggestion_count.clamp(1, 64))
    }

    fn do_work(
        &self,
        options: &BotOptions,
        session: Option<&RootObjectiveSession>,
        max_selections: u64,
    ) -> Result<Statistics, CompatError> {
        if let Some(root) = session.filter(|root| root.observes_legacy_root()) {
            // Observe the Legacy root before the next native draw. Sessions
            // whose search does not consume the root view and have no
            // diagnostic sink skip the snapshot entirely (it was a no-op);
            // root-value mode refreshes its accepted depth-one values without
            // remapping the native draw.
            let snapshot = self.dag.legacy_root_snapshot();
            let has_candidates = matches!(
                &snapshot,
                LegacyRootSnapshot::Expanded { actions } if !actions.is_empty()
            );
            root.observe_legacy_root(snapshot)?;
            if root.uses_root_values() {
                self.apply_root_values(root)?;
            }
            if root.uses_root_value_mix() && has_candidates {
                self.apply_root_value_bonuses(root)?;
            }
            if root.uses_root_value_tiebreak() && has_candidates {
                self.apply_root_value_tiebreaks(root)?;
            }
        }
        // Allocation OFF owns only the post-search ranking bundle. It must not
        // feed public-root priority back into native search ordering.
        let batch = u64::from(options.config.search_batch_size).min(max_selections);
        let stats = if batch > 1 {
            self.expand_batch(options, session, batch)?
        } else {
            self.do_work_with_root_priority_observed(options, None, session)?
        };
        if let Some(root) = session {
            if root.uses_root_values() {
                root.observe_legacy_root(self.dag.legacy_root_snapshot())?;
                self.apply_root_values(root)?;
            }
            if root.uses_root_value_mix() {
                let snapshot = self.dag.legacy_root_snapshot();
                let has_candidates = matches!(
                    &snapshot,
                    LegacyRootSnapshot::Expanded { actions } if !actions.is_empty()
                );
                root.observe_legacy_root(snapshot)?;
                if has_candidates {
                    self.apply_root_value_bonuses(root)?;
                }
            }
            if root.uses_root_value_tiebreak() {
                let snapshot = self.dag.legacy_root_snapshot();
                let has_candidates = matches!(
                    &snapshot,
                    LegacyRootSnapshot::Expanded { actions } if !actions.is_empty()
                );
                root.observe_legacy_root(snapshot)?;
                if has_candidates {
                    self.apply_root_value_tiebreaks(root)?;
                }
            }
            // Opt-in per-move budget: decide the limit at the checkpoint before
            // `complete_work` compares the counted selections with it.
            root.budget_gap_checkpoint(stats.selections, || self.dag.suggest(options.config.suggestion_count.clamp(1, 64)));
            root.complete_work(&stats, || {
                // Published once, after search and before the native suggestion.
                if root.root_draw_counts_enabled() {
                    root.observe_published_root(self.dag.legacy_root_snapshot());
                }
                self.dag.suggest(options.config.suggestion_count.clamp(1, 64))
            })?;
        }
        Ok(stats)
    }
}

impl Freestyle {
    /// Early finish (time budget): publish the root for the opt-in root draw
    /// counts, as `complete_work` does when the selection budget completes.
    pub(crate) fn observe_published_root(&self, root: &RootObjectiveSession) {
        if root.root_draw_counts_enabled() {
            root.observe_published_root(self.dag.legacy_root_snapshot());
        }
    }

    /// Tree reuse: the root's child moves in stored order, `None` before the
    /// root is expanded.
    pub(super) fn reuse_root_actions(&self) -> Option<Vec<Placement>> {
        match self.dag.legacy_root_snapshot() {
            LegacyRootSnapshot::Unexpanded => None,
            LegacyRootSnapshot::Expanded { actions } => Some(actions.into_iter().map(|(mv, _)| mv).collect()),
        }
    }

    pub(super) fn reuse_speculated_layer_expanded(&self) -> bool {
        self.dag.first_speculated_layer_expanded()
    }

    pub(super) fn reuse_root_reachable_expanded(&self) -> usize {
        self.dag.root_reachable_expanded()
    }

    pub(super) fn root_priorities(&self) -> Vec<(Placement, bool, f32)> {
        self.dag.root_priorities()
    }

    pub(super) fn do_work_with_root_priority(
        &self, options: &BotOptions, priority: Option<&PublicRootLockContext>,
    ) -> Result<Statistics, CompatError> {
        self.do_work_with_root_priority_observed(options, priority, None)
    }

    fn do_work_with_root_priority_observed(
        &self,
        options: &BotOptions,
        priority: Option<&PublicRootLockContext>,
        observation: Option<&RootObjectiveSession>,
    ) -> Result<Statistics, CompatError> {
        puffin::profile_function!();
        let mut new_stats = Statistics::default();
        new_stats.selections += 1;
        if let Some(node) = self.select_node(options, observation)? {
            let input = Self::expansion_input(&node);
            let children = self.compute_children(options, priority, observation, &input, &mut new_stats)?;
            self.apply_expansion(node, children, &mut new_stats);
        }
        Ok(new_stats)
    }

    /// `search_batch_size`: draws `count` selections back to back, then
    /// expands them in draw order. Values are not backed up between the
    /// draws, and a draw that reaches a leaf an earlier draw holds fails as a
    /// race (the upstream multi-worker behaviour); every draw counts as one
    /// selection of the budget.
    fn expand_batch(
        &self,
        options: &BotOptions,
        observation: Option<&RootObjectiveSession>,
        count: u64,
    ) -> Result<Statistics, CompatError> {
        let mut stats = Statistics::default();
        let mut nodes = Vec::with_capacity(count as usize);
        for _ in 0..count {
            stats.selections += 1;
            nodes.push(self.select_node(options, observation)?);
        }
        let nodes: Vec<_> = nodes.into_iter().flatten().collect();
        let inputs: Vec<ExpansionInput> = nodes.iter().map(Self::expansion_input).collect();
        // The children of each drawn leaf depend only on its input, so they may
        // be computed on several threads (`search_threads`); linking them into
        // the DAG stays on this thread, in draw order. With threads, linking
        // leaf i overlaps the computation of later leaves: a job only inserts
        // absent child nodes (the same node whoever inserts it) and never reads
        // node values, so the result does not depend on the overlap.
        let nodes: Vec<Mutex<Option<crate::dag::Selection<'_, Eval>>>> = nodes.into_iter().map(|n| Mutex::new(Some(n))).collect();
        let slots: Vec<Mutex<Option<ComputedChildren>>> = inputs.iter().map(|_| Mutex::new(None)).collect();
        let ready: Vec<std::sync::atomic::AtomicBool> = inputs.iter().map(|_| std::sync::atomic::AtomicBool::new(false)).collect();
        let compute = |index: usize| {
            let mut local = Statistics::default();
            let result = self
                .compute_children(options, None, observation, &inputs[index], &mut local)
                .map(|children| {
                    // Node creation, minus the parent links (draw order, below).
                    nodes[index].lock().as_ref().expect("selection present until linked").prepare_children(&children);
                    (children, local)
                });
            *slots[index].lock() = Some(result);
            ready[index].store(true, std::sync::atomic::Ordering::Release);
        };
        let mut failure = None;
        let mut link = |index: usize| {
            if failure.is_some() {
                return;
            }
            let node = nodes[index].lock().take().expect("each drawn leaf is linked once");
            match slots[index].lock().take().expect("every drawn leaf was computed") {
                Ok((children, local)) => {
                    stats.accumulate(local);
                    self.apply_expansion(node, children, &mut stats);
                }
                Err(error) => failure = Some(error),
            }
        };
        let threads = options.config.search_threads.max(1) as usize;
        #[cfg(any(not(target_arch = "wasm32"), all(target_os = "wasi", feature = "wasm-threads")))]
        if threads > 1 {
            crate::search_pool::SearchPool::run_streamed(threads, inputs.len(), &compute,
                &|index| ready[index].load(std::sync::atomic::Ordering::Acquire), &mut link);
        } else {
            (0..inputs.len()).for_each(&compute);
            (0..inputs.len()).for_each(&mut link);
        }
        #[cfg(all(target_arch = "wasm32", not(all(target_os = "wasi", feature = "wasm-threads"))))]
        {
            let _ = threads;
            (0..inputs.len()).for_each(&compute);
            (0..inputs.len()).for_each(&mut link);
        }
        if let Some(error) = failure {
            return Err(error);
        }
        Ok(stats)
    }

    /// Draws one selection (the native draw), recording root draws for the
    /// observing session.
    fn select_node(
        &self,
        options: &BotOptions,
        observation: Option<&RootObjectiveSession>,
    ) -> Result<Option<crate::dag::Selection<'_, Eval>>, CompatError> {
        let node = if let Some(root) = observation.filter(|root| root.root_draw_counts_enabled()) {
            // Opt-in per-child draw diagnostic: the same mapper choice as the
            // branches below, plus the drawn root child even when the descent
            // fails deeper.
            let permutation = crate::f14_compat::select::RootSelectionBinding::new(root);
            let map: Option<&dyn crate::dag::RootSelectionMapper> =
                if root.allocation_mode() == crate::f14_compat::select::AllocationMode::PermutationV1 {
                    Some(&permutation)
                } else {
                    None
                };
            let mut root_drawn = None;
            let node = self.dag.select_with_surge_root_traced(
                options.speculate,
                options.config.freestyle_exploitation,
                &mut *self.rng.lock(),
                options.config.enable_s2_b2b_surge,
                map,
                &mut root_drawn,
            )?;
            if let Some(action) = root_drawn {
                root.record_root_draw(action);
            }
            node
        } else if let Some(root) = observation.filter(|root| {
            root.allocation_mode() == crate::f14_compat::select::AllocationMode::PermutationV1
        }) {
            let map = crate::f14_compat::select::RootSelectionBinding::new(root);
            self.dag.select_with_surge_root(
                options.speculate,
                options.config.freestyle_exploitation,
                &mut *self.rng.lock(),
                options.config.enable_s2_b2b_surge,
                Some(&map),
            )?
        } else {
            self.dag.select_with_surge(
                options.speculate,
                options.config.freestyle_exploitation,
                &mut *self.rng.lock(),
                options.config.enable_s2_b2b_surge,
            )
        };
        if let Some(node) = &node {
            if let (Some(root), Some(draw_index)) = (observation, node.root_draw_index()) {
                root.record_native_draw(draw_index);
            }
        }
        Ok(node)
    }

    /// What the children of a selected leaf depend on, read from the
    /// selection on the drawing thread (the computation itself is pure).
    fn expansion_input(node: &crate::dag::Selection<'_, Eval>) -> ExpansionInput {
        let (state, next) = node.state();
        ExpansionInput { state, next, root_edge: node.is_root() }
    }

    /// Generates and evaluates the children of one selected leaf without
    /// touching the DAG, so batched leaves can be computed in parallel.
    fn compute_children(
        &self,
        options: &BotOptions,
        priority: Option<&PublicRootLockContext>,
        observation: Option<&RootObjectiveSession>,
        input: &ExpansionInput,
        new_stats: &mut Statistics,
    ) -> Result<EnumMap<Piece, Vec<ChildData<Eval>>>, CompatError> {
        let leaf_conversion_scale = observation.and_then(|root| root.leaf_conversion_scale());
        let ren_attack_gain = options.config.freestyle_weights.leaf_ren_attack_gain != 0.0;
        let leaf_conversion_max_height =
            observation.and_then(|root| root.leaf_conversion_max_height());
        let leaf_conversion_root_pressure_rows =
            observation.and_then(|root| root.leaf_conversion_root_pressure_rows());
        let ExpansionInput { state, next, root_edge } = *input;
        let next_possibilities = next.map(EnumSet::only).unwrap_or(state.bag);

        let mut moves = EnumMap::default();
        {
            puffin::profile_scope!("movegen");
            let entry = options.config.movegen_entry();
            for piece in next_possibilities | state.reserve {
                moves[piece] =
                    find_moves_complete_with_entry(&state.board, piece, options.config.enable_direct_180, entry).moves;
            }
            // The real spawn has no 20-row fallback.
            if options.config.enable_spawn_buffer_entry
                && root_edge
                && entry == RootEntry::Normal
                && (next_possibilities | state.reserve)
                    .iter()
                    .all(|p| moves[p].is_empty())
            {
                for piece in next_possibilities | state.reserve {
                    moves[piece] = find_moves_complete_with_entry(
                        &state.board,
                        piece,
                        options.config.enable_direct_180,
                        RootEntry::SpawnBufferFallback,
                    )
                    .moves;
                }
            }
        }

        let mut children: EnumMap<_, Vec<_>> = EnumMap::default();

        {
            puffin::profile_scope!("eval");
            for next in next_possibilities {
                let (own, reserved) = child_moves(options, input, next, &moves);
                // Capacity only: at most one child per listed move.
                children[next].reserve(own.len() + reserved.len());
                for &(mv, sd_distance) in own.iter().chain(reserved) {
                    let combo_before = state.combo;
                    let b2b_before = state.b2b;
                    let pending_rows_before_lock = state.pending_incoming_rows;
                    let due_rows_before_lock = state.due_this_lock_rows;
                    let mut state = state;
                    let info = state
                        .try_advance_with_surge(next, mv, options.config.enable_s2_b2b_surge)
                        .map_err(|_| CompatError::ChainOverflow)?;
                    if info.search_attack_overflow {
                        continue;
                    }
                    let amount_top_out = amount_tops_out(
                        options.config.enable_s2_amount_only_incoming,
                        &state.board,
                        &info,
                    );
                    if amount_top_out && !options.config.amount_top_out_edge_retention() {
                        new_stats.amount_top_out_omitted += 1;
                        continue;
                    }
                    if amount_top_out {
                        new_stats.amount_top_out_retained += 1;
                    }
                    let amount_top_out_reward =
                        amount_top_out && options.config.amount_top_out_reward();
                    if amount_top_out_reward {
                        new_stats.amount_top_out_priced += 1;
                    }

                    let (eval, mut reward) = evaluate_with_surge(
                        &options.config.freestyle_weights,
                        state,
                        &info,
                        sd_distance,
                        options.config.enable_spawn_occupancy_eval,
                        options.config.enable_s2_amount_only_incoming,
                        amount_top_out_reward,
                        options.config.enable_real_board_structural_eval,
                        options.config.enable_tslot_nonmutating_dedup,
                        options.config.enable_s2_tank_risk_shaping,
                        options.config.enable_s2_b2b_surge,
                        root_edge,
                        pending_rows_before_lock,
                    );
                    let conversion_noop = |reward: &Reward, scale: f64| {
                        leaf_conversion_is_noop(reward, scale, u32::from(combo_before), info.combo, b2b_before)
                    };
                    if let (Some(scale), Some(max_height)) =
                        (leaf_conversion_scale, leaf_conversion_max_height)
                    {
                        let gate_height = leaf_conversion_gate_height(
                            occupied_height(&state.board),
                            leaf_conversion_root_pressure_rows,
                        );
                        if !conversion_noop(&reward, scale) {
                        add_leaf_conversion_reward_when_safe(
                            &mut reward,
                            Some(scale),
                            max_height,
                            gate_height,
                            || {
                                legacy_conversion_facts(
                                    combo_before,
                                    info.combo,
                                    b2b_before,
                                    state.b2b,
                                    pending_rows_before_lock,
                                    due_rows_before_lock,
                                    &info,
                                    ren_attack_gain,
                                )
                            },
                        )?;
                        }
                    } else if leaf_conversion_scale.is_some_and(|scale| !conversion_noop(&reward, scale)) {
                        add_leaf_conversion_reward(&mut reward, leaf_conversion_scale, || {
                            legacy_conversion_facts(
                                combo_before,
                                info.combo,
                                b2b_before,
                                state.b2b,
                                pending_rows_before_lock,
                                due_rows_before_lock,
                                &info,
                                ren_attack_gain,
                            )
                        })?;
                    }

                    children[next].push(ChildData {
                        resulting_state: state,
                        mv,
                        eval,
                        reward,
                        root_priority: if root_edge {
                            priority.map(|context| context.inside_margin(mv)).transpose()?
                                .unwrap_or(false)
                        } else { false },
                        // Hashed here so batched leaves hash on their threads.
                        state_index: Some(crate::map::legacy_state_index(&state)),
                    });
                }

                new_stats.nodes += children[next].len() as u64;
            }
        }

        Ok(children)
    }

    /// Links a computed expansion into the DAG (draw order).
    fn apply_expansion(
        &self,
        node: crate::dag::Selection<'_, Eval>,
        children: EnumMap<Piece, Vec<ChildData<Eval>>>,
        new_stats: &mut Statistics,
    ) {
        new_stats.expansions += 1;
        node.expand(children);
    }

    fn apply_root_values(&self, root: &RootObjectiveSession) -> Result<(), CompatError> {
        let values = root.root_value_assignments()?;
        let applied = self.dag.apply_legacy_root_scores(&values, |value| Eval {
            value: OrderedFloat(value),
        });
        if applied != values.len() {
            return Err(CompatError::RootAllocationBindingMismatch);
        }
        Ok(())
    }

    fn apply_root_value_bonuses(&self, root: &RootObjectiveSession) -> Result<(), CompatError> {
        let bonuses = root.root_value_mix_assignments()?;
        let applied = self
            .dag
            .apply_legacy_root_bonuses(&bonuses, root.root_value_scale())?;
        if applied != bonuses.len() {
            return Err(CompatError::RootAllocationBindingMismatch);
        }
        Ok(())
    }

    fn apply_root_value_tiebreaks(&self, root: &RootObjectiveSession) -> Result<(), CompatError> {
        let terms = root.root_value_mix_assignments()?;
        let applied = self.dag.apply_legacy_root_tiebreaks(&terms)?;
        if applied != terms.len() {
            return Err(CompatError::RootAllocationBindingMismatch);
        }
        Ok(())
    }
}

#[derive(Serialize, Deserialize, Debug, Clone)]
pub struct Weights {
    pub cell_coveredness: f32,
    pub max_cell_covered_height: u32,
    pub holes: f32,
    pub row_transitions: f32,
    pub height: f32,
    pub height_upper_half: f32,
    pub height_upper_quarter: f32,
    pub tetris_well_depth: f32,
    pub tslot: [f32; 4],

    pub has_back_to_back: f32,
    pub wasted_t: f32,
    pub softdrop: f32,

    pub normal_clears: [f32; 5],
    pub mini_spin_clears: [f32; 4],
    pub spin_clears: [f32; 4],
    pub back_to_back_clear: f32,
    pub combo_attack: f32,
    pub perfect_clear: f32,
    pub perfect_clear_override: bool,
    #[serde(default)]
    pub s2_amount_exchange: f32,
    #[serde(default, skip_serializing_if = "is_zero_f32")]
    pub s2_cancel_value: f32,
    #[serde(default, skip_serializing_if = "is_zero_f32")]
    pub s2_amount_top_out: f32,
    #[serde(default, skip_serializing_if = "is_zero_f32")]
    pub s2_b2b_surge: f32,
    #[serde(default, skip_serializing_if = "is_zero_f32")]
    pub s2_b2b_charge: f32,
    #[serde(default, skip_serializing_if = "is_zero_u32")]
    pub s2_b2b_charge_cap_rows: u32,
    #[serde(default, skip_serializing_if = "is_zero_f32")]
    pub s2_amount_solvency_rescue_value: f32,
    /// Per column that has at least one hole (an empty cell under that
    /// column's top block). Zero keeps the compiled evaluation unchanged.
    #[serde(default, skip_serializing_if = "is_zero_f32")]
    pub hole_columns: f32,
    /// Non-zero: the leaf conversion measures REN gain as the pre-cancel
    /// search-attack difference (with REN minus combo reset) instead of the
    /// realised amount, which is always zero while search incoming is zero.
    #[serde(default, skip_serializing_if = "is_zero_f32")]
    pub leaf_ren_attack_gain: f32,
}

fn is_zero_f32(value: &f32) -> bool {
    *value == 0.0
}

fn is_zero_u32(value: &u32) -> bool {
    *value == 0
}

fn evaluate(
    weights: &Weights,
    state: GameState,
    info: &PlacementInfo,
    softdrop: u32,
    enable_spawn_occupancy_eval: bool,
    enable_s2_amount_only_incoming: bool,
    amount_top_out: bool,
    enable_real_board_structural_eval: bool,
    enable_tslot_nonmutating_dedup: bool,
    enable_s2_tank_risk_shaping: bool,
) -> (Eval, Reward) {
    evaluate_with_surge(
        weights, state, info, softdrop, enable_spawn_occupancy_eval,
        enable_s2_amount_only_incoming, amount_top_out, enable_real_board_structural_eval,
        enable_tslot_nonmutating_dedup, enable_s2_tank_risk_shaping, false, false, 0,
    )
}

fn evaluate_with_surge(
    weights: &Weights,
    mut state: GameState,
    info: &PlacementInfo,
    softdrop: u32,
    enable_spawn_occupancy_eval: bool,
    enable_s2_amount_only_incoming: bool,
    amount_top_out: bool,
    enable_real_board_structural_eval: bool,
    enable_tslot_nonmutating_dedup: bool,
    enable_s2_tank_risk_shaping: bool,
    enable_s2_b2b_surge: bool,
    is_root_edge: bool,
    pending_rows_before_lock: u16,
) -> (Eval, Reward) {
    let real_board = state.board;
    let mut eval = 0.0;
    let mut reward = 0.0;

    // line clear rewards
    if info.perfect_clear {
        reward += weights.perfect_clear;
    }
    if !info.perfect_clear || !weights.perfect_clear_override {
        if info.back_to_back {
            reward += weights.back_to_back_clear;
        }
        match info.placement.spin {
            Spin::None => reward += weights.normal_clears[info.lines_cleared as usize],
            Spin::Mini => reward += weights.mini_spin_clears[info.lines_cleared as usize],
            Spin::Full => reward += weights.spin_clears[info.lines_cleared as usize],
        }
        reward += weights.combo_attack * (info.combo.saturating_sub(1) / 2) as f32;
    }

    // checklist
    if info.placement.location.piece == Piece::T
        && (info.lines_cleared < 2 || !matches!(info.placement.spin, Spin::Full))
    {
        reward += weights.wasted_t;
    }
    if state.b2b > 0 {
        eval += weights.has_back_to_back;
    }
    if state.b2b >= 4 {
        eval += weights.has_back_to_back;
    }
    reward += weights.softdrop * softdrop as f32;
    if enable_s2_b2b_surge {
        reward += weights.s2_b2b_surge * info.surge_rows as f32;
    }
    if enable_s2_b2b_surge && weights.s2_b2b_charge != 0.0 && weights.s2_b2b_charge_cap_rows > 0 {
        eval += weights.s2_b2b_charge
            * potential_surge_rows(state.b2b).min(weights.s2_b2b_charge_cap_rows) as f32;
    }
    if enable_s2_amount_only_incoming {
        reward += weights.s2_amount_exchange * amount_exchange_rows(&state.board, info);
        if info.cancelled_rows > 0 && weights.s2_cancel_value != 0.0 {
            reward += weights.s2_cancel_value * f32::from(info.cancelled_rows);
        }
        if enable_s2_tank_risk_shaping && info.tank_rows > 0 {
            // This is an edge cost, not shared node Eval: it must survive expansion
            // and must not leak between parents of a transposed child.
            reward += tank_height_cost(weights, &real_board, info.tank_rows);
        }
        if amount_top_out {
            reward += weights.s2_amount_top_out;
        }
        if is_root_edge {
            reward += amount_solvency_rescue_reward(
                weights, pending_rows_before_lock, &real_board, info);
        }
    }

    // Inspect the real post-lock/post-clear board before the cutout preview
    // below mutates only this evaluator's local state copy.
    if enable_spawn_occupancy_eval {
        let sources = if state.bag.is_empty() {
            EnumSet::all()
        } else {
            state.bag | state.reserve
        };
        let blocked = sources
            .iter()
            .filter(|&piece| native_spawn_obstructed(&state.board, piece))
            .count();
        eval += weights.height_upper_quarter * blocked as f32;
    }

    // cutouts
    let cutout_count = state.bag.contains(Piece::T) as usize
        + (state.reserve == Piece::T) as usize
        + (state.bag.len() <= 3) as usize;
    for index in 0..cutout_count {
        let location =
            well_known_tslot(&state.board);
        let location = match location {
            Some(v) => v,
            None => break,
        };
        let mut board = state.board;
        board.place(location);
        let clears = board.line_clears();
        let lines = clears.count_ones() as usize;
        let bonus = weights.tslot[lines];
        eval += bonus;
        if lines > 1 {
            board.remove_lines(clears);
            state.board = board;
        } else if enable_tslot_nonmutating_dedup {
            // The next iteration would score the identical non-mutating preview.
            break;
        } else {
            // Same board for the entire tail. Keep each f32 rounding point.
            for _ in index + 1..cutout_count {
                eval += bonus;
            }
            break;
        }
    }

    // Preserve the entire preview above (including repeated bonuses). Only the
    // existing structural costs below switch their scoring board.
    if enable_real_board_structural_eval {
        state.board = real_board;
    }

    // Column heights and hole masks of the scoring board, read by the
    // structural terms below; computed once (integers only, so every float
    // term keeps its value and order).
    let columns = ColumnFeatures::of(&state.board);

    // holes
    eval += weights.holes * columns.holes.iter().map(|holes| holes.count_ones()).sum::<u32>() as f32;

    // columns with holes
    if weights.hole_columns != 0.0 {
        eval += weights.hole_columns * columns.hole_columns() as f32;
    }

    // cell coveredness
    let coveredness = cell_coveredness_from(&columns.heights, &columns.holes, weights.max_cell_covered_height);
    eval += weights.cell_coveredness * coveredness as f32;

    // tetris well depth
    eval += tetris_well_depth_from(&state.board, &columns.heights) as f32 * weights.tetris_well_depth;

    // height
    let highest_point = *columns.heights.iter().max().unwrap();
    eval += weights.height * highest_point as f32;
    if highest_point > 10 {
        eval += weights.height_upper_half * (highest_point - 10) as f32;
    }
    if highest_point > 15 {
        eval += weights.height_upper_quarter * (highest_point - 15) as f32;
    }

    // row transitions
    eval += row_transitions(&state.board) as f32 * weights.row_transitions;

    (
        Eval { value: eval.into() },
        Reward {
            value: reward.into(),
        },
    )
}

/// Per-column height (`64 - leading_zeros`) and hole mask (empty cells below
/// that height) of one board, as each structural term computed them.
struct ColumnFeatures {
    heights: [u32; 10],
    holes: [u64; 10],
}

impl ColumnFeatures {
    #[inline]
    fn of(board: &Board) -> Self {
        let heights: [u32; 10] = std::array::from_fn(|x| 64 - board.cols[x].leading_zeros());
        let holes: [u64; 10] = std::array::from_fn(|x| !board.cols[x] & ((1 << heights[x]) - 1));
        ColumnFeatures { heights, holes }
    }

    #[inline]
    fn hole_columns(&self) -> u32 {
        self.holes.iter().filter(|&&holes| holes != 0).count() as u32
    }
}

fn potential_surge_rows(b2b: u32) -> u32 {
    crate::data::s2_b2b_surge_rows(1, Spin::None, false, b2b)
}

fn occupied_height(board: &Board) -> u32 {
    board
        .cols
        .iter()
        .map(|&c| 64 - c.leading_zeros())
        .max()
        .unwrap()
}

fn tank_height_cost(weights: &Weights, board: &Board, tank_rows: u16) -> f32 {
    let h = occupied_height(board);
    let height_cost = |x: u32| {
        weights.height * x as f32
            + weights.height_upper_half * x.saturating_sub(10) as f32
            + weights.height_upper_quarter * x.saturating_sub(15) as f32
    };
    height_cost(h + u32::from(tank_rows)) - height_cost(h)
}

fn amount_exchange_rows(board: &Board, info: &PlacementInfo) -> f32 {
    let h = occupied_height(board);
    let t = info.tank_rows;
    let c = info.cancelled_rows;
    let o = info.outgoing_after_cancel;
    let r = info.remaining_rows;
    let post_tank_headroom = 20 - 20.min(h.saturating_add(u32::from(t)));
    let tank_risk_rows = f32::from(t) * ((20 - post_tank_headroom) as f32) / 20.0;
    f32::from(c) + f32::from(o) - f32::from(r) - tank_risk_rows
}

fn amount_solvency_rescue_reward(
    weights: &Weights,
    pending_rows_before_lock: u16,
    post_lock_board: &Board,
    info: &PlacementInfo,
) -> f32 {
    let coefficient = weights.s2_amount_solvency_rescue_value;
    if coefficient == 0.0 || pending_rows_before_lock == 0 {
        return 0.0;
    }
    let projected_pending = u32::from(info.cancelled_rows)
        + u32::from(info.tank_rows)
        + u32::from(info.remaining_rows);
    if projected_pending != u32::from(pending_rows_before_lock) {
        debug_assert_eq!(projected_pending, u32::from(pending_rows_before_lock));
        return 0.0;
    }
    let occupied = occupied_height(post_lock_board);
    let tank = u32::from(info.tank_rows);
    let remaining = i32::from(info.remaining_rows);
    let solvency = 20 - occupied as i32 - tank as i32 - remaining;
    let amount_topped_out = occupied + tank > 20;
    if !amount_topped_out && solvency >= 0 { coefficient } else { 0.0 }
}

fn amount_tops_out(enabled: bool, board: &Board, info: &PlacementInfo) -> bool {
    enabled
        && info.tank_rows > 0
        && occupied_height(board).saturating_add(u32::from(info.tank_rows)) > 20
}

fn native_spawn_obstructed(board: &Board, piece: Piece) -> bool {
    PieceLocation {
        piece,
        rotation: Rotation::North,
        x: 4,
        y: 19,
    }
    .obstructed(board)
}

#[derive(Copy, Clone, Debug, Default, PartialEq, Eq, PartialOrd, Ord)]
struct Eval {
    value: OrderedFloat<f32>,
}

#[derive(Copy, Clone, Debug)]
struct Reward {
    value: OrderedFloat<f32>,
}

#[derive(Clone, Copy, Debug)]
struct LegacyConversionFacts {
    piece: &'static str,
    combo_before: u32,
    combo_after: u32,
    b2b_before: u32,
    b2b_after: u32,
    lines: u32,
    spin: &'static str,
    cancelled: f64,
    ren_combat_gain: f64,
    setup_witnessed: bool,
    surge_sent: u32,
    release_value: f64,
}

fn legacy_conversion_facts(
    combo_before: u8,
    combo_after: u32,
    b2b_before: u32,
    b2b_after: u32,
    pending_rows: u16,
    due_rows: u16,
    info: &PlacementInfo,
    ren_attack_gain: bool,
) -> Result<LegacyConversionFacts, CompatError> {
    let piece = match info.placement.location.piece {
        Piece::I => "I",
        Piece::O => "O",
        Piece::T => "T",
        Piece::L => "L",
        Piece::J => "J",
        Piece::S => "S",
        Piece::Z => "Z",
    };
    let spin = match info.placement.spin {
        Spin::None => "none",
        Spin::Mini => "mini",
        Spin::Full => "normal",
    };
    let incoming = F14Incoming {
        pending_rows: u32::from(pending_rows),
        due_this_lock_rows: u32::from(due_rows),
    };
    let actual = advance_f14_amount_only_with_spin(
        incoming,
        info.lines_cleared,
        info.placement.spin,
        info.perfect_clear,
        combo_after,
        b2b_after,
        b2b_before,
    )?;
    if actual.cancelled_rows != info.cancelled_rows
        || actual.outgoing_after_cancel != info.outgoing_after_cancel
    {
        return Err(CompatError::InconsistentSearchAttack);
    }
    let actual_realised = f64::from(actual.outgoing_after_cancel + actual.cancelled_rows);

    // Match the F14 post-stage's no-REN projection (select.rs) using the same
    // amount-only transition used by Legacy search.
    let no_ren_chain = advance_f14_chain(
        0,
        b2b_before,
        info.lines_cleared,
        spin,
        info.perfect_clear,
        1,
    )?;
    let no_ren = advance_f14_amount_only_with_spin(
        incoming,
        info.lines_cleared,
        info.placement.spin,
        info.perfect_clear,
        no_ren_chain.combo_after,
        no_ren_chain.b2b_after,
        b2b_before,
    )?;
    let no_ren_realised = f64::from(no_ren.outgoing_after_cancel + no_ren.cancelled_rows);

    // Match the post-stage's B2B-withheld projection. Legacy search does not
    // carry the post-stage's `surge_sent` or geometry-heavy `setup_witnessed`
    // inputs. These values are placeholders only; the reward helper omits the
    // term whenever either unknown could change the classifier branch.
    let withheld_chain = advance_f14_chain(
        u32::from(combo_before),
        0,
        info.lines_cleared,
        spin,
        info.perfect_clear,
        1,
    )?;
    let withheld = advance_f14_amount_only_with_spin(
        incoming,
        info.lines_cleared,
        info.placement.spin,
        info.perfect_clear,
        withheld_chain.combo_after,
        withheld_chain.b2b_after,
        0,
    )?;
    let withheld_realised = f64::from(withheld.outgoing_after_cancel + withheld.cancelled_rows);

    Ok(LegacyConversionFacts {
        piece,
        combo_before: u32::from(combo_before),
        combo_after,
        b2b_before,
        b2b_after,
        lines: info.lines_cleared,
        spin,
        cancelled: f64::from(info.cancelled_rows),
        ren_combat_gain: if ren_attack_gain {
            let attack = |combo_after: u32, b2b_after: u32| {
                amount_only_search_attack(
                    info.lines_cleared,
                    info.placement.spin,
                    info.perfect_clear,
                    combo_after.min(u32::from(u8::MAX)) as u8,
                    b2b_after,
                    b2b_before,
                )
                .map(f64::from)
                .ok_or(CompatError::InconsistentSearchAttack)
            };
            attack(combo_after, b2b_after)?
                - attack(no_ren_chain.combo_after, no_ren_chain.b2b_after)?
        } else {
            actual_realised - no_ren_realised
        },
        setup_witnessed: false,
        surge_sent: info.surge_rows,
        release_value: actual_realised - withheld_realised,
    })
}

fn add_leaf_conversion_reward(
    reward: &mut Reward,
    scale: Option<f64>,
    project_facts: impl FnOnce() -> Result<LegacyConversionFacts, CompatError>,
) -> Result<(), CompatError> {
    let Some(scale) = scale else {
        return Ok(());
    };
    if !scale.is_finite() {
        return Err(CompatError::NonFiniteFeature);
    }
    if scale == 0.0 {
        return Ok(());
    }
    let Ok(facts) = project_facts() else {
        return Ok(());
    };
    let continuing_ren = facts.combo_before >= 1 && facts.combo_after > facts.combo_before;
    let setup_bridge_can_change_branch = continuing_ren
        && ((facts.spin == "mini" && facts.lines >= 1)
            || (facts.spin == "normal" && facts.lines == 1))
        && facts.b2b_after > 0;
    let high_surge_can_change_branch = facts.b2b_before >= F12_MIN_B2B_BEFORE
        && facts.release_value >= F12_MIN_RELEASE_VALUE;
    if setup_bridge_can_change_branch || high_surge_can_change_branch {
        return Ok(());
    }
    let Some(conversion) = classify_conversion_for_policy(
        PostSpinPolicy::LegacyF14,
        facts.piece,
        facts.combo_before,
        facts.combo_after,
        facts.b2b_before,
        facts.b2b_after,
        facts.lines,
        facts.spin,
        facts.cancelled,
        facts.ren_combat_gain,
        facts.setup_witnessed,
        facts.surge_sent,
        facts.release_value,
    ) else {
        return Ok(());
    };
    let term = scale * ADJUSTMENT_SCALE * conversion.units;
    if !term.is_finite() {
        return Err(CompatError::NonFiniteFeature);
    }
    let term = term as f32;
    let next = reward.value.0 + term;
    if !term.is_finite() || !next.is_finite() {
        return Err(CompatError::NonFiniteFeature);
    }
    reward.value = OrderedFloat(next);
    Ok(())
}

/// True when the leaf conversion cannot change `reward`, so its projection (three
/// amount-only transitions) is skipped. Without a continuing REN and with a B2B
/// below the high-Surge threshold, every branch but `Other` is ruled out (the
/// setup-bridge and high-Surge skips need one of the two), and `Other` adds a zero
/// term. When that zero leaves the reward's bits unchanged, every outcome of the
/// full path (a failed projection, no branch, an early skip, the zero term) is the
/// same no-op. A non-finite scale or reward, or a zero that changes the reward's
/// sign keep the full path.
fn leaf_conversion_is_noop(
    reward: &Reward,
    scale: f64,
    combo_before: u32,
    combo_after: u32,
    b2b_before: u32,
) -> bool {
    if !scale.is_finite() {
        return false;
    }
    let continuing_ren = combo_before >= 1 && combo_after > combo_before;
    if continuing_ren || b2b_before >= F12_MIN_B2B_BEFORE {
        return false;
    }
    let value = reward.value.0;
    let zero_term = (scale * ADJUSTMENT_SCALE * 0.0) as f32;
    value.is_finite() && (value + zero_term).to_bits() == value.to_bits()
}

fn add_leaf_conversion_reward_when_safe(
    reward: &mut Reward,
    scale: Option<f64>,
    max_height: u32,
    post_lock_height: u32,
    project_facts: impl FnOnce() -> Result<LegacyConversionFacts, CompatError>,
) -> Result<(), CompatError> {
    if post_lock_height > max_height {
        return Ok(());
    }
    add_leaf_conversion_reward(reward, scale, project_facts)
}

/// Height compared with the leaf-conversion cap. The pressure-gated mode adds
/// the root request's public pending incoming rows (a public row-count scalar);
/// the F14 route searches with amount-only incoming disabled, so the search
/// state itself never carries pending or tanked rows.
fn leaf_conversion_gate_height(post_lock_height: u32, root_pressure_rows: Option<u32>) -> u32 {
    match root_pressure_rows {
        Some(rows) => post_lock_height.saturating_add(rows),
        None => post_lock_height,
    }
}

impl Evaluation for Eval {
    type Reward = Reward;
    type Domain = crate::dag::domain::LegacyDomain;

    fn average(of: impl Iterator<Item = Option<Self>>) -> Self {
        let mut count = 0;
        let sum: f32 = of
            .map(|v| {
                count += 1;
                v.map(|e| e.value.0).unwrap_or(-1000.0)
            })
            .sum();
        Eval {
            value: (sum / count as f32).into(),
        }
    }

    fn value(self) -> f32 {
        self.value.0
    }

    /// The order of `OrderedFloat<f32>`: -0.0 equals 0.0 and every NaN is
    /// equal and above all numbers.
    fn order_key(self) -> Option<u32> {
        let v = self.value.0;
        if v.is_nan() {
            return Some(u32::MAX);
        }
        let bits = if v == 0.0 { 0 } else { v.to_bits() };
        Some(if bits >> 31 == 1 { !bits } else { bits | 0x8000_0000 })
    }
}

impl Add<Reward> for Eval {
    type Output = Self;

    fn add(self, rhs: Reward) -> Eval {
        Eval {
            value: self.value + rhs.value,
        }
    }
}

#[cfg(test)]
mod real_board_tests {
    use super::*;

    fn cutout(base: u32) -> Board {
        let mut board = Board::default();
        for x in 0..10 {
            if x != 4 { board.cols[x] |= 1 << base; }
            if !(3..=5).contains(&x) { board.cols[x] |= 1 << (base + 1); }
        }
        board.cols[5] |= 1 << (base + 2);
        board
    }

    fn score(board: Board, weights: &Weights, enabled: bool) -> (Eval, Reward) {
        score_with_dedup(board, weights, enabled, false)
    }

    fn score_with_dedup(board: Board, weights: &Weights, enabled: bool, dedup: bool,
    ) -> (Eval, Reward) {
        let state = GameState { board, bag: EnumSet::only(Piece::T), reserve: Piece::T,
            b2b: 0, combo: 0, pending_incoming_rows: 0, due_this_lock_rows: 0,
        };
        let info = PlacementInfo {
            placement: Placement { location: PieceLocation { piece: Piece::I,
                rotation: Rotation::North, x: 4, y: 0,
                }, spin: Spin::None,
            },
            lines_cleared: 0, combo: 0, back_to_back: false, perfect_clear: false,
            cancelled_rows: 0, tank_rows: 0, remaining_rows: 0, outgoing_after_cancel: 0,
            surge_rows: 0,
            search_attack_overflow: false,
        };
        evaluate(weights, state, &info, 0, false, false, false, enabled, dedup, false,
        )
    }

    fn weights() -> Weights {
        let mut w = crate::bot::BotConfig::default().freestyle_weights;
        w.holes = 1.0; w.cell_coveredness = 1.0; w.height = 1.0;
        w.height_upper_half = 1.0; w.height_upper_quarter = 1.0;
        w.row_transitions = 1.0; w.tetris_well_depth = 1.0;
        w.tslot = [0.0, 2.0, 3.0, 4.0];
        w
    }

    #[test]
    fn low_cutout_real_board_oracle_and_off_preview_are_distinct() {
        let board = cutout(1);
        let before = board;
        let (on, on_reward) = score(board, &weights(), true);
        let (off, off_reward) = score(board, &weights(), false);
        // Real board: 10 holes, 29 coveredness, height 4, 130 horizontal
        // transitions, zero well depth and no upper-height terms; TSD preview +3.
        assert_eq!(on.value.0, 10.0 + 29.0 + 4.0 + 130.0 + 3.0);
        // Preview has one cell at (5,1): one hole, cover 2, height 2, transitions 130.
        assert_eq!(off.value.0, 1.0 + 2.0 + 2.0 + 130.0 + 3.0);
        assert_eq!(on_reward.value, off_reward.value);
        assert_eq!(board, before);
    }

    #[test]
    fn hole_columns_counts_columns_not_cells() {
        // Three holes in two columns: the term counts the columns.
        let mut board = Board::default();
        board.cols[0] = 0b101; // one hole
        board.cols[1] = 0b1001; // two holes, same column
        board.cols[2] = 0b111; // no hole
        assert_eq!(ColumnFeatures::of(&board).hole_columns(), 2);
        let mut w = weights();
        let base = score(board, &w, true).0.value.0;
        w.hole_columns = -1.5;
        assert_eq!(score(board, &w, true).0.value.0, base - 3.0);
        w.hole_columns = 0.0;
        assert_eq!(score(board, &w, true).0.value.0, base);
    }

    #[test]
    fn high_cutout_charges_all_real_height_bands() {
        let mut w = weights();
        w.holes = 0.0; w.cell_coveredness = 0.0; w.row_transitions = 0.0;
        w.tetris_well_depth = 0.0;
        assert_eq!(score(cutout(19), &w, true).0.value.0, 22.0 + 12.0 + 7.0 + 3.0);
        assert_eq!(score(cutout(19), &w, false).0.value.0, 20.0 + 10.0 + 5.0 + 3.0);
    }

    #[test]
    fn no_cutout_identity_and_repeated_single_clear_preview_bonus() {
        let w = weights();
        assert_eq!(score(Board::default(), &w, true).0, score(Board::default(), &w, false).0);
        let mut board = cutout(1);
        board.cols[9] &= !(1 << 2); // Only one preview line; loop never replaces board.
        let mut no_bonus = w.clone(); no_bonus.tslot = [0.0; 4];
        for flag in [false, true] {
            assert_eq!(score(board, &w, flag).0.value.0 - score(board, &no_bonus, flag).0.value.0, 6.0);
        }
        assert_eq!(score(board, &w, true).0, score(board, &w, false).0);
    }

    fn preview_lines(mut board: Board, dedup: bool) -> Vec<u32> {
        let mut lines = Vec::new();
        for _ in 0..3 {
            let Some(location) = well_known_tslot_left(&board).or_else(|| well_known_tslot_right(&board)) else { break; };
            let mut next = board;
            next.place(location);
            let count = next.line_clears().count_ones();
            lines.push(count);
            if count > 1 { next.remove_lines(next.line_clears()); board = next; }
            else if dedup { break; }
        }
        lines
    }

    #[test]
    fn dedup_retains_first_zero_penalty_and_single_reward() {
        let mut w = weights(); w.tslot[0] = -1.0;
        for lines in [0, 1] {
            let mut board = cutout(1);
            board.cols[9] &= !(1 << 2);
            if lines == 0 { board.cols[9] &= !(1 << 1); }
            assert_eq!(preview_lines(board, false), vec![lines; 3]);
            assert_eq!(preview_lines(board, true), vec![lines]);
            let mut no_bonus = w.clone(); no_bonus.tslot = [0.0; 4];
            let base = score_with_dedup(board, &no_bonus, false, false).0.value.0;
            let (off, off_reward) = score_with_dedup(board, &w, false, false);
            let (on, on_reward) = score_with_dedup(board, &w, false, true);
            assert_eq!(off.value.0 - base, 3.0 * w.tslot[lines as usize]);
            assert_eq!(on.value.0 - base, w.tslot[lines as usize]);
            assert_eq!(off_reward.value, on_reward.value);
        }
    }

    #[test]
    fn dedup_preserves_multi_cutouts_and_stops_only_nonmutating_tail() {
        let mut board = cutout(1);
        let top = cutout(4);
        for x in 0..10 { board.cols[x] |= top.cols[x]; }
        assert_eq!(preview_lines(board, false), vec![2, 2]);
        assert_eq!(preview_lines(board, true), vec![2, 2]);
        let w = weights();
        assert_eq!(score_with_dedup(board, &w, false, false).0, score_with_dedup(board, &w, false, true).0);
        board.cols[9] &= !(1 << 2);
        assert_eq!(preview_lines(board, false), vec![2, 1, 1]);
        assert_eq!(preview_lines(board, true), vec![2, 1]);
        let (off, off_reward) = score_with_dedup(board, &w, false, false);
        let (on, on_reward) = score_with_dedup(board, &w, false, true);
        assert_eq!(off.value.0 - on.value.0, w.tslot[1]);
        assert_eq!(off_reward.value, on_reward.value);
        assert_eq!(score_with_dedup(Board::default(), &w, false, false).0,
            score_with_dedup(Board::default(), &w, false, true).0);
    }

    #[test]
    fn config_default_is_off_and_omitted_from_serialization() {
        let config = crate::bot::BotConfig::default();
        assert!(!config.enable_real_board_structural_eval);
        assert!(!config.enable_tslot_nonmutating_dedup);
        assert!(serde_json::to_value(&config).unwrap().get("enable_tslot_nonmutating_dedup").is_none());
        assert!(serde_json::to_value(&config).unwrap().get("enable_real_board_structural_eval").is_none());
    }
}

#[cfg(test)]
mod spawn_occupancy_tests {
    use super::*;
    use crate::bot::BotConfig;

    fn state(board: Board, bag: EnumSet<Piece>, reserve: Piece) -> GameState {
        GameState {
            board,
            bag,
            reserve,
            b2b: 0,
            combo: 0,
            pending_incoming_rows: 0,
            due_this_lock_rows: 0,
        }
    }

    fn penalty(state: GameState) -> f32 {
        let mut weights = BotConfig::default().freestyle_weights;
        weights.height_upper_quarter = -45.0;
        let info = PlacementInfo {
            placement: Placement {
                location: PieceLocation {
                    piece: Piece::I,
                    rotation: Rotation::North,
                    x: 4,
                    y: 0,
                },
                spin: Spin::None,
            },
            lines_cleared: 0,
            combo: 0,
            back_to_back: false,
            perfect_clear: false,
            cancelled_rows: 0,
            tank_rows: 0,
            remaining_rows: 0,
            outgoing_after_cancel: 0,
            surge_rows: 0,
            search_attack_overflow: false,
        };
        let (off, off_reward) = evaluate(&weights, state, &info, 0, false, false, false, false, false, false,
        );
        let (on, on_reward) = evaluate(&weights, state, &info, 0, true, false, false, false, false, false,
        );
        assert_eq!(off_reward.value, on_reward.value);
        on.value.0 - off.value.0
    }

    #[test]
    fn pose_matches_shared_js_oracle_cases() {
        let cases: serde_json::Value = serde_json::from_str(include_str!(
            "../../../../fixtures/cross-runtime/native-spawn-occupancy.json"
        ))
        .unwrap();
        for case in cases["cases"].as_array().unwrap() {
            let mut board = Board::default();
            for cell in case["occupiedCells"].as_array().unwrap() {
                board.cols[cell[0].as_u64().unwrap() as usize] |= 1 << cell[1].as_u64().unwrap();
            }
            for piece in EnumSet::<Piece>::all() {
                let expected = case["blocked"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .any(|p| serde_json::from_value::<Piece>(p.clone()).unwrap() == piece);
                assert_eq!(
                    native_spawn_obstructed(&board, piece),
                    expected,
                    "case {} piece {:?}",
                    case["id"],
                    piece
                );
            }
        }
    }

    #[test]
    fn bag_and_reserve_sources_are_counted_once() {
        let mut board = Board::default();
        board.cols[3] = 1 << 20; // J and Z are blocked.
        let jz = EnumSet::only(Piece::J) | Piece::Z;
        assert_eq!(penalty(state(board, jz, Piece::J)), -90.0);
        assert_eq!(penalty(state(board, EnumSet::empty(), Piece::I)), -90.0);
        assert_eq!(
            penalty(state(board, EnumSet::only(Piece::I), Piece::J)),
            -45.0
        );
        assert_eq!(
            penalty(state(board, EnumSet::only(Piece::I), Piece::I)),
            0.0
        );
    }

    #[test]
    fn spawn_penalty_uses_real_board_before_tslot_preview() {
        let mut board = Board::default();
        for x in 0..10 {
            if x != 4 {
                board.cols[x] |= 1 << 19;
            }
            if !(3..=5).contains(&x) {
                board.cols[x] |= 1 << 20;
            }
        }
        board.cols[5] |= 1 << 21;
        assert!(native_spawn_obstructed(&board, Piece::S));
        let mut preview = board;
        preview.place(well_known_tslot_left(&board).unwrap());
        assert_eq!(preview.line_clears().count_ones(), 2);
        preview.remove_lines(preview.line_clears());
        assert!(!native_spawn_obstructed(&preview, Piece::S));
        assert_eq!(
            penalty(state(board, EnumSet::only(Piece::S), Piece::S)),
            -45.0
        );
    }
}

#[cfg(test)]
mod amount_exchange_tests {
    use std::sync::Arc;

    use super::*;

    fn board_with_height(height: u32) -> Board {
        let mut board = Board::default();
        if height > 0 {
            board.cols[0] = 1_u64 << (height - 1);
        }
        board
    }

    fn info(cancelled: u16, tank: u16, remaining: u16, outgoing: u16) -> PlacementInfo {
        PlacementInfo {
            placement: Placement {
                location: PieceLocation {
                    piece: Piece::I,
                    rotation: Rotation::North,
                    x: 4,
                    y: 0,
                },
                spin: Spin::None,
            },
            lines_cleared: 0,
            combo: 0,
            back_to_back: false,
            perfect_clear: false,
            cancelled_rows: cancelled,
            tank_rows: tank,
            remaining_rows: remaining,
            outgoing_after_cancel: outgoing,
            surge_rows: 0,
            search_attack_overflow: false,
        }
    }

    #[test]
    fn tank_risk_cast_points_are_fractional_and_exact() {
        let cases = [
            (0, 1, 0.05_f32.to_bits()),
            (9, 1, 0.5_f32.to_bits()),
            (10, 10, 10.0_f32.to_bits()),
        ];
        for (height, tank, expected_risk_bits) in cases {
            let value = amount_exchange_rows(&board_with_height(height), &info(0, tank, 0, 0));
            assert_eq!(
                (-value).to_bits(),
                expected_risk_bits,
                "h={height} t={tank}"
            );
        }
    }

    #[test]
    fn tank_risk_is_monotone_in_public_post_tank_height() {
        let low = -amount_exchange_rows(&board_with_height(0), &info(0, 2, 0, 0));
        let middle = -amount_exchange_rows(&board_with_height(8), &info(0, 2, 0, 0));
        let high = -amount_exchange_rows(&board_with_height(18), &info(0, 2, 0, 0));
        assert!(low < middle && middle < high);
    }

    #[test]
    fn remaining_debt_is_an_intentional_per_edge_holding_cost() {
        let debt_edge = amount_exchange_rows(&Board::default(), &info(0, 0, 4, 0));
        assert_eq!(debt_edge, -4.0);
        assert_eq!(debt_edge + debt_edge, -8.0);

        let cancellation = amount_exchange_rows(&Board::default(), &info(4, 0, 0, 0));
        let resolved_next = amount_exchange_rows(&Board::default(), &info(0, 0, 0, 0));
        assert_eq!(cancellation, 4.0);
        assert_eq!(cancellation + resolved_next, 4.0);
    }

    #[test]
    fn b2b_surge_reward_is_opt_in_and_added_once() {
        let mut weights = crate::bot::BotConfig::default().freestyle_weights;
        weights.s2_b2b_surge = 1.0;
        let state = GameState {
            board: Board::default(),
            bag: EnumSet::all(),
            reserve: Piece::I,
            b2b: 0,
            combo: 0,
            pending_incoming_rows: 0,
            due_this_lock_rows: 0,
        };
        let mut placement = info(0, 0, 0, 0);
        placement.surge_rows = 4;
        let off = evaluate_with_surge(&weights, state, &placement, 0, false, false, false, false, false, false, false, false, 0,
        ).1.value;
        let on = evaluate_with_surge(&weights, state, &placement, 0, false, false, false, false, false, false, true, false, 0,
        ).1.value;
        assert_eq!(on.0 - off.0, 4.0);
    }

    fn charge_value(weights: &Weights, b2b: u32, enabled: bool) -> f32 {
        let state = GameState {
            board: Board::default(),
            bag: EnumSet::all(),
            reserve: Piece::I,
            b2b,
            combo: 0,
            pending_incoming_rows: 0,
            due_this_lock_rows: 0,
        };
        evaluate_with_surge(
            weights, state, &info(0, 0, 0, 0), 0, false, false, false, false, false, false,
            enabled, false, 0,
        )
        .0
        .value
        .0
    }

    #[test]
    fn b2b_charge_value_is_opt_in_by_flag_weight_and_cap() {
        let mut weights = crate::bot::BotConfig::default().freestyle_weights;
        weights.s2_b2b_charge = 1.0;
        weights.s2_b2b_charge_cap_rows = 12;
        let mut baseline = weights.clone();
        baseline.s2_b2b_charge = 0.0;
        baseline.s2_b2b_charge_cap_rows = 0;
        assert_eq!(charge_value(&weights, 8, false), charge_value(&baseline, 8, false));

        let mut zero_weight = weights.clone();
        zero_weight.s2_b2b_charge = 0.0;
        assert_eq!(charge_value(&zero_weight, 8, true), charge_value(&baseline, 8, true));

        let mut zero_cap = weights;
        zero_cap.s2_b2b_charge_cap_rows = 0;
        assert_eq!(charge_value(&zero_cap, 8, true), charge_value(&baseline, 8, true));
    }

    #[test]
    fn b2b_charge_value_is_added_once_and_capped() {
        let mut weights = crate::bot::BotConfig::default().freestyle_weights;
        weights.s2_b2b_charge = 1.0;
        weights.s2_b2b_charge_cap_rows = 4;
        let mut baseline = weights.clone();
        baseline.s2_b2b_charge = 0.0;
        assert_eq!(charge_value(&weights, 8, true) - charge_value(&baseline, 8, true), 4.0);

        weights.s2_b2b_charge_cap_rows = 12;
        assert_eq!(charge_value(&weights, 8, true) - charge_value(&baseline, 8, true), 7.0);
    }

    #[test]
    fn b2b_charge_value_matches_canonical_surge_on_break_edges() {
        let mut weights = crate::bot::BotConfig::default().freestyle_weights;
        weights.s2_b2b_charge = 1.0;
        weights.s2_b2b_charge_cap_rows = 12;
        let mut baseline = weights.clone();
        baseline.s2_b2b_charge = 0.0;
        for b2b in 5..=8 {
            let value = charge_value(&weights, b2b, true) - charge_value(&baseline, b2b, true);
            assert_eq!(
                value,
                crate::data::s2_b2b_surge_rows(1, Spin::None, false, b2b) as f32,
                "b2b={b2b}",
            );
        }
    }

    #[test]
    fn b2b_charge_value_is_zero_at_or_below_charge_threshold() {
        let mut weights = crate::bot::BotConfig::default().freestyle_weights;
        weights.s2_b2b_charge = 1.0;
        weights.s2_b2b_charge_cap_rows = 12;
        let mut baseline = weights.clone();
        baseline.s2_b2b_charge = 0.0;
        for b2b in 0..=4 {
            assert_eq!(
                charge_value(&weights, b2b, true) - charge_value(&baseline, b2b, true),
                0.0,
                "b2b={b2b}",
            );
        }
    }

    #[test]
    fn amount_reward_is_flag_gated_and_zero_weight_is_identity() {
        let mut weights = crate::bot::BotConfig::default().freestyle_weights;
        let state = GameState {
            board: Board::default(),
            bag: EnumSet::only(Piece::I),
            reserve: Piece::T,
            b2b: 0,
            combo: 0,
            pending_incoming_rows: 4,
            due_this_lock_rows: 0,
        };
        let placement = info(4, 0, 0, 0);
        weights.s2_amount_exchange = 0.0;
        let zero = evaluate(&weights, state, &placement, 0, false, true, false, false, false, false,
        )
            .1
            .value;
        let off = evaluate(&weights, state, &placement, 0, false, false, false, false, false, false,
        )
            .1
            .value;
        assert_eq!(zero, off);

        weights.s2_amount_exchange = 1.0;
        let on = evaluate(&weights, state, &placement, 0, false, true, false, false, false, false,
        )
            .1
            .value;
        assert_eq!(on.0 - off.0, 4.0);

        let zero_incoming = info(0, 0, 0, 0);
        let zero_on = evaluate(&weights, state, &zero_incoming, 0, false, true, false, false, false, false,
        )
            .1
            .value;
        let zero_off = evaluate(&weights, state, &zero_incoming, 0, false, false, false, false, false, false,
        )
            .1
            .value;
        assert_eq!(zero_on, zero_off);

        weights.s2_amount_top_out = -1.25;
        let without_top_out = evaluate(&weights, state, &placement, 0, false, true, false, false, false, false,
        )
            .1
            .value;
        let with_top_out = evaluate(&weights, state, &placement, 0, false, true, true, false, false, false,
        )
            .1
            .value;
        assert_eq!(with_top_out - without_top_out, -1.25);
    }

    #[test]
    fn cancel_value_rewards_only_canonical_cancelled_rows() {
        let mut weights = crate::bot::BotConfig::default().freestyle_weights;
        weights.s2_amount_exchange = 0.0;
        weights.s2_cancel_value = 1.0;
        let state = GameState {
            board: Board::default(),
            bag: EnumSet::only(Piece::I),
            reserve: Piece::T,
            b2b: 0,
            combo: 0,
            pending_incoming_rows: 8,
            due_this_lock_rows: 3,
        };
        let cancelled = info(3, 2, 4, 5);
        let on = evaluate(&weights, state, &cancelled, 0, false, true, false, false, false, false,
        )
            .1.value;
        let mut baseline = weights.clone();
        baseline.s2_cancel_value = 0.0;
        let off = evaluate(&baseline, state, &cancelled, 0, false, true, false, false, false, false,
        )
            .1.value;
        assert_eq!(on.0 - off.0, 3.0);

        // A no-cancel edge has no reward effect, even with pending/tanked rows.
        let no_cancel = info(0, 2, 6, 5);
        let on = evaluate(&weights, state, &no_cancel, 0, false, true, false, false, false, false,
        )
            .1.value;
        let off = evaluate(&baseline, state, &no_cancel, 0, false, true, false, false, false, false,
        )
            .1.value;
        assert_eq!(on, off);

        // With zero incoming and zero cancellation, the enabled path is identical.
        let zero_incoming = GameState {
            pending_incoming_rows: 0,
            due_this_lock_rows: 0,
            ..state
        };
        let no_incoming_info = info(0, 0, 0, 0);
        let on = evaluate(
            &weights, zero_incoming, &no_incoming_info, 0, false, true, false, false, false, false,
        ).1.value;
        let off = evaluate(
            &weights, zero_incoming, &no_incoming_info, 0, false, false, false, false, false, false,
        ).1.value;
        assert_eq!(on, off);
    }

    #[test]
    fn s4_formula_matches_f14_solvency_boundaries_and_amount_components() {
        let mut weights = crate::bot::BotConfig::default().freestyle_weights;
        weights.s2_amount_solvency_rescue_value = 1.0;

        for (height, tank, remaining, pending, expected) in [
            (10, 2, 9, 11, 0.0),
            (10, 2, 8, 10, 1.0),
            (10, 2, 7, 9, 1.0)] {
            let edge = info(0, tank, remaining, 0);
            assert_eq!(u16::from(edge.cancelled_rows) + u16::from(edge.tank_rows) + u16::from(edge.remaining_rows), u16::from(pending));
            assert_eq!(
                amount_solvency_rescue_reward(&weights, pending, &board_with_height(height), &edge),
                expected,
                "height={height} tank={tank} remaining={remaining}",
            );
        }

        // Cancellation, tank, and remaining rows preserve the full pending amount.
        let cancelled = info(3, 2, 6, 0);
        assert_eq!(amount_solvency_rescue_reward(&weights, 11, &board_with_height(10), &cancelled), 1.0);
        // A no-tank edge is solvent when the outgoing attack clears the incoming amount.
        assert_eq!(amount_solvency_rescue_reward(&weights, 5, &board_with_height(19), &info(5, 0, 0, 0)), 1.0);
        // Tanking over the visible height and an already over-height board are never solvent.
        assert_eq!(amount_solvency_rescue_reward(&weights, 1, &board_with_height(20), &info(0, 1, 0, 0)), 0.0);
        assert_eq!(amount_solvency_rescue_reward(&weights, 1, &board_with_height(21), &info(1, 0, 0, 0)), 0.0);
    }

    #[test]
    fn s4_reward_is_root_only_amount_gated_and_zero_is_identity() {
        let mut weights = crate::bot::BotConfig::default().freestyle_weights;
        weights.s2_amount_solvency_rescue_value = 1.0;
        let state = GameState {
            board: Board::default(),
            bag: EnumSet::only(Piece::I),
            reserve: Piece::I,
            b2b: 0,
            combo: 0,
            pending_incoming_rows: 1,
            due_this_lock_rows: 1,
        };
        let edge = info(0, 1, 0, 0);
        let score = |weights: &Weights, incoming, root| {
            evaluate_with_surge(
            weights, state, &edge, 0, false, incoming, false, false, false, false, false, root, 1,
        ).1.value.0
        };

        assert_eq!(score(&weights, true, true), 1.0);
        assert_eq!(score(&weights, true, false), 0.0, "deep search edges must receive no S4 reward");
        assert_eq!(score(&weights, false, true), 0.0, "amount-only path is required");

        let mut zero = weights.clone();
        zero.s2_amount_solvency_rescue_value = 0.0;
        assert_eq!(score(&zero, true, true), score(&weights, false, true));
        assert_eq!(amount_solvency_rescue_reward(&weights, 0, &Board::default(), &info(0, 0, 0, 0)), 0.0);
    }

    #[test]
    fn cancel_value_defaults_to_zero_and_is_omitted_from_legacy_config_bytes() {
        let default_config = crate::bot::BotConfig::default();
        assert_eq!(default_config.freestyle_weights.s2_amount_solvency_rescue_value, 0.0);
        assert_eq!(default_config.freestyle_weights.s2_cancel_value, 0.0);
        assert_eq!(default_config.freestyle_weights.s2_b2b_charge, 0.0);
        assert_eq!(default_config.freestyle_weights.s2_b2b_charge_cap_rows, 0);
        let serialized = serde_json::to_value(&default_config).unwrap();
        assert!(serialized["freestyle_weights"].get("s2_cancel_value").is_none());
        assert!(serialized["freestyle_weights"].get("s2_amount_solvency_rescue_value").is_none());
        assert!(serialized["freestyle_weights"].get("s2_b2b_charge").is_none());
        assert!(serialized["freestyle_weights"].get("s2_b2b_charge_cap_rows").is_none());

        let mut configured = serialized;
        configured["freestyle_weights"]["s2_cancel_value"] = serde_json::json!(1.0);
        configured["freestyle_weights"]["s2_amount_solvency_rescue_value"] = serde_json::json!(1.0);
        configured["freestyle_weights"]["s2_b2b_charge"] = serde_json::json!(1.0);
        configured["freestyle_weights"]["s2_b2b_charge_cap_rows"] = serde_json::json!(12);
        let parsed: crate::bot::BotConfig = serde_json::from_value(configured).unwrap();
        assert_eq!(parsed.freestyle_weights.s2_cancel_value, 1.0);
        assert_eq!(parsed.freestyle_weights.s2_amount_solvency_rescue_value, 1.0);
        assert_eq!(parsed.freestyle_weights.s2_b2b_charge, 1.0);
        assert_eq!(parsed.freestyle_weights.s2_b2b_charge_cap_rows, 12);
    }
    fn top_out_search(enable_top_out_cost: bool) -> (Freestyle, BotOptions, Statistics) {
        let mut config = crate::bot::BotConfig::default();
        config.enable_s2_amount_only_incoming = true;
        config.enable_s2_amount_top_out_cost = enable_top_out_cost;
        config.freestyle_weights.s2_amount_top_out = -1.0;
        config.search_seed = 7;
        config.suggestion_count = 16;
        let options = BotOptions { speculate: false, config: Arc::new(config), root_hold_empty: false,
        };
        let root = GameState {
            board: board_with_height(20),
            bag: EnumSet::only(Piece::I),
            reserve: Piece::I,
            b2b: 0,
            combo: 0,
            pending_incoming_rows: 2,
            due_this_lock_rows: 1,
        };
        let search = Freestyle::new(&options, root, &[Piece::I, Piece::O]);
        let stats = search.do_work(&options, None, 1).unwrap();
        (search, options, stats)
    }

    fn state_only_top_out_search() -> (Freestyle, BotOptions, Statistics) {
        let mut config = crate::bot::BotConfig::default();
        config.enable_s2_amount_only_incoming = true;
        config.enable_s2_amount_top_out_edge_retention = true;
        config.enable_s2_amount_top_out_reward = false;
        config.freestyle_weights.s2_amount_top_out = -1.0;
        config.search_seed = 7;
        config.suggestion_count = 16;
        let options = BotOptions { speculate: false, config: Arc::new(config), root_hold_empty: false,
        };
        let root = GameState {
            board: board_with_height(20),
            bag: EnumSet::only(Piece::I),
            reserve: Piece::I,
            b2b: 0,
            combo: 0,
            pending_incoming_rows: 2,
            due_this_lock_rows: 1,
        };
        let search = Freestyle::new(&options, root, &[Piece::I, Piece::O]);
        let stats = search.do_work(&options, None, 1).unwrap();
        (search, options, stats)
    }

    #[test]
    fn amount_top_out_frontier_is_priced_at_the_production_call_site() {
        let (off_search, off_options, off_stats) = top_out_search(false);
        assert!(off_stats.amount_top_out_omitted > 0);
        assert_eq!(off_stats.amount_top_out_priced, 0);
        assert!(off_search.dag.suggest(off_options.config.suggestion_count).is_empty());

        let (on_search, on_options, on_stats) = top_out_search(true);
        assert_eq!(on_stats.amount_top_out_omitted, 0);
        assert!(on_stats.amount_top_out_priced > 0);
        assert!(!on_search.dag.suggest(on_options.config.suggestion_count).is_empty());
        let mut accumulated = Statistics::default();
        accumulated.accumulate(on_stats);
        assert_eq!(accumulated.amount_top_out_priced, on_stats.amount_top_out_priced);
    }

    #[test]
    fn state_only_top_out_retains_edge_without_reward() {
        let (search, options, stats) = state_only_top_out_search();
        assert_eq!(stats.amount_top_out_omitted, 0);
        assert!(stats.amount_top_out_retained > 0);
        assert_eq!(stats.amount_top_out_priced, 0);
        assert!(!search.dag.suggest(options.config.suggestion_count).is_empty());

        let state = GameState {
            board: Board::default(),
            bag: EnumSet::only(Piece::I),
            reserve: Piece::T,
            b2b: 0,
            combo: 0,
            pending_incoming_rows: 4,
            due_this_lock_rows: 1,
        };
        let top_out = info(0, 1, 0, 0);
        let mut weights = options.config.freestyle_weights.clone();
        let reward_without = evaluate(
            &weights, state, &top_out, 0, false, true, false, false, false, false,
        ).1.value;
        weights.s2_amount_top_out = 0.0;
        let reward_zero_weight = evaluate(
            &weights, state, &top_out, 0, false, true, true, false, false, false,
        ).1.value;
        assert_eq!(reward_without, reward_zero_weight);
    }

    #[test]
    fn amount_top_out_frontier_remains_finite_at_a_deep_node() {
        let (search, options, first) = top_out_search(true);
        assert!(first.amount_top_out_priced > 0);
        let second = search.do_work(&options, None, 1).unwrap();
        assert!(second.amount_top_out_priced > 0);
        assert!(search
            .dag
            .suggest(options.config.suggestion_count)
            .iter()
            .any(|(_, value)| *value > -1000.0));
    }

    #[test]
    fn amount_top_out_predicate_keeps_the_p0_prime_boundary() {
        assert!(!amount_tops_out(
            true,
            &board_with_height(19),
            &info(0, 1, 0, 0)
        ));
        assert!(amount_tops_out(
            true,
            &board_with_height(20),
            &info(0, 1, 0, 0)
        ));
        assert!(!amount_tops_out(
            false,
            &board_with_height(20),
            &info(0, 1, 0, 0)
        ));
        assert!(!amount_tops_out(
            true,
            &board_with_height(21),
            &info(0, 0, 0, 0)
        ));
    }

    #[test]
    fn tank_shaping_thresholds_and_flags_preserve_node_eval() {
        let config = crate::bot::BotConfig::default();
        assert!(!config.enable_s2_tank_risk_shaping);
        assert!(serde_json::to_value(&config).unwrap().get("enable_s2_tank_risk_shaping").is_none());
        let mut weights = config.freestyle_weights;
        weights.height = -2.0;
        weights.height_upper_half = -3.0;
        weights.height_upper_quarter = -5.0;
        for (h, t, expected) in [(9, 2, -7.0), (14, 2, -15.0), (16, 2, -20.0), (15, 0, 0.0)] {
            assert_eq!(tank_height_cost(&weights, &board_with_height(h), t), expected);
        }
        let mut board = Board::default();
        // A T-slot preview reduces this real height; the edge cost must use h=14.
        for x in 0..10 {
            if x != 4 { board.cols[x] |= 1 << 11; }
            if !(3..=5).contains(&x) { board.cols[x] |= 1 << 12; }
        }
        board.cols[5] |= 1 << 13;
        let state = GameState { board, bag: EnumSet::only(Piece::T), reserve: Piece::T,
            b2b: 0, combo: 0, pending_incoming_rows: 0, due_this_lock_rows: 0,
        };
        let score = |incoming, shaping, t| {
            evaluate(&weights, state, &info(0, t, 0, 0),
            0, false, incoming, false, false, false, shaping,
            )
        };
        let off = score(true, false, 2);
        let on = score(true, true, 2);
        assert_eq!(on.0, off.0);
        assert_eq!(on.1.value.0 - off.1.value.0, -15.0);
        assert_eq!(score(false, true, 2).1.value, score(false, false, 2).1.value);
        assert_eq!(score(true, true, 0).1.value, score(true, false, 0).1.value);
        assert_eq!(state.board, board);
    }

    #[test]
    fn leaf_conversion_reward_is_opt_in_and_zero_scale_reproduces_native_reward() {
        let facts = LegacyConversionFacts {
            piece: "I",
            combo_before: 4,
            combo_after: 5,
            b2b_before: 2,
            b2b_after: 3,
            lines: 4,
            spin: "none",
            cancelled: 0.0,
            ren_combat_gain: 2.0,
            setup_witnessed: false,
            surge_sent: 0,
            release_value: 0.0,
        };
        let conversion = classify_conversion_for_policy(
            PostSpinPolicy::LegacyF14,
            facts.piece,
            facts.combo_before,
            facts.combo_after,
            facts.b2b_before,
            facts.b2b_after,
            facts.lines,
            facts.spin,
            facts.cancelled,
            facts.ren_combat_gain,
            facts.setup_witnessed,
            facts.surge_sent,
            facts.release_value,
        )
        .unwrap();
        assert!(conversion.units > 0.0);

        let native = Reward {
            value: OrderedFloat(-3.25),
        };
        let mut disabled = native;
        add_leaf_conversion_reward(&mut disabled, None, || Ok(facts)).unwrap();
        assert_eq!(disabled.value.0.to_bits(), native.value.0.to_bits());

        let mut enabled = native;
        add_leaf_conversion_reward(&mut enabled, Some(0.5), || Ok(facts)).unwrap();
        assert_eq!(enabled.value.0, native.value.0 + 7.0);

        let mut zero_scale = native;
        let mut projected = false;
        add_leaf_conversion_reward(&mut zero_scale, Some(0.0), || {
            projected = true;
            Ok(facts)
        })
        .unwrap();
        assert!(!projected, "zero scale skips all conversion projections");
        assert_eq!(zero_scale.value.0.to_bits(), native.value.0.to_bits());
    }

    #[test]
    fn gated_leaf_conversion_applies_at_cap_and_never_projects_above_it() {
        let facts = LegacyConversionFacts {
            piece: "I",
            combo_before: 4,
            combo_after: 5,
            b2b_before: 2,
            b2b_after: 3,
            lines: 4,
            spin: "none",
            cancelled: 0.0,
            ren_combat_gain: 2.0,
            setup_witnessed: false,
            surge_sent: 0,
            release_value: 0.0,
        };
        let native = Reward {
            value: OrderedFloat(-3.25),
        };
        let mut at_boundary = native;
        add_leaf_conversion_reward_when_safe(&mut at_boundary, Some(0.5), 6, 6, || Ok(facts))
            .unwrap();
        assert_eq!(at_boundary.value.0, native.value.0 + 7.0);

        let mut above_cap = native;
        let mut projected = false;
        add_leaf_conversion_reward_when_safe(&mut above_cap, Some(0.5), 6, 7, || {
            projected = true;
            Ok(facts)
        })
        .unwrap();
        assert!(!projected, "unsafe board height skips conversion projections");
        assert_eq!(above_cap.value.0.to_bits(), native.value.0.to_bits());
    }

    #[test]
    fn pressure_gated_leaf_conversion_adds_root_public_pending_rows() {
        let facts = LegacyConversionFacts {
            piece: "I",
            combo_before: 4,
            combo_after: 5,
            b2b_before: 2,
            b2b_after: 3,
            lines: 4,
            spin: "none",
            cancelled: 0.0,
            ren_combat_gain: 2.0,
            setup_witnessed: false,
            surge_sent: 0,
            release_value: 0.0,
        };
        let native = Reward {
            value: OrderedFloat(-3.25),
        };

        let occupied_height = 6;
        assert_eq!(leaf_conversion_gate_height(occupied_height, None), occupied_height);
        assert_eq!(leaf_conversion_gate_height(occupied_height, Some(0)), occupied_height);
        assert_eq!(leaf_conversion_gate_height(u32::MAX, Some(3)), u32::MAX);
        let overloaded_height = leaf_conversion_gate_height(occupied_height, Some(3));
        assert!(occupied_height <= 8, "the occupied board alone is within the cap");
        assert_eq!(overloaded_height, 9);
        let mut suppressed = native;
        let mut projected = false;
        add_leaf_conversion_reward_when_safe(&mut suppressed, Some(0.25), 8, overloaded_height, || {
            projected = true;
            Ok(facts)
        })
        .unwrap();
        assert!(!projected, "pressure above the cap skips conversion projections");
        assert_eq!(suppressed.value.0.to_bits(), native.value.0.to_bits());

        let capped_height = leaf_conversion_gate_height(5, Some(3));
        assert_eq!(capped_height, 8);
        let mut applied = native;
        add_leaf_conversion_reward_when_safe(&mut applied, Some(0.25), 8, capped_height, || Ok(facts))
            .unwrap();
        assert_eq!(applied.value.0, native.value.0 + 3.5);
    }

    fn projected_conversion_info(
        lines: u32,
        spin: Spin,
        combo_after: u32,
        b2b_before: u32,
        b2b_after: u32,
        pending_rows: u32,
    ) -> PlacementInfo {
        let spin_name = match spin {
            Spin::None => "none",
            Spin::Mini => "mini",
            Spin::Full => "normal",
        };
        let lock = F14LockPublic {
            lines,
            spin: spin_name.to_owned(),
            perfect_clear: false,
            combo_after,
            b2b_after,
            b2b_before,
        };
        let amount = advance_f14_amount_only(
            F14Incoming {
                pending_rows,
                due_this_lock_rows: 0,
            },
            &lock,
        )
        .unwrap();
        PlacementInfo {
            placement: Placement {
                location: PieceLocation {
                    piece: Piece::T,
                    rotation: Rotation::North,
                    x: 4,
                    y: 0,
                },
                spin,
            },
            lines_cleared: lines,
            combo: combo_after,
            back_to_back: b2b_after > 0,
            perfect_clear: false,
            cancelled_rows: amount.cancelled_rows,
            tank_rows: amount.tank_rows,
            remaining_rows: amount.remaining_rows,
            outgoing_after_cancel: amount.outgoing_after_cancel,
            surge_rows: 0,
            search_attack_overflow: false,
        }
    }


    #[test]
    fn leaf_conversion_noop_skips_only_what_the_full_path_leaves_unchanged() {
        let base = |combo_before: u8, combo_after: u32, b2b_before: u32, lines: u32, spin: Spin| {
            let info = projected_conversion_info(lines, spin, combo_after, b2b_before, b2b_before.max(1), 0);
            legacy_conversion_facts(combo_before, combo_after, b2b_before, b2b_before.max(1), 0, 0, &info, true)
        };
        let mut skipped = 0;
        for scale in [0.25, -0.25, 0.0, f64::NAN] {
            for value in [0.0f32, -0.0, 1.5, -2.25, f32::INFINITY, f32::NAN] {
                for (combo_before, combo_after) in [(0u8, 0u32), (0, 1), (2, 0), (3, 4), (5, 5)] {
                    for b2b_before in [0, 3, 5, 6, 9] {
                        for (lines, spin) in [(0, Spin::None), (1, Spin::None), (2, Spin::Full), (1, Spin::Mini), (4, Spin::None)] {
                            let reward = Reward { value: OrderedFloat(value) };
                            if !leaf_conversion_is_noop(&reward, scale, u32::from(combo_before), combo_after, b2b_before) {
                                continue;
                            }
                            skipped += 1;
                            let mut full = reward;
                            let result = add_leaf_conversion_reward(&mut full, Some(scale),
                                || base(combo_before, combo_after, b2b_before, lines, spin));
                            assert!(result.is_ok());
                            assert_eq!(full.value.0.to_bits(), value.to_bits(), "{scale} {value} {combo_before} {combo_after} {b2b_before} {lines}");
                        }
                    }
                }
            }
        }
        assert!(skipped > 0);
        // A continuing REN, a high B2B, a sign-changing zero, a non-finite scale or reward keep the full path.
        let reward = |v: f32| Reward { value: OrderedFloat(v) };
        assert!(!leaf_conversion_is_noop(&reward(1.0), 0.25, 3, 4, 0));
        assert!(!leaf_conversion_is_noop(&reward(1.0), 0.25, 0, 0, F12_MIN_B2B_BEFORE));
        assert!(!leaf_conversion_is_noop(&reward(-0.0), 0.25, 0, 0, 0));
        assert!(!leaf_conversion_is_noop(&reward(1.0), f64::NAN, 0, 0, 0));
        assert!(!leaf_conversion_is_noop(&reward(f32::NAN), 0.25, 0, 0, 0));
    }
    #[test]
    fn zero_incoming_ren_gain_is_zero_by_default_and_positive_as_pre_cancel_attack() {
        // TSD continuing a REN (combo 3 -> 4), B2B 1 -> 2, no incoming rows.
        let info = projected_conversion_info(2, Spin::Full, 4, 1, 2, 0);
        let realised = legacy_conversion_facts(3, 4, 1, 2, 0, 0, &info, false).unwrap();
        assert_eq!(realised.ren_combat_gain, 0.0, "realised amount is zero without incoming");
        let attack = legacy_conversion_facts(3, 4, 1, 2, 0, 0, &info, true).unwrap();
        assert!(attack.ren_combat_gain > 0.0, "{}", attack.ren_combat_gain);

        let mut off = Reward { value: OrderedFloat(0.0) };
        add_leaf_conversion_reward(&mut off, Some(0.25), || Ok(realised)).unwrap();
        assert_eq!(off.value.0, 0.0);
        let mut on = Reward { value: OrderedFloat(0.0) };
        add_leaf_conversion_reward(&mut on, Some(0.25), || Ok(attack)).unwrap();
        assert!(on.value.0 > 0.0, "the bridge branch now earns its REN uplift");
    }

    #[test]
    fn pre_cancel_ren_gain_is_zero_without_ren_and_low_value_penalty_is_unchanged() {
        // First clear of a chain: no REN uplift either way.
        let first = projected_conversion_info(2, Spin::Full, 1, 1, 2, 0);
        assert_eq!(legacy_conversion_facts(0, 1, 1, 2, 0, 0, &first, true).unwrap().ren_combat_gain, 0.0);
        // Low-value REN single keeps its penalty under both definitions.
        let single = projected_conversion_info(1, Spin::None, 4, 0, 0, 0);
        let mut rewards = [0.0f32; 2];
        for (slot, flag) in [false, true].into_iter().enumerate() {
            let facts = legacy_conversion_facts(3, 4, 0, 0, 0, 0, &single, flag).unwrap();
            let mut reward = Reward { value: OrderedFloat(0.0) };
            add_leaf_conversion_reward(&mut reward, Some(0.25), || Ok(facts)).unwrap();
            rewards[slot] = reward.value.0;
        }
        assert!(rewards[0] < 0.0);
        assert_eq!(rewards[0], rewards[1]);
    }

    #[test]
    fn unknown_setup_witness_suppresses_possible_mini_to_tsd_branch() {
        let info = projected_conversion_info(1, Spin::Full, 10, 1, 2, 1);
        let facts = legacy_conversion_facts(9, 10, 1, 2, 1, 0, &info, false).unwrap();
        assert_eq!(facts.spin, "normal");
        assert_eq!(facts.combo_before, 9);
        assert_eq!(facts.combo_after, 10);
        assert_eq!(facts.b2b_before, 1);
        assert_eq!(facts.b2b_after, 2);
        assert_eq!(info.cancelled_rows, 1, "the example includes one pending row");

        let mut reward = Reward {
            value: OrderedFloat(-2.0),
        };
        add_leaf_conversion_reward(&mut reward, Some(0.25), || Ok(facts)).unwrap();
        assert_eq!(reward.value.0, -2.0);
    }

    #[test]
    fn unknown_search_surge_suppresses_possible_high_surge_branch() {
        let facts = LegacyConversionFacts {
            piece: "I",
            combo_before: 9,
            combo_after: 10,
            b2b_before: F12_MIN_B2B_BEFORE,
            b2b_after: F12_MIN_B2B_BEFORE + 1,
            lines: 4,
            spin: "none",
            cancelled: 0.0,
            ren_combat_gain: 4.0,
            setup_witnessed: false,
            surge_sent: 0,
            release_value: F12_MIN_RELEASE_VALUE,
        };
        let mut reward = Reward {
            value: OrderedFloat(3.0),
        };
        add_leaf_conversion_reward(&mut reward, Some(0.25), || Ok(facts)).unwrap();
        assert_eq!(reward.value.0, 3.0);
    }

    #[test]
    fn b2b_255_counterfactual_projection_is_defined_past_255() {
        // A Quad at B2B 255 continues the chain to 256 and its counterfactual
        // too; neither is out of range any more (canonical B2B has no cap).
        let info = projected_conversion_info(4, Spin::None, 10, 255, 256, 1);
        let facts = legacy_conversion_facts(9, 10, 255, 256, 1, 0, &info, false).unwrap();
        assert_eq!((facts.b2b_before, facts.b2b_after), (255, 256));
    }

    #[test]
    fn combo_256_counterfactual_projection_error_skips_term_and_keeps_search_path_open() {
        let info = projected_conversion_info(4, Spin::None, 255, 0, 1, 1);
        let projection = || legacy_conversion_facts(255, 256, 0, 1, 1, 0, &info, false);
        assert_eq!(projection().unwrap_err(), CompatError::ChainOutOfU8);

        let mut reward = Reward {
            value: OrderedFloat(-5.5),
        };
        add_leaf_conversion_reward(&mut reward, Some(0.25), projection).unwrap();
        assert_eq!(reward.value.0, -5.5);
    }
}

#[cfg(test)]
mod order_key_tests {
    use super::*;

    #[test]
    fn eval_order_key_orders_exactly_like_ordered_float() {
        let mut values = vec![
            0.0f32, -0.0, 1.0, -1.0, f32::MIN_POSITIVE, -f32::MIN_POSITIVE, f32::MAX, f32::MIN,
            f32::INFINITY, f32::NEG_INFINITY, f32::NAN, -f32::NAN, 1e-45, -1e-45, -1000.0,
        ];
        let mut state = 0x2545_f491_4f6c_dd1du64;
        for _ in 0..2_000 {
            state ^= state << 13; state ^= state >> 7; state ^= state << 17;
            values.push(f32::from_bits(state as u32));
            values.push((state >> 40) as f32 / 1024.0 - 8000.0);
        }
        let evals: Vec<Eval> = values.iter().map(|&v| Eval { value: v.into() }).collect();
        for a in &evals {
            for b in &evals {
                assert_eq!(a.order_key().unwrap().cmp(&b.order_key().unwrap()), a.cmp(b), "{:?} {:?}", a, b);
            }
        }
    }
}

#[cfg(test)]
mod real_spawn_tests {
    use super::*;
    use crate::bot::{Bot, BotConfig, ModeEnum};
    use serde_json::json;
    use std::sync::Arc;

    /// 16 full rows but column 9 (no fast mode), plus single cells on the spawn rows 21 and 22.
    fn board(cells: &[(usize, i8)]) -> Board {
        let mut board = Board::default();
        for col in &mut board.cols[..9] { *col = 0xffff; }
        for &(x, y) in cells { board.cols[x] |= 1 << y; }
        board
    }

    fn bot(board: &Board, hold: Option<Piece>, queue: &[Piece], edit: impl FnOnce(&mut BotConfig)) -> Bot {
        let mut config = BotConfig::default();
        config.enable_direct_180 = true;
        config.enable_spawn_buffer_entry = true;
        config.enable_real_spawn_entry = true;
        edit(&mut config);
        let rows: Vec<Vec<Option<char>>> =
            (0..40).map(|y| (0..10).map(|x| board.occupied((x, y)).then_some('G')).collect()).collect();
        let start = json!({ "board": rows, "queue": queue, "hold": hold, "combo": 0, "back_to_back": false,
            "randomizer": { "type": "seven_bag", "bag_state": [] } });
        crate::create_bot(serde_json::from_value(start).unwrap(), Arc::new(config)).unwrap()
    }

    /// The pieces of the expanded root's moves; `None` before the first expansion.
    fn root_pieces(bot: &Bot) -> Option<EnumSet<Piece>> {
        let ModeEnum::Freestyle(mode) = &bot.mode;
        mode.reuse_root_actions().map(|actions| actions.iter().map(|mv| mv.location.piece).collect())
    }

    fn expanded(bot: Bot) -> EnumSet<Piece> {
        bot.do_work().unwrap();
        root_pieces(&bot).unwrap()
    }

    /// (6, 21) blocks the I alone, (4, 22) every piece but the I, L and J.
    const I_BLOCKED: &[(usize, i8)] = &[(6, 21)];
    const ONLY_ILJ_OPEN: &[(usize, i8)] = &[(4, 22)];

    #[test]
    fn hold_moves_need_the_controlled_and_the_swapped_in_piece_to_spawn() {
        let none = EnumSet::empty();
        for (cells, controlled, swapped, expected) in [
            (&[][..], Piece::T, Piece::I, Piece::T | Piece::I),
            (I_BLOCKED, Piece::T, Piece::I, EnumSet::only(Piece::T)),
            (I_BLOCKED, Piece::I, Piece::T, none),
            (I_BLOCKED, Piece::T, Piece::O, Piece::T | Piece::O),
            (I_BLOCKED, Piece::I, Piece::I, none),
            (ONLY_ILJ_OPEN, Piece::I, Piece::T, EnumSet::only(Piece::I)),
            (ONLY_ILJ_OPEN, Piece::T, Piece::I, none),
            (ONLY_ILJ_OPEN, Piece::T, Piece::O, none),
            (ONLY_ILJ_OPEN, Piece::L, Piece::L, EnumSet::only(Piece::L)),
        ] {
            let board = board(cells);
            let full = bot(&board, Some(swapped), &[controlled, Piece::S, Piece::Z], |_| {});
            assert_eq!(expanded(full), expected, "HOLD full: {controlled:?} {swapped:?} {cells:?}");
            // HOLD empty: the first queue piece is the search's reserve and the second one is what HOLD swaps in.
            let empty = bot(&board, None, &[controlled, swapped, Piece::S, Piece::Z], |_| {});
            assert_eq!(expanded(empty), expected, "HOLD empty: {controlled:?} {swapped:?} {cells:?}");
        }
    }

    #[test]
    fn hold_rule_counts_every_node_below_the_root_as_hold_full() {
        let config = BotConfig { enable_real_spawn_entry: true, ..BotConfig::default() };
        let options = BotOptions { speculate: false, config: Arc::new(config), root_hold_empty: true };
        let state = GameState { board: board(I_BLOCKED), bag: EnumSet::all(), reserve: Piece::I,
            b2b: 0, combo: 0, pending_incoming_rows: 0, due_this_lock_rows: 0 };
        let mut moves: EnumMap<Piece, Vec<(Placement, u32)>> = EnumMap::default();
        for piece in [Piece::T, Piece::I] {
            moves[piece] = find_moves_complete_with_entry(&state.board, piece, true, RootEntry::RealSpawn).moves;
        }
        let input = |root_edge| ExpansionInput { state, next: Some(Piece::T), root_edge };
        let count = |options: &BotOptions, root_edge| {
            let input = input(root_edge);
            let (own, reserved) = child_moves(options, &input, Piece::T, &moves);
            own.len() + reserved.len()
        };
        assert_eq!(count(&options, true), 0, "the root controls the blocked reserve");
        assert_eq!(count(&options, false), moves[Piece::T].len(), "a deeper node controls the next piece");
        let off = BotOptions { config: Arc::new(BotConfig::default()), ..options };
        assert_eq!(count(&off, true), moves[Piece::T].len(), "without the key nothing is dropped");
    }

    #[test]
    fn advancing_keeps_the_hold_empty_until_a_swap() {
        let board = board(&[]);
        let empty = || bot(&board, None, &[Piece::T, Piece::I, Piece::O, Piece::S], |_| {});
        let first = |bot: &Bot, piece| find_moves_complete_with_entry(&bot.current.board, piece, true, RootEntry::RealSpawn).moves[0].0;
        let mut placed = empty();
        placed.do_work().unwrap();
        placed.advance(first(&placed, Piece::T));
        assert!(placed.options.root_hold_empty);
        let mut swapped = empty();
        swapped.do_work().unwrap();
        swapped.advance(first(&swapped, Piece::I));
        assert!(!swapped.options.root_hold_empty);
        assert!(!bot(&board, Some(Piece::T), &[Piece::I, Piece::O], |_| {}).options.root_hold_empty);
    }

    #[test]
    fn real_spawn_root_uses_no_twenty_row_fallback() {
        // The raised legacy entry still finds the L, the game's spawn is blocked for both.
        let mut board = Board { cols: [524287, 1048448, 1048191, 1048575, 1048575, 1048575, 262143, 196607, 511, 65535] };
        board.cols[3] |= 1 << 21;
        board.cols[4] |= 1 << 22;
        let queue = [Piece::L, Piece::S, Piece::T];
        let legacy = bot(&board, Some(Piece::Z), &queue, |config| config.enable_real_spawn_entry = false);
        assert!(!expanded(legacy).is_empty());
        let real = bot(&board, Some(Piece::Z), &queue, |_| {});
        assert!(expanded(real).is_empty());
    }

    #[test]
    fn real_spawn_searches_boards_near_the_top_of_the_forty_rows() {
        // Debug builds check every cell index.
        for (rows, cells) in [(20u32, &[][..]), (20, I_BLOCKED), (21, &[(8, 37), (0, 38)][..])] {
            let mut board = board(cells);
            for (x, col) in board.cols.iter_mut().enumerate().filter(|&(x, _)| x != 9) {
                *col |= ((1u64 << rows) - 1) & !(1 << (x + 3));
            }
            let search = |hold, queue: &[Piece]| {
                let bot = bot(&board, hold, queue, |_| {});
                for _ in 0..200 { bot.do_work().unwrap(); }
                let moves = bot.suggest();
                assert!(!moves.is_empty() && moves.iter().all(|(mv, value)| !mv.location.obstructed(&board) && value.is_finite()));
                serde_json::to_value(moves).unwrap()
            };
            let queue = [Piece::T, Piece::O, Piece::S, Piece::Z, Piece::J, Piece::L];
            assert_eq!(search(Some(Piece::I), &queue), search(Some(Piece::I), &queue), "deterministic");
            search(None, &queue);
        }
    }
}
