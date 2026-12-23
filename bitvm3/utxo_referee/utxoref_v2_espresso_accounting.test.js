const assert = require('assert');
const { EspressoVaultAccountingNamespace } = require('./utxoref_v2_espresso_accounting');
const { buildEspressoVaultPolicyDigest } = require('./utxoref_v2_espresso_profile');

function encodeBech32V0(hrp, programBuf) {
  const CHARSET = 'qpzry9x8gf2tvdw0s3jn54khce6mua7l';
  const polymod = (vals) => {
    const gen = [0x3b6a57b2, 0x26508e6d, 0x1ea119fa, 0x3d4233dd, 0x2a1462b3];
    let chk = 1;
    for (const v of vals) {
      const b = chk >> 25;
      chk = ((chk & 0x1ffffff) << 5) ^ v;
      for (let i = 0; i < 5; i++) if ((b >> i) & 1) chk ^= gen[i];
    }
    return chk >>> 0;
  };
  const hrpExpand = (h) => [...h].map((c) => c.charCodeAt(0) >> 5).concat([0], [...h].map((c) => c.charCodeAt(0) & 31));
  const data = [0];
  let acc = 0;
  let bits = 0;
  for (const b of programBuf) {
    acc = (acc << 8) | b;
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      data.push((acc >> bits) & 31);
    }
  }
  if (bits > 0) data.push((acc << (5 - bits)) & 31);
  const pm = polymod(hrpExpand(hrp).concat(data, [0, 0, 0, 0, 0, 0])) ^ 1;
  const chk = Array.from({ length: 6 }, (_, i) => (pm >> (5 * (5 - i))) & 31);
  return `${hrp}1${data.concat(chk).map((d) => CHARSET[d]).join('')}`;
}

const { policyDigest } = buildEspressoVaultPolicyDigest({ network: 'bitcoin-regtest' });
const ns = new EspressoVaultAccountingNamespace({
  network: 'bitcoin-regtest',
  vaultId: 'tl-esp-vault-01',
  policyDigest,
  minConfirmations: 1
});

const spkE1 = `0020${'11'.repeat(32)}`;
const spkE2 = `0020${'22'.repeat(32)}`;
const spkE3 = `0020${'33'.repeat(32)}`;

// 3 participants deposit into Epoch 1 vault
ns.observeAndCreditDeposit({
  depositId: 'dep-alice-1',
  accountId: 'alice',
  amountSats: 500000,
  txid: 'a1'.repeat(32),
  vout: 0,
  blockHeight: 111,
  scriptPubKeyHex: spkE1,
  witnessScriptSha256: '11'.repeat(32),
  commitmentPoolDigest: 'aa'.repeat(32)
}, 111);
ns.observeAndCreditDeposit({
  depositId: 'dep-bob-1',
  accountId: 'bob',
  amountSats: 400000,
  txid: 'b2'.repeat(32),
  vout: 0,
  blockHeight: 111,
  scriptPubKeyHex: spkE1,
  witnessScriptSha256: '11'.repeat(32),
  commitmentPoolDigest: 'aa'.repeat(32)
}, 111);
ns.observeAndCreditDeposit({
  depositId: 'dep-carol-1',
  accountId: 'carol',
  amountSats: 300000,
  txid: 'c3'.repeat(32),
  vout: 0,
  blockHeight: 111,
  scriptPubKeyHex: spkE1,
  witnessScriptSha256: '11'.repeat(32),
  commitmentPoolDigest: 'aa'.repeat(32)
}, 111);

// Collateral reserve/release + TradeLayer balance transfers
ns.reserveCollateral('alice', 150000);
ns.releaseCollateral('alice', 50000); // 100k reserved, 400k avail
ns.applyTradeLayerTransfer('bob', 'carol', 75000); // bob 325k, carol 375k
ns.applyTradeLayerTransfer('alice', 'bob', 25000); // alice 375k avail + 100k res, bob 350k

const aliceAddr = encodeBech32V0('bcrt', Buffer.alloc(20, 0x01));
const bobAddr = encodeBech32V0('bcrt', Buffer.alloc(20, 0x02));
const carolAddr = encodeBech32V0('bcrt', Buffer.alloc(20, 0x03));

