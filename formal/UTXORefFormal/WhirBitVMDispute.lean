import UTXORefFormal.BitVM
import UTXORefFormal.WhirClearingV3

/-!
# WHIR V3 to BitVM3 Bitcoin L1 Dispute & KoalaBear Fold Verification Bridge

Formal Lean 4 model of `bitvm3/utxo_referee/utxoref_v2_whir_bitvm_dispute.js` bridging
`UTXORefFormal.BitVM` (Taproot assertion/disprove templates, wire hashlocks, gate/input/output
disprove leaves, equivocation punishment) and `UTXORefFormal.WhirClearingV3` (12 cross-proof
bridges across the 5 V3 circuits + 6th Espresso proof):

1. **KoalaBear Prime Field (`p = 2^31 - 2^24 + 1 = 2130706433 = 0x7f000001`)**:
   * Exact arithmetic specification (`koalabear_prime_spec`): positivity, 31-bit upper bound,
     canonical modular reduction bounds, and zero-ambiguity Euclidean equality.
   * Exact equivalence between Circuit B's 30-gate canonicality check
     `NAND(AND(x[24..30]), OR(x[0..23]))` and `x < KOALABEAR_P` (`koalaBearBitLtP_iff_lt`).
   * Exact 63-bit overflow freedom (`koalaBearFold_no_63bit_overflow`) and arithmetic equivalence
     (`koalaBearFoldValid_iff`) of `a + alpha * b + q * 2^24 = q * 2^31 + q + y` with
     `y = (a + alpha * b) % p ∧ q = (a + alpha * b) / p`.
2. **WHIR-to-BitVM3 Taproot Dispute Game (No-DLC Custody Boundary)**:
   * `evidence_spendable_by_challenger`: any `BitVM.Evidence` returned by `BitVM.selectFraud`
     provides concrete preimages satisfying `BitVM.Spendable H (BitVM.Revealed tr)`.
   * `honest_whir_bitvm_claim_unslashable`: any honest WHIR V3 claim passing
     `verifyCrossProofLinkageV3` + consistent KoalaBear fold trace has zero fraud evidence and
     zero spendable disprove leaves (`BitVM.honest_disprove_leaves_unspendable`).
   * `fraudulent_whir_linkage_slashable`: any WHIR claim violating any of the 12 cross-proof
     bridges (or terminal binding) produces concrete `BitVM.Evidence` whose Taproot disprove leaf
     is in `T.leaves` and spendable by any 1-of-N challenger.
   * `fraudulent_koalabear_gate_slashable` & `fraudulent_koalabear_fold_slashable`: any
     inconsistent KoalaBear fold gate evaluation (or invalid KoalaBear fold tuple) makes a
     committed Taproot disprove leaf in `T.leaves` spendable on L1.
   * `equivocating_whir_operator_slashable`: any operator publishing conflicting bit preimages
     for any WHIR wire makes a committed disprove leaf spendable (via
     `BitVM.equivocation_always_punishable`), and explicit dual-preimage equivocation leaves are
     unspendable for honest traces yet immediately spendable on dual reveal.

Zero custom axioms; depends solely on Lean core (`propext`, `Classical.choice`, `Quot.sound`).
-/

set_option autoImplicit false

namespace UTXORefFormal.WhirBitVMDispute

open UTXORefFormal.BitVM
open UTXORefFormal.WhirClearingV3

/-! ## Part 1: KoalaBear Prime Field (`p = 2^31 - 2^24 + 1 = 2130706433`) -/

/-- The KoalaBear prime field modulus used by Plonky3 / Spartan-WHIR (`shz-whir-verifier`):
`p = 2^31 - 2^24 + 1 = 2130706433 = 0x7f000001`. -/
def KOALABEAR_P : Nat := 2 ^ 31 - 2 ^ 24 + 1

/-- Core arithmetic specification of KoalaBear `p = 2^31 - 2^24 + 1 = 2130706433`:
exact numeric value, positivity, 31-bit representation bound, canonical modular reduction bounds,
and zero-ambiguity Euclidean equality for canonical representatives `< p`. -/
theorem koalabear_prime_spec :
    KOALABEAR_P = 2130706433 ∧
    0 < KOALABEAR_P ∧
    KOALABEAR_P < 2 ^ 31 ∧
    (∀ x : Nat, x % KOALABEAR_P < KOALABEAR_P) ∧
    (∀ q q' y y' : Nat, y < KOALABEAR_P → y' < KOALABEAR_P →
      q * KOALABEAR_P + y = q' * KOALABEAR_P + y' → q = q' ∧ y = y') := by
  refine ⟨by decide, by decide, by decide, fun x => Nat.mod_lt x (by decide), ?_⟩
  intro q q' y y' hy hy' heq
  have hp : KOALABEAR_P = 2130706433 := by decide
  rw [hp] at hy hy' heq
  constructor <;> omega

