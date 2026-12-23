/**
 * UTXORef V2 / V3 Pure-CPU WHIR 6-Proof Verifier Configuration & Cross-Proof Linkage Checker.
 *
 * Bridges TradeLayer-Rust PR #164 (`tl/oracle-ed25519-{top,bot}/v2`, `tl/chain-freshness/v2`,
 * `tl/block-inclusion/v2`, `tl/general-block-redemption/v2`, `tl/clearing-inclusion/v3`,
 * `tl/clearing-settlement/v3`) and EspressoVM (`shz/espresso-release-pqgc05/v1`) into UTXORef
 * with zero external npm dependencies.
 *
 * All qualification flags remain strictly false / UNVERIFIED.
 * Public broadcast is unconditionally forbidden (`allowPublicBroadcast: false`).
 */

'use strict';

const crypto = require('crypto');
const {
  NETWORK_GENESIS_HASHES,
  NETWORK_POW_LIMIT_BITS,
  normalizeEspressoNetwork
} = require('./utxoref_v2_espresso_profile');

const ESPRESSO_RELEASE_VK_PIN = 'ee146cd80b0ec03b78ecbcbb0c86dfcfcb524f65507dbc104b7f5a4e5d9eb39a';
const WHIR_PROFILE_ID = 'r1_f6_4_p16';
const WHIR_SOUNDNESS_REGIME = 'JohnsonBound';

// Official Bitcoin Core 31.1 BIP94 Testnet4 genesis block header (80 bytes, nBits=0x1d00ffff).
const TESTNET4_GENESIS_HEADER_HEX =
  '01000000' +
  '0000000000000000000000000000000000000000000000000000000000000000' +
  '4e7b2b9128fe0291db0693af2ae418b767e657cd407e80cb1434221eaea7a07a' +
  '046f3566' +
  'ffff001d' +
  'bb0c7817';

const WHIR_V2_PROOF_SPECS = Object.freeze({
  oracle_top: Object.freeze({
    cli: 'oracle-ed25519-top',
    relationId: 'tl/oracle-ed25519-top/v2',
    vkPin: '7386109450732486866a09fc0eb2da434db5e68dcb8f7282c387c168978294e6',
    publicBytes: 160,
    witnessBytes: 226,
    constraints: 1831809
  }),
  oracle_bot: Object.freeze({
    cli: 'oracle-ed25519-bot',
    relationId: 'tl/oracle-ed25519-bot/v2',
    vkPin: '08da03051d1982edde7df1bdd61f894594fa12a7473325ad047014df1980b1b5',
    publicBytes: 32,
    witnessBytes: 438,
    constraints: 1488209
  }),
  chain_freshness: Object.freeze({
    cli: 'chain-freshness',
    relationId: 'tl/chain-freshness/v2',
    vkPin: '7f0b94a72ade96e44afabe251752ac0df12cef496686c1ff5590923388e7fbd2',
    publicBytes: 240,
    witnessBytes: 1282,
    constraints: 1545477
  }),
  block_inclusion: Object.freeze({
    cli: 'block-inclusion',
    relationId: 'tl/block-inclusion/v2',
    vkPin: '4cc01dd95fb817c22606083958e1afbe84685bf730df96c0ff4106cde069712b',
    publicBytes: 252,
    witnessBytes: 1713,
    constraints: 2030542
  }),
  block_state: Object.freeze({
    cli: 'block-state',
    relationId: 'tl/general-block-redemption/v2',
    vkPin: '384c24ccf783de48681d4368c3e4d7779955a816c8e3ff3d4f9cb287e220287d',
    publicBytes: 678,
    witnessBytes: 1011,
    constraints: 2087395
  })
});

const WHIR_V3_PROOF_SPECS = Object.freeze({
  oracle_top: WHIR_V2_PROOF_SPECS.oracle_top,
  oracle_bot: WHIR_V2_PROOF_SPECS.oracle_bot,
  chain_freshness: WHIR_V2_PROOF_SPECS.chain_freshness,
  clearing_inclusion: Object.freeze({
    cli: 'clearing-inclusion',
    relationId: 'tl/clearing-inclusion/v3',
    vkPin: '701bfdba724c54f1184c73acf235e49f91eba823ed8e3a6ad378bcd246d95e46',
    publicBytes: 252,
    witnessBytes: 1713,
    constraints: 2032420
  }),
  clearing_settlement: Object.freeze({
    cli: 'clearing-settlement',
    relationId: 'tl/clearing-settlement/v3',
    vkPin: 'cc48cbe938cafd7474d7c6140db9a012e0262b0058b85cdc03ffe9bfaef841f4',
    publicBytes: 677,
    witnessBytes: 1011,
    constraints: 2047057
  })
});

