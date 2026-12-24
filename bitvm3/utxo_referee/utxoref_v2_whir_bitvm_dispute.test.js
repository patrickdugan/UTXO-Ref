'use strict';

const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const a = require('./tradelayer_dlc_adaptor_sig');
const { NETWORK_GENESIS_HASHES } = require('./utxoref_v2_espresso_profile');
const {
  ESPRESSO_RELEASE_VK_PIN,
  WHIR_V3_PROOF_ORDER,
  WHIR_V3_PROOF_SPECS,
  verifyWhirClearingReportV3
} = require('./utxoref_v2_whir_verifier');
const {
  KOALABEAR_P,
  WHIR_V3_BRIDGES,
  evaluateGates,
  koalaBearFoldEval,
  checkKoalaBearFoldTuple,
  extractWhirV3ClaimBinding,
  buildWhirLinkageCircuitV3,
  buildKoalaBearFoldCircuit,
  deriveKoalaBearFoldExpectedInputs,
  buildWhirBitvmAssertionTemplate,
  buildWhirBitvmClaimSession,
  selectWhirFraudEvidence,
  countSpendableDisproveLeaves,
  buildWhirBitvmDisproveTx,
  verifyWhirBitvmDisproveTx,
  buildWhirBitvmTimeoutSettlementTx,
  verifyWhirBitvmTimeoutSettlementTx,
  computeFullWhirL1EngineeringBudget
} = require('./utxoref_v2_whir_bitvm_dispute');
const { assertCleanScrubbedJson } = require('./utxoref_v2_whir_bitvm_regtest_e2e');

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

const OP_SECRET = 0x11223344556677889900aabbccddeeff11223344556677889900aabbccddeeffn;
const CH_SECRET = 0xffeeddccbbaa00998877665544332211ffeeddccbbaa00998877665544332211n;
const OP_XONLY = a.xOnlyPubkey(OP_SECRET).toString('hex');
const CH_XONLY = a.xOnlyPubkey(CH_SECRET).toString('hex');
const DEST_SPK = '0014' + '42'.repeat(20);
const MOCK_OUTPOINT = { txid: 'aa'.repeat(32), vout: 0, amountSats: '100000' };

