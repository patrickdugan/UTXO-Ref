/**
 * UTXORef V2 Espresso Deposit-to-Withdrawal Accounting & Reconciliation Bridge
 *
 * Connects `ReceiptDepositIndexer` (`m1_deposit_indexer.js`) and `ReceiptLedger`
 * (`m1_receipt_ledger.js`) to TradeLayer's collateral reserve/release and balance
 * updates under a single coherent, network-namespaced conservation model:
 *
 *   Confirmed deposit outpoints -> Credited collateral -> Reserved obligations
 *   -> Approved withdrawal requests -> Pending settlements -> Confirmed withdrawals
 *   -> Remaining reserve (active deposit outpoints + confirmed rollover outpoints)
 *
 * Exact conservation invariants (recomputed independently on every reconciliation):
 *   1. historical: creditedDepositsTotal == confirmedWithdrawalsTotal + confirmedFeesTotal + remainingReserve
 *   2. liability:  remainingReserve == sum(available) + sum(reserved) + sum(pendingPayouts + pendingFees)
 *   3. utxo:       remainingReserve == sum(unspent active vault outpoints)
 *
 * Separate namespaces per Bitcoin network (`bitcoin-regtest`, `bitcoin-signet`).
 */

const { ReceiptDepositIndexer } = require('./m1_deposit_indexer');
const { ReceiptLedger } = require('./m1_receipt_ledger');
const { buildTradeLayerWithdrawalQueue } = require('./tradelayer_withdrawal_queue_referee');
const { buildTradeLayerReserveReconciliation } = require('./tradelayer_reserve_reconciliation_referee');
const { sha256Hex } = require('./tradelayer_pnl_route_adapter');
const {
  normalizeEspressoNetwork,
  buildEspressoReserveVaultManifest,
  buildEspressoReserveVaultSet
} = require('./utxoref_v2_espresso_profile');
const { toSats } = require('./taproot_reserve_vault');

const LIFECYCLE_STATES = Object.freeze([
  'prepared',
  'proof_verified',
  'policy_approved',
  'authorized',
  'confirmed',
  'reconciled',
  'reorg_pending',
  'rejected',
  'quarantined'
]);

class EspressoVaultAccountingNamespace {
  constructor(options = {}) {
    this.network = normalizeEspressoNetwork(options.network || 'bitcoin-regtest');
    this.vaultId = String(options.vaultId || 'tl-espresso-vault-01');
    this.policyVersion = String(options.policyVersion || 'utxoref-espresso-pqsb-v1');
    this.policyDigest = String(options.policyDigest || '00'.repeat(32));
    this.minConfirmations = Number(options.minConfirmations || 1);
    this.indexer = new ReceiptDepositIndexer({
      network: this.network,
      minConfirmations: this.minConfirmations
    });
    const assetSymbol = this.network === 'bitcoin-regtest'
      ? 'rBTC-REGTEST-SAT'
      : this.network === 'bitcoin-testnet4'
        ? 'rBTC-TESTNET4-SAT'
        : 'rBTC-SIGNET-SAT';
    this.ledger = new ReceiptLedger({
      network: this.network,
      assetSymbol
    });
    // Per-account collateral state (all BigInt sats)
    this.reservedCollateral = new Map(); // accountId => BigInt
    this.pendingWithdrawals = new Map(); // accountId => BigInt
    this.confirmedWithdrawals = new Map(); // accountId => BigInt
    // Active unspent vault UTXOs: outpointKey => { txid, vout, amountSats, scriptPubKeyHex, witnessScriptSha256, witnessScriptBytes, countedOps, witnessStackItems, commitmentPoolDigest, observedAtHeight, epochId, disclosureState }
    this.activeOutpoints = new Map();
    this.lockedOutpoints = new Map(); // outpointKey => epochId (prepared/authorized exclusive binding)
    this.spentOutpoints = new Set();
    this.usedPoolDigests = new Set();
    this.epochs = new Map(); // epochId string => epoch record
    this.totalConfirmedPayoutsSats = 0n;
    this.totalConfirmedFeesSats = 0n;
    this.totalCreditedDepositsSats = 0n;
  }

