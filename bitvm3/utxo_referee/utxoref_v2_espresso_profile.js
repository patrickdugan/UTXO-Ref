/**
 * UTXORef V2 Versioned Espresso Authorization Profile (`utxoref-espresso-pqsb-v1`)
 * alongside the existing Taproot V2 profile (`utxoref-taproot-v2`).
 *
 * Preserves existing UTXORef V2 funding-set, payout-set, output-vector, and
 * Taproot reserve vault formats unchanged. Every profile explicitly declares
 * its Bitcoin script semantics, Bitcoin-enforced vs coordinator-dependent
 * approvals, one-time PQSB operational constraints, and qualification flags.
 *
 * Initial Espresso profile is strictly Bitcoin-only (`bitcoin-regtest`, `bitcoin-signet`).
 * All qualification flags remain false / UNVERIFIED.
 */

const crypto = require('crypto');
const { sha256Hex, stableStringify } = require('./tradelayer_pnl_route_adapter');
const { toSats } = require('./taproot_reserve_vault');

function normalizeFundingOutpoint(outpoint) {
  if (typeof outpoint === 'string') {
    const [txid, voutText] = outpoint.split(':');
    return normalizeFundingOutpoint({ txid, vout: Number(voutText) });
  }
  if (!outpoint || typeof outpoint !== 'object') {
    throw new Error('fundingOutpoint is required');
  }
  const txid = assertHex(outpoint.txid, 32, 'fundingOutpoint.txid');
  const vout = Number(outpoint.vout);
  if (!Number.isInteger(vout) || vout < 0) {
    throw new Error('fundingOutpoint.vout must be a non-negative integer');
  }
  return { txid, vout };
}

const BITCOIN_ESPRESSO_NETWORKS = Object.freeze([
  'bitcoin-regtest',
  'bitcoin-signet',
  'bitcoin-signet-custom',
  'bitcoin-testnet4'
]);

const STANDARD_P2WSH_LIMITS = Object.freeze({
  maxWitnessScriptBytes: 3600,
  maxCountedOps: 201,
  maxWitnessStackItems: 100,
  maxWitnessItemBytes: 80,
  maxStandardTxWeight: 400000
});

const CONSENSUS_MINER_DIRECT_P2WSH_LIMITS = Object.freeze({
  maxWitnessScriptBytes: 10000,
  maxCountedOps: 201,
  maxWitnessStackItems: 1000,
  maxWitnessItemBytes: 520,
  maxBlockWeight: 4000000
});

const NETWORK_GENESIS_HASHES = Object.freeze({
  'bitcoin-regtest': '0f9188f13cb7b2c71f2a335e3a4fc328bf5beb436012afca590b1a11466e2206',
  'bitcoin-signet': '00000008819873e925422c1ff0f99f7cc9bbb232af63a077a480a3633bee1ef6',
  'bitcoin-signet-custom': '00000008819873e925422c1ff0f99f7cc9bbb232af63a077a480a3633bee1ef6',
  'bitcoin-testnet4': '00000000da84f2bafbbc53dee25a72ae507ff4914b867c565be350b0da8bf043'
});

const NETWORK_POW_LIMIT_BITS = Object.freeze({
  'bitcoin-regtest': 0x207fffff,
  'bitcoin-signet': 0x1e0377ae,
  'bitcoin-signet-custom': 0x1e0377ae,
  'bitcoin-testnet4': 0x1d00ffff
});

