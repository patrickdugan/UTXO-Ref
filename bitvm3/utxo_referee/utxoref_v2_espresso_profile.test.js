const assert = require('assert');
const crypto = require('crypto');
const tr = require('./tradelayer_taproot');
const { buildTradeLayerWithdrawalQueue } = require('./tradelayer_withdrawal_queue_referee');
const {
  buildTradeLayerReserveReconciliation,
  verifyTradeLayerReserveReconciliation,
  buildTradeLayerReserveInsolvencyChallenge
} = require('./tradelayer_reserve_reconciliation_referee');
const {
  UTXOREF_AUTHORIZATION_PROFILES,
  getAuthorizationProfile,
  listAuthorizationProfiles,
  p2wshScriptPubKeyFromWitnessScriptHex,
  buildEspressoVaultPolicyDigest,
  buildEspressoReserveVaultManifest,
  verifyEspressoReserveVaultManifest,
  buildEspressoReserveVaultSet
} = require('./utxoref_v2_espresso_profile');
const {
  buildTradeLayerWithdrawalEpochStatement,
  verifyTradeLayerWithdrawalEpochStatement
} = require('./utxoref_v2_espresso_statement');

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

function p2wpkhSpk(byteVal) {
  return `0014${Buffer.alloc(20, byteVal).toString('hex')}`;
}

