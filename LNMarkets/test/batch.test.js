'use strict';

const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { verifyBatchProof } = require('../verify-batch');
const { test, before } = require('node:test');
const { REFUND_MARGIN_BLOCKS, exportTrade, prepareBatch, assembleWitness, buildNullifierPaths } = require('../src/batch');
const { buildDlcOracle, dlcAttest, bytes32, xOnlyPubkey } = require('../../bitvm3/utxo_referee/tradelayer_dlc_adaptor_sig');
const { createFixtureTrades, buildDemoBatch } = require('../batch-demo');

let fixtures, demo;
before(() => {
  fixtures = createFixtureTrades();
  demo = buildDemoBatch(fixtures);
});

test('verified recoveries produce exact batch payouts, ordered outpoints and a 276-byte journal', () => {
  const { proposal, witness } = demo;
  const journal = Buffer.from(proposal.expectedJournalHex, 'hex');
  const tx = Buffer.from(proposal.unsignedTxHex, 'hex');
  assert.equal(witness.subarray(0, 8).toString(), 'LNMBAT01');
  for (const { trade } of fixtures) assert.deepEqual(trade.summary.oracleKeys, [...trade.summary.oracleKeys].sort());
  assert.equal(journal.subarray(0, 8).toString(), 'LNMJNL01');
  assert.equal(journal.length, 276);
  assert.equal(journal.readUInt32LE(88), 2);
  assert.equal(journal.readBigUInt64LE(252), 802660n);
  assert.equal(journal.readBigUInt64LE(260), 800660n);
  assert.equal(journal.readBigUInt64LE(268), 2000n);
  const ordered = fixtures.map(({ trade }) => trade.summary.fundingTxid).sort();
  assert.deepEqual([tx.subarray(5, 37), tx.subarray(46, 78)].map((id) => Buffer.from(id).reverse().toString('hex')), ordered);
  assert.equal(tx[87], 3, 'identical scripts aggregate into three outputs');
  const payouts = [88, 131, 174].map((offset) => tx.readBigUInt64LE(offset)).sort((a, b) => Number(a - b));
  assert.deepEqual(payouts, [660n, 379798n, 420202n]);
  assert.equal(tx.readUInt32LE(tx.length - 4), 1001);
  assert.equal(createHash('sha256').update(journal).digest('hex'), proposal.expectedJournalSha256);
  assert.deepEqual(prepareBatch({ ...demo.inputs, trades: [...demo.inputs.trades].reverse() }), proposal);
});

test('wallet exporter rejects an altered retained outpoint, substituted package and missing original shares', () => {
  const [{ exportInput }, other] = fixtures;
  const changedOutpoint = { ...exportInput.pins.fundingOutpoint, vout: 3 };
  assert.throws(() => exportTrade({ ...exportInput, pins: { ...exportInput.pins, fundingOutpoint: changedOutpoint } }), /wallet pin/);
  assert.throws(() => exportTrade({ ...exportInput, recoveryPackage: other.exportInput.recoveryPackage }), /plan.*digest|pinned.*plan/i);
  assert.throws(() => exportTrade({ ...exportInput, attestations: exportInput.attestations.slice(0, 1) }), /attestations/);
});

test('batch rejects unverified exports, immature trades and changed or consumed nullifier paths', () => {
  const { inputs, proposal } = demo;
  assert.throws(() => prepareBatch({ ...inputs, trades: inputs.trades.map((row) => ({ ...row })) }), /verified trade exports/);
  assert.throws(() => prepareBatch({ ...inputs, trades: [inputs.trades[0], inputs.trades[0]] }), /duplicate/);
  assert.throws(() => prepareBatch({ ...inputs, evaluationHeight: 1000 }), /immature/);
  assert.throws(() => prepareBatch({ ...inputs, oldNullifierRoot: '00'.repeat(32) }), /prior root/);
  assert.throws(() => prepareBatch({ ...inputs, paths: [...inputs.paths].reverse() }), /canonical outpoint order/);
  assert.throws(() => buildNullifierPaths(proposal.nullifiers, proposal.nullifiers), /already consumed/);
});