// Epoch 1: alice 120k + carol 180k, fee 2500 paid by alice -> residual 897,500
const e1 = ns.prepareWithdrawalEpoch({
  epochId: '1',
  fundingOutpoints: [`${'a1'.repeat(32)}:0`, `${'b2'.repeat(32)}:0`, `${'c3'.repeat(32)}:0`],
  requests: [
    { id: 'wd-e1-alice', accountId: 'alice', address: aliceAddr, amountSats: 120000 },
    { id: 'wd-e1-carol', accountId: 'carol', address: carolAddr, amountSats: 180000 }
  ],
  feeSats: 2500,
  feePayerAccount: 'alice',
  residualScriptPubKeyHex: spkE2,
  residualWitnessScriptSha256: '22'.repeat(32),
  residualCommitmentPoolDigest: 'bb'.repeat(32),
  observedAtHeight: 112,
  currentHeight: 112
});
assert.strictEqual(e1.residualSats, '897500');
ns.transitionEpochState('1', 'proof_verified');
ns.transitionEpochState('1', 'policy_approved');
ns.transitionEpochState('1', 'authorized');
const rec1 = ns.confirmAndReconcileEpoch('1', {
  txid: 'e1'.repeat(32),
  blockHash: 'f1'.repeat(32),
  blockHeight: 113
});
assert.strictEqual(rec1.ok, true);
assert.strictEqual(rec1.core.remainingReserveSats, '897500');
assert.strictEqual(rec1.core.confirmedWithdrawalsSats, '300000');
assert.strictEqual(rec1.core.confirmedFeesSats, '2500');

// Epoch 2: alice releases remaining 100k, carol transfers 40k to alice -> alice 200k + bob 250k, fee 2500 -> residual 445,000
ns.releaseCollateral('alice', 100000);
ns.applyTradeLayerTransfer('carol', 'alice', 40000);
const e2 = ns.prepareWithdrawalEpoch({
  epochId: '2',
  fundingOutpoints: [`${'e1'.repeat(32)}:2`],
  requests: [
    { id: 'wd-e2-alice', accountId: 'alice', address: aliceAddr, amountSats: 200000 },
    { id: 'wd-e2-bob', accountId: 'bob', address: bobAddr, amountSats: 250000 }
  ],
  feeSats: 2500,
  feePayerAccount: 'bob',
  residualScriptPubKeyHex: spkE3,
  residualWitnessScriptSha256: '33'.repeat(32),
  residualCommitmentPoolDigest: 'cc'.repeat(32),
  observedAtHeight: 114,
  currentHeight: 114
});
assert.strictEqual(e2.residualSats, '445000');
ns.transitionEpochState('2', 'proof_verified');
ns.transitionEpochState('2', 'policy_approved');
ns.transitionEpochState('2', 'authorized');
const rec2 = ns.confirmAndReconcileEpoch('2', {
  txid: 'e2'.repeat(32),
  blockHash: 'f2'.repeat(32),
  blockHeight: 115
});
assert.strictEqual(rec2.ok, true);
assert.strictEqual(rec2.core.creditedDepositsSats, '1200000');
assert.strictEqual(rec2.core.confirmedWithdrawalsSats, '750000');
assert.strictEqual(rec2.core.confirmedFeesSats, '5000');
assert.strictEqual(rec2.core.remainingReserveSats, '445000');

// Adversarial regression 1: Testnet4 namespace uses rBTC-TESTNET4-SAT (not Signet label)
const nsTn4 = new EspressoVaultAccountingNamespace({
  network: 'bitcoin-testnet4',
  vaultId: 'tl-esp-tn4-01',
  policyDigest: buildEspressoVaultPolicyDigest({ network: 'bitcoin-testnet4' }).policyDigest,
  minConfirmations: 1
});
assert.strictEqual(nsTn4.ledger.assetSymbol, 'rBTC-TESTNET4-SAT');

// Adversarial regression 2: Duplicate funding outpoint double-count MUST be rejected
const spkE4 = `0020${'44'.repeat(32)}`;
const spkE5 = `0020${'55'.repeat(32)}`;
assert.throws(
  () =>
    ns.prepareWithdrawalEpoch({
      epochId: '3-dup',
      fundingOutpoints: [`${'e2'.repeat(32)}:2`, `${'e2'.repeat(32)}:2`],
      requests: [{ id: 'wd-dup', accountId: 'alice', address: aliceAddr, amountSats: 100000 }],
      feeSats: 1000,
      feePayerAccount: 'alice',
      residualScriptPubKeyHex: spkE4,
      residualWitnessScriptSha256: '44'.repeat(32),
      residualCommitmentPoolDigest: 'dd'.repeat(32),
      observedAtHeight: 116,
      currentHeight: 116
    }),
  /duplicate funding outpoint/
);

