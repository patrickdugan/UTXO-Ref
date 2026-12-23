/-!
# Espresso authorization profiles, P2WSH script/op limits, and withdrawal epoch statements

Functional Lean 4 model of:
* `bitvm3/utxo_referee/utxoref_v2_espresso_profile.js` (profile limits, network genesis/asset
  mapping, `buildEspressoReserveVaultManifest`, `verifyEspressoReserveVaultManifest`,
  `buildEspressoReserveVaultSet`),
* `bitvm3/utxo_referee/utxoref_v2_espresso_statement.js`
  (`buildTradeLayerWithdrawalEpochStatement`, `verifyTradeLayerWithdrawalEpochStatement`),
* `bitvm3/utxo_referee/utxoref_v2_whir_verifier.js` (`buildTestnet4WhirVerifierConfig`).

Cryptographic collision resistance enters only as explicit `DigestBinding` hypotheses; this
module introduces zero custom axioms and depends solely on Lean core (`propext`,
`Classical.choice`, `Quot.sound`).
-/

set_option autoImplicit false

namespace UTXORefFormal.EspressoProfile

abbrev Hash := Nat
abbrev Bytes := Nat

/-- Supported Bitcoin-only Espresso networks (`BITCOIN_ESPRESSO_NETWORKS`). -/
inductive EspressoNetwork where
  | regtest
  | signet
  | signetCustom
  | testnet4
  deriving DecidableEq, Repr

/-- Network-isolated asset symbol (`utxoref_v2_espresso_accounting.js`, after Testnet4 fix). -/
def EspressoNetwork.assetSymbol : EspressoNetwork → String
  | .regtest => "rBTC-REGTEST-SAT"
  | .signet => "rBTC-SIGNET-SAT"
  | .signetCustom => "rBTC-SIGNET-SAT"
  | .testnet4 => "rBTC-TESTNET4-SAT"

/-- Canonical network genesis hashes (`NETWORK_GENESIS_HASHES`). -/
def EspressoNetwork.genesisHash : EspressoNetwork → Nat
  | .regtest => 0x0f9188f13cb7b2c71f2a335e3a4fc328bf5beb436012afca590b1a11466e2206
  | .signet => 0x00000008819873e925422c1ff0f99f7cc9bbb232af63a077a480a3633bee1ef6
  | .signetCustom => 0x00000008819873e925422c1ff0f99f7cc9bbb232af63a077a480a3633bee1ef6
  | .testnet4 => 0x00000000da84f2bafbbc53dee25a72ae507ff4914b867c565be350b0da8bf043

/-- Versioned authorization profile identifiers (`UTXOREF_AUTHORIZATION_PROFILES`). -/
inductive AuthProfileId where
  | taprootV2
  | espressoPqsbV1
  | espressoInlineM1V1
  | espressoWhirClearingV3
  deriving DecidableEq, Repr

def AuthProfileId.isEspresso : AuthProfileId → Bool
  | .taprootV2 => false
  | .espressoPqsbV1 => true
  | .espressoInlineM1V1 => true
  | .espressoWhirClearingV3 => true

/-- Bitcoin P2WSH script and stack bounds (`STANDARD_P2WSH_LIMITS` vs
`CONSENSUS_MINER_DIRECT_P2WSH_LIMITS`). -/
structure P2wshLimits where
  maxWitnessScriptBytes : Nat
  maxCountedOps : Nat
  maxWitnessStackItems : Nat
  maxStandardTxWeight : Nat
  deriving DecidableEq, Repr

def standardP2wshLimits : P2wshLimits :=
  { maxWitnessScriptBytes := 3600
    maxCountedOps := 201
    maxWitnessStackItems := 100
    maxStandardTxWeight := 400000 }

def consensusMinerDirectP2wshLimits : P2wshLimits :=
  { maxWitnessScriptBytes := 10000
    maxCountedOps := 201
    maxWitnessStackItems := 1000
    maxStandardTxWeight := 400000 }