const UTXOREF_AUTHORIZATION_PROFILES = Object.freeze({
  'utxoref-taproot-v2': Object.freeze({
    profileId: 'utxoref-taproot-v2',
    profileVersion: 2,
    status: 'retained_default_baseline',
    supportedNetworks: Object.freeze(['bitcoin-regtest', 'bitcoin-signet', 'bitcoin-testnet4', 'litecoin-testnet']),
    bitcoinOnly: false,
    scriptSemantics: Object.freeze({
      outputType: 'witness_v1_taproot',
      internalKeyPolicy: 'deterministic_nums_no_keypath_spend',
      immediateSpendLeaf: 'operator_bip340_plus_guardian_or_m_of_n_checksigaad_quorum',
      recoveryLeaf: 'csv_timelocked_operator_or_refund_bip340',
      disproveLeaves: 'hash_preimage_bitvm_v2_gate_and_input_binding_leaves'
    }),
    securityAssumptions: Object.freeze({
      cryptographicFamily: 'classical_secp256k1_bip340_schnorr_and_sha256',
      postQuantumSafe: false,
      oneTimePoolConstraint: false,
      bitcoinEnforcedApprovals: Object.freeze([
        'operator_and_guardian_m_of_n_bip340_signatures',
        'nums_keypath_elimination',
        'csv_challenge_and_recovery_timelocks',
        'bitvm_gate_and_input_binding_disprove_preimages'
      ]),
      coordinatorDependentApprovals: Object.freeze([
        'offchain_state_checkpoint_and_reserve_freshness_verification_before_signing'
      ]),
      feeBumpingPolicy: 'rbf_and_guardian_reserve_cpfp_supported'
    }),
    qualificationFlags: Object.freeze({
      productionQualified: false,
      postQuantumCertified: false,
      mainnetReady: false,
      securityQualification: 'UNVERIFIED'
    })
  }),

  'utxoref-espresso-pqsb-v1': Object.freeze({
    profileId: 'utxoref-espresso-pqsb-v1',
    profileVersion: 1,
    status: 'opt_in_research_profile_separated_domains',
    espressoVaultsInterfaceVersion: 'espresso-vaults/v1',
    supportedNetworks: BITCOIN_ESPRESSO_NETWORKS,
    bitcoinOnly: true,
    scriptSemantics: Object.freeze({
      outputType: 'witness_v0_scripthash',
      p2wshForm: 'OP_0 <sha256(witnessScript)>',
      supportedPqsbLayouts: Object.freeze([
        'espresso_standalone_p2wsh_l64',
        'espresso_standalone_p2wsh_l80',
        'espresso_reserve_reduced_422_n74',
        'espresso_reserve_reduced_224_n74',
        'espresso_assertion_reduced_422_n74',
        'espresso_assertion_reduced_224_n74'
      ]),
      multisigCompositionDecision: 'separate_custody_and_authorization_domains_retain_taproot_default',
      standardLimits: STANDARD_P2WSH_LIMITS
    }),
    securityAssumptions: Object.freeze({
      cryptographicFamily: 'espresso_pqsb_hash160_commitments_bip143_der_distance_gates_plus_sha256',
      postQuantumSafe: false,
      concreteQuantumSecurityProved: false,
      oneTimePoolConstraint: true,
      bitcoinEnforcedApprovals: Object.freeze([
        'p2wsh_witness_script_sha256_commitment',
        'pqsb_hash160_openings_grouped_tags_and_der_length_distance_gates',
        'bip143_sighash_all_binding_of_inputs_sequences_locktime_and_ordered_outputs',
        'optional_second_input_guardian_quorum_witness_in_atomic_dual_domain_tx'
      ]),
      coordinatorDependentApprovals: Object.freeze([
        'external_espresso_coauthorization_provider_policy_gate',
        'write_ahead_sticky_one_time_commitment_pool_reservation_ledger',
        'cross_input_coupling_without_bitcoin_covenant_op_cat_or_txhash',
        'offchain_settlement_proof_verification_prior_to_witness_disclosure',
        'fresh_disjoint_commitment_pool_selection_for_every_residual_rollover'
      ]),
      feeBumpingPolicy: 'cpfp_only_after_disclosure_rbf_strictly_forbidden_on_pqsb_input',
      retryAndReorgPolicy: 'idempotent_exact_bytes_replay_only_never_resign_modified_tx'
    }),
    qualificationFlags: Object.freeze({
      productionQualified: false,
      postQuantumCertified: false,
      publicSignetBroadcastApproved: false,
      mainnetReady: false,
      securityQualification: 'UNVERIFIED'
    })
  }),

  'utxoref-espresso-inline-m1-v1': Object.freeze({
    profileId: 'utxoref-espresso-inline-m1-v1',
    profileVersion: 1,
    status: 'opt_in_research_profile_miner_direct_inline_guardian',
    espressoVaultsInterfaceVersion: 'espresso-vaults/v1',
    supportedNetworks: BITCOIN_ESPRESSO_NETWORKS,
    bitcoinOnly: true,
    relayMode: 'miner_direct_p2pool_v2_nonstandard_consensus_valid',
    scriptSemantics: Object.freeze({
      outputType: 'witness_v0_scripthash',
      p2wshForm: 'OP_0 <sha256(witnessScript)>',
      supportedPqsbLayouts: Object.freeze([
        'espresso_dual_pool_reserve_224_n74_plus_2of3_guardian_3679b_200ops',
        'espresso_dual_pool_reserve_422_n70_plus_2of3_guardian_plus_disprove',
        'espresso_dual_pool_reserve_224_n70_plus_3of5_guardian'
      ]),
      multisigCompositionDecision: 'inline_pqsb_plus_guardian_and_pq_csv_recovery_via_miner_direct_submission',
      consensusLimits: CONSENSUS_MINER_DIRECT_P2WSH_LIMITS
    }),
    securityAssumptions: Object.freeze({
      cryptographicFamily: 'espresso_pqsb_dual_pool_plus_inline_ecdsa_guardian_quorum_and_sha256',
      postQuantumSafe: false,
      concreteQuantumSecurityProved: false,
      oneTimePoolConstraint: true,
      inlineGuardianEnforcedByConsensus: true,
      bitcoinEnforcedApprovals: Object.freeze([
        'p2wsh_witness_script_sha256_commitment',
        'pqsb_hash160_openings_grouped_tags_and_der_length_distance_gates',
        'inline_guardian_k_of_n_op_checkmultisig_in_same_utxo_script',
        'disjoint_pq_csv_recovery_branch_in_same_utxo_script',
        'bip143_sighash_all_binding_of_inputs_sequences_locktime_and_ordered_outputs'
      ]),
      coordinatorDependentApprovals: Object.freeze([
        'write_ahead_sticky_one_time_commitment_pool_reservation_ledger',
        'p2pool_v2_and_cooperating_miner_direct_block_template_inclusion',
        'offchain_settlement_proof_verification_prior_to_witness_disclosure',
        'fresh_disjoint_commitment_pool_selection_for_every_residual_rollover'
      ]),
      feeBumpingPolicy: 'direct_miner_fee_quote_or_cpfp_only_rbf_strictly_forbidden_on_pqsb_input',
      retryAndReorgPolicy: 'idempotent_exact_bytes_replay_across_cooperating_miners_never_resign_modified_tx'
    }),
    qualificationFlags: Object.freeze({
      productionQualified: false,
      postQuantumCertified: false,
      publicSignetBroadcastApproved: false,
      mainnetReady: false,
      securityQualification: 'UNVERIFIED'
    })
  }),

  'utxoref-espresso-whir-clearing-v3': Object.freeze({
    profileId: 'utxoref-espresso-whir-clearing-v3',
    profileVersion: 3,
    status: 'opt_in_research_profile_standard_relay_6proof_whir_clearing',
    espressoVaultsInterfaceVersion: 'espresso-vaults/v1',
    supportedNetworks: BITCOIN_ESPRESSO_NETWORKS,
    bitcoinOnly: true,
    relayMode: 'standard_mempool_segwit_p2wsh_zero_sat_op_return_push32',
    scriptSemantics: Object.freeze({
      outputType: 'witness_v0_scripthash',
      p2wshForm: 'OP_0 <sha256(witnessScript)>',
      unsignedWithdrawalBytes: 209,
      opReturnMarkerSats: 0,
      opReturnMarkerBytes: 34,
      opReturnOpcode: 'OP_RETURN PUSH32 <redemption_event_v2>',
      supportedPqsbLayouts: Object.freeze([
        'segwit-p2wsh-tags-v1',
        'espresso_standalone_p2wsh_l64',
        'espresso_standalone_p2wsh_l80'
      ]),
      multisigCompositionDecision: 'separate_pqsb_p2wsh_and_2of2_csv7_guardian_p2wsh_standard_mempool_relay',
      standardLimits: STANDARD_P2WSH_LIMITS
    }),
    whirProofSuite: Object.freeze({
      profileId: 'r1_f6_4_p16',
      soundnessRegime: 'JohnsonBound',
      strictInteractiveMinBits: 96,
      pureCpuZeroCuda: true,
      requiredProofCount: 6,
      pinnedVks: Object.freeze({
        espresso: 'ee146cd80b0ec03b78ecbcbb0c86dfcfcb524f65507dbc104b7f5a4e5d9eb39a',
        oracle_top: '7386109450732486866a09fc0eb2da434db5e68dcb8f7282c387c168978294e6',
        oracle_bot: '08da03051d1982edde7df1bdd61f894594fa12a7473325ad047014df1980b1b5',
        chain_freshness: '7f0b94a72ade96e44afabe251752ac0df12cef496686c1ff5590923388e7fbd2',
        clearing_inclusion: '701bfdba724c54f1184c73acf235e49f91eba823ed8e3a6ad378bcd246d95e46',
        clearing_settlement: 'cc48cbe938cafd7474d7c6140db9a012e0262b0058b85cdc03ffe9bfaef841f4'
      })
    }),
    securityAssumptions: Object.freeze({
      cryptographicFamily: 'koalabear_spartan_whir_r1cs_plus_ed25519_quorum_plus_espresso_pqsb_p2wsh',
      postQuantumSafe: false,
      concreteQuantumSecurityProved: false,
      oneTimePoolConstraint: true,
      bitcoinEnforcedApprovals: Object.freeze([
        'p2wsh_witness_script_sha256_commitment',
        'pqsb_hash160_openings_grouped_tags_and_der_length_distance_gates',
        'second_input_2of2_csv7_guardian_p2wsh_bip143_sighash_all',
        'mempool_standard_zero_sat_push_only_op_return_push32_event_marker'
      ]),
      coordinatorDependentApprovals: Object.freeze([
        'six_proof_pure_cpu_whir_verification_under_witness_independent_pinned_vks',
        'independent_tradelayer_economic_state_clearing_and_block_replay',
        'write_ahead_sticky_one_time_commitment_pool_reservation_ledger',
        'cross_input_coupling_without_bitcoin_covenant_op_cat_or_txhash',
        'fresh_disjoint_commitment_pool_selection_for_every_residual_rollover'
      ]),
      feeBumpingPolicy: 'cpfp_only_after_disclosure_rbf_strictly_forbidden_on_pqsb_input',
      retryAndReorgPolicy: 'idempotent_exact_bytes_replay_only_never_resign_modified_tx'
    }),
    qualificationFlags: Object.freeze({
      productionQualified: false,
      postQuantumCertified: false,
      publicSignetBroadcastApproved: false,
      publicTestnet4BroadcastApproved: false,
      mainnetReady: false,
      securityQualification: 'UNVERIFIED'
    })
  })
});