/-- Exact 31-bit KoalaBear canonicality test as implemented in Circuit B
(`koalaBearLessThanP` in `utxoref_v2_whir_bitvm_dispute.js`):
for `x < 2^31`, `topAllOne = (x / 2^24 == 0x7f)` and `lowAnyOne = (x % 2^24 != 0)`,
returning `!(topAllOne && lowAnyOne)`. -/
def koalaBearBitLtP (x : Nat) : Bool :=
  let topAllOne := (x / 2 ^ 24) == 0x7f
  let lowAnyOne := (x % 2 ^ 24) != 0
  !(topAllOne && lowAnyOne)

/-- Circuit B's 30-gate canonicality check `NAND(AND(x[24..30]), OR(x[0..23]))` is
100% equivalent to `x < KOALABEAR_P` for every 31-bit unsigned integer `x < 2^31`. -/
theorem koalaBearBitLtP_iff_lt (x : Nat) (hx : x < 2 ^ 31) :
    koalaBearBitLtP x = true ↔ x < KOALABEAR_P := by
  unfold koalaBearBitLtP KOALABEAR_P
  simp only [Bool.not_eq_true', Bool.and_eq_false_iff, beq_eq_false_iff_ne,
    bne_eq_false_iff_eq]
  omega

/-- Witness-assisted KoalaBear WHIR folding tuple `(a, b, alpha, y, q)` asserting
`y ≡ a + alpha * b (mod p)` with quotient `q = (a + alpha * b) / p`. -/
structure KoalaBearFoldTuple where
  a : Nat
  b : Nat
  alpha : Nat
  y : Nat
  q : Nat
  deriving DecidableEq, Repr

/-- Exact 63-bit subtraction-free arithmetic identity checked by Circuit B:
`a + alpha * b + (q << 24) == (q << 31) + q + y`. -/
def koalaBearFoldEq63 (t : KoalaBearFoldTuple) : Bool :=
  (t.a + t.alpha * t.b + t.q * 2 ^ 24) == (t.q * 2 ^ 31 + t.q + t.y)

/-- Complete Circuit B predicate (`koalabear_fold_ok`): canonicality of all 5 inputs `< p`
together with the exact 63-bit identity. -/
def koalaBearFoldValid (t : KoalaBearFoldTuple) : Bool :=
  decide (t.a < KOALABEAR_P) &&
  decide (t.b < KOALABEAR_P) &&
  decide (t.alpha < KOALABEAR_P) &&
  decide (t.y < KOALABEAR_P) &&
  decide (t.q < KOALABEAR_P) &&
  koalaBearFoldEq63 t

/-- Neither side of Circuit B's 63-bit identity can EVER overflow 63 unsigned bits for any
31-bit input tuple `(a, b, alpha, y, q) ∈ [0, 2^31 - 1]^5`. -/
theorem koalaBearFold_no_63bit_overflow (t : KoalaBearFoldTuple)
    (ha : t.a < 2 ^ 31) (hb : t.b < 2 ^ 31) (hal : t.alpha < 2 ^ 31)
    (hy : t.y < 2 ^ 31) (hq : t.q < 2 ^ 31) :
    t.a + t.alpha * t.b + t.q * 2 ^ 24 < 2 ^ 63 ∧
    t.q * 2 ^ 31 + t.q + t.y < 2 ^ 63 := by
  have hmul : t.alpha * t.b ≤ (2 ^ 31 - 1) * (2 ^ 31 - 1) :=
    Nat.mul_le_mul (Nat.le_sub_one_of_lt hal) (Nat.le_sub_one_of_lt hb)
  constructor <;> omega

/-- Exact arithmetic equivalence of Circuit B: `koalaBearFoldValid t = true` holds iff
`a, b, alpha, y` are canonical KoalaBear field elements `< p` and `y = (a + alpha * b) % p`
with exact Euclidean quotient `q = (a + alpha * b) / p`. -/
theorem koalaBearFoldValid_iff (t : KoalaBearFoldTuple) :
    koalaBearFoldValid t = true ↔
      t.a < KOALABEAR_P ∧ t.b < KOALABEAR_P ∧ t.alpha < KOALABEAR_P ∧
      t.y < KOALABEAR_P ∧
      t.y = (t.a + t.alpha * t.b) % KOALABEAR_P ∧
      t.q = (t.a + t.alpha * t.b) / KOALABEAR_P := by
  have hp : KOALABEAR_P = 2130706433 := by decide
  unfold koalaBearFoldValid koalaBearFoldEq63
  simp only [Bool.and_eq_true, decide_eq_true_eq, beq_iff_eq]
  constructor
  · rintro ⟨⟨⟨⟨⟨ha, hb⟩, hal⟩, hy⟩, hq⟩, heq⟩
    have hdivEq : t.a + t.alpha * t.b = t.q * KOALABEAR_P + t.y := by
      rw [hp] at *
      omega
    have hmod : (t.a + t.alpha * t.b) % KOALABEAR_P = t.y := by
      rw [hdivEq, Nat.mul_add_mod_self_right, Nat.mod_eq_of_lt hy]
    have hdiv : (t.a + t.alpha * t.b) / KOALABEAR_P = t.q := by
      have hpPos : 0 < KOALABEAR_P := by decide
      rw [hdivEq, Nat.mul_comm t.q KOALABEAR_P, Nat.mul_add_div hpPos, Nat.div_eq_of_lt hy, Nat.add_zero]
    exact ⟨ha, hb, hal, hy, hmod.symm, hdiv.symm⟩
  · rintro ⟨ha, hb, hal, hy, hyEq, hqEq⟩
    have hmul : t.alpha * t.b ≤ (KOALABEAR_P - 1) * (KOALABEAR_P - 1) :=
      Nat.mul_le_mul (Nat.le_sub_one_of_lt hal) (Nat.le_sub_one_of_lt hb)
    have hdm := Nat.div_add_mod (t.a + t.alpha * t.b) KOALABEAR_P
    have hqlt : t.q < KOALABEAR_P := by
      rw [hqEq, hp] at *
      omega
    refine ⟨⟨⟨⟨⟨ha, hb⟩, hal⟩, hy⟩, hqlt⟩, ?_⟩
    rw [hyEq, hqEq, hp] at *
    omega

