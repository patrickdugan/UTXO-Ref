const bitcoin = require('../../node-dlc/packages/messaging/node_modules/bitcoinjs-lib/src');
const tinysecp = require('../../node-dlc/packages/messaging/node_modules/tiny-secp256k1');
const schnorr = require('../../node-dlc/packages/messaging/node_modules/bip-schnorr');
const {
  witnessStackToScriptWitness
} = require('../../node-dlc/packages/messaging/node_modules/bitcoinjs-lib/src/psbt/psbtutils');
const {
  tapleafHash
} = require('../../node-dlc/packages/messaging/node_modules/bitcoinjs-lib/src/payments/bip341');

const nostr = require('../nostr_agent');
const escrow = require('../bitvm_escrow');
const { AuditRecord, CASE_STATUSES, sha256Hex } = require('./types');
const { buildCaseId } = require('./workflow');

function inferNetwork(address) {
  const text = String(address || '').toLowerCase();
  if (text.startsWith('bcrt1')) {
    return 'regtest';
  }
  if (text.startsWith('tb1')) {
    return 'testnet';
  }
  if (text.startsWith('tltc1')) {
    return 'litecoin-testnet';
  }
  if (text.startsWith('ltc1')) {
    return 'litecoin';
  }
  if (text.startsWith('bc1')) {
    return 'bitcoin';
  }
  return 'regtest';
}

function compressedPubkeyFromPrivateKeyHex(privateKeyHex) {
  const point = tinysecp.pointFromScalar(Buffer.from(privateKeyHex, 'hex'), true);
  if (!point) {
    throw new Error('Failed to derive compressed pubkey');
  }
  return Buffer.from(point);
}

function makeTaprootSigner(privateKeyHex) {
  return {
    publicKey: compressedPubkeyFromPrivateKeyHex(privateKeyHex),
    signSchnorr(hash) {
      return Buffer.from(schnorr.sign(privateKeyHex, hash));
    }
  };
}

function keyFieldToPrivateKeyHex(keyField, keyring) {
  switch (String(keyField || '')) {
    case 'refundPubkey':
      return keyring.buyerPrivateKeyHex;
    case 'releasePubkey':
      return keyring.sellerPrivateKeyHex;
    case 'notaryPubkey':
      return keyring.notaryPrivateKeyHex;
    default:
      return null;
  }
}

function finalizeWithWitnessPlan(psbt, decisionContent, keyring) {
  const input = psbt.data.inputs[0];
  const tapLeaf = input.tapLeafScript[0];
  const targetLeafHash = tapleafHash({
    output: tapLeaf.script,
    version: tapLeaf.leafVersion
  });
  const signatures = new Map(
    (input.tapScriptSig || [])
      .filter((entry) => entry.leafHash.equals(targetLeafHash))
      .map((entry) => [entry.pubkey.toString('hex'), entry.signature])
  );
  const witnessStack = (decisionContent.authorization?.witnessPlan?.signatureSlots || []).map((slot) => {
    if (!slot.signed || slot.keyField == null) {
      return Buffer.alloc(0);
    }
    const pubkeyHex = nostr.derivePubkeyHex(keyFieldToPrivateKeyHex(slot.keyField, keyring));
    const signature = signatures.get(pubkeyHex);
    if (!signature) {
      throw new Error(`Missing taproot signature for ${slot.signerRole}`);
    }
    return signature;
  });
  witnessStack.push(tapLeaf.script, tapLeaf.controlBlock);

  psbt.finalizeTaprootInput(0, targetLeafHash, () => ({
    finalScriptWitness: witnessStackToScriptWitness(witnessStack)
  }));
}

function findLatestSettlementDecision(events, { threadId = null, allowedDecisionPubkeys = null } = {}) {
  const allowedSet = allowedDecisionPubkeys == null
    ? null
    : new Set(Array.from(allowedDecisionPubkeys, (value) => String(value).toLowerCase()));
  return events
    .filter((event) => {
      if (!event || event.kind !== nostr.EVENT_KINDS.settlementDecision) {
        return false;
      }
      if (!nostr.verifyEvent(event)) {
        return false;
      }
      if (threadId != null && nostr.tagValue(event, 'd') !== String(threadId)) {
        return false;
      }
      if (allowedSet != null && !allowedSet.has(String(event.pubkey || '').toLowerCase())) {
        return false;
      }
      return true;
    })
    .sort((left, right) => {
      if (left.created_at !== right.created_at) {
        return right.created_at - left.created_at;
      }
      return String(right.id || '').localeCompare(String(left.id || ''));
    })[0] || null;
}