function assertHex(value, bytes, fieldName) {
  const text = String(value || '').toLowerCase();
  if (!new RegExp(`^[0-9a-f]{${bytes * 2}}$`).test(text)) {
    throw new Error(`${fieldName} must be ${bytes} bytes of hex`);
  }
  return text;
}

function boundedId(value, fieldName) {
  const text = String(value || '');
  if (!/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/.test(text)) {
    throw new Error(`${fieldName} must match [A-Za-z0-9][A-Za-z0-9_.:-]{0,127}`);
  }
  return text;
}

function normalizeEspressoNetwork(network) {
  const n = String(network || '').toLowerCase();
  if (n === 'regtest' || n === 'bitcoin-regtest') return 'bitcoin-regtest';
  if (n === 'signet' || n === 'bitcoin-signet') return 'bitcoin-signet';
  if (n === 'signet-custom' || n === 'bitcoin-signet-custom') return 'bitcoin-signet-custom';
  if (n === 'testnet4' || n === 'bitcoin-testnet4') return 'bitcoin-testnet4';
  throw new Error(
    `unsupported Espresso network ${JSON.stringify(network)}; initial Espresso profile is Bitcoin-only (${BITCOIN_ESPRESSO_NETWORKS.join(', ')})`
  );
}

function getAuthorizationProfile(profileId) {
  const profile = UTXOREF_AUTHORIZATION_PROFILES[profileId];
  if (!profile) {
    throw new Error(`unknown UTXORef authorization profile: ${profileId}`);
  }
  return profile;
}