const WHIR_V2_PROOF_ORDER = Object.freeze([
  'oracle_top',
  'oracle_bot',
  'chain_freshness',
  'block_inclusion',
  'block_state'
]);

const WHIR_V3_PROOF_ORDER = Object.freeze([
  'oracle_top',
  'oracle_bot',
  'chain_freshness',
  'clearing_inclusion',
  'clearing_settlement'
]);

function sha256(buf) {
  return crypto.createHash('sha256').update(buf).digest();
}

function sha256d(buf) {
  return sha256(sha256(buf));
}

function compactBitsToTarget(nbits) {
  const n = Number(nbits) >>> 0;
  const size = (n >>> 24) & 0xff;
  const mant = n & 0x007fffff;
  if ((n & 0x00800000) !== 0 || size < 4 || size > 32 || mant === 0) {
    throw new Error(`invalid compact target 0x${n.toString(16).padStart(8, '0')}`);
  }
  const m2 = (mant >>> 16) & 0xff;
  const m1 = (mant >>> 8) & 0xff;
  if (m2 === 0 && m1 < 0x80) {
    throw new Error(`non-canonical compact target 0x${n.toString(16).padStart(8, '0')}`);
  }
  return BigInt(mant) << BigInt(8 * (size - 3));
}

function leBufToBigInt(buf) {
  let out = 0n;
  for (let i = buf.length - 1; i >= 0; i--) {
    out = (out << 8n) | BigInt(buf[i]);
  }
  return out;
}

function verifyTestnet4HeaderPowCompatible(headerHex) {
  const raw = Buffer.from(String(headerHex || ''), 'hex');
  if (raw.length !== 80) {
    throw new Error(`expected 80-byte header, got ${raw.length}`);
  }
  const nbits = raw.readUInt32LE(72);
  const target = compactBitsToTarget(nbits);
  const testnet4Limit = compactBitsToTarget(NETWORK_POW_LIMIT_BITS['bitcoin-testnet4']);
  const signetLimit = compactBitsToTarget(NETWORK_POW_LIMIT_BITS['bitcoin-signet']);
  const hashLe = sha256d(raw);
  const hashInt = leBufToBigInt(hashLe);
  return {
    blockHash: Buffer.from(hashLe).reverse().toString('hex'),
    nbitsHex: nbits.toString(16).padStart(8, '0'),
    targetWithinTestnet4Limit: target <= testnet4Limit,
    targetWithinSignetCircuitLimit: target <= signetLimit,
    powValid: hashInt <= target
  };
}

function buildTestnet4WhirVerifierConfig(opts = {}) {
  if (opts.allowPublicBroadcast === true) {
    throw new Error('public broadcast is forbidden in non-qualified research/audit mode');
  }
  const verifierBinSha256 = String(opts.verifierBinSha256 || '').toLowerCase();
  const generalProofBinSha256 = String(opts.generalProofBinSha256 || '').toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(verifierBinSha256) || !/^[0-9a-f]{64}$/.test(generalProofBinSha256)) {
    throw new Error('verifierBinSha256 and generalProofBinSha256 must be 32-byte lowercase hex');
  }
  const pinnedVks = {
    espresso: {
      relationId: 'shz/espresso-release-pqgc05/v1',
      vkSha256: ESPRESSO_RELEASE_VK_PIN
    }
  };
  for (const k of WHIR_V3_PROOF_ORDER) {
    const s = WHIR_V3_PROOF_SPECS[k];
    pinnedVks[k] = {
      relationId: s.relationId,
      vkSha256: s.vkPin,
      publicBytes: s.publicBytes,
      witnessBytes: s.witnessBytes,
      constraints: s.constraints
    };
  }
  return {
    schema: 'utxoref-whir-testnet4-verifier-config/v1',
    profileId: 'utxoref-espresso-whir-clearing-v3',
    targetNetwork: 'bitcoin-testnet4',
    testnet4GenesisHash: NETWORK_GENESIS_HASHES['bitcoin-testnet4'],
    testnet4PowLimitBits: NETWORK_POW_LIMIT_BITS['bitcoin-testnet4'].toString(16).padStart(8, '0'),
    bech32Hrp: 'tb',
    allowPublicBroadcast: false,
    segwitStandardRelay: {
      acceptnonstdtxn: 0,
      vaultScriptProfile: 'segwit-p2wsh-tags-v1',
      opReturnMarkerSats: 0,
      opReturnMarkerBytes: 34,
      opReturnOpcode: 'OP_RETURN PUSH32 <redemption_event_v2>',
      unsignedWithdrawalBytes: 209,
      mempoolRelayMethod: 'testmempoolaccept+sendrawtransaction+generatetoaddress'
    },
    verifier: {
      profileId: WHIR_PROFILE_ID,
      soundnessRegime: WHIR_SOUNDNESS_REGIME,
      strictInteractiveMinBits: 96,
      pureCpuZeroCuda: true,
      maxCachedVks: 6,
      verifierBinSha256,
      generalProofBinSha256,
      pinnedVks
    },
    productionQualified: false
  };
}