function assertVerifiedDecisionAndPsbt({
  decisionEvent,
  content,
  psbt,
  normalizedNetwork,
  threadId = null,
  allowedDecisionPubkeys = null
}) {
  if (!decisionEvent || decisionEvent.kind !== nostr.EVENT_KINDS.settlementDecision) {
    throw new Error('Settlement signing requires a settlementDecision event');
  }
  if (!nostr.verifyEvent(decisionEvent)) {
    throw new Error('Settlement decision event failed Nostr Schnorr signature verification');
  }
  if (allowedDecisionPubkeys != null) {
    const allowedSet = new Set(Array.from(allowedDecisionPubkeys, (value) => String(value).toLowerCase()));
    if (!allowedSet.has(String(decisionEvent.pubkey || '').toLowerCase())) {
      throw new Error('Settlement decision event signer is not in allowedDecisionPubkeys');
    }
  }
  if (content == null || typeof content !== 'object' || Array.isArray(content)) {
    throw new Error('Settlement decision content must be a JSON object');
  }
  if (threadId != null) {
    if (nostr.tagValue(decisionEvent, 'd') !== String(threadId)) {
      throw new Error('Settlement decision event thread tag does not match threadId');
    }
    if (content.tradeId != null && String(content.tradeId) !== String(threadId)) {
      throw new Error('Settlement decision content tradeId does not match threadId');
    }
  }
  if (content.bitvmChallenge?.verification?.ok === false) {
    throw new Error('Refusing to sign settlement whose BitVM transition verification failed');
  }
  if (!Array.isArray(psbt.data.inputs) || psbt.data.inputs.length !== 1) {
    throw new Error('Settlement PSBT must contain exactly one input');
  }
  const input0 = psbt.data.inputs[0];
  if (!Array.isArray(input0.tapLeafScript) || input0.tapLeafScript.length !== 1) {
    throw new Error('Settlement PSBT input must contain exactly one tapLeafScript');
  }
  if (input0.witnessUtxo == null || !Buffer.isBuffer(input0.witnessUtxo.script)) {
    throw new Error('Settlement PSBT input must carry witnessUtxo');
  }
  if (typeof content.taprootAddress === 'string' && content.taprootAddress.length > 0) {
    const derivedAddress = bitcoin.address.fromOutputScript(
      input0.witnessUtxo.script,
      normalizedNetwork
    );
    if (derivedAddress !== content.taprootAddress) {
      throw new Error('Settlement PSBT witnessUtxo script does not match content.taprootAddress');
    }
  }
  if (!psbt.data.globalMap?.unsignedTx) {
    throw new Error('Settlement PSBT is missing unsigned transaction data');
  }
  const unsignedTx = bitcoin.Transaction.fromBuffer(psbt.data.globalMap.unsignedTx.toBuffer());
  if (unsignedTx.ins.length !== 1) {
    throw new Error('Settlement unsigned transaction must spend exactly one input');
  }
  if (typeof content.txId !== 'string' || !/^[0-9a-f]{64}$/i.test(content.txId)) {
    throw new Error('Settlement decision content must commit to a 32-byte txId');
  }
  if (unsignedTx.getId().toLowerCase() !== content.txId.toLowerCase()) {
    throw new Error('Settlement PSBT transaction ID does not match signed decision content.txId');
  }
  if (typeof content.txHex === 'string' && content.txHex.length > 0) {
    if (unsignedTx.toHex().toLowerCase() !== content.txHex.toLowerCase()) {
      throw new Error('Settlement PSBT unsigned transaction does not match signed decision content.txHex');
    }
  }
  if (Array.isArray(content.outputs)) {
    const hasAnchor = typeof content.commitmentAnchor === 'string' && content.commitmentAnchor.length > 0;
    const expectedOutputCount = content.outputs.length + (hasAnchor ? 1 : 0);
    if (unsignedTx.outs.length !== expectedOutputCount) {
      throw new Error('Settlement PSBT output count does not match signed decision content.outputs');
    }
    for (let i = 0; i < content.outputs.length; i++) {
      const expected = content.outputs[i];
      const actual = unsignedTx.outs[i];
      if (BigInt(actual.value) !== BigInt(expected.amountSats) ||
          actual.script.toString('hex').toLowerCase() !== String(expected.scriptPubKeyHex || '').toLowerCase()) {
        throw new Error(`Settlement PSBT output ${i} does not match signed decision content`);
      }
    }
    if (hasAnchor) {
      const anchorHex = content.commitmentAnchor.toLowerCase();
      if (!/^[0-9a-f]{64}$/.test(anchorHex)) {
        throw new Error('Settlement decision commitmentAnchor must be 32-byte hex');
      }
      const anchorOut = unsignedTx.outs[content.outputs.length];
      if (anchorOut.value !== 0 || anchorOut.script.toString('hex').toLowerCase() !== `6a20${anchorHex}`) {
        throw new Error('Settlement PSBT commitment anchor output does not match signed decision content');
      }
    }
  }
  const signedSlots = (content.authorization?.witnessPlan?.signatureSlots || []).filter(
    (slot) => slot && slot.signed && slot.keyField != null
  );
  if (signedSlots.length === 0) {
    throw new Error('Settlement decision witnessPlan has no signature slots to sign');
  }
}