/-- Profile-selected script/op limits (`limitsForProfile`, `utxoref_v2_espresso_profile.js:330`). -/
def limitsForProfile : AuthProfileId → P2wshLimits
  | .espressoInlineM1V1 => consensusMinerDirectP2wshLimits
  | _ => standardP2wshLimits

/-- One-time PQSB commitment pool disclosure states. -/
inductive DisclosureState where
  | unreserved
  | reserved
  | confirmed
  | quarantined
  deriving DecidableEq, Repr

/-- Explicit qualification honesty flags on profiles, manifests, and statements. -/
structure QualificationFlags where
  productionQualified : Bool
  postQuantumCertified : Bool
  publicSignetBroadcastApproved : Bool
  publicTestnet4BroadcastApproved : Bool
  mainnetReady : Bool
  deriving DecidableEq, Repr

def QualificationFlags.allFalse (q : QualificationFlags) : Bool :=
  !q.productionQualified && !q.postQuantumCertified &&
  !q.publicSignetBroadcastApproved && !q.publicTestnet4BroadcastApproved &&
  !q.mainnetReady

/-- Outpoint key `(txid, vout)`. -/
abbrev Outpoint := Hash × Nat

/-- Core payload of `espresso_reserve_vault_manifest_v1`. -/
structure VaultManifestCore where
  profileId : AuthProfileId
  network : EspressoNetwork
  chainGenesisHash : Nat
  fundingOutpoint : Outpoint
  amountSats : Nat
  witnessScriptSha256 : Hash
  p2wshScriptPubKey : Bytes
  commitmentPoolDigest : Hash
  policyDigest : Hash
  witnessScriptBytes : Nat
  countedOps : Nat
  witnessStackItems : Nat
  disclosureState : DisclosureState
  qualificationFlags : QualificationFlags
  deriving DecidableEq, Repr

structure VaultManifest where
  manifestHash : Hash
  core : VaultManifestCore
  deriving DecidableEq, Repr

/-- Abstract digest binding hypothesis (discharged by `UTXORefAxioms.sha256_binding`). -/
def DigestBinding {α : Type} (H : α → Hash) : Prop :=
  ∀ x y, H x = H y → x = y

/-- Result of `verifyEspressoReserveVaultManifest`. -/
structure ManifestVerdict where
  ok : Bool
  countable : Bool
  deriving DecidableEq, Repr

/-- Boolean acceptance predicate of `verifyEspressoReserveVaultManifest`
(`utxoref_v2_espresso_profile.js:491-544`). -/
def verifyVaultManifestOk (hashCore : VaultManifestCore → Hash) (deriveP2wsh : Hash → Bytes)
    (m : VaultManifest) : Bool :=
  (m.manifestHash == hashCore m.core) &&
  m.core.profileId.isEspresso &&
  (m.core.chainGenesisHash == m.core.network.genesisHash) &&
  decide (0 < m.core.amountSats) &&
  (m.core.p2wshScriptPubKey == deriveP2wsh m.core.witnessScriptSha256) &&
  decide (1 ≤ m.core.witnessScriptBytes ∧
          m.core.witnessScriptBytes ≤ (limitsForProfile m.core.profileId).maxWitnessScriptBytes) &&
  decide (1 ≤ m.core.countedOps ∧
          m.core.countedOps ≤ (limitsForProfile m.core.profileId).maxCountedOps) &&
  decide (1 ≤ m.core.witnessStackItems ∧
          m.core.witnessStackItems ≤ (limitsForProfile m.core.profileId).maxWitnessStackItems) &&
  !m.core.qualificationFlags.productionQualified &&
  !m.core.qualificationFlags.postQuantumCertified

/-- Functional transcription of `verifyEspressoReserveVaultManifest`. -/
def verifyVaultManifest (hashCore : VaultManifestCore → Hash) (deriveP2wsh : Hash → Bytes)
    (m : VaultManifest) : ManifestVerdict :=
  if verifyVaultManifestOk hashCore deriveP2wsh m then
    { ok := true, countable := decide (m.core.disclosureState = .unreserved) }
  else
    { ok := false, countable := false }