  _availableOf(accountId) {
    const ledgerBal = this.ledger.balanceOf(accountId);
    const reserved = this.reservedCollateral.get(accountId) || 0n;
    const pending = this.pendingWithdrawals.get(accountId) || 0n;
    const avail = ledgerBal - reserved - pending;
    if (avail < 0n) throw new Error(`negative available balance invariant violation for ${accountId}`);
    return avail;
  }

  observeAndCreditDeposit(event, currentHeight) {
    const amountSats = toSats(event.amountSats, 'deposit.amountSats');
    const outpointKey = `${String(event.txid).toLowerCase()}:${Number(event.vout)}`;
    if (this.spentOutpoints.has(outpointKey)) {
      throw new Error(`cannot credit already-spent outpoint ${outpointKey}`);
    }
    this.indexer.observeDeposit(
      {
        depositId: event.depositId,
        accountId: event.accountId,
        amountSats,
        txid: String(event.txid).toLowerCase(),
        vout: Number(event.vout),
        blockHeight: event.blockHeight,
        targetScriptPubKey: event.scriptPubKeyHex
      },
      currentHeight
    );
    const credited = this.indexer.applyConfirmedDepositsToLedger(this.ledger, currentHeight);
    for (const c of credited) {
      if (c.depositId === event.depositId) {
        this.totalCreditedDepositsSats += c.amountSats;
        this.activeOutpoints.set(outpointKey, {
          txid: String(event.txid).toLowerCase(),
          vout: Number(event.vout),
          amountSats: c.amountSats,
          scriptPubKeyHex: String(event.scriptPubKeyHex).toLowerCase(),
          witnessScriptSha256: String(event.witnessScriptSha256).toLowerCase(),
          witnessScriptBytes: Number(event.witnessScriptBytes || 2686),
          countedOps: Number(event.countedOps || 201),
          witnessStackItems: Number(event.witnessStackItems || 44),
          commitmentPoolDigest: String(event.commitmentPoolDigest).toLowerCase(),
          observedAtHeight: Number(currentHeight),
          epochId: String(event.epochId || '0'),
          disclosureState: 'unreserved'
        });
      }
    }
    this.assertConservation();
    return credited;
  }

  reserveCollateral(accountId, amountSats) {
    const amt = toSats(amountSats, 'reserveCollateral.amountSats');
    if (amt <= 0n) throw new Error('reserve amount must be positive');
    if (this._availableOf(accountId) < amt) {
      throw new Error(`insufficient available collateral for ${accountId}`);
    }
    this.reservedCollateral.set(accountId, (this.reservedCollateral.get(accountId) || 0n) + amt);
    this.assertConservation();
  }

  releaseCollateral(accountId, amountSats) {
    const amt = toSats(amountSats, 'releaseCollateral.amountSats');
    if (amt <= 0n) throw new Error('release amount must be positive');
    const cur = this.reservedCollateral.get(accountId) || 0n;
    if (cur < amt) throw new Error(`insufficient reserved collateral for ${accountId}`);
    this.reservedCollateral.set(accountId, cur - amt);
    this.assertConservation();
  }

  applyTradeLayerTransfer(fromAccount, toAccount, amountSats) {
    const amt = toSats(amountSats, 'transfer.amountSats');
    if (amt <= 0n) throw new Error('transfer amount must be positive');
    if (fromAccount === toAccount) throw new Error('self transfer rejected');
    if (this._availableOf(fromAccount) < amt) {
      throw new Error(`insufficient free collateral for transfer from ${fromAccount}`);
    }
    const prevFrom = this.ledger.balances.get(fromAccount) || 0n;
    const prevTo = this.ledger.balances.get(toAccount) || 0n;
    this.ledger.balances.set(fromAccount, prevFrom - amt);
    this.ledger.balances.set(toAccount, prevTo + amt);
    this.assertConservation();
  }