function _parsePublicBuffers(publicHex, order, specs) {
  const pubs = {};
  for (const k of order) {
    const hx = publicHex && publicHex[k];
    if (typeof hx !== 'string' || !/^[0-9a-f]+$/.test(hx)) {
      return { ok: false, reason: `missing or non-hex public record for ${k}` };
    }
    const buf = Buffer.from(hx, 'hex');
    if (buf.length !== specs[k].publicBytes) {
      return { ok: false, reason: `${k} public length ${buf.length} != ${specs[k].publicBytes}` };
    }
    pubs[k] = buf;
  }
  return { ok: true, pubs };
}

function _eqSlice(a, a0, a1, b, b0, b1) {
  return a.subarray(a0, a1).equals(b.subarray(b0, b1));
}

function verifyWhirCrossProofLinkageV2(publicHex) {
  const parsed = _parsePublicBuffers(publicHex, WHIR_V2_PROOF_ORDER, WHIR_V2_PROOF_SPECS);
  if (!parsed.ok) return parsed;
  const p = parsed.pubs;
  const checks = [
    ['oracle_handoff_digest', _eqSlice(p.oracle_top, 128, 160, p.oracle_bot, 0, 32)],
    ['attestation_root', _eqSlice(p.oracle_top, 32, 64, p.block_state, 364, 396)],
    ['checkpoint_digest', _eqSlice(p.oracle_top, 64, 96, p.block_state, 404, 436)],
    ['statement_digest', _eqSlice(p.oracle_top, 96, 128, p.block_state, 436, 468)],
    ['deposit_merkle_root', _eqSlice(p.chain_freshness, 176, 208, p.block_inclusion, 0, 32)],
    ['checkpoint_merkle_root', _eqSlice(p.chain_freshness, 208, 240, p.block_inclusion, 32, 64)],
    ['prev_height_and_hash', _eqSlice(p.chain_freshness, 40, 80, p.block_state, 188, 228)],
    ['checkpoint_height_and_hash', _eqSlice(p.chain_freshness, 80, 120, p.block_state, 260, 300)],
    ['expiry_height', _eqSlice(p.chain_freshness, 164, 172, p.block_state, 396, 404)],
    ['tx_locktime_210b', _eqSlice(p.chain_freshness, 172, 176, p.block_state, 674, 678)],
    ['funding_coins', _eqSlice(p.block_inclusion, 64, 220, p.block_state, 0, 156)],
    ['block_tx_batch_digest', _eqSlice(p.block_inclusion, 220, 252, p.block_state, 332, 364)]
  ];
  for (const [label, ok] of checks) {
    if (!ok) return { ok: false, reason: `v2 cross-proof linkage mismatch: ${label}` };
  }
  return { ok: true, mode: 'signet_general_v2', checksPassed: checks.length };
}