function buildSignedSettlement({
  decisionEvent,
  keyring,
  network = null,
  threadId = null,
  allowedDecisionPubkeys = null
}) {
  if (!decisionEvent || typeof decisionEvent !== 'object') {
    throw new Error('decisionEvent is required');
  }
  const content = typeof decisionEvent.content === 'string'
    ? JSON.parse(decisionEvent.content)
    : decisionEvent.content;
  if (content == null || typeof content !== 'object' || typeof content.psbtBase64 !== 'string' || content.psbtBase64.length === 0) {
    throw new Error('Settlement decision content is missing psbtBase64');
  }
  const resolvedNetwork = network || inferNetwork(content.taprootAddress);
  const normalizedNetwork = escrow.onchain.normalizeNetwork(resolvedNetwork);
  const psbt = bitcoin.Psbt.fromBase64(content.psbtBase64, {
    network: normalizedNetwork
  });

  assertVerifiedDecisionAndPsbt({
    decisionEvent,
    content,
    psbt,
    normalizedNetwork,
    threadId,
    allowedDecisionPubkeys
  });

  (content.authorization?.witnessPlan?.signatureSlots || []).forEach((slot) => {
    if (!slot.signed || slot.keyField == null) {
      return;
    }
    const privateKeyHex = keyFieldToPrivateKeyHex(slot.keyField, keyring);
    if (privateKeyHex == null) {
      throw new Error(`Missing private key for ${slot.keyField}`);
    }
    psbt.signInput(0, makeTaprootSigner(privateKeyHex), [bitcoin.Transaction.SIGHASH_DEFAULT]);
  });

  finalizeWithWitnessPlan(psbt, content, keyring);
  const finalTx = psbt.extractTransaction();
  if (finalTx.getId().toLowerCase() !== content.txId.toLowerCase()) {
    throw new Error('Finalized settlement transaction ID diverged from signed decision content.txId');
  }
  return {
    network: resolvedNetwork,
    txHex: finalTx.toHex(),
    txId: finalTx.getId(),
    signedRoles: (content.authorization?.witnessPlan?.signatureSlots || [])
      .filter((slot) => slot.signed)
      .map((slot) => slot.signerRole)
  };
}

function signThreadSettlement({
  threadId,
  eventStore,
  keyring,
  network = null,
  allowedDecisionPubkeys = null
}) {
  const events = eventStore.listThread(threadId);
  const threadRuntime = nostr.summarizeThreadRuntime(events);
  if (threadRuntime.appeal?.content?.status === 'pending') {
    throw new Error(`Settlement signing is stayed by a pending appeal for thread ${threadId}`);
  }
  const decisionEvent = findLatestSettlementDecision(events, {
    threadId,
    allowedDecisionPubkeys
  });
  if (decisionEvent == null) {
    throw new Error(`No verified settlement decision event found for thread ${threadId}`);
  }
  return buildSignedSettlement({
    decisionEvent,
    keyring,
    network,
    threadId,
    allowedDecisionPubkeys
  });
}

function defaultBroadcaster() {
  return {
    async broadcastSignedSettlement({ txHex }) {
      return {
        mode: 'dry_run',
        txHex,
        txId: bitcoin.Transaction.fromHex(txHex).getId()
      };
    }
  };
}

function jobPriority(action) {
  if (action === 'prepare_signer_bundle') {
    return 0;
  }
  if (action === 'broadcast_signed_settlement') {
    return 1;
  }
  return 100;
}