test('application signatures cannot be replaced with DLC attestations or replayed under new consent context', () => {
  const { inputs, proposal, signedRows } = demo;
  const badRows = structuredClone(signedRows);
  badRows[0].oracleSignatures[0] = badRows[0].summarySignatures[0];
  assert.throws(() => assembleWitness(proposal, badRows), /invalid batch application signature/);
  const changed = prepareBatch({ ...inputs, validUntilHeight: inputs.validUntilHeight + 1 });
  assert.throws(() => assembleWitness(changed, signedRows), /invalid batch application signature/);
});


test('proof verification fails before launching a host for altered journals, expired context and stale roots', (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'lnmarkets-batch-policy-'));
  const journalPath = path.join(directory, 'journal.bin');
  t.after(() => {
    fs.unlinkSync(journalPath);
    fs.rmdirSync(directory);
  });
  const { proposal } = demo;
  const trustedJournal = Buffer.from(proposal.expectedJournalHex, 'hex');
  fs.writeFileSync(journalPath, trustedJournal);
  const policy = {
    network: 'bitcoin-regtest',
    hostExecutable: path.join(directory, 'absent-host'),
    hostSha256: 'aa'.repeat(32),
    expectedJournalSha256: proposal.expectedJournalSha256,
    currentNullifierRoot: proposal.context.oldNullifierRoot,
    expectedEpoch: proposal.context.epoch,
    outputCount: 3,
    observedHeight: proposal.context.evaluationHeight
  };
  const request = { journalPath, proofPath: path.join(directory, 'absent-proof'), reportPath: path.join(directory, 'report.json') };
  assert.throws(() => verifyBatchProof({ ...request, policy: { ...policy, network: 'bitcoin-mainnet' } }), /trusted regtest/);
  assert.throws(() => verifyBatchProof({ ...request, policy: { ...policy, observedHeight: 1011 } }), /validity window/);
  assert.throws(() => verifyBatchProof({ ...request, policy: { ...policy, currentNullifierRoot: proposal.context.newNullifierRoot } }), /stale/);
  assert.throws(() => verifyBatchProof({ ...request, policy: { ...policy, expectedEpoch: '3' } }), /approved epoch/);
  const altered = Buffer.from(trustedJournal);
  altered[92] ^= 1;
  fs.writeFileSync(journalPath, altered);
  assert.throws(() => verifyBatchProof({ ...request, policy }), /independently approved/);
  assert.equal(fs.existsSync(request.reportPath), false);
});

test('batch window must close before the earliest refund height', () => {
  const { inputs } = demo;
  const refundHeight = Math.min(...fixtures.map(({ trade }) => trade.summary.refundHeight));
  assert.equal(refundHeight, 1200);
  const lastAllowed = refundHeight - REFUND_MARGIN_BLOCKS - 1;
  assert.doesNotThrow(() => prepareBatch({ ...inputs, validUntilHeight: lastAllowed }));
  for (const validUntilHeight of [lastAllowed + 1, refundHeight, 499_999_999]) {
    assert.throws(() => prepareBatch({ ...inputs, validUntilHeight }), /before every refund height/);
  }
  assert.throws(() => prepareBatch({ ...inputs, evaluationHeight: 5000, validUntilHeight: 5001 }), /before every refund height/);
  assert.throws(() => prepareBatch({ ...inputs, epoch: '18446744073709551616' }), /invalid batch epoch/);
});