function listAuthorizationProfiles() {
  return Object.values(UTXOREF_AUTHORIZATION_PROFILES);
}

function p2wshScriptPubKeyFromWitnessScriptHex(witnessScriptHex) {
  const clean = String(witnessScriptHex || '').toLowerCase();
  if (!clean.length || clean.length % 2 !== 0 || !/^[0-9a-f]+$/.test(clean)) {
    throw new Error('witnessScriptHex must be non-empty even-length hex');
  }
  const digest = crypto.createHash('sha256').update(Buffer.from(clean, 'hex')).digest('hex');
  return {
    witnessScriptSha256: digest,
    p2wshScriptPubKey: `0020${digest}`
  };
}

function limitsForProfile(profileId) {
  return profileId === 'utxoref-espresso-inline-m1-v1'
    ? CONSENSUS_MINER_DIRECT_P2WSH_LIMITS
    : STANDARD_P2WSH_LIMITS;
}

const ESPRESSO_PROFILE_IDS = Object.freeze([
  'utxoref-espresso-pqsb-v1',
  'utxoref-espresso-inline-m1-v1',
  'utxoref-espresso-whir-clearing-v3'
]);

function buildEspressoVaultPolicyDigest(policy = {}) {
  const network = normalizeEspressoNetwork(policy.network);
  const profile = getAuthorizationProfile(policy.profileId || 'utxoref-espresso-pqsb-v1');
  if (!ESPRESSO_PROFILE_IDS.includes(profile.profileId)) {
    throw new Error('buildEspressoVaultPolicyDigest requires an Espresso profile');
  }
  const core = {
    kind: 'utxoref_espresso_vault_policy_v1',
    profileId: profile.profileId,
    profileVersion: profile.profileVersion,
    espressoVaultsInterfaceVersion: profile.espressoVaultsInterfaceVersion,
    network,
    chainGenesisHash: NETWORK_GENESIS_HASHES[network],
    pqsbLayout: boundedId(policy.pqsbLayout || 'espresso_standalone_p2wsh_l64', 'pqsbLayout'),
    custodyMode: boundedId(
      policy.custodyMode || (
        profile.profileId === 'utxoref-espresso-inline-m1-v1'
          ? 'inline_pqsb_guardian_miner_direct_p2pool_v2'
          : 'separated_domains_external_coauth'
      ),
      'custodyMode'
    ),
    maxFeeSats: toSats(policy.maxFeeSats ?? 10000, 'maxFeeSats').toString(),
    minConfirmations: Number(policy.minConfirmations ?? 1),
    disputeWindowBlocks: Number(policy.disputeWindowBlocks ?? 6),
    publicSignetBroadcastAllowed: false
  };
  if (!Number.isInteger(core.minConfirmations) || core.minConfirmations < 1 || core.minConfirmations > 1000) {
    throw new Error('minConfirmations must be integer in 1..1000');
  }
  if (!Number.isInteger(core.disputeWindowBlocks) || core.disputeWindowBlocks < 1 || core.disputeWindowBlocks > 65535) {
    throw new Error('disputeWindowBlocks must be integer in 1..65535');
  }
  return {
    policyCore: core,
    policyDigest: sha256Hex(core)
  };
}