/-! ## Part 2: Challenger Witness Spendability for `BitVM.Evidence` -/

/-- Extract the witness preimage list carried by any `BitVM.Evidence`. -/
def evidencePreimages {Pre Hash Key : Type} : Evidence Pre Hash Key → List Pre
  | .gate e => e.preimages
  | .input e => e.preimages
  | .output e => e.preimages

theorem findBindingAux_preimages {Pre Hash Key : Type} (key : Key) (tr : Trace Pre Hash)
    (E : List (Label × Bool)) (ev : BindEvidence Pre Hash Key)
    (h : findBindingAux key tr E = Find.found ev) :
    ev.label ∈ tr.labels ∧ ev.preimages = [(tr.reveal ev.label).pre] := by
  induction E with
  | nil => simp [findBindingAux] at h
  | cons q rest ih =>
    obtain ⟨l, e⟩ := q
    unfold findBindingAux at h
    split at h
    · rename_i hl
      split at h
      · cases h; exact ⟨hl, rfl⟩
      · exact ih h
    · cases h

theorem findGate_spendable {Pre Hash Key : Type} [DecidableEq Hash] [DecidableEq Key]
    (H : Pre → Hash) (d : Label → Option Bool) (tr : Trace Pre Hash) (cfg : Cfg Key)
    (T : Template Hash Key) (h : buildTemplate H d tr cfg = some T)
    (ev : GateEvidence Pre Hash Key) (hf : findGateDisprove H cfg.challenger tr = Find.found ev) :
    Spendable H (Revealed tr) ev.script ev.preimages := by
  obtain ⟨v, hv, _⟩ := buildTemplate_spec H d tr cfg T h
  obtain ⟨_, _, hhash, _, hfr, _⟩ := verifyTrace_spec H tr v hv
  unfold findGateDisprove at hf
  rw [hv] at hf
  simp only at hf
  rcases hfl : v.frauds with _ | ⟨f, rest⟩
  · rw [hfl] at hf; cases hf
  · rw [hfl] at hf
    cases hf
    have hmem : f ∈ fraudsOf tr.value tr.gates := by rw [← hfr, hfl]; simp
    obtain ⟨hg, _, _, _, _⟩ := mem_fraudsOf _ _ f hmem
    obtain ⟨_, hin, hoL⟩ := verified_gate_wires H tr v hv f.gate hg
    constructor
    · simp only [List.map_append, List.map_map, List.map_cons, List.map_nil]
      congr 1
      · apply List.map_congr_left
        intro l hl
        simp only [Function.comp]
        exact hhash l (hin l hl)
      · exact congrArg (· :: []) (hhash f.gate.output hoL)
    · intro p hp
      rcases List.mem_append.1 hp with hp | hp
      · obtain ⟨l, hl, rfl⟩ := List.mem_map.1 hp
        exact ⟨l, hin l hl, rfl⟩
      · simp at hp
        subst hp
        exact ⟨f.gate.output, hoL, rfl⟩

theorem findInput_spendable {Pre Hash Key : Type} [DecidableEq Hash] [DecidableEq Key]
    (H : Pre → Hash) (d : Label → Option Bool) (tr : Trace Pre Hash) (cfg : Cfg Key)
    (T : Template Hash Key) (h : buildTemplate H d tr cfg = some T)
    (ev : BindEvidence Pre Hash Key)
    (hf : findInputBinding H cfg.challenger tr T.expectedInputs = Find.found ev) :
    Spendable H (Revealed tr) ev.script ev.preimages := by
  obtain ⟨v, hv, _⟩ := buildTemplate_spec H d tr cfg T h
  obtain ⟨_, _, hhash, _⟩ := verifyTrace_spec H tr v hv
  unfold findInputBinding at hf
  rw [hv] at hf
  obtain ⟨_, hact, _, hscr⟩ := findBindingAux_sound _ _ _ _ hf
  obtain ⟨hl, hpre⟩ := findBindingAux_preimages _ _ _ _ hf
  rw [hscr, hpre]
  constructor
  · simp only [List.map_cons, List.map_nil]
    rw [hact]
    exact congrArg (· :: []) (hhash ev.label hl)
  · intro p hp
    simp at hp
    subst hp
    exact ⟨ev.label, hl, rfl⟩