// Adversarial regression 3: Concurrent epoch binding same unreserved outpoint MUST be rejected,
// and rejecting an un-authorized epoch MUST release pending collateral + outpoint lock cleanly!
const availAliceBefore = ns._availableOf('alice');
ns.prepareWithdrawalEpoch({
  epochId: '3',
  fundingOutpoints: [`${'e2'.repeat(32)}:2`],
  requests: [{ id: 'wd-e3-alice', accountId: 'alice', address: aliceAddr, amountSats: 50000 }],
  feeSats: 1000,
  feePayerAccount: 'alice',
  residualScriptPubKeyHex: spkE4,
  residualWitnessScriptSha256: '44'.repeat(32),
  residualCommitmentPoolDigest: 'dd'.repeat(32),
  observedAtHeight: 116,
  currentHeight: 116
});
assert.strictEqual(ns._availableOf('alice'), availAliceBefore - 51000n);
assert.throws(
  () =>
    ns.prepareWithdrawalEpoch({
      epochId: '3-concurrent',
      fundingOutpoints: [`${'e2'.repeat(32)}:2`],
      requests: [{ id: 'wd-e3-bob', accountId: 'bob', address: bobAddr, amountSats: 50000 }],
      feeSats: 1000,
      feePayerAccount: 'bob',
      residualScriptPubKeyHex: spkE5,
      residualWitnessScriptSha256: '55'.repeat(32),
      residualCommitmentPoolDigest: 'ee'.repeat(32),
      observedAtHeight: 116,
      currentHeight: 116
    }),
  /already bound to epoch 3/
);
ns.transitionEpochState('3', 'rejected');
assert.strictEqual(ns._availableOf('alice'), availAliceBefore);
assert.strictEqual(ns.pendingWithdrawals.get('alice') || 0n, 0n);

// After rejection, the outpoint can be freshly bound by epoch 4, authorized, confirmed, reorged, and checked!
ns.prepareWithdrawalEpoch({
  epochId: '4',
  fundingOutpoints: [`${'e2'.repeat(32)}:2`],
  requests: [{ id: 'wd-e4-alice', accountId: 'alice', address: aliceAddr, amountSats: 50000 }],
  feeSats: 1000,
  feePayerAccount: 'alice',
  residualScriptPubKeyHex: spkE4,
  residualWitnessScriptSha256: '44'.repeat(32),
  residualCommitmentPoolDigest: 'dd'.repeat(32),
  observedAtHeight: 117,
  currentHeight: 117
});
ns.transitionEpochState('4', 'proof_verified');
ns.transitionEpochState('4', 'policy_approved');
ns.transitionEpochState('4', 'authorized');
const rec4 = ns.confirmAndReconcileEpoch('4', {
  txid: 'e4'.repeat(32),
  blockHash: 'f4'.repeat(32),
  blockHeight: 118
});
assert.strictEqual(rec4.ok, true);

// Adversarial regression 4: Reorg + re-confirm with exact same txid succeeds idempotently,
// whereas re-confirm with a conflicting/mutated txid quarantines the epoch fail-closed!
ns.transitionEpochState('4', 'reorg_pending');
const rec4Same = ns.confirmAndReconcileEpoch('4', {
  txid: 'e4'.repeat(32),
  blockHash: 'f5'.repeat(32),
  blockHeight: 119
});
assert.strictEqual(rec4Same.ok, true);
assert.strictEqual(ns.epochs.get('4').state, 'reconciled');

ns.transitionEpochState('4', 'reorg_pending');
assert.throws(
  () =>
    ns.confirmAndReconcileEpoch('4', {
      txid: '99'.repeat(32),
      blockHash: 'f6'.repeat(32),
      blockHeight: 120
    }),
  /PQSB reorg conflict/
);
assert.strictEqual(ns.epochs.get('4').state, 'quarantined');
assert.strictEqual(ns.epochs.get('4').confirmedTxid, 'e4'.repeat(32));

console.log('PASS: 3-participant Espresso accounting conservation + all 4 adversarial regressions verified');