function buildEspressoReserveVaultManifest(input = {}) {
  const network = normalizeEspressoNetwork(input.network);
  const profileId = input.profileId || 'utxoref-espresso-pqsb-v1';
  const profile = getAuthorizationProfile(profileId);
  if (!ESPRESSO_PROFILE_IDS.includes(profile.profileId)) {
    throw new Error('buildEspressoReserveVaultManifest requires an Espresso profile');
  }
  const limits = limitsForProfile(profile.profileId);
  const fundingOutpoint = normalizeFundingOutpoint(input.fundingOutpoint);
  const amountSats = toSats(input.amountSats, 'amountSats');
  if (amountSats <= 0n) throw new Error('amountSats must be positive');
  const observedAtHeight = Number(input.observedAtHeight);
  if (!Number.isInteger(observedAtHeight) || observedAtHeight < 0) {
    throw new Error('observedAtHeight must be a non-negative integer');
  }
  const witnessScriptBytes = Number(input.witnessScriptBytes);
  const countedOps = Number(input.countedOps);
  const witnessStackItems = Number(input.witnessStackItems);
  if (
    !Number.isInteger(witnessScriptBytes)
    || witnessScriptBytes <= 0
    || witnessScriptBytes > limits.maxWitnessScriptBytes
  ) {
    throw new Error(`witnessScriptBytes must be in 1..${limits.maxWitnessScriptBytes}`);
  }
  if (
    !Number.isInteger(countedOps)
    || countedOps <= 0
    || countedOps > limits.maxCountedOps
  ) {
    throw new Error(`countedOps must be in 1..${limits.maxCountedOps}`);
  }
  if (
    !Number.isInteger(witnessStackItems)
    || witnessStackItems <= 0
    || witnessStackItems > limits.maxWitnessStackItems
  ) {
    throw new Error(`witnessStackItems must be in 1..${limits.maxWitnessStackItems}`);
  }

  let witnessScriptSha256;
  let p2wshScriptPubKey;
  if (input.witnessScriptHex) {
    const derived = p2wshScriptPubKeyFromWitnessScriptHex(input.witnessScriptHex);
    witnessScriptSha256 = derived.witnessScriptSha256;
    p2wshScriptPubKey = derived.p2wshScriptPubKey;
    if (Buffer.from(input.witnessScriptHex, 'hex').length !== witnessScriptBytes) {
      throw new Error('witnessScriptBytes does not match witnessScriptHex length');
    }
  } else {
    witnessScriptSha256 = assertHex(input.witnessScriptSha256, 32, 'witnessScriptSha256');
    p2wshScriptPubKey = `0020${witnessScriptSha256}`;
  }
  if (input.p2wshScriptPubKey && String(input.p2wshScriptPubKey).toLowerCase() !== p2wshScriptPubKey) {
    throw new Error('p2wshScriptPubKey does not match witnessScriptSha256');
  }

  const commitmentPoolDigest = assertHex(input.commitmentPoolDigest, 32, 'commitmentPoolDigest');
  const policyDigest = assertHex(input.policyDigest, 32, 'policyDigest');
  const pqsbLayout = boundedId(input.pqsbLayout || 'espresso_standalone_p2wsh_l64', 'pqsbLayout');
  const reserveEpochId = boundedId(String(input.reserveEpochId ?? '0'), 'reserveEpochId');
  const disclosureState = String(input.disclosureState || 'unreserved').toLowerCase();
  if (!['unreserved', 'reserved', 'confirmed', 'quarantined'].includes(disclosureState)) {
    throw new Error(`invalid disclosureState: ${disclosureState}`);
  }
  const vaultId = boundedId(
    input.vaultId || sha256Hex({
      kind: 'utxoref_espresso_vault_id_v1',
      network,
      fundingOutpoint,
      p2wshScriptPubKey,
      commitmentPoolDigest,
      reserveEpochId
    }).slice(0, 32),
    'vaultId'
  );

  const core = {
    kind: 'espresso_reserve_vault_manifest_v1',
    profileId: profile.profileId,
    profileVersion: 1,
    espressoVaultsInterfaceVersion: 'espresso-vaults/v1',
    network,
    chainGenesisHash: NETWORK_GENESIS_HASHES[network],
    vaultId,
    fundingOutpoint,
    amountSats: amountSats.toString(),
    p2wshScriptPubKey,
    witnessScriptSha256,
    commitmentPoolDigest,
    policyDigest,
    pqsbLayout,
    witnessScriptBytes,
    countedOps,
    witnessStackItems,
    observedAtHeight,
    reserveEpochId,
    disclosureState,
    oneTimePoolConstraint: true,
    qualificationFlags: profile.qualificationFlags
  };

  return {
    kind: 'espresso_reserve_vault_manifest',
    version: 1,
    manifestHash: sha256Hex(core),
    core
  };
}

