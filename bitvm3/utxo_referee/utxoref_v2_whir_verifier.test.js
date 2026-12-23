'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const {
  ESPRESSO_RELEASE_VK_PIN,
  TESTNET4_GENESIS_HEADER_HEX,
  WHIR_V2_PROOF_ORDER,
  WHIR_V2_PROOF_SPECS,
  WHIR_V3_PROOF_ORDER,
  WHIR_V3_PROOF_SPECS,
  buildTestnet4WhirVerifierConfig,
  compactBitsToTarget,
  verifyTestnet4HeaderPowCompatible,
  verifyWhirClearingReportV3,
  verifyWhirCrossProofLinkageV2,
  verifyWhirCrossProofLinkageV3
} = require('./utxoref_v2_whir_verifier');
const { NETWORK_GENESIS_HASHES } = require('./utxoref_v2_espresso_profile');

let passed = 0;
let failed = 0;

function test(name, fn) {
  try {
    fn();
    console.log(`  OK  ${name}`);
    passed++;
  } catch (err) {
    console.error(`  FAIL  ${name}: ${err.message}`);
    failed++;
  }
}

function makeConsistentPublicBundle(isV3) {
  const oracleTop = Buffer.alloc(160, 0x10);
  const oracleBot = Buffer.alloc(32, 0x00);
  const chainFresh = Buffer.alloc(240, 0x20);
  const incl = Buffer.alloc(252, 0x30);
  const state = Buffer.alloc(isV3 ? 677 : 678, 0x40);

  // Align all 12 cryptographic bridges:
  oracleTop.subarray(128, 160).copy(oracleBot, 0);
  oracleTop.subarray(32, 64).copy(state, 364); // attestation_root
  oracleTop.subarray(64, 96).copy(state, 404); // checkpoint_digest
  oracleTop.subarray(96, 128).copy(state, 436); // statement_digest
  chainFresh.subarray(176, 208).copy(incl, 0); // deposit_merkle_root
  chainFresh.subarray(208, 240).copy(incl, 32); // checkpoint_merkle_root
  chainFresh.subarray(40, 80).copy(state, 188); // prev_height + prev_hash
  chainFresh.subarray(80, 120).copy(state, 260); // ckpt_height + ckpt_hash
  chainFresh.subarray(164, 172).copy(state, 396); // expiry_height
  chainFresh.subarray(172, 176).copy(state, isV3 ? 673 : 674); // tx_locktime
  incl.subarray(64, 220).copy(state, 0); // deposit + guardian coins
  incl.subarray(220, 252).copy(state, 332); // block_tx_batch_digest

  if (isV3) {
    return {
      oracle_top: oracleTop.toString('hex'),
      oracle_bot: oracleBot.toString('hex'),
      chain_freshness: chainFresh.toString('hex'),
      clearing_inclusion: incl.toString('hex'),
      clearing_settlement: state.toString('hex')
    };
  }
  return {
    oracle_top: oracleTop.toString('hex'),
    oracle_bot: oracleBot.toString('hex'),
    chain_freshness: chainFresh.toString('hex'),
    block_inclusion: incl.toString('hex'),
    block_state: state.toString('hex')
  };
}

console.log('\n=== UTXORef V2/V3 WHIR Verifier & Testnet4 Profile Tests ===\n');

test('validates real Bitcoin Core 31.1 BIP94 Testnet4 genesis header PoW compatibility', () => {
  const res = verifyTestnet4HeaderPowCompatible(TESTNET4_GENESIS_HEADER_HEX);
  assert.strictEqual(res.blockHash, NETWORK_GENESIS_HASHES['bitcoin-testnet4']);
  assert.strictEqual(res.nbitsHex, '1d00ffff');
  assert.strictEqual(res.powValid, true);
  assert.strictEqual(res.targetWithinTestnet4Limit, true);
  assert.strictEqual(res.targetWithinSignetCircuitLimit, true);

  // Non-canonical nBits must throw
  assert.throws(() => compactBitsToTarget(0x1f000377), /non-canonical/);
  assert.throws(() => compactBitsToTarget(0x1d80ffff), /invalid compact/);
});

