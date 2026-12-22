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

test('cross-verifies live TradeLayer-Rust V3 clearing & mempool-relay fixtures when sibling checkout is present', () => {
  const tlFixtures = path.resolve(__dirname, '..', '..', '..', '..', 'Spiral', 'tmp', 'TradeLayer-Rust', 'fixtures');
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
});

console.log(`\nPASS: ${passed} passed, ${failed} failed\n`);
if (failed > 0) process.exit(1);