theorem findOutput_spendable {Pre Hash Key : Type} [DecidableEq Hash] [DecidableEq Key]
    (H : Pre → Hash) (d : Label → Option Bool) (tr : Trace Pre Hash) (cfg : Cfg Key)
    (T : Template Hash Key) (h : buildTemplate H d tr cfg = some T)
    (ev : BindEvidence Pre Hash Key)
    (hf : findOutputBinding H cfg.challenger tr T.terminal = Find.found ev) :
    Spendable H (Revealed tr) ev.script ev.preimages := by
  obtain ⟨v, hv, _⟩ := buildTemplate_spec H d tr cfg T h
  obtain ⟨_, _, hhash, _⟩ := verifyTrace_spec H tr v hv
  unfold findOutputBinding at hf
  cases ht : T.terminal with
  | none => rw [ht] at hf; cases hf
  | some t =>
    rw [ht] at hf
    unfold findInputBinding at hf
    rw [hv] at hf
    obtain ⟨_, hact, _, hscr⟩ := findBindingAux_sound _ _ _ _ hf
    obtain ⟨hl, hpre⟩ := findBindingAux_preimages _ _ _ _ hf
    rw [hscr, hpre]
    constructor
    · simp only [List.map_cons, List.map_nil]
      rw [hact]
      exact congrArg (· :: []) (hhash ev.label hl)
    · intro p hp
      simp at hp
      subst hp
      exact ⟨ev.label, hl, rfl⟩

/-- Any piece of `BitVM.Evidence` returned by `BitVM.selectFraud` carries concrete preimages
that satisfy `BitVM.Spendable H (BitVM.Revealed tr)` against its committed disprove leaf script. -/
theorem evidence_spendable_by_challenger {Pre Hash Key : Type} [DecidableEq Hash] [DecidableEq Key]
    (H : Pre → Hash) (d : Label → Option Bool) (tr : Trace Pre Hash) (cfg : Cfg Key)
    (T : Template Hash Key) (h : buildTemplate H d tr cfg = some T)
    (ev : Evidence Pre Hash Key)
    (hsel : selectFraud H cfg.challenger tr T.expectedInputs T.terminal = some ev) :
    Spendable H (Revealed tr) ev.script (evidencePreimages ev) := by
  unfold selectFraud at hsel
  split at hsel
  · rename_i e he
    cases hsel
    exact findGate_spendable H d tr cfg T h e he
  · split at hsel
    · rename_i e he
      cases hsel
      exact findInput_spendable H d tr cfg T h e he
    · split at hsel
      · rename_i e he
        cases hsel
        exact findOutput_spendable H d tr cfg T h e he
      · cases hsel

/-! ## Part 3: WHIR-to-BitVM3 L1 Dispute Game & Soundness Theorems -/

/-- A WHIR V3 + KoalaBear fold claim committed into a BitVM3 Taproot assertion bond
(preserving the strict no-DLC custody boundary and non-qualification honesty flags). -/
structure WhirBitVMClaim where
  report : ClearingReportV3
  bundle : PublicBundleV3
  fold : KoalaBearFoldTuple
  dlcOrAdaptorUsed : Bool
  fullWhirL1ScriptVerified : Bool
  productionQualified : Bool
  deriving DecidableEq, Repr

/-- Combined WHIR V3 claim validity predicate enforced by Circuits A & B together. -/
def whirBitvmClaimPredicate (c : WhirBitVMClaim) : Bool :=
  verifyCrossProofLinkageV3 c.bundle && koalaBearFoldValid c.fold

/-- Honesty & no-DLC custody boundary invariants on a WHIR BitVM3 claim. -/
def WhirBitVMCustodyHonest (c : WhirBitVMClaim) : Prop :=
  c.dlcOrAdaptorUsed = false ∧
  c.fullWhirL1ScriptVerified = false ∧
  c.productionQualified = false

/-- Specification linking a compiled `BitVM.Trace` and bound-predicate `BitVM.Template`
to a `WhirBitVMClaim`:
* The template is non-legacy (`cfg.legacy = false`, so the terminal-output disprove leaf is present),
* `buildTemplate H d tr cfg = some T` succeeds (enforcing `challengeCsv ≥ 6`, distinct keys,
  well-formed DAG, unique wire hashlocks, verifier-derived inputs), and
* Whenever every gate of `tr` is consistent and all primary inputs match `T.expectedInputs`,
  the terminal wire `t` evaluates to `whirBitvmClaimPredicate c` (the exact conjunction of all
  12 WHIR V3 cross-proof bridges and the 31-bit KoalaBear fold check). -/
