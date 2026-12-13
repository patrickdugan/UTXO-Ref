/**
 * UTXORef V2 TradeLayer Espresso Withdrawal Epoch Statement (`tl-espresso-withdrawal-epoch-statement/v1`)
 *
 * Binds:
 * - Authoritative TradeLayer checkpoint
 * - Existing UTXORef V2 funding set (`buildFundingSetV2`)
 * - Existing UTXORef withdrawal commitment (`buildTradeLayerWithdrawalQueue`)
 * - Existing UTXORef V2 ordered payout vector (`buildPayoutSetV2` & `outputVectorHashV2`)
 * - Residual rollover output semantics (fresh disjoint PQSB domain required for Espresso vaults)
 * - Exact fees & satoshi conservation
 * - Vault authorization policy digest & version
 * - Reserve reconciliation commitment
 *
 * Emits a common EspressoVM `ProofStatement` payload (`statement_id`, `policy_digest`,
 * `claimed_state_root_hex`, `expected_state_root_hex`, `payout_amount_sats`).
 *
 * Explicit claims separation:
 * - `utxorefSettlementConformance`: established within declared UTXORef relation only.
 * - `tradelayerEconomicValidity`: ALWAYS false here; requires authenticated ledger inputs
 *   and TradeLayer's own independent economic transition verification.
 */

const crypto = require('crypto');
const { canonicalStringify } = require('./m1_spec');
const {
  buildFundingSetV2,
  buildPayoutSetV2,
  outputVectorHashV2,
  strictUnsignedTx
} = require('./utxoref_v2');
const { verifyTradeLayerWithdrawalQueue } = require('./tradelayer_withdrawal_queue_referee');
const { verifyTradeLayerReserveReconciliation } = require('./tradelayer_reserve_reconciliation_referee');
const {
  NETWORK_GENESIS_HASHES,
  getAuthorizationProfile,
  normalizeEspressoNetwork
} = require('./utxoref_v2_espresso_profile');
const { toSats } = require('./taproot_reserve_vault');

const STATEMENT_SCHEMA = 'tl-espresso-withdrawal-epoch-statement/v1';
const STATEMENT_DOMAIN = Buffer.from('TL_ESPRESSO_WITHDRAWAL_EPOCH_STATEMENT_V1\0', 'ascii');
const PROPOSAL_DOMAIN = Buffer.from('TL_ESPRESSO_PROPOSAL_DIGEST_V1\0', 'ascii');