function verifyWhirCrossProofLinkageV3(publicHex) {
  const parsed = _parsePublicBuffers(publicHex, WHIR_V3_PROOF_ORDER, WHIR_V3_PROOF_SPECS);
  if (!parsed.ok) return parsed;
  const p = parsed.pubs;
  const checks = [
    ['oracle_handoff_digest', _eqSlice(p.oracle_top, 128, 160, p.oracle_bot, 0, 32)],
    ['attestation_root', _eqSlice(p.oracle_top, 32, 64, p.clearing_settlement, 364, 396)],
    ['checkpoint_digest', _eqSlice(p.oracle_top, 64, 96, p.clearing_settlement, 404, 436)],
    ['statement_digest', _eqSlice(p.oracle_top, 96, 128, p.clearing_settlement, 436, 468)],
    ['deposit_merkle_root', _eqSlice(p.chain_freshness, 176, 208, p.clearing_inclusion, 0, 32)],
    ['checkpoint_merkle_root', _eqSlice(p.chain_freshness, 208, 240, p.clearing_inclusion, 32, 64)],
    ['prev_height_and_hash', _eqSlice(p.chain_freshness, 40, 80, p.clearing_settlement, 188, 228)],
    ['checkpoint_height_and_hash', _eqSlice(p.chain_freshness, 80, 120, p.clearing_settlement, 260, 300)],
    ['expiry_height', _eqSlice(p.chain_freshness, 164, 172, p.clearing_settlement, 396, 404)],
    ['tx_locktime_209b', _eqSlice(p.chain_freshness, 172, 176, p.clearing_settlement, 673, 677)],
    ['funding_coins', _eqSlice(p.clearing_inclusion, 64, 220, p.clearing_settlement, 0, 156)],
    ['block_tx_batch_digest', _eqSlice(p.clearing_inclusion, 220, 252, p.clearing_settlement, 332, 364)]
  ];
  for (const [label, ok] of checks) {
    if (!ok) return { ok: false, reason: `v3 cross-proof linkage mismatch: ${label}` };
  }
  return { ok: true, mode: 'testnet_clearing_v3', checksPassed: checks.length };
}