  prepareWithdrawalEpoch(input = {}) {
    const epochId = String(input.epochId);
    if (this.epochs.has(epochId)) throw new Error(`duplicate epochId: ${epochId}`);
    const fundingKeys = Array.isArray(input.fundingOutpoints) ? input.fundingOutpoints : [];
    if (!fundingKeys.length) throw new Error('fundingOutpoints required');

    let fundingTotal = 0n;
    const selectedFunding = [];
    const seenFunding = new Set();
    for (const key of fundingKeys) {
      const k = String(key).toLowerCase();
      if (seenFunding.has(k)) {
        throw new Error(`duplicate funding outpoint in epoch ${epochId}: ${k}`);
      }
      seenFunding.add(k);
      if (this.lockedOutpoints.has(k)) {
        throw new Error(`funding outpoint ${k} is already bound to epoch ${this.lockedOutpoints.get(k)}`);
      }
      const u = this.activeOutpoints.get(k);
      if (!u) throw new Error(`unknown or spent funding outpoint: ${k}`);
      if (u.disclosureState !== 'unreserved') {
        throw new Error(`funding outpoint ${k} is already ${u.disclosureState}`);
      }
      fundingTotal += u.amountSats;
      selectedFunding.push({ key: k, ...u });
    }

    const requests = Array.isArray(input.requests) ? input.requests : [];
    if (!requests.length) throw new Error('withdrawal requests required');
    const feeSats = toSats(input.feeSats, 'feeSats');
    const feePayerAccount = String(input.feePayerAccount || requests[0].accountId);

    // Check per-account available collateral (including fee payer)
    const debits = new Map();
    let payoutTotal = 0n;
    for (const req of requests) {
      const amt = toSats(req.amountSats ?? req.sats, `request ${req.id}`);
      if (amt < 330n) throw new Error(`request ${req.id} below dust floor`);
      debits.set(req.accountId, (debits.get(req.accountId) || 0n) + amt);
      payoutTotal += amt;
    }
    debits.set(feePayerAccount, (debits.get(feePayerAccount) || 0n) + feeSats);
    for (const [acct, needed] of debits.entries()) {
      if (this._availableOf(acct) < needed) {
        throw new Error(`insufficient available collateral for ${acct}: need ${needed}, have ${this._availableOf(acct)}`);
      }
    }

    const residualSats = fundingTotal - payoutTotal - feeSats;
    if (residualSats < 0n) {
      throw new Error('funding outpoints insufficient for payouts + fee');
    }
    if (residualSats > 0n) {
      if (residualSats < 330n) throw new Error('residual below dust floor');
      const rSpk = String(input.residualScriptPubKeyHex || '').toLowerCase();
      const rPool = String(input.residualCommitmentPoolDigest || '').toLowerCase();
      if (!rSpk || !rPool) throw new Error('residualScriptPubKeyHex and residualCommitmentPoolDigest required');
      for (const f of selectedFunding) {
        if (f.scriptPubKeyHex === rSpk || f.commitmentPoolDigest === rPool) {
          throw new Error('PQSB one-time safety violation: residual must use fresh disjoint scriptPubKey and commitment pool');
        }
      }
      if (this.usedPoolDigests.has(rPool)) {
        throw new Error(`residual commitmentPoolDigest already used: ${rPool}`);
      }
    }

    // Build UTXORef withdrawal queue & reserve reconciliation BEFORE mutating pending balances
    const queue = buildTradeLayerWithdrawalQueue({
      network: this.network,
      epochId: BigInt(epochId),
      residualScriptPubKey: residualSats > 0n ? input.residualScriptPubKeyHex : '6a',
      requests: requests.map((r) => ({
        id: r.id,
        txid: r.originTxid || null,
        address: r.address,
        sats: toSats(r.amountSats ?? r.sats, 'sats').toString(),
        status: 'approved'
      }))
    });

    const vaultSet = this.buildCurrentEspressoVaultSet(input.observedAtHeight ?? input.currentHeight ?? 0);
    const reconciliation = buildTradeLayerReserveReconciliation({
      network: this.network,
      queue,
      reserve: vaultSet,
      observedAtHeight: input.observedAtHeight ?? input.currentHeight ?? 0,
      currentHeight: input.currentHeight ?? input.observedAtHeight ?? 0
    });
    if (!reconciliation.solvent) {
      throw new Error('reserve reconciliation failed solvency/freshness gate');
    }

    // Commit pending withdrawal holds and exclusive outpoint bindings atomically
    for (const [acct, needed] of debits.entries()) {
      this.pendingWithdrawals.set(acct, (this.pendingWithdrawals.get(acct) || 0n) + needed);
    }
    for (const f of selectedFunding) {
      this.lockedOutpoints.set(f.key, epochId);
    }

    const epoch = {
      epochId,
      state: 'prepared',
      fundingOutpoints: selectedFunding.map((f) => f.key),
      fundingTotalSats: fundingTotal.toString(),
      payoutTotalSats: payoutTotal.toString(),
      feeSats: feeSats.toString(),
      feePayerAccount,
      residualSats: residualSats.toString(),
      residualScriptPubKeyHex: residualSats > 0n ? String(input.residualScriptPubKeyHex).toLowerCase() : null,
      residualWitnessScriptSha256: residualSats > 0n ? String(input.residualWitnessScriptSha256 || '').toLowerCase() : null,
      residualCommitmentPoolDigest: residualSats > 0n ? String(input.residualCommitmentPoolDigest).toLowerCase() : null,
      requests: requests.map((r) => ({
        id: r.id,
        accountId: r.accountId,
        address: r.address,
        amountSats: toSats(r.amountSats ?? r.sats, 'sats').toString()
      })),
      debits: Object.fromEntries(Array.from(debits.entries()).map(([k, v]) => [k, v.toString()])),
      queue,
      reconciliation,
      confirmedTxid: null,
      confirmedBlockHash: null,
      confirmedHeight: null,
      residualVout: residualSats > 0n ? requests.length : null
    };
    this.epochs.set(epochId, epoch);
    this.assertConservation();
    return epoch;
  }