structure WhirBitVMBoundGame {Pre Hash Key : Type} [DecidableEq Hash] [DecidableEq Key]
    (H : Pre → Hash) (d : Label → Option Bool) (c : WhirBitVMClaim)
    (tr : Trace Pre Hash) (cfg : Cfg Key) (T : Template Hash Key) : Prop where
  nonLegacy : cfg.legacy = false
  built : buildTemplate H d tr cfg = some T
  custodyHonest : WhirBitVMCustodyHonest c
  terminalEvaluatesClaim :
    ∀ t, T.terminal = some t →
      (∀ g ∈ tr.gates, GateConsistent tr.value g) →
      InputsMatch tr.value T.expectedInputs →
      tr.value t = whirBitvmClaimPredicate c

/-- **Theorem 1 (`honest_whir_bitvm_claim_unslashable`):**
Any honest WHIR V3 claim passing `verifyCrossProofLinkageV3` and `koalaBearFoldValid`,
with a gate-consistent trace matching verifier-derived inputs, yields a built `BitVM.Template`
with `selectFraud = none`, `bindingFrauds = (0, 0)`, and **zero spendable disprove leaves**
from the published preimages (directly invoking `BitVM.honest_disprove_leaves_unspendable`). -/
theorem honest_whir_bitvm_claim_unslashable {Pre Hash Key : Type} [DecidableEq Hash] [DecidableEq Key]
    {H : Pre → Hash} {d : Label → Option Bool} {c : WhirBitVMClaim}
    {tr : Trace Pre Hash} {cfg : Cfg Key} {T : Template Hash Key}
    (game : WhirBitVMBoundGame H d c tr cfg T)
    (hLink : verifyCrossProofLinkageV3 c.bundle = true)
    (hFold : koalaBearFoldValid c.fold = true)
    (hGates : ∀ g ∈ tr.gates, GateConsistent tr.value g)
    (hInputs : InputsMatch tr.value T.expectedInputs) :
    selectFraud H cfg.challenger tr T.expectedInputs T.terminal = none ∧
    bindingFrauds tr T.expectedInputs T.terminal = (0, 0) ∧
    (∀ x ∈ T.leaves, x.isDisprove = true → ∀ (s : Script Hash Key) (ws : List Pre),
      x.script? = some s → ¬ Spendable H (Revealed tr) s ws) := by
  have hOut : OutputOne tr.value T.terminal := by
    intro t ht
    rw [game.terminalEvaluatesClaim t ht hGates hInputs]
    simp [whirBitvmClaimPredicate, hLink, hFold]
  have hHonest := honest_trace_not_disproved H d tr cfg T game.built hGates hInputs hOut
  have hUnspend := honest_disprove_leaves_unspendable H d tr cfg T game.built hGates hInputs hOut
  exact ⟨hHonest.2.2.2.1, hHonest.2.2.2.2, hUnspend⟩

/-- **Theorem 2 (`fraudulent_whir_linkage_slashable`):**
Any WHIR claim violating any of the 12 cross-proof bridges (`¬ All12BridgesHold c.bundle`)
OR violating terminal binding (`∃ t, T.terminal = some t ∧ tr.value t ≠ true`) produces concrete
`BitVM.Evidence` from `selectFraud` whose Taproot disprove leaf is committed in `T.leaves`
and **directly spendable** by any 1-of-N challenger using only the revealed preimages! -/
theorem fraudulent_whir_linkage_slashable {Pre Hash Key : Type} [DecidableEq Hash] [DecidableEq Key]
    {H : Pre → Hash} {d : Label → Option Bool} {c : WhirBitVMClaim}
    {tr : Trace Pre Hash} {cfg : Cfg Key} {T : Template Hash Key}
    (game : WhirBitVMBoundGame H d c tr cfg T)
    (hFraud : ¬ All12BridgesHold c.bundle ∨ (∃ t, T.terminal = some t ∧ tr.value t ≠ true)) :
    ∃ ev : Evidence Pre Hash Key,
      selectFraud H cfg.challenger tr T.expectedInputs T.terminal = some ev ∧
      ev.leaf ∈ T.leaves ∧
      ev.leaf.isDisprove = true ∧
      ev.leaf.script? = some ev.script ∧
      Spendable H (Revealed tr) ev.script (evidencePreimages ev) := by
  have hbad : (∃ g ∈ tr.gates, ¬ GateConsistent tr.value g) ∨
      (∃ p ∈ T.expectedInputs, tr.value p.1 ≠ p.2) ∨
      (∃ t, T.terminal = some t ∧ tr.value t ≠ true) := by
    rcases hFraud with hNoLink | hTermFalse
    · by_cases hG : ∀ g ∈ tr.gates, GateConsistent tr.value g
      · by_cases hI : InputsMatch tr.value T.expectedInputs
        · right; right
          obtain ⟨t, ht, _, _⟩ := template_requires_output_leaf H d tr cfg T game.built game.nonLegacy
          refine ⟨t, ht, ?_⟩
          rw [game.terminalEvaluatesClaim t ht hG hI]
          have hLFalse : verifyCrossProofLinkageV3 c.bundle = false := by
            cases hL : verifyCrossProofLinkageV3 c.bundle
            · rfl
            · exact absurd ((verifyCrossProofLinkageV3_iff c.bundle).1 hL) hNoLink
          simp [whirBitvmClaimPredicate, hLFalse]
        · right; left
          refine Classical.byContradiction (fun hn => hI (fun p hp =>
            Classical.byContradiction (fun hne => hn ⟨p, hp, hne⟩)))
      · left
        refine Classical.byContradiction (fun hn => hG (fun g hg =>
          Classical.byContradiction (fun hne => hn ⟨g, hg, hne⟩)))
    · exact Or.inr (Or.inr hTermFalse)
  obtain ⟨ev, hsel, hmem, _⟩ := any_inconsistency_disproved H d tr cfg T game.built hbad
  have hdisp : ev.leaf.isDisprove = true ∧ ev.leaf.script? = some ev.script := by
    cases ev <;> exact ⟨rfl, rfl⟩
  exact ⟨ev, hsel, hmem, hdisp.1, hdisp.2,
    evidence_spendable_by_challenger H d tr cfg T game.built ev hsel⟩