async function processSignerJob({
  job,
  controlStore,
  eventStore,
  keyring,
  broadcaster = defaultBroadcaster(),
  nowMs = Date.now(),
  network = null,
  workerId = null
}) {
  const caseId = job.caseId || buildCaseId(job.threadId);
  const caseRecord = await controlStore.getCase(caseId);
  if (caseRecord == null) {
    throw new Error(`Unknown case ${caseId}`);
  }

  if (job.action === 'prepare_signer_bundle') {
    const signedSettlement = signThreadSettlement({
      threadId: job.threadId,
      eventStore,
      keyring,
      network
    });
    await controlStore.upsertCase({
      ...caseRecord.toJSON(),
      status: CASE_STATUSES.settlementPending,
      updatedAtMs: nowMs,
      signerJob: {
        ...(caseRecord.signerJob || {}),
        preparedTxHex: signedSettlement.txHex,
        preparedTxId: signedSettlement.txId,
        signedRoles: signedSettlement.signedRoles,
        preparedAtMs: nowMs
      }
    });
    await controlStore.appendAudit(new AuditRecord({
      auditId: `audit:${sha256Hex(`${caseId}:${job.jobId}:prepared`)}`,
      caseId,
      threadId: job.threadId,
      actor: 'signer_daemon',
      action: 'prepared_signer_bundle',
      createdAtMs: nowMs,
      details: {
        jobId: job.jobId,
        preparedTxId: signedSettlement.txId,
        signedRoles: signedSettlement.signedRoles
      }
    }));
    await controlStore.completeJob(job.jobId, {
      workerId
    });
    return {
      jobId: job.jobId,
      action: job.action,
      preparedTxId: signedSettlement.txId
    };
  }

  if (job.action === 'broadcast_signed_settlement') {
    if (caseRecord.status === CASE_STATUSES.appealPending) {
      throw new Error(`Settlement broadcast is stayed by a pending appeal for thread ${job.threadId}`);
    }
    const threadRuntime = nostr.summarizeThreadRuntime(eventStore.listThread(job.threadId));
    if (threadRuntime.appeal?.content?.status === 'pending') {
      throw new Error(`Settlement broadcast is stayed by a pending appeal for thread ${job.threadId}`);
    }
    const preparedTxHex = caseRecord.signerJob?.preparedTxHex;
    if (typeof preparedTxHex !== 'string' || preparedTxHex.length === 0) {
      await controlStore.failJob(job.jobId, {
        error: 'prepared_tx_missing',
        retryDelayMs: 1000,
        workerId
      });
      return {
        jobId: job.jobId,
        action: job.action,
        deferred: true
      };
    }
    const broadcast = await broadcaster.broadcastSignedSettlement({
      txHex: preparedTxHex,
      threadId: job.threadId
    });
    await controlStore.upsertCase({
      ...caseRecord.toJSON(),
      status: CASE_STATUSES.settled,
      updatedAtMs: nowMs,
      signerJob: {
        ...(caseRecord.signerJob || {}),
        preparedTxHex,
        preparedTxId: caseRecord.signerJob?.preparedTxId || broadcast.txId,
        broadcastTxId: broadcast.txId,
        broadcastMode: broadcast.mode || 'external',
        broadcastAtMs: nowMs
      }
    });
    await controlStore.appendAudit(new AuditRecord({
      auditId: `audit:${sha256Hex(`${caseId}:${job.jobId}:broadcast`)}`,
      caseId,
      threadId: job.threadId,
      actor: 'signer_daemon',
      action: 'broadcast_signed_settlement',
      createdAtMs: nowMs,
      details: {
        jobId: job.jobId,
        txId: broadcast.txId,
        mode: broadcast.mode || 'external'
      }
    }));
    await controlStore.completeJob(job.jobId, {
      workerId
    });
    return {
      jobId: job.jobId,
      action: job.action,
      txId: broadcast.txId
    };
  }

  throw new Error(`Unsupported signer job action: ${job.action}`);
}

async function runSignerDaemonOnce({
  controlStore,
  eventStore,
  keyring,
  broadcaster = defaultBroadcaster(),
  nowMs = Date.now(),
  limit = 10,
  leaseMs = 30000,
  network = null,
  workerId = null
}) {
  const leasedJobs = await controlStore.leaseDueJobs({
    nowMs,
    workerId,
    limit,
    leaseMs
  });
  const supportedJobs = leasedJobs
    .filter((job) =>
      job.action === 'prepare_signer_bundle' ||
      job.action === 'broadcast_signed_settlement'
    )
    .sort((left, right) => jobPriority(left.action) - jobPriority(right.action));

  const results = [];
  for (const job of supportedJobs) {
    try {
      const result = await processSignerJob({
        job,
        controlStore,
        eventStore,
        keyring,
        broadcaster,
        nowMs,
        network,
        workerId
      });
      results.push(result);
    } catch (error) {
      await controlStore.failJob(job.jobId, {
        error: error.message,
        retryDelayMs: 5000,
        workerId
      });
      await controlStore.appendAudit(new AuditRecord({
        auditId: `audit:${sha256Hex(`${job.caseId}:${job.jobId}:error`)}`,
        caseId: job.caseId,
        threadId: job.threadId,
        actor: 'signer_daemon',
        action: 'job_failed',
        createdAtMs: nowMs,
        details: {
          jobId: job.jobId,
          error: error.message
        }
      }));
      results.push({
        jobId: job.jobId,
        action: job.action,
        error: error.message
      });
    }
  }

  return {
    leasedJobs: supportedJobs,
    results
  };
}

module.exports = {
  inferNetwork,
  buildSignedSettlement,
  signThreadSettlement,
  processSignerJob,
  runSignerDaemonOnce
};