test('a DLC attestation over the batch oracle digest is not a batch oracle signature', () => {
  const { proposal, signedRows } = demo;
  const row = fixtures.find(({ trade }) => trade.nullifier === proposal.nullifiers[0]);
  const digest = Buffer.from(row.trade.oracleDigest, 'hex');
  const secrets = new Map(row.oracleSecrets.map((secret) => [xOnlyPubkey(secret).toString('hex'), secret]));
  const rows = structuredClone(signedRows);
  rows[0].oracleSignatures = row.trade.oracleIndices.map((oracleIndex, n) => {
    const announcement = buildDlcOracle(secrets.get(row.trade.summary.oracleKeys[oracleIndex]), BigInt(9000 + n), {
      eventId: 'unrelated/other-product/event', outcomeMessages: [digest]
    });
    return announcement.rx + bytes32(dlcAttest(announcement, digest)).toString('hex');
  });
  assert.throws(() => assembleWitness(proposal, rows), /invalid batch application signature/);
});

test('the verifier runs from a pinned private copy, and the receipt records the window', (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'lnmarkets-batch-verifier-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');
  const { proposal } = demo;
  const journal = Buffer.from(proposal.expectedJournalHex, 'hex');
  const journalPath = path.join(directory, 'journal.bin');
  fs.writeFileSync(journalPath, journal);
  const proofNames = ['authorization', 'curve', 'nullifier'];
  for (const name of proofNames) fs.writeFileSync(path.join(directory, name + '.bin'), 'proof ' + name);
  const hostExecutable = path.join(directory, 'verifier.bin');
  const approved = Buffer.from('approved verifier bytes');
  fs.writeFileSync(hostExecutable, approved);
  const policy = {
    network: 'bitcoin-regtest', hostExecutable, hostSha256: sha256(approved),
    expectedJournalSha256: proposal.expectedJournalSha256, currentNullifierRoot: proposal.context.oldNullifierRoot,
    expectedEpoch: proposal.context.epoch, outputCount: 3, observedHeight: proposal.context.evaluationHeight
  };
  const launched = [];
  const run = (file, args) => {
    // A writer of the configured path swaps it after the pin check.
    fs.writeFileSync(hostExecutable, 'unapproved bytes');
    launched.push({ file, digest: sha256(fs.readFileSync(file)) });
    const [journalFile, , ...proofFiles] = args;
    return { status: 0, stderr: '', stdout: JSON.stringify({
      status: 'nova_batch_proof_verified', network: 'bitcoin-regtest',
      journal_sha256: sha256(fs.readFileSync(journalFile)),
      ...Object.fromEntries(proofNames.map((name, i) => [name + '_sha256', sha256(fs.readFileSync(proofFiles[i]))]))
    }) };
  };
  const reportPath = path.join(directory, 'receipt.json');
  const receipt = verifyBatchProof({ journalPath, proofPath: directory, reportPath, policy, run });
  assert.equal(launched.length, 1);
  assert.notEqual(path.resolve(launched[0].file), path.resolve(hostExecutable));
  assert.equal(launched[0].digest, policy.hostSha256, 'the launched file is the pinned copy');
  assert.equal(fs.existsSync(path.dirname(launched[0].file)), false, 'the private copy is removed');
  assert.equal(receipt.evaluationHeight, proposal.context.evaluationHeight);
  assert.equal(receipt.validUntilHeight, proposal.context.validUntilHeight);
  assert.equal(receipt.observedHeight, policy.observedHeight);
  assert.equal(receipt.acceptedContractsRoot, proposal.context.acceptedContractsRoot);
  assert.deepEqual(JSON.parse(fs.readFileSync(reportPath, 'utf8')), receipt);

  // The swapped file is now at the configured path: its copy fails the pin and nothing runs.
  assert.throws(() => verifyBatchProof({
    journalPath, proofPath: directory, reportPath: path.join(directory, 'second.json'), policy, run
  }), /differs from its approval pin/);
  assert.equal(launched.length, 1);
  assert.throws(() => verifyBatchProof({
    journalPath, proofPath: directory, reportPath: path.join(directory, 'third.json'),
    policy: { ...policy, expectedEpoch: '18446744073709551616' }, run
  }), /trusted regtest policy/);
});