function makeSyntheticV3ReportAndBundle() {
  const sha = (hex) => crypto.createHash('sha256').update(Buffer.from(hex, 'hex')).digest('hex');
  const oracleTop = Buffer.alloc(160, 0x10);
  const oracleBot = Buffer.alloc(32, 0x00);
  const chainFresh = Buffer.alloc(240, 0x20);
  const incl = Buffer.alloc(252, 0x30);
  const state = Buffer.alloc(677, 0x40);

  const signetGenesis = NETWORK_GENESIS_HASHES['bitcoin-signet'];
  Buffer.from(signetGenesis, 'hex').copy(oracleTop, 0);

  // Align all 12 WHIR V3 cross-proof bridges:
  oracleTop.subarray(128, 160).copy(oracleBot, 0);
  oracleTop.subarray(32, 64).copy(state, 364);
  oracleTop.subarray(64, 96).copy(state, 404);
  oracleTop.subarray(96, 128).copy(state, 436);
  chainFresh.subarray(176, 208).copy(incl, 0);
  chainFresh.subarray(208, 240).copy(incl, 32);
  chainFresh.subarray(40, 80).copy(state, 188);
  chainFresh.subarray(80, 120).copy(state, 260);
  chainFresh.subarray(164, 172).copy(state, 396);
  chainFresh.subarray(172, 176).copy(state, 673);
  incl.subarray(64, 220).copy(state, 0);
  incl.subarray(220, 252).copy(state, 332);

  const publicHex = {
    oracle_top: oracleTop.toString('hex'),
    oracle_bot: oracleBot.toString('hex'),
    chain_freshness: chainFresh.toString('hex'),
    clearing_inclusion: incl.toString('hex'),
    clearing_settlement: state.toString('hex')
  };
  const bundle = { public_hex: publicHex };
  const whirRec = 'ab'.repeat(32);

  const v3Proofs = {};
  const v3Receipts = {};
  for (const k of WHIR_V3_PROOF_ORDER) {
    const spec = WHIR_V3_PROOF_SPECS[k];
    const envSha = crypto.createHash('sha256').update(`env:${k}`).digest('hex');
    v3Proofs[k] = {
      relation_id: spec.relationId,
      vk_sha256: spec.vkPin,
      record_sha256: sha(publicHex[k]),
      envelope_sha256: envSha,
      strict_interactive_passed: true,
      interactive_union_bound_bits: 100.35,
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

  const report = {
    mode: 'testnet_clearing_v3',
    status: 'PASS',
    network: 'signet',
    genesis_hash: signetGenesis,
    statement_digest: oracleTop.subarray(96, 128).toString('hex'),
    checkpoint_digest: oracleTop.subarray(64, 96).toString('hex'),
    whir_record_sha256: whirRec,
    qualification: {
      production_qualified: false,
      custody_authorized: false,
      bitvm3_onchain_verified: false
    },
    testnet4_verifier_config: { allow_public_broadcast: false },
    statement: {
      ordered_payout_vector_hash_v2: 'cc'.repeat(32),
      fee_sats: 2500
    },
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
  assert.strictEqual(verifyWhirClearingReportV3(report, bundle).ok, true);
  return { report, bundle };
}

console.log('\n=== UTXORef WHIR V3 -> BitVM3 L1 Dispute Bridge Tests ===\n');

test('Circuit B: KoalaBear (p = 2^31 - 2^24 + 1 = 2130706433) Boolean fold verifier exactness & canonicality', () => {
  assert.strictEqual(KOALABEAR_P, (2 ** 31) - (2 ** 24) + 1);
  assert.strictEqual(KOALABEAR_P, 2130706433);
  const circuit = buildKoalaBearFoldCircuit();
  assert.strictEqual(circuit.terminalOutput, 'koalabear_fold_ok');
  assert.strictEqual(circuit.primaryInputs.length, 31 * 5);

  const evalFold = (tuple) => {
    const inputs = deriveKoalaBearFoldExpectedInputs(tuple);
    const vals = evaluateGates(circuit.gates, inputs);
    return vals[circuit.terminalOutput];
  };

  // Valid tuples: zero, max boundary (p-1) + (p-1)*(p-1) = (p-1)*p + 0, and real a67ffa7f fold tuple:
  assert.strictEqual(evalFold({ a: 0, b: 0, alpha: 0, y: 0, q: 0 }), 1);
  assert.strictEqual(evalFold(koalaBearFoldEval(KOALABEAR_P - 1, KOALABEAR_P - 1, KOALABEAR_P - 1)), 1);
  const maxFold = koalaBearFoldEval(KOALABEAR_P - 1, KOALABEAR_P - 1, KOALABEAR_P - 1);
  assert.strictEqual(maxFold.y, 0);
  assert.strictEqual(maxFold.q, KOALABEAR_P - 1);

  const a67Fold = { a: 510223063, b: 858392648, alpha: 317379016, y: 1697881908, q: 127861731 };
  assert.strictEqual(checkKoalaBearFoldTuple(a67Fold).ok, true);
  assert.strictEqual(evalFold(a67Fold), 1);

  // Tampered y (off by 1 mod p): MUST evaluate to 0
  assert.strictEqual(evalFold({ ...a67Fold, y: (a67Fold.y + 1) % KOALABEAR_P }), 0);
  // Tampered q: MUST evaluate to 0
  assert.strictEqual(evalFold({ ...a67Fold, q: a67Fold.q + 1 }), 0);

  // Non-canonical y = p (satisfies 63-bit linear eq (p-1) + 1*1 = 0*p + p, MUST STILL FAIL y < p!):
  assert.strictEqual(evalFold({ a: KOALABEAR_P - 1, b: 1, alpha: 1, y: KOALABEAR_P, q: 0 }), 0);
  // Non-canonical a = p, b = 0, alpha = 0, y = 0, q = 1 (satisfies eq, MUST STILL FAIL a < p!):
  assert.strictEqual(evalFold({ a: KOALABEAR_P, b: 0, alpha: 0, y: 0, q: 1 }), 0);
  // Non-canonical q = p: MUST FAIL q < p!
  assert.strictEqual(evalFold({ a: 0, b: 0, alpha: 0, y: 0, q: KOALABEAR_P }), 0);
});

test('Circuit A: honest WHIR V3 claim is unslashable (0 spendable disprove leaves) & enforces NUMS + CSV >= 6', () => {
  const { report, bundle } = makeSyntheticV3ReportAndBundle();
  const claim = extractWhirV3ClaimBinding(report, bundle);
  assert.strictEqual(claim.reportVerifiedOk, true);
  assert.strictEqual(claim.linkageChecksPassed, 12);
  assert.strictEqual(claim.dlcOrAdaptorSignaturesUsed, false);
  assert.strictEqual(claim.fullWhirL1ScriptVerified, false);
  assert.strictEqual(claim.productionQualified, false);

  const sess = buildWhirBitvmClaimSession({
    mode: 'linkage',
    claimBinding: claim,
    network: 'bitcoin-regtest',
    operatorXonly: OP_XONLY,
    challengerXonly: CH_XONLY,
    challengeCsvBlocks: 6,
    recoveryCsvBlocks: 144,
    wireSeedHex: '12'.repeat(32)
  });

  assert.strictEqual(sess.template.internalKeyPolicy, 'deterministic-nums-no-keypath-v2');
  assert.strictEqual(sess.template.dlcOrAdaptorSignaturesUsed, false);
  assert.strictEqual(sess.template.fullWhirL1ScriptVerified, false);
  assert.strictEqual(sess.template.productionQualified, false);
  assert.strictEqual(sess.publicTrace.reveals[sess.template.terminalOutput].bit, 1);
  assert.strictEqual(selectWhirFraudEvidence(sess.template, sess.publicTrace), null);
  assert.strictEqual(countSpendableDisproveLeaves(sess.template, sess.publicTrace).spendableCount, 0);

  // Timeout settlement tx builds and cryptographically verifies:
  const timeoutTx = buildWhirBitvmTimeoutSettlementTx(sess.template, {
    assertionOutpoint: MOCK_OUTPOINT,
    operatorSecret: OP_SECRET,
    operatorAux: Buffer.alloc(32, 7),
    feeSats: 1000,
    operatorScriptPubKeyHex: DEST_SPK
  });
  const tCheck = verifyWhirBitvmTimeoutSettlementTx(sess.template, timeoutTx, MOCK_OUTPOINT);
  assert.strictEqual(tCheck.ok, true, tCheck.reason);
  assert.strictEqual(tCheck.csvBlocks, 6);

  // Refuses short CSV (< 6) and custom non-NUMS internal key:
  assert.throws(() => buildWhirBitvmAssertionTemplate({
    network: 'bitcoin-regtest',
    publicTrace: sess.publicTrace,
    expectedInputs: sess.expectedInputs,
    operatorXonly: OP_XONLY,
    challengerXonly: CH_XONLY,
    challengeCsvBlocks: 5,
    recoveryCsvBlocks: 144
  }), /at least 6/);

  assert.throws(() => buildWhirBitvmAssertionTemplate({
    network: 'bitcoin-regtest',
    publicTrace: sess.publicTrace,
    expectedInputs: sess.expectedInputs,
    operatorXonly: OP_XONLY,
    challengerXonly: CH_XONLY,
    challengeCsvBlocks: 6,
    recoveryCsvBlocks: 144,
    internalXonly: OP_XONLY
  }), /custom internal key is forbidden/);
});

test('Circuit A: tampering ANY of the 12 WHIR V3 cross-proof bridges or VK pin triggers terminal output-binding disprove', () => {
  const { report, bundle } = makeSyntheticV3ReportAndBundle();
  const circuit = buildWhirLinkageCircuitV3();

  for (const bridge of WHIR_V3_BRIDGES) {
    const badBundle = JSON.parse(JSON.stringify(bundle));
    const buf = Buffer.from(badBundle.public_hex[bridge.leftProof], 'hex');
    buf[bridge.leftStart] ^= 0x01;
    badBundle.public_hex[bridge.leftProof] = buf.toString('hex');

    const badClaim = extractWhirV3ClaimBinding(report, badBundle);
    assert.strictEqual(badClaim.linkageChecksPassed, 11, `bridge ${bridge.name} tamper must drop linkage count`);
    assert.strictEqual(badClaim.bridges[bridge.index].exactMatch, false);

    const inputs = require('./utxoref_v2_whir_bitvm_dispute').deriveWhirLinkageExpectedInputs(badClaim);
    const vals = evaluateGates(circuit.gates, inputs);
    assert.strictEqual(vals[circuit.terminalOutput], 0, `bridge ${bridge.name} tamper must force terminal=0`);
  }

  // Build full Taproot disprove tx for a forged VK pin (output-binding disprove):
  const badVkReport = JSON.parse(JSON.stringify(report));
  badVkReport.v3_proofs.clearing_settlement.vk_sha256 = '00'.repeat(32);
  const badVkClaim = extractWhirV3ClaimBinding(badVkReport, bundle);
  const badVkSess = buildWhirBitvmClaimSession({
    mode: 'linkage',
    claimBinding: badVkClaim,
    network: 'bitcoin-regtest',
    operatorXonly: OP_XONLY,
    challengerXonly: CH_XONLY,
    wireSeedHex: '23'.repeat(32)
  });
  assert.strictEqual(badVkSess.publicTrace.reveals[badVkSess.template.terminalOutput].bit, 0);
  const outDisprove = buildWhirBitvmDisproveTx(badVkSess.template, badVkSess.publicTrace, {
    fraudType: 'output',
    assertionOutpoint: MOCK_OUTPOINT,
    challengerSecret: CH_SECRET,
    challengerAux: Buffer.alloc(32, 8),
    feeSats: 1000,
    challengerScriptPubKeyHex: DEST_SPK
  });
  const check = verifyWhirBitvmDisproveTx(badVkSess.template, badVkSess.publicTrace, outDisprove, MOCK_OUTPOINT);
  assert.strictEqual(check.ok, true, check.reason);
  assert.strictEqual(check.leafKind, 'output-binding-disprove-v2');
});

test('Fraud Paths 1, 2, 3: input-binding, KoalaBear gate-disprove, and wire-equivocation slashing all construct & verify', () => {
  const { report, bundle } = makeSyntheticV3ReportAndBundle();
  const claim = extractWhirV3ClaimBinding(report, bundle);

  // Fraud Path 1: forged WHIR cross-proof bridge bit (input-binding disprove)
  const f1Sess = buildWhirBitvmClaimSession({
    mode: 'linkage',
    claimBinding: claim,
    network: 'bitcoin-regtest',
    operatorXonly: OP_XONLY,
    challengerXonly: CH_XONLY,
    wireSeedHex: '34'.repeat(32),
    operatorInputOverrides: { whir_b00_lhs_0: 1 - (require('./utxoref_v2_whir_bitvm_dispute').deriveWhirLinkageExpectedInputs(claim).whir_b00_lhs_0) }
  });
  const f1Tx = buildWhirBitvmDisproveTx(f1Sess.template, f1Sess.publicTrace, {
    fraudType: 'input',
    assertionOutpoint: MOCK_OUTPOINT,
    challengerSecret: CH_SECRET,
    challengerAux: Buffer.alloc(32, 9),
    feeSats: 1000,
    challengerScriptPubKeyHex: DEST_SPK
  });
  assert.strictEqual(verifyWhirBitvmDisproveTx(f1Sess.template, f1Sess.publicTrace, f1Tx, MOCK_OUTPOINT).ok, true);
  assert.strictEqual(f1Tx.leafKind, 'input-binding-disprove-v2');

  // Fraud Path 2: fraudulent KoalaBear fold gate (Circuit B gate-disprove)
  const f2Sess = buildWhirBitvmClaimSession({
    mode: 'koalabear',
    koalaFold: claim.koalaFold,
    network: 'bitcoin-regtest',
    operatorXonly: OP_XONLY,
    challengerXonly: CH_XONLY,
    wireSeedHex: '45'.repeat(32),
    tamperGateIndex: 120
  });
  const f2Tx = buildWhirBitvmDisproveTx(f2Sess.template, f2Sess.publicTrace, {
    fraudType: 'gate',
    assertionOutpoint: MOCK_OUTPOINT,
    challengerSecret: CH_SECRET,
    challengerAux: Buffer.alloc(32, 10),
    feeSats: 1000,
    challengerScriptPubKeyHex: DEST_SPK
  });
  const f2Ver = verifyWhirBitvmDisproveTx(f2Sess.template, f2Sess.publicTrace, f2Tx, MOCK_OUTPOINT);
  assert.strictEqual(f2Ver.ok, true, f2Ver.reason);
  assert.strictEqual(f2Ver.leafKind, 'gate-disprove-v2');

  // Fraud Path 3: wire equivocation (conflicting preimage pair on a WHIR bridge wire)
  const f3Sess = buildWhirBitvmClaimSession({
    mode: 'linkage',
    claimBinding: claim,
    network: 'bitcoin-regtest',
    operatorXonly: OP_XONLY,
    challengerXonly: CH_XONLY,
    wireSeedHex: '56'.repeat(32)
  });
  assert.strictEqual(countSpendableDisproveLeaves(f3Sess.template, f3Sess.publicTrace).spendableCount, 0);
  const wLabel = 'whir_b03_lhs_0';
  const committed = f3Sess.publicTrace.reveals[wLabel];
  const altBit = 1 - committed.bit;
  const altPre = altBit === 1 ? f3Sess.wireBundle.secretWires[wLabel].preimage1 : f3Sess.wireBundle.secretWires[wLabel].preimage0;
  const auditAfter = countSpendableDisproveLeaves(f3Sess.template, f3Sess.publicTrace, [altPre]);
  assert.ok(auditAfter.spendableCount >= 2, 'equivocation must unlock both equivocation leaf and BitVM disprove leaf');

  const f3Tx = buildWhirBitvmDisproveTx(f3Sess.template, f3Sess.publicTrace, {
    fraudType: 'equivocation',
    conflictingReveal: { label: wLabel, bit: altBit, preimage: altPre },
    assertionOutpoint: MOCK_OUTPOINT,
    challengerSecret: CH_SECRET,
    challengerAux: Buffer.alloc(32, 11),
    feeSats: 1000,
    challengerScriptPubKeyHex: DEST_SPK
  });
  const f3Ver = verifyWhirBitvmDisproveTx(f3Sess.template, f3Sess.publicTrace, f3Tx, MOCK_OUTPOINT);
  assert.strictEqual(f3Ver.ok, true, f3Ver.reason);
  assert.strictEqual(f3Ver.leafKind, 'equivocation-disprove-v2');
});

test('Full WHIR L1 engineering budget calculator enforces strict honesty & grounded measurements', () => {
  const budget = computeFullWhirL1EngineeringBudget();
  assert.strictEqual(budget.qualification.fullWhirL1ScriptVerified, false);
  assert.strictEqual(budget.qualification.productionQualified, false);
  assert.strictEqual(budget.qualification.dlcOrAdaptorSignaturesUsed, false);
  assert.strictEqual(budget.l1EnforcedToday.repoMeasuredPrimitives.sha256Single32ByteBlockGates, 114097);
  assert.strictEqual(budget.l1EnforcedToday.repoMeasuredPrimitives.koalaBearFpMulAddGates, 6456);
  assert.strictEqual(budget.fullWhirL1VerifierBudget.sixProofInventory.exceedsSingleBitcoinBlockWeight, true);
  assert.strictEqual(budget.fullWhirL1VerifierBudget.architectureTradeoffs.flatGateDisproveTree.feasible, false);
  assert.ok(budget.fullWhirL1VerifierBudget.sixProofTotalBooleanGatesEst.scaleFactorVsCurrentCombinedBridge > 100000);
});

test('Live Bitcoin Core 31.1 regtest receipt fixture is scrubbed, honest, and passes full structural audit', () => {
  const receiptPath = path.join(__dirname, 'fixtures', 'utxoref_v2_whir_bitvm_regtest_receipt.json');
  assert.ok(fs.existsSync(receiptPath), 'regtest receipt fixture must exist');
  const raw = fs.readFileSync(receiptPath, 'utf8');
  assertCleanScrubbedJson(raw);
  assert.ok(!/[A-Za-z]:\\/.test(raw), 'receipt must not contain Windows drive paths');
  assert.ok(Buffer.byteLength(raw) < 100 * 1024 * 1024, 'receipt must be <= 100 MB');

  const r = JSON.parse(raw);
  assert.strictEqual(r.status, 'PASS');
  assert.strictEqual(r.qualification.productionQualified, false);
  assert.strictEqual(r.qualification.fullWhirL1ScriptVerified, false);
  assert.strictEqual(r.qualification.dlcOrAdaptorSignaturesUsed, false);
  assert.strictEqual(r.custodyBoundary.keyPathSpendable, false);
  assert.strictEqual(r.custodyBoundary.dlcOrAdaptorSignaturesUsed, false);
  assert.strictEqual(r.sourceWhirV3Claim.sourceCommit, 'a67ffa7f2471af1631f0b55a19550f7553ce49d2');
  assert.strictEqual(r.sourceWhirV3Claim.linkageChecksPassed, 12);
  assert.strictEqual(r.sourceWhirV3Claim.koalaBearPrime, KOALABEAR_P);
  assert.strictEqual(checkKoalaBearFoldTuple(r.sourceWhirV3Claim.koalaFold).ok, true);

  // Bitcoin Core 31.1 isolation & wallet-disabled verifychain 4 0 invariants:
  assert.ok(String(r.bitcoinNode.subversion).includes('31.1.0'));
  assert.strictEqual(r.bitcoinNode.acceptnonstdtxn, 0);
  assert.strictEqual(r.bitcoinNode.connections, 0);
  assert.strictEqual(r.bitcoinNode.walletDisabledVerifyChain.walletEnabled, false);
  assert.strictEqual(r.bitcoinNode.walletDisabledVerifyChain.verifychainLevel, 4);
  assert.strictEqual(r.bitcoinNode.walletDisabledVerifyChain.verifychainOk, true);
  assert.strictEqual(r.bitcoinNode.walletDisabledVerifyChain.confirmedTransactionsVerified, 8);

  // All 4 live execution paths confirmed with distinct real txids:
  const p = r.liveExecutionPaths;
  assert.strictEqual(p.path1_honestTimeoutSettlement.selectFraudEvidenceNull, true);
  assert.strictEqual(p.path1_honestTimeoutSettlement.spendableDisproveLeaves, 0);
  assert.strictEqual(p.path1_honestTimeoutSettlement.prematureCsvControl.mempoolAllowed, false);
  assert.strictEqual(p.path1_honestTimeoutSettlement.timeoutSettlementTx.mempoolAccepted, true);
  assert.strictEqual(p.path2_forgedWhirLinkageSlashing.disproveSlashingTx.mempoolAccepted, true);
  assert.strictEqual(p.path2_forgedWhirLinkageSlashing.disproveSlashingTx.leafKind, 'input-binding-disprove-v2');
  assert.strictEqual(p.path3_koalaBearFoldGateSlashing.disproveSlashingTx.mempoolAccepted, true);
  assert.strictEqual(p.path3_koalaBearFoldGateSlashing.disproveSlashingTx.leafKind, 'gate-disprove-v2');
  assert.strictEqual(p.path4_wireEquivocationSlashing.disproveSlashingTx.mempoolAccepted, true);
  assert.strictEqual(p.path4_wireEquivocationSlashing.disproveSlashingTx.leafKind, 'equivocation-disprove-v2');

  const txids = [
    p.path1_honestTimeoutSettlement.fundingTx.txid,
    p.path1_honestTimeoutSettlement.timeoutSettlementTx.txid,
    p.path2_forgedWhirLinkageSlashing.fundingTx.txid,
    p.path2_forgedWhirLinkageSlashing.disproveSlashingTx.txid,
    p.path3_koalaBearFoldGateSlashing.fundingTx.txid,
    p.path3_koalaBearFoldGateSlashing.disproveSlashingTx.txid,
    p.path4_wireEquivocationSlashing.fundingTx.txid,
    p.path4_wireEquivocationSlashing.disproveSlashingTx.txid
  ];
  assert.strictEqual(new Set(txids).size, 8);
  for (const id of txids) assert.match(id, /^[0-9a-f]{64}$/);
});

console.log(`\n${failed ? 'FAIL' : 'PASS'}: ${passed} passed${failed ? `, ${failed} failed` : ''}\n`);
if (failed > 0) process.exit(1);