/-- **Theorem 3a (`fraudulent_koalabear_gate_slashable`):**
Any inconsistent KoalaBear fold gate evaluation (`∃ g ∈ tr.gates, ¬ GateConsistent tr.value g`)
makes `findGateDisprove` return concrete `GateEvidence` whose exact Taproot gate-disprove leaf
is committed in `T.leaves` and **directly spendable** on Bitcoin L1 by any 1-of-N challenger! -/
theorem fraudulent_koalabear_gate_slashable {Pre Hash Key : Type} [DecidableEq Hash] [DecidableEq Key]
    {H : Pre → Hash} {d : Label → Option Bool} {c : WhirBitVMClaim}
    {tr : Trace Pre Hash} {cfg : Cfg Key} {T : Template Hash Key}
    (game : WhirBitVMBoundGame H d c tr cfg T)
    (hBadGate : ∃ g ∈ tr.gates, ¬ GateConsistent tr.value g) :
    ∃ ev : GateEvidence Pre Hash Key,
      findGateDisprove H cfg.challenger tr = Find.found ev ∧
      ev.gate ∈ tr.gates ∧
      ¬ GateConsistent tr.value ev.gate ∧
      Leaf.gate ev.gate.idx ev.gate ev.rowIn ev.rowOut ev.script ∈ T.leaves ∧
      Spendable H (Revealed tr) ev.script ev.preimages := by
  obtain ⟨ev, hf, hg, hnc, hmem, _⟩ := gate_inconsistency_disproved H d tr cfg T game.built hBadGate
  exact ⟨ev, hf, hg, hnc, hmem, findGate_spendable H d tr cfg T game.built ev hf⟩

/-- **Theorem 3b (`fraudulent_koalabear_fold_slashable`):**
Any WHIR claim with an invalid KoalaBear fold tuple (`koalaBearFoldValid c.fold = false`,
including wrong `y ≠ (a + alpha * b) % p` or non-canonical `y ≥ p`) ALWAYS yields a committed
Taproot disprove leaf in `T.leaves` that is spendable by any 1-of-N challenger! -/
theorem fraudulent_koalabear_fold_slashable {Pre Hash Key : Type} [DecidableEq Hash] [DecidableEq Key]
    {H : Pre → Hash} {d : Label → Option Bool} {c : WhirBitVMClaim}
    {tr : Trace Pre Hash} {cfg : Cfg Key} {T : Template Hash Key}
    (game : WhirBitVMBoundGame H d c tr cfg T)
    (hBadFold : koalaBearFoldValid c.fold = false) :
    ∃ ev : Evidence Pre Hash Key,
      selectFraud H cfg.challenger tr T.expectedInputs T.terminal = some ev ∧
      ev.leaf ∈ T.leaves ∧
      ev.leaf.isDisprove = true ∧
      Spendable H (Revealed tr) ev.script (evidencePreimages ev) := by
  have hbad : (∃ g ∈ tr.gates, ¬ GateConsistent tr.value g) ∨
      (∃ p ∈ T.expectedInputs, tr.value p.1 ≠ p.2) ∨
      (∃ t, T.terminal = some t ∧ tr.value t ≠ true) := by
    by_cases hG : ∀ g ∈ tr.gates, GateConsistent tr.value g
    · by_cases hI : InputsMatch tr.value T.expectedInputs
      · right; right
        obtain ⟨t, ht, _, _⟩ := template_requires_output_leaf H d tr cfg T game.built game.nonLegacy
        refine ⟨t, ht, ?_⟩
        rw [game.terminalEvaluatesClaim t ht hG hI]
        simp [whirBitvmClaimPredicate, hBadFold]
      · right; left
        refine Classical.byContradiction (fun hn => hI (fun p hp =>
          Classical.byContradiction (fun hne => hn ⟨p, hp, hne⟩)))
    · left
      refine Classical.byContradiction (fun hn => hG (fun g hg =>
        Classical.byContradiction (fun hne => hn ⟨g, hg, hne⟩)))
  obtain ⟨ev, hsel, hmem, _⟩ := any_inconsistency_disproved H d tr cfg T game.built hbad
  have hdisp : ev.leaf.isDisprove = true := by cases ev <;> rfl
  exact ⟨ev, hsel, hmem, hdisp, evidence_spendable_by_challenger H d tr cfg T game.built ev hsel⟩