function verifyEspressoReserveVaultManifest(manifest) {
  if (!manifest || manifest.kind !== 'espresso_reserve_vault_manifest' || manifest.version !== 1) {
    return { ok: false, countable: false, reason: 'wrong espresso vault manifest kind or version' };
  }
  if (!manifest.core || manifest.core.kind !== 'espresso_reserve_vault_manifest_v1') {
    return { ok: false, countable: false, reason: 'espresso vault manifest core missing or wrong kind' };
  }
  const manifestHash = sha256Hex(manifest.core);
  if (manifest.manifestHash !== manifestHash) {
    return { ok: false, countable: false, reason: 'espresso vault manifest hash mismatch', manifestHash };
  }
  try {
    const c = manifest.core;
    const network = normalizeEspressoNetwork(c.network);
    if (c.chainGenesisHash !== NETWORK_GENESIS_HASHES[network]) {
      return { ok: false, countable: false, reason: 'chainGenesisHash mismatch for network' };
    }
    normalizeFundingOutpoint(c.fundingOutpoint);
    const amountSats = toSats(c.amountSats, 'core.amountSats');
    if (amountSats <= 0n) return { ok: false, countable: false, reason: 'amountSats must be positive' };
    const wsha = assertHex(c.witnessScriptSha256, 32, 'core.witnessScriptSha256');
    if (c.p2wshScriptPubKey !== `0020${wsha}`) {
      return { ok: false, countable: false, reason: 'p2wshScriptPubKey does not match witnessScriptSha256' };
    }
    assertHex(c.commitmentPoolDigest, 32, 'core.commitmentPoolDigest');
    assertHex(c.policyDigest, 32, 'core.policyDigest');
    const limits = limitsForProfile(c.profileId);
    if (
      c.witnessScriptBytes <= 0 || c.witnessScriptBytes > limits.maxWitnessScriptBytes
      || c.countedOps <= 0 || c.countedOps > limits.maxCountedOps
      || c.witnessStackItems <= 0 || c.witnessStackItems > limits.maxWitnessStackItems
    ) {
      return { ok: false, countable: false, reason: 'espresso vault exceeds profile P2WSH script/op limits' };
    }
    if (c.qualificationFlags?.productionQualified !== false || c.qualificationFlags?.postQuantumCertified !== false) {
      return { ok: false, countable: false, reason: 'espresso vault overclaimed qualification flags' };
    }
    // Fail-closed: only unreserved live P2WSH domains may back new withdrawal capacity.
    // Quarantined, already-confirmed-spent, or already-reserved domains are not re-countable for new epochs.
    const countable = c.disclosureState === 'unreserved';
    const reason = countable ? null : `vault disclosureState=${c.disclosureState} is not available for new reserve capacity`;
    return {
      ok: true,
      countable,
      reason,
      manifestHash,
      amountSats: amountSats.toString(),
      network,
      vaultId: c.vaultId
    };
  } catch (err) {
    return { ok: false, countable: false, reason: err.message };
  }
}