test('builds Testnet4 WHIR verifier config with 6 pinned VKs and forbids public broadcast', () => {
  const cfg = buildTestnet4WhirVerifierConfig({
    verifierBinSha256: '11'.repeat(32),
    generalProofBinSha256: '22'.repeat(32),
    allowPublicBroadcast: false
  });
  assert.strictEqual(cfg.targetNetwork, 'bitcoin-testnet4');
  assert.strictEqual(cfg.allowPublicBroadcast, false);
  assert.strictEqual(cfg.productionQualified, false);
  assert.strictEqual(cfg.segwitStandardRelay.opReturnMarkerSats, 0);
  assert.strictEqual(cfg.segwitStandardRelay.unsignedWithdrawalBytes, 209);
  assert.strictEqual(cfg.verifier.pinnedVks.espresso.vkSha256, ESPRESSO_RELEASE_VK_PIN);
  assert.strictEqual(Object.keys(cfg.verifier.pinnedVks).length, 6);
  for (const k of WHIR_V3_PROOF_ORDER) {
    assert.strictEqual(cfg.verifier.pinnedVks[k].vkSha256, WHIR_V3_PROOF_SPECS[k].vkPin);
    assert.ok(WHIR_V3_PROOF_SPECS[k].constraints <= 2 ** 21);
  }
  for (const k of WHIR_V2_PROOF_ORDER) {
    assert.ok(WHIR_V2_PROOF_SPECS[k].constraints <= 2 ** 21);
  }

  assert.throws(
    () =>
      buildTestnet4WhirVerifierConfig({
        verifierBinSha256: '11'.repeat(32),
        generalProofBinSha256: '22'.repeat(32),
        allowPublicBroadcast: true
      }),
    /public broadcast is forbidden/
  );
});

test('verifies all 12 cross-proof linkages for both V2 and V3 and rejects every single bridge tamper', () => {
  const v2Pubs = makeConsistentPublicBundle(false);
  const v2Res = verifyWhirCrossProofLinkageV2(v2Pubs);
  assert.strictEqual(v2Res.ok, true);
  assert.strictEqual(v2Res.checksPassed, 12);

  const v3Pubs = makeConsistentPublicBundle(true);
  const v3Res = verifyWhirCrossProofLinkageV3(v3Pubs);
  assert.strictEqual(v3Res.ok, true);
  assert.strictEqual(v3Res.checksPassed, 12);

  // Flip one byte in each of the 12 V3 bridges and confirm fail-closed rejection:
  const tamperPoints = [
    ['oracle_bot', 0],
    ['oracle_top', 32],
    ['oracle_top', 64],
    ['oracle_top', 96],
    ['clearing_inclusion', 0],
    ['clearing_inclusion', 32],
    ['clearing_settlement', 188],
    ['clearing_settlement', 260],
    ['clearing_settlement', 396],
    ['clearing_settlement', 673],
    ['clearing_settlement', 0],
    ['clearing_settlement', 332]
  ];
  for (const [key, off] of tamperPoints) {
    const bad = { ...v3Pubs };
    const buf = Buffer.from(bad[key], 'hex');
    buf[off] ^= 0x01;
    bad[key] = buf.toString('hex');
    const r = verifyWhirCrossProofLinkageV3(bad);
    assert.strictEqual(r.ok, false, `expected tamper at ${key}[${off}] to fail`);
  }
});