/-- **Theorem 4 (`equivocating_whir_operator_slashable`):**
Any operator publishing a conflicting second valid bit preimage `(b', p')` for any wire
`w ∈ tr.labels` of a consistent WHIR BitVM3 trace makes a committed Taproot disprove leaf
in `T.leaves` directly spendable (via `BitVM.equivocation_always_punishable`). -/
theorem equivocating_whir_operator_slashable {Pre Hash Key : Type} [DecidableEq Hash] [DecidableEq Key]
    {H : Pre → Hash} {d : Label → Option Bool} {c : WhirBitVMClaim}
    {tr : Trace Pre Hash} {cfg : Cfg Key} {T : Template Hash Key}
    (game : WhirBitVMBoundGame H d c tr cfg T)
    (hGates : ∀ g ∈ tr.gates, GateConsistent tr.value g)
    (hInputs : InputsMatch tr.value T.expectedInputs)
    (w : Label) (hw : w ∈ tr.labels) (b' : Bool) (p' : Pre)
    (hb' : b' ≠ tr.value w) (hp' : H p' = (tr.wire w).sel b') :
    ∃ x ∈ T.leaves, x.isDisprove = true ∧ ∃ (s : Script Hash Key) (ws : List Pre),
      x.script? = some s ∧ Spendable H (fun p => Revealed tr p ∨ p = p') s ws :=
  equivocation_always_punishable game.built hGates hInputs w hw b' p' hb' hp'

/-- Explicit per-wire equivocation-punishment Tapscript (`buildEquivocationPunishmentScript`
from `tradelayer_bitvm_gadgets.js`): requires revealing BOTH `hash0` and `hash1` preimages
for wire `w` plus challenger key `key`. -/
def equivocationScript {Hash Key : Type} (wire : Label → Wire Hash) (key : Key) (w : Label) :
    Script Hash Key :=
  ⟨[(wire w).hash0, (wire w).hash1], key⟩

/-- An explicit equivocation Tapscript is NEVER spendable from an honest single-reveal trace
(since no wire ever reveals both `hash0` and `hash1` preimages in a verified trace). -/
theorem equivocation_script_unspendable_honest {Pre Hash Key : Type} [DecidableEq Hash]
    (H : Pre → Hash) (tr : Trace Pre Hash) (v : Verified) (hv : verifyTrace H tr = some v)
    (key : Key) (w : Label) (hw : w ∈ tr.labels) (ws : List Pre) :
    ¬ Spendable H (Revealed tr) (equivocationScript tr.wire key w) ws := by
  intro hsp
  have hrev := spendable_hashes H tr hsp
  have h0 : false = tr.value w :=
    revealed_hash_bit H tr v hv w hw false (hrev (tr.wire w).hash0 (by simp [equivocationScript]))
  have h1 : true = tr.value w :=
    revealed_hash_bit H tr v hv w hw true (hrev (tr.wire w).hash1 (by simp [equivocationScript]))
  rw [← h0] at h1
  cases h1

/-- Conversely, disclosing any conflicting preimage `(b', p')` (`b' ≠ tr.value w`) immediately
makes the explicit equivocation Tapscript `equivocationScript tr.wire key w` spendable! -/
theorem equivocation_script_spendable_on_dual_reveal {Pre Hash Key : Type} [DecidableEq Hash]
    (H : Pre → Hash) (tr : Trace Pre Hash) (v : Verified) (hv : verifyTrace H tr = some v)
    (key : Key) (w : Label) (hw : w ∈ tr.labels) (b' : Bool) (p' : Pre)
    (hb' : b' ≠ tr.value w) (hp' : H p' = (tr.wire w).sel b') :
    ∃ ws : List Pre,
      Spendable H (fun p => Revealed tr p ∨ p = p') (equivocationScript tr.wire key w) ws := by
  obtain ⟨_, _, hhash, _⟩ := verifyTrace_spec H tr v hv
  have hcur := hhash w hw
  cases hv0 : tr.value w <;> cases hb0 : b'
  · exact absurd (hb0.trans hv0.symm) hb'
  · refine ⟨[(tr.reveal w).pre, p'], ?_, ?_⟩
    · simp only [equivocationScript, List.map_cons, List.map_nil]
      have hbit0 : (tr.reveal w).bit = false := hv0
      have hc0 : H (tr.reveal w).pre = (tr.wire w).hash0 := by
        simpa [Wire.sel, hbit0] using hcur
      have hp1 : H p' = (tr.wire w).hash1 := by simpa [Wire.sel, hb0] using hp'
      rw [hc0, hp1]
    · intro q hq
      simp only [List.mem_cons, List.not_mem_nil, or_false] at hq
      rcases hq with rfl | rfl
      · exact Or.inl ⟨w, hw, rfl⟩
      · exact Or.inr rfl
  · refine ⟨[p', (tr.reveal w).pre], ?_, ?_⟩
    · simp only [equivocationScript, List.map_cons, List.map_nil]
      have hbit1 : (tr.reveal w).bit = true := hv0
      have hc1 : H (tr.reveal w).pre = (tr.wire w).hash1 := by
        simpa [Wire.sel, hbit1] using hcur
      have hp0 : H p' = (tr.wire w).hash0 := by simpa [Wire.sel, hb0] using hp'
      rw [hp0, hc1]
    · intro q hq
      simp only [List.mem_cons, List.not_mem_nil, or_false] at hq
      rcases hq with rfl | rfl
      · exact Or.inr rfl
      · exact Or.inl ⟨w, hw, rfl⟩
  · exact absurd (hb0.trans hv0.symm) hb'

/-! ## Part 4: Concrete `decide` Examples Mirroring `utxoref_v2_whir_bitvm_dispute.test.js` -/

namespace Examples

/-- Exact KoalaBear prime value `2^31 - 2^24 + 1 = 2130706433`. -/
example : KOALABEAR_P = 2130706433 := by decide

/-- Exact fold tuple derived from real `TradeLayer-Rust` commit `a67ffa7f` WHIR V3 claim. -/
def realA67Fold : KoalaBearFoldTuple :=
  { a := 510223063, b := 858392648, alpha := 317379016, y := 1697881908, q := 127861731 }

example : koalaBearFoldValid realA67Fold = true := by decide

/-- Zero tuple and max boundary `(p - 1) + (p - 1)^2 = (p - 1) * p + 0` both validate. -/
example : koalaBearFoldValid ⟨0, 0, 0, 0, 0⟩ = true := by decide
example : koalaBearFoldValid ⟨KOALABEAR_P - 1, KOALABEAR_P - 1, KOALABEAR_P - 1, 0, KOALABEAR_P - 1⟩ = true := by
  decide

/-- Tampered fold output `y + 1 mod p` is rejected by Circuit B. -/
example : koalaBearFoldValid { realA67Fold with y := (realA67Fold.y + 1) % KOALABEAR_P } = false := by
  decide

/-- Non-canonical `y = p` satisfies the 63-bit equation `(p - 1) + 1*1 = 0*p + p`
yet is REJECTED by both `koalaBearBitLtP` and `koalaBearFoldValid`! -/
example : koalaBearFoldEq63 ⟨KOALABEAR_P - 1, 1, 1, KOALABEAR_P, 0⟩ = true := by decide
example : koalaBearBitLtP KOALABEAR_P = false := by decide
example : koalaBearBitLtP (KOALABEAR_P - 1) = true := by decide
example : koalaBearFoldValid ⟨KOALABEAR_P - 1, 1, 1, KOALABEAR_P, 0⟩ = false := by decide

/-- End-to-end BitVM3 combiner gate (`whir_linkage_ok AND koalabear_fold_ok -> claim_valid`)
checked by `decide`: honest claim has `selectFraud = none`; tampered linkage bit (`0`) triggers
input/output disprove; tampered KoalaBear gate output triggers `findGateDisprove = found`. -/
def HN : Nat → Nat := fun p => p + 1000
def secW : Label → Secret Nat := fun l => ⟨2 * l, 2 * l + 1⟩
def combGates : List Gate := [⟨0, .and, [0, 1], 2⟩]
def dHonest : Label → Option Bool := fun l => if l < 2 then some true else none
def cfgW : Cfg Nat :=
  { operator := 10, challenger := 20, challengeCsv := 6, recoveryCsv := 144,
    legacy := false, expectedInputs := none }

def trHonest : Trace Nat Nat := honestTrace HN [0, 1, 2] combGates secW (fun _ => true)
def trBadGate : Trace Nat Nat := honestTrace HN [0, 1, 2] combGates secW (fun l => l != 2)
def trBadLink : Trace Nat Nat := honestTrace HN [0, 1, 2] combGates secW (fun l => l == 1)

example : (match buildTemplate HN dHonest trHonest cfgW with
    | some T => (selectFraud HN 20 trHonest T.expectedInputs T.terminal :
        Option (Evidence Nat Nat Nat)).isNone
    | none => false) = true := by decide

example : (match buildTemplate HN dHonest trBadGate cfgW with
    | some _ => (findGateDisprove HN 20 trBadGate : Find (GateEvidence Nat Nat Nat)).isFound
    | none => false) = true := by decide

example : (match buildTemplate HN dHonest trBadLink cfgW with
    | some T => (findInputBinding HN 20 trBadLink T.expectedInputs :
        Find (BindEvidence Nat Nat Nat)).isFound
    | none => false) = true := by decide

end Examples

end UTXORefFormal.WhirBitVMDispute