function buildEspressoReserveVaultSet(input = {}) {
  const network = normalizeEspressoNetwork(input.network);
  const vaults = Array.isArray(input.vaults) ? input.vaults : [];
  const seenOutpoints = new Set();
  const seenPools = new Set();
  let totalCounted = 0n;
  let countedVaultCount = 0;
  let rejectedVaultCount = 0;
  const entries = [];

  for (const manifest of vaults) {
    const check = verifyEspressoReserveVaultManifest(manifest);
    if (!check.ok || check.network !== network) {
      rejectedVaultCount++;
      entries.push({
        vaultId: manifest?.core?.vaultId || null,
        manifestHash: manifest?.manifestHash || null,
        counted: false,
        reason: !check.ok ? check.reason : 'vault network mismatch'
      });
      continue;
    }
    const opKey = `${manifest.core.fundingOutpoint.txid}:${manifest.core.fundingOutpoint.vout}`;
    if (seenOutpoints.has(opKey)) {
      throw new Error(`duplicate Espresso vault funding outpoint: ${opKey}`);
    }
    seenOutpoints.add(opKey);
    if (seenPools.has(manifest.core.commitmentPoolDigest)) {
      throw new Error(`duplicate PQSB commitmentPoolDigest across vaults: ${manifest.core.commitmentPoolDigest}`);
    }
    seenPools.add(manifest.core.commitmentPoolDigest);
    if (check.countable) {
      totalCounted += BigInt(check.amountSats);
      countedVaultCount++;
      entries.push({
        vaultId: manifest.core.vaultId,
        manifestHash: manifest.manifestHash,
        fundingOutpoint: opKey,
        commitmentPoolDigest: manifest.core.commitmentPoolDigest,
        amountSats: check.amountSats,
        counted: true,
        reason: null
      });
    } else {
      rejectedVaultCount++;
      entries.push({
        vaultId: manifest.core.vaultId,
        manifestHash: manifest.manifestHash,
        fundingOutpoint: opKey,
        commitmentPoolDigest: manifest.core.commitmentPoolDigest,
        amountSats: check.amountSats,
        counted: false,
        reason: check.reason
      });
    }
  }

  const core = {
    kind: 'espresso_reserve_vault_set_v1',
    profileId: 'utxoref-espresso-pqsb-v1',
    network,
    observedAtHeight: input.observedAtHeight ?? null,
    countedVaultCount,
    rejectedVaultCount,
    reservedSats: totalCounted.toString(),
    entries
  };
  return {
    kind: 'espresso-reserve-vault-set',
    version: 1,
    vaultSetHash: sha256Hex(core),
    reservedSats: totalCounted.toString(),
    core,
    vaults
  };
}