  transitionEpochState(epochId, nextState) {
    const epoch = this.epochs.get(String(epochId));
    if (!epoch) throw new Error(`unknown epochId: ${epochId}`);
    if (!LIFECYCLE_STATES.includes(nextState)) throw new Error(`unknown state: ${nextState}`);
    const allowed = {
      prepared: ['proof_verified', 'rejected'],
      proof_verified: ['policy_approved', 'rejected'],
      policy_approved: ['authorized', 'rejected'],
      authorized: ['confirmed', 'reorg_pending', 'quarantined'],
      confirmed: ['reconciled', 'reorg_pending', 'quarantined'],
      reorg_pending: ['confirmed', 'quarantined'],
      reconciled: ['reorg_pending']
    };
    if (!(allowed[epoch.state] || []).includes(nextState)) {
      throw new Error(`illegal epoch state transition: ${epoch.state} -> ${nextState}`);
    }
    if (nextState === 'rejected') {
      // Pre-authorization rejection safely releases pending collateral holds and outpoint locks.
      for (const [acct, debStr] of Object.entries(epoch.debits)) {
        const deb = BigInt(debStr);
        const pend = this.pendingWithdrawals.get(acct) || 0n;
        if (pend < deb) throw new Error(`pending withdrawal underflow on reject for ${acct}`);
        this.pendingWithdrawals.set(acct, pend - deb);
      }
      for (const k of epoch.fundingOutpoints) {
        if (this.lockedOutpoints.get(k) === epoch.epochId) {
          this.lockedOutpoints.delete(k);
        }
      }
      epoch.state = 'rejected';
      this.assertConservation();
      return epoch;
    }
    if (nextState === 'authorized') {
      // Fail-closed: every funding outpoint must still be active and unreserved before sticky reservation.
      for (const k of epoch.fundingOutpoints) {
        const u = this.activeOutpoints.get(k);
        if (!u) {
          throw new Error(`cannot authorize epoch ${epochId}: funding outpoint ${k} is missing or spent`);
        }
        if (u.disclosureState !== 'unreserved') {
          throw new Error(`cannot authorize epoch ${epochId}: funding outpoint ${k} is already ${u.disclosureState}`);
        }
      }
      for (const k of epoch.fundingOutpoints) {
        this.activeOutpoints.get(k).disclosureState = 'reserved';
      }
    }
    if (nextState === 'quarantined') {
      for (const k of epoch.fundingOutpoints) {
        const u = this.activeOutpoints.get(k);
        if (u) u.disclosureState = 'quarantined';
      }
    }
    epoch.state = nextState;
    return epoch;
  }