/-! ## Theorems on profile limits and manifest verification -/

/-- Every authorization profile enforces the Bitcoin consensus 201-opcode ceiling. -/
theorem limitsForProfile_maxCountedOps (p : AuthProfileId) :
    (limitsForProfile p).maxCountedOps = 201 := by
  cases p <;> rfl

/-- Bitcoin Testnet4 and Signet carry distinct asset symbols (regression theorem for Bug 4). -/
theorem testnet4_asset_symbol_distinct_from_signet :
    EspressoNetwork.testnet4.assetSymbol ≠ EspressoNetwork.signet.assetSymbol := by
  decide

/-- Testnet4 and Signet carry distinct genesis hashes. -/
theorem testnet4_genesis_distinct_from_signet :
    EspressoNetwork.testnet4.genesisHash ≠ EspressoNetwork.signet.genesisHash := by
  decide

theorem verifyVaultManifest_ok_iff (hashCore : VaultManifestCore → Hash) (deriveP2wsh : Hash → Bytes)
    (m : VaultManifest) :
    (verifyVaultManifest hashCore deriveP2wsh m).ok = true ↔
      verifyVaultManifestOk hashCore deriveP2wsh m = true := by
  unfold verifyVaultManifest
  cases h : verifyVaultManifestOk hashCore deriveP2wsh m <;> simp

/-- Any manifest exceeding Bitcoin's consensus 201-opcode limit (e.g. naive 202-op inline
multisig composition) is refused under EVERY profile, including miner-direct M1. -/
theorem verifyVaultManifest_rejects_over_201_ops
    (hashCore : VaultManifestCore → Hash) (deriveP2wsh : Hash → Bytes)
    (m : VaultManifest) (hOps : m.core.countedOps > 201) :
    (verifyVaultManifest hashCore deriveP2wsh m).ok = false := by
  cases h : (verifyVaultManifest hashCore deriveP2wsh m).ok
  · rfl
  · exfalso
    have hOk := (verifyVaultManifest_ok_iff hashCore deriveP2wsh m).1 h
    unfold verifyVaultManifestOk at hOk
    simp only [Bool.and_eq_true, decide_eq_true_eq] at hOk
    have hLim := limitsForProfile_maxCountedOps m.core.profileId
    omega

/-- Any accepted manifest under a standard-relay Espresso profile satisfies stock Bitcoin Core's
standardness limits (`witnessScript ≤ 3,600 B`, `countedOps ≤ 201`, `witnessStackItems ≤ 100`). -/
theorem verifyVaultManifest_standard_bounds
    (hashCore : VaultManifestCore → Hash) (deriveP2wsh : Hash → Bytes)
    (m : VaultManifest) (hStd : m.core.profileId ≠ .espressoInlineM1V1)
    (hOk : (verifyVaultManifest hashCore deriveP2wsh m).ok = true) :
    1 ≤ m.core.witnessScriptBytes ∧ m.core.witnessScriptBytes ≤ 3600 ∧
    1 ≤ m.core.countedOps ∧ m.core.countedOps ≤ 201 ∧
    1 ≤ m.core.witnessStackItems ∧ m.core.witnessStackItems ≤ 100 := by
  have hB := (verifyVaultManifest_ok_iff hashCore deriveP2wsh m).1 hOk
  unfold verifyVaultManifestOk at hB
  have hLim : limitsForProfile m.core.profileId = standardP2wshLimits := by
    cases hp : m.core.profileId with
    | espressoInlineM1V1 => exact absurd hp hStd
    | taprootV2 => rfl
    | espressoPqsbV1 => rfl
    | espressoWhirClearingV3 => rfl
  rw [hLim] at hB
  simp only [standardP2wshLimits, Bool.and_eq_true] at hB
  rcases hB with ⟨⟨⟨⟨⟨⟨⟨⟨⟨_, _⟩, _⟩, _⟩, _⟩, hW⟩, hO⟩, hS⟩, _⟩, _⟩
  have hW' := of_decide_eq_true hW
  have hO' := of_decide_eq_true hO
  have hS' := of_decide_eq_true hS
  exact ⟨hW'.1, hW'.2, hO'.1, hO'.2, hS'.1, hS'.2⟩