function encodeBech32SegwitV0(hrp, programBuf) {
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

function makeDummyWitnessScript(seedByte) {
  // 42-byte dummy P2WSH script (within <=3600 B, <=201 ops)
  return `20${Buffer.alloc(32, seedByte).toString('hex')}7551`;
}

function makeFixtureContext() {
  const { policyDigest } = buildEspressoVaultPolicyDigest({
    network: 'bitcoin-regtest',
    pqsbLayout: 'espresso_standalone_p2wsh_l64',
    maxFeeSats: 10000,
    minConfirmations: 1,
    disputeWindowBlocks: 6
  });
  const ws1 = makeDummyWitnessScript(0x11);
  const { p2wshScriptPubKey: spk1, witnessScriptSha256: wsha1 } = p2wshScriptPubKeyFromWitnessScriptHex(ws1);
  const ws2 = makeDummyWitnessScript(0x22);
  const { p2wshScriptPubKey: spk2 } = p2wshScriptPubKeyFromWitnessScriptHex(ws2);

  const manifest = buildEspressoReserveVaultManifest({
    network: 'bitcoin-regtest',
    fundingOutpoint: { txid: 'aa'.repeat(32), vout: 0 },
    amountSats: 1200000,
    observedAtHeight: 150,
    witnessScriptHex: ws1,
    witnessScriptBytes: Buffer.from(ws1, 'hex').length,
    countedOps: 201,
    witnessStackItems: 44,
    commitmentPoolDigest: '11'.repeat(32),
    policyDigest,
    pqsbLayout: 'espresso_standalone_p2wsh_l64',
    reserveEpochId: '1',
    disclosureState: 'unreserved'
  });

  const vaultSet = buildEspressoReserveVaultSet({
    network: 'bitcoin-regtest',
    observedAtHeight: 150,
    vaults: [manifest]
  });

  // Synthetic regtest bech32 addresses using valid witness v0 programs
  const aliceSpk = p2wpkhSpk(0xa1);
  const carolSpk = p2wpkhSpk(0xc3);
  const aliceAddr = encodeBech32SegwitV0('bcrt', Buffer.from(aliceSpk.slice(4), 'hex'));
  const carolAddr = encodeBech32SegwitV0('bcrt', Buffer.from(carolSpk.slice(4), 'hex'));
  const residualAddr = encodeBech32SegwitV0('bcrt', Buffer.from(spk2.slice(4), 'hex'));

  const queue = buildTradeLayerWithdrawalQueue({
    network: 'bitcoin-regtest',
    epochId: 1,
    residualScriptPubKey: spk2,
    requests: [
      { id: 'wd-e1-alice', txid: '01'.repeat(32), address: aliceAddr, sats: 120000, status: 'approved' },
      { id: 'wd-e1-carol', txid: '02'.repeat(32), address: carolAddr, sats: 180000, status: 'approved' }
    ]
  });

  const reconciliation = buildTradeLayerReserveReconciliation({
    network: 'bitcoin-regtest',
    queue,
    reserve: vaultSet,
    observedAtHeight: 150,
    currentHeight: 151,
    maxReserveAgeBlocks: 6
  });

  const fundingOutpoints = [
    {
      txid: 'aa'.repeat(32),
      vout: 0,
      amountSats: '1200000',
      scriptPubKeyHex: spk1
    }
  ];
  const payouts = [
    {
      index: 0,
      requestId: 'wd-e1-alice',
      role: 'withdrawal',
      amountSats: '120000',
      scriptPubKeyHex: aliceSpk
    },
    {
      index: 1,
      requestId: 'wd-e1-carol',
      role: 'withdrawal',
      amountSats: '180000',
      scriptPubKeyHex: carolSpk
    }
  ];

  const unsignedTxHex = tr.serializeUnsignedTx(
    2,
    [{ outpoint: tr.outpoint('aa'.repeat(32), 0), sequence: 0x80000000 }],
    [
      { valueSats: 120000n, script: aliceSpk },
      { valueSats: 180000n, script: carolSpk },
      { valueSats: 897500n, script: spk2 }
    ],
    500000000
  );

  return {
    policyDigest,
    ws1,
    wsha1,
    spk1,
    spk2,
    residualAddr,
    manifest,
    vaultSet,
    queue,
    reconciliation,
    fundingOutpoints,
    payouts,
    unsignedTxHex
  };
}

console.log('\n=== UTXORef V2 Espresso Profile & Epoch Statement Tests ===\n');

test('exposes Taproot V2 baseline, separated Espresso PQSB V1, miner-direct inline M1, and V3 WHIR clearing profiles', () => {
  const profiles = listAuthorizationProfiles();
  assert.strictEqual(profiles.length, 4);
  const tap = getAuthorizationProfile('utxoref-taproot-v2');
  const esp = getAuthorizationProfile('utxoref-espresso-pqsb-v1');
  const m1 = getAuthorizationProfile('utxoref-espresso-inline-m1-v1');
  const v3 = getAuthorizationProfile('utxoref-espresso-whir-clearing-v3');
  assert.strictEqual(tap.status, 'retained_default_baseline');
  assert.strictEqual(tap.scriptSemantics.outputType, 'witness_v1_taproot');
  assert.strictEqual(tap.qualificationFlags.productionQualified, false);
  assert.strictEqual(esp.bitcoinOnly, true);
  assert.strictEqual(esp.scriptSemantics.outputType, 'witness_v0_scripthash');
  assert.strictEqual(esp.securityAssumptions.oneTimePoolConstraint, true);
  assert.strictEqual(esp.qualificationFlags.productionQualified, false);
  assert.strictEqual(esp.qualificationFlags.postQuantumCertified, false);
  assert.strictEqual(esp.qualificationFlags.publicSignetBroadcastApproved, false);
  assert.strictEqual(m1.bitcoinOnly, true);
  assert.strictEqual(m1.relayMode, 'miner_direct_p2pool_v2_nonstandard_consensus_valid');
  assert.strictEqual(m1.securityAssumptions.inlineGuardianEnforcedByConsensus, true);
  assert.strictEqual(m1.scriptSemantics.consensusLimits.maxWitnessScriptBytes, 10000);
  assert.strictEqual(m1.qualificationFlags.productionQualified, false);
  assert.strictEqual(v3.bitcoinOnly, true);
  assert.strictEqual(v3.profileVersion, 3);
  assert.strictEqual(v3.scriptSemantics.unsignedWithdrawalBytes, 209);
  assert.strictEqual(v3.scriptSemantics.opReturnMarkerSats, 0);
  assert.strictEqual(v3.whirProofSuite.requiredProofCount, 6);
  assert.strictEqual(v3.qualificationFlags.productionQualified, false);
  assert.strictEqual(v3.qualificationFlags.publicTestnet4BroadcastApproved, false);
  assert.strictEqual(UTXOREF_AUTHORIZATION_PROFILES['utxoref-espresso-pqsb-v1'].profileVersion, 1);
});

test('rejects non-Bitcoin networks on initial Espresso profile', () => {
  assert.throws(
    () => buildEspressoVaultPolicyDigest({ network: 'litecoin-testnet' }),
    /Bitcoin-only/
  );
  assert.throws(
    () => buildEspressoVaultPolicyDigest({ network: 'dogecoin-testnet' }),
    /Bitcoin-only/
  );
  const signetPolicy = buildEspressoVaultPolicyDigest({ network: 'bitcoin-signet' });
  assert.strictEqual(signetPolicy.policyCore.network, 'bitcoin-signet');
  assert.strictEqual(signetPolicy.policyCore.publicSignetBroadcastAllowed, false);

  const testnet4Policy = buildEspressoVaultPolicyDigest({
    network: 'bitcoin-testnet4',
    profileId: 'utxoref-espresso-whir-clearing-v3',
    pqsbLayout: 'segwit-p2wsh-tags-v1'
  });
  assert.strictEqual(testnet4Policy.policyCore.network, 'bitcoin-testnet4');
  assert.strictEqual(testnet4Policy.policyCore.chainGenesisHash, '00000000da84f2bafbbc53dee25a72ae507ff4914b867c565be350b0da8bf043');
  assert.strictEqual(testnet4Policy.policyCore.publicSignetBroadcastAllowed, false);
});

test('verifies Espresso reserve vault manifest and rejects nonstandard limits or pool reuse', () => {
  const ctx = makeFixtureContext();
  const check = verifyEspressoReserveVaultManifest(ctx.manifest);
  assert.strictEqual(check.ok, true);
  assert.strictEqual(check.countable, true);

  // Exceeding 201 ops fails closed
  assert.throws(
    () => buildEspressoReserveVaultManifest({
      network: 'bitcoin-regtest',
      fundingOutpoint: { txid: 'bb'.repeat(32), vout: 0 },
      amountSats: 100000,
      observedAtHeight: 150,
      witnessScriptSha256: '33'.repeat(32),
      witnessScriptBytes: 2721,
      countedOps: 202,
      witnessStackItems: 44,
      commitmentPoolDigest: '44'.repeat(32),
      policyDigest: ctx.policyDigest
    }),
    /countedOps/
  );

  // Exceeding 3600 bytes fails closed
  assert.throws(
    () => buildEspressoReserveVaultManifest({
      network: 'bitcoin-regtest',
      fundingOutpoint: { txid: 'bb'.repeat(32), vout: 0 },
      amountSats: 100000,
      observedAtHeight: 150,
      witnessScriptSha256: '33'.repeat(32),
      witnessScriptBytes: 3679,
      countedOps: 200,
      witnessStackItems: 47,
      commitmentPoolDigest: '44'.repeat(32),
      policyDigest: ctx.policyDigest
    }),
    /witnessScriptBytes/
  );

  // Duplicate commitmentPoolDigest across two distinct vaults fails closed
  const dupPoolManifest = buildEspressoReserveVaultManifest({
    network: 'bitcoin-regtest',
    fundingOutpoint: { txid: 'cc'.repeat(32), vout: 1 },
    amountSats: 200000,
    observedAtHeight: 150,
    witnessScriptSha256: '55'.repeat(32),
    witnessScriptBytes: 2686,
    countedOps: 201,
    witnessStackItems: 44,
    commitmentPoolDigest: '11'.repeat(32),
    policyDigest: ctx.policyDigest
  });
  assert.throws(
    () => buildEspressoReserveVaultSet({ network: 'bitcoin-regtest', vaults: [ctx.manifest, dupPoolManifest] }),
    /duplicate PQSB commitmentPoolDigest/
  );

  // Quarantined or reserved vaults are NOT countable for new reserve capacity
  const quarantined = buildEspressoReserveVaultManifest({
    network: 'bitcoin-regtest',
    fundingOutpoint: { txid: 'dd'.repeat(32), vout: 0 },
    amountSats: 500000,
    observedAtHeight: 150,
    witnessScriptSha256: '66'.repeat(32),
    witnessScriptBytes: 2686,
    countedOps: 201,
    witnessStackItems: 44,
    commitmentPoolDigest: '77'.repeat(32),
    policyDigest: ctx.policyDigest,
    disclosureState: 'quarantined'
  });
  const qSet = buildEspressoReserveVaultSet({ network: 'bitcoin-regtest', vaults: [quarantined] });
  assert.strictEqual(qSet.reservedSats, '0');
  assert.strictEqual(qSet.core.rejectedVaultCount, 1);
});

test('tradelayer_reserve_reconciliation_referee accepts espresso-reserve-vault-set and flags insolvency', () => {
  const ctx = makeFixtureContext();
  const ver = verifyTradeLayerReserveReconciliation(ctx.reconciliation, ctx.queue, { currentHeight: 152 });
  assert.strictEqual(ver.ok, true);
  assert.strictEqual(ver.solvent, true);
  assert.strictEqual(ctx.reconciliation.core.reserveSourceKind, 'espresso-reserve-vault-set');
  assert.strictEqual(ver.reservedSats, '1200000');
  assert.strictEqual(ver.capSats, '300000');
  assert.strictEqual(ver.marginSats, '900000');

  // Stale height fails closed
  const staleVer = verifyTradeLayerReserveReconciliation(ctx.reconciliation, ctx.queue, { currentHeight: 200 });
  assert.strictEqual(staleVer.ok, true);
  assert.strictEqual(staleVer.solvent, false);
  assert.strictEqual(staleVer.staleNow, true);

  // Underfunded Espresso vault triggers challengeable insolvency
  const smallManifest = buildEspressoReserveVaultManifest({
    network: 'bitcoin-regtest',
    fundingOutpoint: { txid: 'ee'.repeat(32), vout: 0 },
    amountSats: 100000,
    observedAtHeight: 150,
    witnessScriptSha256: '88'.repeat(32),
    witnessScriptBytes: 2686,
    countedOps: 201,
    witnessStackItems: 44,
    commitmentPoolDigest: '99'.repeat(32),
    policyDigest: ctx.policyDigest
  });
  const smallSet = buildEspressoReserveVaultSet({ network: 'bitcoin-regtest', vaults: [smallManifest] });
  const insolvent = buildTradeLayerReserveReconciliation({
    network: 'bitcoin-regtest',
    queue: ctx.queue,
    reserve: smallSet,
    observedAtHeight: 150,
    currentHeight: 151
  });
  assert.strictEqual(insolvent.solvent, false);
  const chal = buildTradeLayerReserveInsolvencyChallenge(insolvent);
  assert.strictEqual(chal.challengeable, true);
  assert.strictEqual(chal.core.shortfallSats, '200000');
});

test('builds and verifies TradeLayer Espresso withdrawal epoch statement and rejects tampering', () => {
  const ctx = makeFixtureContext();
  const stmt = buildTradeLayerWithdrawalEpochStatement({
    network: 'bitcoin-regtest',
    vaultId: 'tl-esp-vault-01',
    contractId: '12'.repeat(32),
    epochId: 1,
    vaultPolicyVersion: 'utxoref-espresso-pqsb-v1',
    vaultPolicyDigest: ctx.policyDigest,
    tradelayerCheckpoint: {
      checkpointHash: 'ab'.repeat(32),
      finalizedHeight: 151,
      stateRootHex: 'cd'.repeat(32),
      ledgerSnapshotHash: 'ef'.repeat(32),
      signerKeyId: 'tl-checkpoint-key-01'
    },
    fundingOutpoints: ctx.fundingOutpoints,
    withdrawalQueue: ctx.queue,
    reconciliation: ctx.reconciliation,
    currentHeight: 151,
    payouts: ctx.payouts,
    residualOutput: {
      amountSats: 897500,
      scriptPubKeyHex: ctx.spk2,
      destinationVaultDomainId: 'tl-esp-vault-01-epoch-2'
    },
    feeSats: 2500,
    unsignedTxHex: ctx.unsignedTxHex
  });

  const ver = verifyTradeLayerWithdrawalEpochStatement(stmt, {
    expectedNetwork: 'bitcoin-regtest',
    expectedCheckpointHash: 'ab'.repeat(32),
    expectedPolicyDigest: ctx.policyDigest
  });
  assert.strictEqual(ver.ok, true);
  assert.strictEqual(ver.utxorefSettlementConformanceVerified, true);
  assert.strictEqual(ver.tradelayerEconomicValidityVerified, false);
  assert.strictEqual(stmt.espressoProofStatement.payout_amount_sats, 300000);
  assert.strictEqual(stmt.espressoProofStatement.policy_digest, ctx.policyDigest);

  // Reject reusing spent PQSB scriptPubKey for residual output
  assert.throws(
    () => buildTradeLayerWithdrawalEpochStatement({
      network: 'bitcoin-regtest',
      vaultId: 'tl-esp-vault-01',
      contractId: '12'.repeat(32),
      epochId: 1,
      vaultPolicyVersion: 'utxoref-espresso-pqsb-v1',
      vaultPolicyDigest: ctx.policyDigest,
      tradelayerCheckpoint: {
        checkpointHash: 'ab'.repeat(32),
        finalizedHeight: 151,
        stateRootHex: 'cd'.repeat(32),
        ledgerSnapshotHash: 'ef'.repeat(32),
        signerKeyId: 'tl-checkpoint-key-01'
      },
      fundingOutpoints: ctx.fundingOutpoints,
      withdrawalQueue: ctx.queue,
      reconciliation: ctx.reconciliation,
      payouts: ctx.payouts,
      residualOutput: {
        amountSats: 897500,
        scriptPubKeyHex: ctx.spk1, // ILLEGAL REUSE!
        destinationVaultDomainId: 'reused-domain'
      },
      feeSats: 2500
    }),
    /PQSB one-time safety violation/
  );

  // Tamper payout amount -> verification fails closed
  const tampered = JSON.parse(JSON.stringify(stmt));
  tampered.core.orderedPayoutVector.payouts[0].amountSats = '120001';
  const badVer = verifyTradeLayerWithdrawalEpochStatement(tampered);
  assert.strictEqual(badVer.ok, false);

  // Overclaiming economic validity -> fails closed
  const overclaim = JSON.parse(JSON.stringify(stmt));
  overclaim.core.claims.tradelayerEconomicValidity.verified = true;
  overclaim.statementDigest = crypto
    .createHash('sha256')
    .update(Buffer.concat([Buffer.from('TL_ESPRESSO_WITHDRAWAL_EPOCH_STATEMENT_V1\0', 'ascii'), Buffer.from(JSON.stringify(overclaim.core))]))
    .digest('hex');
  assert.strictEqual(verifyTradeLayerWithdrawalEpochStatement(overclaim).ok, false);
});

test('supports miner-direct inline M1 profile (3,679 B / 200 ops) on bitcoin-signet-custom while rejecting >201 ops', () => {
  const { policyDigest } = buildEspressoVaultPolicyDigest({
    network: 'bitcoin-signet-custom',
    profileId: 'utxoref-espresso-inline-m1-v1',
    pqsbLayout: 'espresso_dual_pool_reserve_224_n74_plus_2of3_guardian_3679b_200ops',
    maxFeeSats: 10000,
    minConfirmations: 1,
    disputeWindowBlocks: 144
  });
  const m1Manifest = buildEspressoReserveVaultManifest({
    network: 'bitcoin-signet-custom',
    profileId: 'utxoref-espresso-inline-m1-v1',
    fundingOutpoint: { txid: 'bb'.repeat(32), vout: 0 },
    amountSats: 1200000,
    observedAtHeight: 105,
    witnessScriptSha256: '33'.repeat(32),
    witnessScriptBytes: 3679,
    countedOps: 200,
    witnessStackItems: 49,
    commitmentPoolDigest: '44'.repeat(32),
    policyDigest,
    pqsbLayout: 'espresso_dual_pool_reserve_224_n74_plus_2of3_guardian_3679b_200ops',
    reserveEpochId: '1',
    disclosureState: 'unreserved'
  });
  const ver = verifyEspressoReserveVaultManifest(m1Manifest);
  assert.strictEqual(ver.ok, true);
  assert.strictEqual(ver.countable, true);
  assert.strictEqual(ver.network, 'bitcoin-signet-custom');

  // >201 ops STILL rejected even on miner-direct consensus profile!
  assert.throws(
    () => buildEspressoReserveVaultManifest({
      network: 'bitcoin-signet-custom',
      profileId: 'utxoref-espresso-inline-m1-v1',
      fundingOutpoint: { txid: 'cc'.repeat(32), vout: 0 },
      amountSats: 1200000,
      observedAtHeight: 105,
      witnessScriptSha256: '55'.repeat(32),
      witnessScriptBytes: 3679,
      countedOps: 202,
      witnessStackItems: 49,
      commitmentPoolDigest: '66'.repeat(32),
      policyDigest,
      pqsbLayout: 'invalid_202_ops'
    }),
    /countedOps must be in 1\.\.201/
  );
});

console.log(`\nPASS: ${passed} passed, ${failed} failed\n`);
if (failed > 0) process.exit(1);