  confirmAndReconcileEpoch(epochId, { txid, blockHash, blockHeight }) {
    const epoch = this.epochs.get(String(epochId));
    if (!epoch) throw new Error(`unknown epochId: ${epochId}`);
    if (epoch.state !== 'authorized' && epoch.state !== 'reorg_pending' && epoch.state !== 'confirmed') {
      throw new Error(`epoch ${epochId} must be authorized/confirmed before reconciliation, got ${epoch.state}`);
    }
    const normTxid = String(txid || '').toLowerCase();
    if (!/^[0-9a-f]{64}$/.test(normTxid)) {
      throw new Error(`invalid confirmation txid: ${txid}`);
    }
    // Fail-closed PQSB exact-bytes reorg invariant: never silently overwrite a previously confirmed txid!
    if (epoch.confirmedTxid && epoch.confirmedTxid !== normTxid) {
      epoch.state = 'quarantined';
      throw new Error(
        `PQSB reorg conflict: epoch ${epochId} already confirmed under ${epoch.confirmedTxid}; conflicting txid ${normTxid} quarantined`
      );
    }
    epoch.state = 'confirmed';
    // Apply final ledger burns + UTXO rollover exactly once
    if (!epoch.confirmedTxid) {
      for (const [acct, debStr] of Object.entries(epoch.debits)) {
        const deb = BigInt(debStr);
        const pend = this.pendingWithdrawals.get(acct) || 0n;
        if (pend < deb) throw new Error(`pending withdrawal underflow for ${acct}`);
        this.pendingWithdrawals.set(acct, pend - deb);
        this.ledger.applyRedemption({
          redemptionId: `epoch:${epochId}:acct:${acct}`,
          accountId: acct,
          amountSats: deb
        });
      }
      for (const req of epoch.requests) {
        const amt = BigInt(req.amountSats);
        this.confirmedWithdrawals.set(req.accountId, (this.confirmedWithdrawals.get(req.accountId) || 0n) + amt);
      }
      for (const k of epoch.fundingOutpoints) {
        const u = this.activeOutpoints.get(k);
        if (u) this.usedPoolDigests.add(u.commitmentPoolDigest);
        this.activeOutpoints.delete(k);
        this.lockedOutpoints.delete(k);
        this.spentOutpoints.add(k);
      }
      const residual = BigInt(epoch.residualSats);
      if (residual > 0n) {
        const resKey = `${normTxid}:${epoch.residualVout}`;
        this.activeOutpoints.set(resKey, {
          txid: normTxid,
          vout: epoch.residualVout,
          amountSats: residual,
          scriptPubKeyHex: epoch.residualScriptPubKeyHex,
          witnessScriptSha256: epoch.residualWitnessScriptSha256,
          witnessScriptBytes: 2686,
          countedOps: 201,
          witnessStackItems: 44,
          commitmentPoolDigest: epoch.residualCommitmentPoolDigest,
          observedAtHeight: Number(blockHeight),
          epochId: String(BigInt(epochId) + 1n),
          disclosureState: 'unreserved'
        });
      }
      this.totalConfirmedPayoutsSats += BigInt(epoch.payoutTotalSats);
      this.totalConfirmedFeesSats += BigInt(epoch.feeSats);
    }
    epoch.confirmedTxid = normTxid;
    epoch.confirmedBlockHash = String(blockHash).toLowerCase();
    epoch.confirmedHeight = Number(blockHeight);
    epoch.state = 'reconciled';
    this.assertConservation();
    return this.recomputeReconciliation(Number(blockHeight));
  }