function sha256Hex(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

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

function normalizeCheckpoint(cp = {}) {
  if (!cp || typeof cp !== 'object') throw new Error('tradelayerCheckpoint is required');
  const finalizedHeight = Number(cp.finalizedHeight);
  if (!Number.isInteger(finalizedHeight) || finalizedHeight < 0) {
    throw new Error('tradelayerCheckpoint.finalizedHeight must be a non-negative integer');
  }
  return {
    checkpointHash: assertHex(cp.checkpointHash, 32, 'tradelayerCheckpoint.checkpointHash'),
    finalizedHeight,
    stateRootHex: assertHex(cp.stateRootHex, 32, 'tradelayerCheckpoint.stateRootHex'),
    ledgerSnapshotHash: assertHex(cp.ledgerSnapshotHash, 32, 'tradelayerCheckpoint.ledgerSnapshotHash'),
    signerKeyId: boundedId(cp.signerKeyId, 'tradelayerCheckpoint.signerKeyId')
  };
}

function normalizeResidualOutput(residual, fundingOutpoints, profile) {
  if (!residual || typeof residual !== 'object') {
    throw new Error('residualOutput is required');
  }
  const amountSats = toSats(residual.amountSats, 'residualOutput.amountSats');
  if (amountSats === 0n) {
    return {
      required: false,
      amountSats: '0',
      scriptPubKeyHex: null,
      destinationVaultDomainId: null
    };
  }
  if (amountSats < 330n) {
    throw new Error('non-zero residualOutput.amountSats is below dust floor (330 sats)');
  }
  const scriptPubKeyHex = String(residual.scriptPubKeyHex || '').toLowerCase();
  if (!scriptPubKeyHex || scriptPubKeyHex.length % 2 !== 0 || !/^[0-9a-f]+$/.test(scriptPubKeyHex)) {
    throw new Error('residualOutput.scriptPubKeyHex must be even-length hex');
  }
  const destinationVaultDomainId = boundedId(residual.destinationVaultDomainId, 'residualOutput.destinationVaultDomainId');
  // PQSB one-time rule: residual rollover MUST pay to a fresh disjoint vault scriptPubKey!
  if (profile.securityAssumptions.oneTimePoolConstraint) {
    for (const f of fundingOutpoints) {
      if (String(f.scriptPubKeyHex).toLowerCase() === scriptPubKeyHex) {
        throw new Error('PQSB one-time safety violation: residual output cannot reuse a spent funding scriptPubKey');
      }
    }
  }
  return {
    required: true,
    amountSats: amountSats.toString(),
    scriptPubKeyHex,
    destinationVaultDomainId
  };
}

function buildTradeLayerWithdrawalEpochStatement(input = {}) {
  const network = normalizeEspressoNetwork(input.network);
  const profile = getAuthorizationProfile(input.vaultPolicyVersion || 'utxoref-espresso-pqsb-v1');
  const vaultId = boundedId(input.vaultId, 'vaultId');
  const vaultPolicyDigest = assertHex(input.vaultPolicyDigest, 32, 'vaultPolicyDigest');
  const contractId = assertHex(input.contractId, 32, 'contractId');
  const epochId = toSats(input.epochId, 'epochId').toString();

  const checkpoint = normalizeCheckpoint(input.tradelayerCheckpoint);
  const fundingSet = buildFundingSetV2(input.fundingOutpoints);

  const queueCheck = verifyTradeLayerWithdrawalQueue(input.withdrawalQueue);
  if (!queueCheck.ok) {
    throw new Error(`invalid withdrawalQueue: ${queueCheck.reason}`);
  }
  if (String(input.withdrawalQueue.queueCore.epochId) !== epochId) {
    throw new Error('withdrawalQueue epochId does not match statement epochId');
  }

  const reconciliationCheck = verifyTradeLayerReserveReconciliation(
    input.reconciliation,
    input.withdrawalQueue,
    input.currentHeight !== undefined ? { currentHeight: input.currentHeight } : {}
  );
  if (!reconciliationCheck.ok) {
    throw new Error(`invalid reconciliation: ${reconciliationCheck.reason}`);
  }
  if (!reconciliationCheck.solvent) {
    throw new Error('reserve reconciliation is insolvent or stale');
  }

  const payoutSet = buildPayoutSetV2(input.payouts, { contractId, epochId });
  if (BigInt(payoutSet.payoutTotalSats) !== BigInt(input.withdrawalQueue.queueCore.totalSats)) {
    throw new Error('ordered payout total does not match withdrawalQueue payable cap');
  }

  const residualOutput = normalizeResidualOutput(input.residualOutput, fundingSet.funding, profile);
  const feeSats = toSats(input.feeSats, 'feeSats');
  const payoutTotal = BigInt(payoutSet.payoutTotalSats);
  const residualAmount = BigInt(residualOutput.amountSats);
  const fundingTotal = BigInt(fundingSet.fundingTotalSats);
  if (payoutTotal + residualAmount + feeSats !== fundingTotal) {
    throw new Error(
      `exact conservation violated: payouts(${payoutTotal}) + residual(${residualAmount}) + fee(${feeSats}) != funding(${fundingTotal})`
    );
  }

  // Ordered Bitcoin transaction outputs: payouts first in exact index order, then residual output if > 0
  const orderedTxOutputs = payoutSet.payouts.map((p) => ({
    valueSats: p.amountSats,
    scriptPubKeyHex: p.scriptPubKeyHex
  }));
  if (residualOutput.required) {
    orderedTxOutputs.push({
      valueSats: residualOutput.amountSats,
      scriptPubKeyHex: residualOutput.scriptPubKeyHex
    });
  }
  const outputsHash = outputVectorHashV2(orderedTxOutputs);

  let proposalTx = null;
  if (input.unsignedTxHex) {
    const parsed = strictUnsignedTx(input.unsignedTxHex);
    if (parsed.vin.length !== fundingSet.fundingCount) {
      throw new Error('unsignedTxHex input count mismatch');
    }
    if (parsed.vout.length !== orderedTxOutputs.length) {
      throw new Error('unsignedTxHex output count mismatch');
    }
    const observedOutputs = parsed.vout.map((o) => ({
      valueSats: o.value.toString(),
      scriptPubKeyHex: o.script.toString('hex')
    }));
    if (outputVectorHashV2(observedOutputs) !== outputsHash) {
      throw new Error('unsignedTxHex outputs do not match ordered payout + residual vector');
    }
    const rawBuf = Buffer.from(input.unsignedTxHex, 'hex');
    const txidBuf = crypto.createHash('sha256').update(crypto.createHash('sha256').update(rawBuf).digest()).digest();
    proposalTx = {
      unsignedTxSha256: sha256Hex(rawBuf),
      txid: Buffer.from(txidBuf).reverse().toString('hex'),
      inputCount: parsed.vin.length,
      outputCount: parsed.vout.length,
      outputsHash
    };
  } else {
    proposalTx = {
      unsignedTxSha256: null,
      txid: null,
      inputCount: fundingSet.fundingCount,
      outputCount: orderedTxOutputs.length,
      outputsHash
    };
  }

  const core = {
    schema: STATEMENT_SCHEMA,
    statementVersion: 1,
    network,
    chainGenesisHash: NETWORK_GENESIS_HASHES[network],
    vaultId,
    contractId,
    epochId,
    vaultPolicyVersion: profile.profileId,
    vaultPolicyDigest,
    tradelayerCheckpoint: checkpoint,
    fundingSet: {
      fundingRoot: fundingSet.fundingRoot,
      fundingCount: fundingSet.fundingCount,
      fundingTotalSats: fundingSet.fundingTotalSats,
      outpoints: fundingSet.funding.map((f) => ({
        txid: f.txid,
        vout: f.vout,
        amountSats: f.amountSats,
        scriptPubKeyHex: f.scriptPubKeyHex
      }))
    },
    withdrawalCommitment: {
      queueHash: input.withdrawalQueue.queueHash,
      withdrawalRootHex: input.withdrawalQueue.queueCore.withdrawalRootHex,
      commitmentHashHex: input.withdrawalQueue.queueCore.commitmentHashHex,
      capSats: input.withdrawalQueue.queueCore.totalSats,
      payableCount: queueCheck.payableCount
    },
    orderedPayoutVector: {
      payoutRoot: payoutSet.payoutRoot,
      outputsHash,
      payoutCount: payoutSet.payoutCount,
      payoutTotalSats: payoutSet.payoutTotalSats,
      payouts: payoutSet.payouts.map((p) => ({
        index: p.index,
        requestId: p.requestId,
        requestIdHash: p.requestIdHash,
        role: p.role,
        amountSats: p.amountSats,
        scriptPubKeyHex: p.scriptPubKeyHex
      }))
    },
    residualOutput,
    feeSats: feeSats.toString(),
    reconciliationHash: input.reconciliation.reconciliationHash,
    proposalTx,
    claims: {
      utxorefSettlementConformance: {
        relation: 'tl-espresso-withdrawal-epoch-conformance-v1',
        declaredScope: 'binds_checkpoint_funding_withdrawal_payouts_residual_fees_and_policy_within_utxoref_relation_only'
      },
      tradelayerEconomicValidity: {
        verified: false,
        requires: [
          'authenticated_bitcoin_headers_and_utxo_provenance',
          'full_tradelayer_consensus_state_transition_proof',
          'independent_economic_validity_verifier'
        ]
      }
    },
    qualificationFlags: {
      productionQualified: false,
      postQuantumCertified: false,
      publicSignetApproved: false,
      custodyAuthorized: false,
      securityQualification: 'UNVERIFIED'
    }
  };

  const statementDigest = sha256Hex(Buffer.concat([STATEMENT_DOMAIN, Buffer.from(canonicalStringify(core), 'utf8')]));
  const proposalDigest = sha256Hex(
    Buffer.concat([
      PROPOSAL_DOMAIN,
      Buffer.from(
        canonicalStringify({
          network,
          vaultId,
          epochId,
          vaultPolicyDigest,
          fundingRoot: fundingSet.fundingRoot,
          outputsHash,
          feeSats: feeSats.toString(),
          statementDigest
        }),
        'utf8'
      )
    ])
  );

  // Common EspressoVM ProofStatement layout (`EspressoVM/src/espressovm/proof_system.py`)
  const statementId = `tl-espresso:${network}:${vaultId}:epoch-${epochId}`;
  const espressoProofStatement = {
    statement_id: statementId,
    policy_digest: vaultPolicyDigest,
    claimed_state_root_hex: statementDigest,
    expected_state_root_hex: statementDigest,
    payout_amount_sats: Number(payoutTotal)
  };

  return {
    kind: 'tl_espresso_withdrawal_epoch_statement',
    version: 1,
    statementId,
    statementDigest,
    proposalDigest,
    espressoProofStatement,
    core
  };
}

function verifyTradeLayerWithdrawalEpochStatement(statement, anchors = {}) {
  try {
    if (!statement || statement.kind !== 'tl_espresso_withdrawal_epoch_statement' || statement.version !== 1) {
      return { ok: false, reason: 'wrong statement kind or version' };
    }
    const core = statement.core;
    if (!core || core.schema !== STATEMENT_SCHEMA) {
      return { ok: false, reason: 'wrong statement schema' };
    }
    const recomputedDigest = sha256Hex(Buffer.concat([STATEMENT_DOMAIN, Buffer.from(canonicalStringify(core), 'utf8')]));
    if (recomputedDigest !== statement.statementDigest) {
      return { ok: false, reason: 'statementDigest mismatch' };
    }
    const recomputedProposal = sha256Hex(
      Buffer.concat([
        PROPOSAL_DOMAIN,
        Buffer.from(
          canonicalStringify({
            network: core.network,
            vaultId: core.vaultId,
            epochId: core.epochId,
            vaultPolicyDigest: core.vaultPolicyDigest,
            fundingRoot: core.fundingSet.fundingRoot,
            outputsHash: core.orderedPayoutVector.outputsHash,
            feeSats: core.feeSats,
            statementDigest: recomputedDigest
          }),
          'utf8'
        )
      ])
    );
    if (recomputedProposal !== statement.proposalDigest) {
      return { ok: false, reason: 'proposalDigest mismatch' };
    }
    if (core.claims?.tradelayerEconomicValidity?.verified !== false) {
      return { ok: false, reason: 'statement unlawfully overclaimed tradelayerEconomicValidity' };
    }
    if (
      core.qualificationFlags?.productionQualified !== false
      || core.qualificationFlags?.postQuantumCertified !== false
      || core.qualificationFlags?.custodyAuthorized !== false
    ) {
      return { ok: false, reason: 'statement unlawfully overclaimed qualificationFlags' };
    }
    // Re-verify funding root, payout root, output vector hash, and conservation
    const fundingSet = buildFundingSetV2(core.fundingSet.outpoints);
    if (
      fundingSet.fundingRoot !== core.fundingSet.fundingRoot
      || fundingSet.fundingTotalSats !== core.fundingSet.fundingTotalSats
    ) {
      return { ok: false, reason: 'funding set root or total mismatch' };
    }
    const payoutSet = buildPayoutSetV2(core.orderedPayoutVector.payouts, {
      contractId: core.contractId,
      epochId: core.epochId
    });
    if (
      payoutSet.payoutRoot !== core.orderedPayoutVector.payoutRoot
      || payoutSet.payoutTotalSats !== core.orderedPayoutVector.payoutTotalSats
    ) {
      return { ok: false, reason: 'payout vector root or total mismatch' };
    }
    const orderedOutputs = payoutSet.payouts.map((p) => ({
      valueSats: p.amountSats,
      scriptPubKeyHex: p.scriptPubKeyHex
    }));
    if (core.residualOutput.required) {
      orderedOutputs.push({
        valueSats: core.residualOutput.amountSats,
        scriptPubKeyHex: core.residualOutput.scriptPubKeyHex
      });
    }
    if (outputVectorHashV2(orderedOutputs) !== core.orderedPayoutVector.outputsHash) {
      return { ok: false, reason: 'outputsHash mismatch' };
    }
    const total = BigInt(payoutSet.payoutTotalSats) + BigInt(core.residualOutput.amountSats) + BigInt(core.feeSats);
    if (total !== BigInt(fundingSet.fundingTotalSats)) {
      return { ok: false, reason: 'conservation mismatch' };
    }
    // Check EspressoVM ProofStatement alignment
    const ps = statement.espressoProofStatement;
    if (
      !ps
      || ps.statement_id !== statement.statementId
      || ps.policy_digest !== core.vaultPolicyDigest
      || ps.claimed_state_root_hex !== recomputedDigest
      || ps.expected_state_root_hex !== recomputedDigest
      || BigInt(ps.payout_amount_sats) !== BigInt(payoutSet.payoutTotalSats)
    ) {
      return { ok: false, reason: 'espressoProofStatement binding mismatch' };
    }
    // Optional caller-owned anchors
    if (anchors.expectedNetwork && core.network !== normalizeEspressoNetwork(anchors.expectedNetwork)) {
      return { ok: false, reason: 'anchored network mismatch' };
    }
    if (anchors.expectedCheckpointHash && core.tradelayerCheckpoint.checkpointHash !== anchors.expectedCheckpointHash) {
      return { ok: false, reason: 'anchored checkpointHash mismatch' };
    }
    if (anchors.expectedPolicyDigest && core.vaultPolicyDigest !== anchors.expectedPolicyDigest) {
      return { ok: false, reason: 'anchored vaultPolicyDigest mismatch' };
    }
    return {
      ok: true,
      statementId: statement.statementId,
      statementDigest: recomputedDigest,
      proposalDigest: recomputedProposal,
      utxorefSettlementConformanceVerified: true,
      tradelayerEconomicValidityVerified: false
    };
  } catch (err) {
    return { ok: false, reason: err.message };
  }
}

module.exports = {
  STATEMENT_SCHEMA,
  buildTradeLayerWithdrawalEpochStatement,
  verifyTradeLayerWithdrawalEpochStatement
};