test('enforces 6th-proof Espresso binding, 3-signer unanimity, genesis binding, and >=96-bit soundness on synthetic V3 reports', () => {
  const crypto = require('crypto');
  const sha = (hex) => crypto.createHash('sha256').update(Buffer.from(hex, 'hex')).digest('hex');
  const v3Pubs = makeConsistentPublicBundle(true);
  // Align oracle_top[0..32] to Signet genesis hash:
  const signetGenesis = NETWORK_GENESIS_HASHES['bitcoin-signet'];
  v3Pubs.oracle_top = signetGenesis + v3Pubs.oracle_top.slice(64);
  const bundle = { public_hex: v3Pubs };
  const whirRec = 'ab'.repeat(32);

  const v3Proofs = {};
  const v3Receipts = {};
  for (const k of WHIR_V3_PROOF_ORDER) {
    const spec = WHIR_V3_PROOF_SPECS[k];
    const envSha = crypto.createHash('sha256').update(`env:${k}`).digest('hex');
    v3Proofs[k] = {
      relation_id: spec.relationId,
      vk_sha256: spec.vkPin,
      record_sha256: sha(v3Pubs[k]),
      envelope_sha256: envSha,
      strict_interactive_passed: true,
      interactive_union_bound_bits: 112,
      parser_controls_rejected: 16
    };
    v3Receipts[k] = {
      vk_sha256: spec.vkPin,
      envelope_sha256: envSha,
      honesty: { custody_authorized: false }
    };
  }
  const makeSigner = (role, policyByte) => ({
    role,
    releases: 1,
    unsigned_sha256: '11'.repeat(32),
    fingerprint: '22'.repeat(32),
    record_sha256: whirRec,
    policy_sha256: policyByte.repeat(32),
    receipt: {
      relation_id: 'shz/espresso-release-pqgc05/v1',
      vk_sha256: ESPRESSO_RELEASE_VK_PIN,
      profile_id: 'r1_f6_4_p16',
      soundness_assumption: 'JohnsonBound',
      status: 'accepted',
      honest_verdict: 'accepted',
      backend: 'pure-cpu-verifier',
      classical_security_bits: 116,
      honesty: {
        custody_authorized: false,
        bitvm3_onchain_verified: false,
        pure_cpu_verifier_zero_cuda: true,
        vk_authenticated: true
      }
    },
    v3_receipts: v3Receipts
  });
  const baseReport = {
    mode: 'testnet_clearing_v3',
    status: 'PASS',
    network: 'signet',
    genesis_hash: signetGenesis,
    whir_record_sha256: whirRec,
    qualification: { production_qualified: false, custody_authorized: false },
    testnet4_verifier_config: { allow_public_broadcast: false },
    settlement: {
      txid: 'ee'.repeat(32),
      mempool_accepted: true,
      mining_method: 'mempool_generatetoaddress',
      winner_paid_sats: 595000,
      remaining_supply_atoms: 395000,
      residual_vault_backing_sats: 402500
    },
    clearing: {
      session: {
        openPositionsAfterClose: 0,
        lockedMarginAfterClose: 0,
        unfundedLossAtoms: 0,
        conservationVerified: true
      }
    },
    v3_proofs: v3Proofs,
    signers: {
      guardian0: makeSigner('guardian0', 'a1'),
      guardian1: makeSigner('guardian1', 'b2'),
      pqsb: makeSigner('pqsb', 'c3')
    }
  };
  assert.strictEqual(verifyWhirClearingReportV3(baseReport, bundle).ok, true);

  // 1. Bad 6th-proof Espresso VK pin rejected
  const r1 = JSON.parse(JSON.stringify(baseReport));
  r1.signers.pqsb.receipt.vk_sha256 = '00'.repeat(32);
  assert.strictEqual(verifyWhirClearingReportV3(r1, bundle).ok, false);

  // 2. Non-unanimous unsigned_sha256 rejected
  const r2 = JSON.parse(JSON.stringify(baseReport));
  r2.signers.guardian1.unsigned_sha256 = '99'.repeat(32);
  assert.strictEqual(verifyWhirClearingReportV3(r2, bundle).ok, false);

  // 3. Duplicate policy_sha256 across signers rejected
  const r3 = JSON.parse(JSON.stringify(baseReport));
  r3.signers.guardian1.policy_sha256 = r3.signers.guardian0.policy_sha256;
  assert.strictEqual(verifyWhirClearingReportV3(r3, bundle).ok, false);

  // 4. Wrong oracle_top[0..32] genesis hash rejected
  const b4 = JSON.parse(JSON.stringify(bundle));
  b4.public_hex.oracle_top = 'ff'.repeat(32) + b4.public_hex.oracle_top.slice(64);
  assert.strictEqual(verifyWhirClearingReportV3(baseReport, b4).ok, false);

  // 5. Soundness < 96 bits rejected
  const r5 = JSON.parse(JSON.stringify(baseReport));
  r5.v3_proofs.oracle_top.interactive_union_bound_bits = 80;
  assert.strictEqual(verifyWhirClearingReportV3(r5, bundle).ok, false);

  // 6. GPU / non-CPU Espresso backend rejected
  const r6 = JSON.parse(JSON.stringify(baseReport));
  r6.signers.guardian0.receipt.honesty.pure_cpu_verifier_zero_cuda = false;
  assert.strictEqual(verifyWhirClearingReportV3(r6, bundle).ok, false);
});