  buildCurrentEspressoVaultSet(observedAtHeight) {
    // Group active UTXOs by commitmentPoolDigest (or one manifest per active UTXO; note multiple deposits
    // to the same initial funding pool share a pool before spend, so for reconciliation against active
    // unspent reserve we aggregate per unique outpoint or unique scriptPubKey).
    const byPool = new Map();
    for (const u of this.activeOutpoints.values()) {
      const existing = byPool.get(u.commitmentPoolDigest);
      if (!existing) {
        byPool.set(u.commitmentPoolDigest, { ...u });
      } else {
        existing.amountSats += u.amountSats;
      }
    }
    const manifests = [];
    for (const u of byPool.values()) {
      manifests.push(
        buildEspressoReserveVaultManifest({
          network: this.network,
          fundingOutpoint: { txid: u.txid, vout: u.vout },
          amountSats: u.amountSats,
          observedAtHeight: u.observedAtHeight,
          witnessScriptSha256: u.witnessScriptSha256,
          p2wshScriptPubKey: u.scriptPubKeyHex,
          witnessScriptBytes: u.witnessScriptBytes,
          countedOps: u.countedOps,
          witnessStackItems: u.witnessStackItems,
          commitmentPoolDigest: u.commitmentPoolDigest,
          policyDigest: this.policyDigest,
          reserveEpochId: u.epochId,
          disclosureState: u.disclosureState
        })
      );
    }
    return buildEspressoReserveVaultSet({
      network: this.network,
      observedAtHeight,
      vaults: manifests
    });
  }

  recomputeReconciliation(currentHeight) {
    const activeUtxoSum = Array.from(this.activeOutpoints.values()).reduce((s, u) => s + u.amountSats, 0n);
    const allAccounts = new Set([
      ...this.ledger.balances.keys(),
      ...this.reservedCollateral.keys(),
      ...this.pendingWithdrawals.keys(),
      ...this.confirmedWithdrawals.keys()
    ]);
    let totalAvailable = 0n;
    let totalReserved = 0n;
    let totalPending = 0n;
    let totalConfirmedByAcct = 0n;
    const accounts = {};
    for (const acct of Array.from(allAccounts).sort()) {
      const avail = this._availableOf(acct);
      const res = this.reservedCollateral.get(acct) || 0n;
      const pend = this.pendingWithdrawals.get(acct) || 0n;
      const conf = this.confirmedWithdrawals.get(acct) || 0n;
      totalAvailable += avail;
      totalReserved += res;
      totalPending += pend;
      totalConfirmedByAcct += conf;
      accounts[acct] = {
        availableCollateralSats: avail.toString(),
        reservedObligationsSats: res.toString(),
        pendingSettlementSats: pend.toString(),
        confirmedWithdrawalsSats: conf.toString()
      };
    }

    const historicalBalanced =
      this.totalCreditedDepositsSats
      === this.totalConfirmedPayoutsSats + this.totalConfirmedFeesSats + activeUtxoSum;
    const liabilityBalanced = activeUtxoSum === totalAvailable + totalReserved + totalPending;
    const withdrawalMatch = totalConfirmedByAcct === this.totalConfirmedPayoutsSats;
    const exactConservation = historicalBalanced && liabilityBalanced && withdrawalMatch;

    const core = {
      kind: 'utxoref_espresso_reconciliation_v1',
      network: this.network,
      vaultId: this.vaultId,
      policyVersion: this.policyVersion,
      currentHeight: Number(currentHeight),
      creditedDepositsSats: this.totalCreditedDepositsSats.toString(),
      confirmedWithdrawalsSats: this.totalConfirmedPayoutsSats.toString(),
      confirmedFeesSats: this.totalConfirmedFeesSats.toString(),
      availableCollateralSats: totalAvailable.toString(),
      reservedObligationsSats: totalReserved.toString(),
      pendingSettlementsSats: totalPending.toString(),
      remainingReserveSats: activeUtxoSum.toString(),
      activeOutpointCount: this.activeOutpoints.size,
      exactConservation,
      accounts
    };
    return {
      ok: exactConservation,
      reconciliationHash: sha256Hex(core),
      core
    };
  }

  assertConservation() {
    const rec = this.recomputeReconciliation(0);
    if (!rec.ok) {
      throw new Error(`exact conservation violated: ${JSON.stringify(rec.core)}`);
    }
  }
}

module.exports = {
  LIFECYCLE_STATES,
  EspressoVaultAccountingNamespace
};