function verifyWhirClearingReportV3(report, bundle, chainVerification, proofVerification) {
  if (!report || report.mode !== 'testnet_clearing_v3' || report.status !== 'PASS') {
    return { ok: false, reason: 'invalid v3 clearing report status or mode' };
  }
  if (!report.qualification || Object.values(report.qualification).some((v) => v !== false)) {
    return { ok: false, reason: 'report overclaimed qualification flags' };
  }
  if (report.testnet4_verifier_config?.allow_public_broadcast !== false) {
    return { ok: false, reason: 'public broadcast must remain disabled' };
  }
  if (
    !report.settlement
    || report.settlement.mempool_accepted !== true
    || report.settlement.mining_method !== 'mempool_generatetoaddress'
  ) {
    return { ok: false, reason: 'v3 clearing withdrawal was not accepted via standard mempool relay' };
  }
  const sess = report.clearing?.session;
  if (
    !sess
    || sess.openPositionsAfterClose !== 0
    || sess.lockedMarginAfterClose !== 0
    || sess.unfundedLossAtoms !== 0
    || sess.conservationVerified !== true
  ) {
    return { ok: false, reason: 'EconomicState clearing session invariants failed' };
  }
  const link = verifyWhirCrossProofLinkageV3(bundle?.public_hex);
  if (!link.ok) return link;

  // Bind oracle_top[0..32] genesis hash to declared network genesis hash:
  let expectedGenesis = null;
  if (report.network) {
    try {
      expectedGenesis = NETWORK_GENESIS_HASHES[normalizeEspressoNetwork(report.network)];
    } catch (err) {
      return { ok: false, reason: err.message };
    }
    const oracleTopGenesis = String(bundle.public_hex.oracle_top || '').slice(0, 64).toLowerCase();
    if (
      String(report.genesis_hash || '').toLowerCase() !== expectedGenesis
      || oracleTopGenesis !== expectedGenesis
    ) {
      return { ok: false, reason: 'oracle_top genesis hash mismatch against declared network' };
    }
  }

  // Authenticate the 6th proof (`shz/espresso-release-pqgc05/v1`) AND 3-signer unanimity:
  const signerRoles = ['guardian0', 'guardian1', 'pqsb'];
  const unsignedHashes = new Set();
  const fingerprints = new Set();
  const espressoRecords = new Set();
  const policyDigests = new Set();
  for (const role of signerRoles) {
    const signer = report.signers?.[role];
    if (!signer || signer.releases !== 1) {
      return { ok: false, reason: `signer ${role} missing or did not record single release` };
    }
    const esp = signer.receipt;
    if (
      !esp
      || esp.relation_id !== 'shz/espresso-release-pqgc05/v1'
      || esp.vk_sha256 !== ESPRESSO_RELEASE_VK_PIN
      || esp.profile_id !== WHIR_PROFILE_ID
      || esp.soundness_assumption !== WHIR_SOUNDNESS_REGIME
      || esp.status !== 'accepted'
      || esp.honest_verdict !== 'accepted'
      || esp.backend !== 'pure-cpu-verifier'
      || Number(esp.classical_security_bits) < 96
      || esp.honesty?.custody_authorized !== false
      || esp.honesty?.bitvm3_onchain_verified !== false
      || esp.honesty?.pure_cpu_verifier_zero_cuda !== true
      || esp.honesty?.vk_authenticated !== true
    ) {
      return { ok: false, reason: `signer ${role} 6th-proof espresso release verification failed` };
    }
    if (!report.whir_record_sha256 || signer.record_sha256 !== report.whir_record_sha256) {
      return { ok: false, reason: `signer ${role} espresso record_sha256 mismatch` };
    }
    if (!signer.unsigned_sha256 || !signer.fingerprint || !signer.policy_sha256) {
      return { ok: false, reason: `signer ${role} missing binding digests` };
    }
    unsignedHashes.add(signer.unsigned_sha256);
    fingerprints.add(signer.fingerprint);
    espressoRecords.add(signer.record_sha256);
    policyDigests.add(signer.policy_sha256);
  }
  if (unsignedHashes.size !== 1 || fingerprints.size !== 1 || espressoRecords.size !== 1) {
    return { ok: false, reason: 'signers failed unanimity on unsigned_sha256, fingerprint, or espresso record' };
  }
  if (policyDigests.size !== signerRoles.length) {
    return { ok: false, reason: 'signers must hold distinct per-role policy digests' };
  }

  for (const k of WHIR_V3_PROOF_ORDER) {
    const spec = WHIR_V3_PROOF_SPECS[k];
    const meta = report.v3_proofs?.[k];
    if (!meta || meta.relation_id !== spec.relationId || meta.vk_sha256 !== spec.vkPin) {
      return { ok: false, reason: `v3 proof VK pin or relation mismatch for ${k}` };
    }
    const pubHash = sha256(Buffer.from(bundle.public_hex[k], 'hex')).toString('hex');
    if (meta.record_sha256 !== pubHash) {
      return { ok: false, reason: `v3 public record digest mismatch for ${k}` };
    }
    if (
      meta.strict_interactive_passed !== true
      || Number(meta.interactive_union_bound_bits) < 96
      || meta.parser_controls_rejected !== 16
    ) {
      return { ok: false, reason: `v3 soundness or parser gate failed for ${k}` };
    }
    for (const role of signerRoles) {
      const sReceipt = report.signers?.[role]?.v3_receipts?.[k];
      if (!sReceipt || sReceipt.vk_sha256 !== spec.vkPin || sReceipt.envelope_sha256 !== meta.envelope_sha256) {
        return { ok: false, reason: `signer ${role} v3 receipt mismatch for ${k}` };
      }
      if (sReceipt.honesty?.custody_authorized !== false) {
        return { ok: false, reason: `signer ${role} overclaimed custody_authorized` };
      }
    }
  }

  if (chainVerification) {
    if (
      chainVerification.status !== 'PASS'
      || chainVerification.mode !== 'testnet_clearing_v3'
      || chainVerification.wallet_enabled !== false
      || chainVerification.verifychain_level !== 4
      || chainVerification.mempool_standard_relay !== true
      || chainVerification.production_qualified !== false
      || chainVerification.txid !== report.settlement.txid
      || chainVerification.marker_sats !== 0
    ) {
      return { ok: false, reason: 'wallet-disabled chain verification receipt mismatch' };
    }
  }
  if (proofVerification) {
    if (
      proofVerification.status !== 'PASS'
      || proofVerification.mode !== 'testnet_clearing_v3'
      || proofVerification.cross_proof_public_linkage_verified !== true
      || proofVerification.production_qualified !== false
      || Number(proofVerification.negative_control_count) < 24
    ) {
      return { ok: false, reason: 'offline WHIR proof verification receipt mismatch' };
    }
  }

  return {
    ok: true,
    txid: report.settlement.txid,
    winnerPaidSats: report.settlement.winner_paid_sats,
    remainingSupplyAtoms: report.settlement.remaining_supply_atoms,
    residualVaultSats: report.settlement.residual_vault_backing_sats,
    linkageChecksPassed: link.checksPassed,
    productionQualified: false
  };
}

module.exports = {
  ESPRESSO_RELEASE_VK_PIN,
  WHIR_PROFILE_ID,
  WHIR_SOUNDNESS_REGIME,
  TESTNET4_GENESIS_HEADER_HEX,
  WHIR_V2_PROOF_SPECS,
  WHIR_V3_PROOF_SPECS,
  WHIR_V2_PROOF_ORDER,
  WHIR_V3_PROOF_ORDER,
  compactBitsToTarget,
  verifyTestnet4HeaderPowCompatible,
  buildTestnet4WhirVerifierConfig,
  verifyWhirCrossProofLinkageV2,
  verifyWhirCrossProofLinkageV3,
  verifyWhirClearingReportV3
};