function reservedSatsFromEspressoReserveVaultSet(vaultSet) {
  if (!vaultSet || vaultSet.kind !== 'espresso-reserve-vault-set' || !vaultSet.core) {
    throw new Error('invalid espresso-reserve-vault-set');
  }
  const expectedHash = sha256Hex(vaultSet.core);
  if (vaultSet.vaultSetHash !== expectedHash) {
    throw new Error('espresso-reserve-vault-set hash mismatch');
  }
  const rebuilt = buildEspressoReserveVaultSet({
    network: vaultSet.core.network,
    observedAtHeight: vaultSet.core.observedAtHeight,
    vaults: vaultSet.vaults
  });
  if (rebuilt.vaultSetHash !== vaultSet.vaultSetHash || stableStringify(rebuilt.core) !== stableStringify(vaultSet.core)) {
    throw new Error('espresso-reserve-vault-set contents do not match committed summary');
  }
  return {
    reservedSats: BigInt(rebuilt.reservedSats),
    vaultSetHash: rebuilt.vaultSetHash,
    countedVaultCount: rebuilt.core.countedVaultCount,
    rejectedVaultCount: rebuilt.core.rejectedVaultCount
  };
}

module.exports = {
  BITCOIN_ESPRESSO_NETWORKS,
  STANDARD_P2WSH_LIMITS,
  CONSENSUS_MINER_DIRECT_P2WSH_LIMITS,
  NETWORK_GENESIS_HASHES,
  NETWORK_POW_LIMIT_BITS,
  UTXOREF_AUTHORIZATION_PROFILES,
  normalizeEspressoNetwork,
  getAuthorizationProfile,
  listAuthorizationProfiles,
  p2wshScriptPubKeyFromWitnessScriptHex,
  buildEspressoVaultPolicyDigest,
  buildEspressoReserveVaultManifest,
  verifyEspressoReserveVaultManifest,
  buildEspressoReserveVaultSet,
  reservedSatsFromEspressoReserveVaultSet
};