test('cross-verifies live TradeLayer-Rust V3 clearing & mempool-relay fixtures when sibling checkout is present', () => {
  const tlFixtures = process.env.TL_RUST_FIXTURES_DIR
    ? path.resolve(process.env.TL_RUST_FIXTURES_DIR)
    : path.resolve(__dirname, '..', '..', '..', '..', 'Spiral', 'tmp', 'TradeLayer-Rust', 'fixtures');
  const repPath = path.join(tlFixtures, 'testnet_clearing_v3_report.json');
  if (!fs.existsSync(repPath)) {
    console.log('    (sibling TradeLayer-Rust fixtures not present in this environment; skipped live cross-check)');
    return;
  }
  const report = JSON.parse(fs.readFileSync(repPath, 'utf8'));
  const bundle = JSON.parse(fs.readFileSync(path.join(tlFixtures, 'testnet_clearing_v3_bundle.json'), 'utf8'));
  const chainVer = JSON.parse(fs.readFileSync(path.join(tlFixtures, 'testnet_clearing_v3_chain_verification.json'), 'utf8'));
  const proofVer = JSON.parse(fs.readFileSync(path.join(tlFixtures, 'testnet_clearing_v3_verification.json'), 'utf8'));

  const res = verifyWhirClearingReportV3(report, bundle, chainVer, proofVer);
  assert.strictEqual(res.ok, true, res.reason);
  assert.strictEqual(res.winnerPaidSats, 595000);
  assert.strictEqual(res.remainingSupplyAtoms, 395000);
  assert.strictEqual(res.residualVaultSats, 402500);
  assert.strictEqual(res.linkageChecksPassed, 12);
  assert.strictEqual(res.productionQualified, false);

  // Tampering a VK pin or flipping qualification flag MUST fail closed:
  const badRep = JSON.parse(JSON.stringify(report));
  badRep.v3_proofs.clearing_settlement.vk_sha256 = '00'.repeat(32);
  assert.strictEqual(verifyWhirClearingReportV3(badRep, bundle, chainVer, proofVer).ok, false);

  const overclaim = JSON.parse(JSON.stringify(report));
  overclaim.qualification.production_qualified = true;
  assert.strictEqual(verifyWhirClearingReportV3(overclaim, bundle, chainVer, proofVer).ok, false);

  // Tampering the 6th proof (Espresso release VK pin) MUST fail closed:
  const badEsp = JSON.parse(JSON.stringify(report));
  badEsp.signers.pqsb.receipt.vk_sha256 = '00'.repeat(32);
  assert.strictEqual(verifyWhirClearingReportV3(badEsp, bundle, chainVer, proofVer).ok, false);

  // Diverging signer unsigned_sha256 (breaking 3-signer unanimity) MUST fail closed:
  const badUnanimity = JSON.parse(JSON.stringify(report));
  badUnanimity.signers.guardian1.unsigned_sha256 = 'ff'.repeat(32);
  assert.strictEqual(verifyWhirClearingReportV3(badUnanimity, bundle, chainVer, proofVer).ok, false);

  // Wrong oracle_top[0..32] genesis hash MUST fail closed:
  const badGen = JSON.parse(JSON.stringify(bundle));
  badGen.public_hex.oracle_top = 'ff'.repeat(32) + badGen.public_hex.oracle_top.slice(64);
  assert.strictEqual(verifyWhirClearingReportV3(report, badGen, chainVer, proofVer).ok, false);

  // Weak interactive soundness bits (< 96) MUST fail closed:
  const weakBits = JSON.parse(JSON.stringify(report));
  weakBits.v3_proofs.oracle_top.interactive_union_bound_bits = 80;
  assert.strictEqual(verifyWhirClearingReportV3(weakBits, bundle, chainVer, proofVer).ok, false);
});

console.log(`\nPASS: ${passed} passed, ${failed} failed\n`);
if (failed > 0) process.exit(1);