/-- Any accepted manifest enforces honest qualification flags (`productionQualified = false` and
`postQuantumCertified = false`). -/
theorem verifyVaultManifest_qualification_honest
    (hashCore : VaultManifestCore → Hash) (deriveP2wsh : Hash → Bytes)
    (m : VaultManifest) (hOk : (verifyVaultManifest hashCore deriveP2wsh m).ok = true) :
    m.core.qualificationFlags.productionQualified = false ∧
    m.core.qualificationFlags.postQuantumCertified = false := by
  have hB := (verifyVaultManifest_ok_iff hashCore deriveP2wsh m).1 hOk
  unfold verifyVaultManifestOk at hB
  simp only [Bool.and_eq_true, Bool.not_eq_true'] at hB
  exact ⟨hB.1.2, hB.2⟩

/-- Fail-closed capacity rule: an accepted manifest is countable for new withdrawal capacity
if and only if its one-time PQSB pool is `unreserved` (reserved, confirmed, and quarantined
domains are excluded). -/
theorem verifyVaultManifest_countable_iff_unreserved
    (hashCore : VaultManifestCore → Hash) (deriveP2wsh : Hash → Bytes)
    (m : VaultManifest) (hOk : (verifyVaultManifest hashCore deriveP2wsh m).ok = true) :
    (verifyVaultManifest hashCore deriveP2wsh m).countable = true ↔
      m.core.disclosureState = .unreserved := by
  have hB := (verifyVaultManifest_ok_iff hashCore deriveP2wsh m).1 hOk
  unfold verifyVaultManifest
  simp [hB]

/-- Under digest binding, two verified manifests with equal `manifestHash` have identical cores. -/
theorem verifyVaultManifest_hash_binds_core
    (hashCore : VaultManifestCore → Hash) (deriveP2wsh : Hash → Bytes)
    (hBind : DigestBinding hashCore) (m₁ m₂ : VaultManifest)
    (h1 : (verifyVaultManifest hashCore deriveP2wsh m₁).ok = true)
    (h2 : (verifyVaultManifest hashCore deriveP2wsh m₂).ok = true)
    (hEq : m₁.manifestHash = m₂.manifestHash) :
    m₁.core = m₂.core := by
  have hb1 := (verifyVaultManifest_ok_iff hashCore deriveP2wsh m₁).1 h1
  have hb2 := (verifyVaultManifest_ok_iff hashCore deriveP2wsh m₂).1 h2
  unfold verifyVaultManifestOk at hb1 hb2
  simp only [Bool.and_eq_true, beq_iff_eq] at hb1 hb2
  have hm1 : m₁.manifestHash = hashCore m₁.core := hb1.1.1.1.1.1.1.1.1.1
  have hm2 : m₂.manifestHash = hashCore m₂.core := hb2.1.1.1.1.1.1.1.1.1
  exact hBind m₁.core m₂.core (hm1.symm.trans (hEq.trans hm2))

/-! ## Reserve vault set uniqueness (`buildEspressoReserveVaultSet`) -/

/-- Functional scan of `buildEspressoReserveVaultSet` (`utxoref_v2_espresso_profile.js:546-621`):
rejects duplicate funding outpoints and duplicate PQSB `commitmentPoolDigest`s, and accumulates
`reservedSats` exclusively over `countable = true` vaults on `net`. -/
def scanVaultSet (hashCore : VaultManifestCore → Hash) (deriveP2wsh : Hash → Bytes)
    (net : EspressoNetwork) :
    List VaultManifest → List Outpoint → List Hash → Nat →
      Option (List Outpoint × List Hash × Nat)
  | [], seenOps, seenPools, total => some (seenOps, seenPools, total)
  | m :: ms, seenOps, seenPools, total =>
    let chk := verifyVaultManifest hashCore deriveP2wsh m
    if !chk.ok || m.core.network != net then
      scanVaultSet hashCore deriveP2wsh net ms seenOps seenPools total
    else if m.core.fundingOutpoint ∈ seenOps then
      none
    else if m.core.commitmentPoolDigest ∈ seenPools then
      none
    else
      let nextTotal := if chk.countable then total + m.core.amountSats else total
      scanVaultSet hashCore deriveP2wsh net ms
        (m.core.fundingOutpoint :: seenOps)
        (m.core.commitmentPoolDigest :: seenPools)
        nextTotal

/-- Countable sum specification over a list of manifests. -/
def countableSum (hashCore : VaultManifestCore → Hash) (deriveP2wsh : Hash → Bytes)
    (net : EspressoNetwork) : List VaultManifest → Nat
  | [] => 0
  | m :: ms =>
    let chk := verifyVaultManifest hashCore deriveP2wsh m
    (if chk.ok && m.core.network == net && chk.countable then m.core.amountSats else 0) +
      countableSum hashCore deriveP2wsh net ms

theorem scanVaultSet_preserves_nodup_and_sum
    (hashCore : VaultManifestCore → Hash) (deriveP2wsh : Hash → Bytes)
    (net : EspressoNetwork) (ms : List VaultManifest)
    (seenOps seenOps' : List Outpoint) (seenPools seenPools' : List Hash)
    (acc total : Nat)
    (hNoOps : seenOps.Nodup) (hNoPools : seenPools.Nodup)
    (hScan : scanVaultSet hashCore deriveP2wsh net ms seenOps seenPools acc =
      some (seenOps', seenPools', total)) :
    seenOps'.Nodup ∧ seenPools'.Nodup ∧
      total = acc + countableSum hashCore deriveP2wsh net ms := by
  induction ms generalizing seenOps seenPools acc with
  | nil =>
    simp [scanVaultSet, countableSum] at hScan ⊢
    rcases hScan with ⟨rfl, rfl, rfl⟩
    exact ⟨hNoOps, hNoPools, rfl⟩
  | cons m rest ih =>
    unfold scanVaultSet at hScan
    dsimp only at hScan
    split at hScan
    · rename_i hSkip
      have ⟨ho, hp, hsum⟩ := ih seenOps seenPools acc hNoOps hNoPools hScan
      refine ⟨ho, hp, ?_⟩
      simp only [countableSum]
      have hZero : ((verifyVaultManifest hashCore deriveP2wsh m).ok &&
          (m.core.network == net) &&
          (verifyVaultManifest hashCore deriveP2wsh m).countable) = false := by
        cases h1 : (verifyVaultManifest hashCore deriveP2wsh m).ok <;>
        cases h2 : (m.core.network == net) <;>
        simp_all [bne]
      rw [hZero]; simp [hsum]
    · rename_i hKeep
      split at hScan
      · contradiction
      · rename_i hNotOp
        split at hScan
        · contradiction
        · rename_i hNotPool
          have hNoOps' : (m.core.fundingOutpoint :: seenOps).Nodup :=
            List.nodup_cons.2 ⟨hNotOp, hNoOps⟩
          have hNoPools' : (m.core.commitmentPoolDigest :: seenPools).Nodup :=
            List.nodup_cons.2 ⟨hNotPool, hNoPools⟩
          have ⟨ho, hp, hsum⟩ := ih _ _ _ hNoOps' hNoPools' hScan
          refine ⟨ho, hp, ?_⟩
          have hOkNet : (verifyVaultManifest hashCore deriveP2wsh m).ok = true ∧
              (m.core.network == net) = true := by
            cases h1 : (verifyVaultManifest hashCore deriveP2wsh m).ok <;>
            cases h2 : (m.core.network == net) <;>
            simp_all [bne]
          simp only [countableSum, hOkNet.1, hOkNet.2, Bool.true_and]
          cases hc : (verifyVaultManifest hashCore deriveP2wsh m).countable <;>
            simp [hc] at hsum ⊢ <;> omega

/-- Every accepted `buildEspressoReserveVaultSet` has zero duplicate funding outpoints, zero
duplicate PQSB commitment pools, and `reservedSats` equal to the exact sum of unreserved vaults. -/
theorem buildVaultSet_unique_and_exact
    (hashCore : VaultManifestCore → Hash) (deriveP2wsh : Hash → Bytes)
    (net : EspressoNetwork) (ms : List VaultManifest)
    (ops : List Outpoint) (pools : List Hash) (total : Nat)
    (h : scanVaultSet hashCore deriveP2wsh net ms [] [] 0 = some (ops, pools, total)) :
    ops.Nodup ∧ pools.Nodup ∧ total = countableSum hashCore deriveP2wsh net ms := by
  have ⟨h1, h2, h3⟩ := scanVaultSet_preserves_nodup_and_sum hashCore deriveP2wsh net ms
    [] ops [] pools 0 total List.nodup_nil List.nodup_nil h
  exact ⟨h1, h2, by simpa using h3⟩

/-! ## Withdrawal epoch statement (`utxoref_v2_espresso_statement.js`) -/

structure EpochStatementCore where
  network : EspressoNetwork
  vaultPolicyDigest : Hash
  fundingRoot : Hash
  fundingTotalSats : Nat
  payoutRoot : Hash
  payoutTotalSats : Nat
  outputsHash : Hash
  residualRequired : Bool
  residualAmountSats : Nat
  feeSats : Nat
  tradelayerEconomicValidityVerified : Bool
  productionQualified : Bool
  postQuantumCertified : Bool
  custodyAuthorized : Bool
  deriving DecidableEq, Repr

structure EpochStatement where
  statementDigest : Hash
  proposalDigest : Hash
  espressoPolicyDigest : Hash
  espressoClaimedRoot : Hash
  espressoExpectedRoot : Hash
  espressoPayoutSats : Nat
  core : EpochStatementCore
  deriving DecidableEq, Repr

/-- Functional transcription of `verifyTradeLayerWithdrawalEpochStatement`
(`utxoref_v2_espresso_statement.js:322-434`). -/
def verifyEpochStatement (hashStmt : EpochStatementCore → Hash)
    (hashProposal : EpochStatementCore → Hash → Hash) (s : EpochStatement) : Bool :=
  let c := s.core
  let d := hashStmt c
  d == s.statementDigest &&
  hashProposal c d == s.proposalDigest &&
  !c.tradelayerEconomicValidityVerified &&
  !c.productionQualified &&
  !c.postQuantumCertified &&
  !c.custodyAuthorized &&
  decide (c.payoutTotalSats + c.residualAmountSats + c.feeSats = c.fundingTotalSats) &&
  s.espressoPolicyDigest == c.vaultPolicyDigest &&
  s.espressoClaimedRoot == d &&
  s.espressoExpectedRoot == d &&
  s.espressoPayoutSats == c.payoutTotalSats

/-- Any verified withdrawal epoch statement satisfies exact satoshi conservation, binds the
EspressoVM proof statement, and keeps all economic-validity & qualification flags false. -/
theorem verifyEpochStatement_sound
    (hashStmt : EpochStatementCore → Hash)
    (hashProposal : EpochStatementCore → Hash → Hash) (s : EpochStatement)
    (hOk : verifyEpochStatement hashStmt hashProposal s = true) :
    s.core.payoutTotalSats + s.core.residualAmountSats + s.core.feeSats = s.core.fundingTotalSats ∧
    s.core.tradelayerEconomicValidityVerified = false ∧
    s.core.productionQualified = false ∧
    s.core.postQuantumCertified = false ∧
    s.core.custodyAuthorized = false ∧
    s.espressoPolicyDigest = s.core.vaultPolicyDigest ∧
    s.espressoClaimedRoot = s.statementDigest ∧
    s.espressoExpectedRoot = s.statementDigest ∧
    s.espressoPayoutSats = s.core.payoutTotalSats := by
  unfold verifyEpochStatement at hOk
  simp only [Bool.and_eq_true, Bool.not_eq_true', beq_iff_eq, decide_eq_true_eq] at hOk
  rcases hOk with ⟨⟨⟨⟨⟨⟨⟨⟨⟨⟨h1, _⟩, h3⟩, h4⟩, h5⟩, h6⟩, h7⟩, h8⟩, h9⟩, h10⟩, h11⟩
  exact ⟨h7, h3, h4, h5, h6, h8, h9.trans h1, h10.trans h1, h11⟩

/-- Under digest binding, equal `statementDigest` binds identical `EpochStatementCore`. -/
theorem verifyEpochStatement_binds_core
    (hashStmt : EpochStatementCore → Hash)
    (hashProposal : EpochStatementCore → Hash → Hash)
    (hBind : DigestBinding hashStmt) (s₁ s₂ : EpochStatement)
    (h1 : verifyEpochStatement hashStmt hashProposal s₁ = true)
    (h2 : verifyEpochStatement hashStmt hashProposal s₂ = true)
    (hEq : s₁.statementDigest = s₂.statementDigest) :
    s₁.core = s₂.core := by
  unfold verifyEpochStatement at h1 h2
  simp only [Bool.and_eq_true, beq_iff_eq] at h1 h2
  have hd1 : hashStmt s₁.core = s₁.statementDigest := h1.1.1.1.1.1.1.1.1.1.1
  have hd2 : hashStmt s₂.core = s₂.statementDigest := h2.1.1.1.1.1.1.1.1.1.1
  exact hBind s₁.core s₂.core (hd1.trans (hEq.trans hd2.symm))

/-! ## Testnet4 verifier configuration (`buildTestnet4WhirVerifierConfig`) -/

structure Testnet4VerifierConfig where
  targetNetwork : EspressoNetwork
  allowPublicBroadcast : Bool
  opReturnMarkerSats : Nat
  unsignedWithdrawalBytes : Nat
  strictInteractiveMinBits : Nat
  pureCpuZeroCuda : Bool
  pinnedVkCount : Nat
  productionQualified : Bool
  deriving DecidableEq, Repr

def buildTestnet4Config (allowPublicBroadcast : Bool) : Option Testnet4VerifierConfig :=
  if allowPublicBroadcast then
    none
  else
    some
      { targetNetwork := .testnet4
        allowPublicBroadcast := false
        opReturnMarkerSats := 0
        unsignedWithdrawalBytes := 209
        strictInteractiveMinBits := 96
        pureCpuZeroCuda := true
        pinnedVkCount := 6
        productionQualified := false }

theorem buildTestnet4Config_forbids_public_broadcast :
    buildTestnet4Config true = none := rfl

theorem buildTestnet4Config_safe_defaults (b : Bool) (cfg : Testnet4VerifierConfig)
    (h : buildTestnet4Config b = some cfg) :
    cfg.targetNetwork = .testnet4 ∧
    cfg.allowPublicBroadcast = false ∧
    cfg.opReturnMarkerSats = 0 ∧
    cfg.unsignedWithdrawalBytes = 209 ∧
    cfg.strictInteractiveMinBits = 96 ∧
    cfg.pureCpuZeroCuda = true ∧
    cfg.pinnedVkCount = 6 ∧
    cfg.productionQualified = false := by
  cases b
  · simp [buildTestnet4Config] at h
    subst h
    exact ⟨rfl, rfl, rfl, rfl, rfl, rfl, rfl, rfl⟩
  · simp [buildTestnet4Config] at h

end UTXORefFormal.EspressoProfile
