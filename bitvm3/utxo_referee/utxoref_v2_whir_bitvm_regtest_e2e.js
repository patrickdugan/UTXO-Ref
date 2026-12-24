#!/usr/bin/env node
/**
 * Live Bitcoin Core 31.1 Regtest E2E Runner for the WHIR V3 -> BitVM3 L1 Dispute Bridge.
 *
 * Spawns an isolated, zero-peer, standard-relay (`-acceptnonstdtxn=0`, `-txindex=1`,
 * `-listen=0`, `-connect=0`) Bitcoin Core regtest daemon, binds a real 6-proof WHIR V3
 * clearing report + bundle into the unified Circuit A (12 WHIR bridges + 6 pinned VKs +
 * statement binding) + Circuit B (31-bit KoalaBear p = 2^31 - 2^24 + 1 fold verifier)
 * Taproot assertion bond (NUMS internal key, zero key-path, zero DLC adaptor signatures),
 * executes ALL FOUR live L1 Taproot script-path transactions:
 *
 *   1. Honest WHIR V3 Claim CSV Timeout Settlement (with live premature-CSV rejection control)
 *   2. Fraud Path 1: Forged WHIR Cross-Proof / Settlement Binding Input-Disprove Slashing
 *   3. Fraud Path 2: Fraudulent KoalaBear WHIR Fold Gate-Disprove Slashing
 *   4. Fraud Path 3: Operator Wire Equivocation-Disprove Slashing
 *
 * Then restarts bitcoind with `-disablewallet` on the exact datadir and executes
 * `verifychain 4 0`, emitting a host-path-scrubbed JSON receipt to:
 *   `bitvm3/utxo_referee/fixtures/utxoref_v2_whir_bitvm_regtest_receipt.json`
 *
 * Usage:
 *   node utxoref_v2_whir_bitvm_regtest_e2e.js \
 *     --bitcoind /path/to/bitcoind \
 *     --report /path/to/testnet_1000block_whir_liquidation_report.json \
 *     --bundle /path/to/testnet_1000block_whir_liquidation_bundle.json \
 *     --datadir /path/to/disposable-regtest-dir \
 *     --out ./fixtures/utxoref_v2_whir_bitvm_regtest_receipt.json
 */

'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');
const a = require('./tradelayer_dlc_adaptor_sig');
const tr = require('./tradelayer_taproot');
const { rpcFactory } = require('./tradelayer_send_rpc_sweep');
const { verifyWhirClearingReportV3 } = require('./utxoref_v2_whir_verifier');
const {
  KOALABEAR_P,
  extractWhirV3ClaimBinding,
  buildWhirBitvmClaimSession,
  selectWhirFraudEvidence,
  countSpendableDisproveLeaves,
  buildWhirBitvmDisproveTx,
  verifyWhirBitvmDisproveTx,
  buildWhirBitvmTimeoutSettlementTx,
  verifyWhirBitvmTimeoutSettlementTx,
  computeFullWhirL1EngineeringBudget
} = require('./utxoref_v2_whir_bitvm_dispute');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function parseArgs(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (!arg.startsWith('--')) throw new Error(`unexpected arg: ${arg}`);
    const key = arg.slice(2).replace(/-([a-z])/g, (_, c) => c.toUpperCase());
    args[key] = argv[++i];
  }
  return args;
}

function assertCleanScrubbedJson(jsonText) {
  const forbidden = [
    /[A-Za-z]:\\Users\\/i,
    /[A-Za-z]:\/Users\//i,
    /[A-Za-z]:\\/i,
    /\/Users\/[a-z0-9_-]+/i,
    /\/home\/[a-z0-9_-]+/i
  ];
  for (const re of forbidden) {
    if (re.test(jsonText)) {
      throw new Error(`scrubbed receipt failed path-leak check: matched ${re}`);
    }
  }
}

async function waitForRpc(rpc, timeoutMs = 30000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const info = await rpc('getblockchaininfo');
      if (info && info.chain === 'regtest') return info;
    } catch (_err) {
      // daemon still initializing
    }
    await sleep(250);
  }
  throw new Error('timed out waiting for bitcoind regtest RPC');
}

async function stopBitcoind(proc, rpc) {
  if (!proc) return;
  try {
    await rpc('stop');
  } catch (_err) {
    // may already be exiting
  }
  await new Promise((resolve) => {
    const timer = setTimeout(() => {
      try { proc.kill('SIGKILL'); } catch (_e) {}
      resolve();
    }, 10000);
    proc.once('exit', () => {
      clearTimeout(timer);
      resolve();
    });
  });
}

function startBitcoind({ bitcoindBin, datadir, rpcPort, rpcUser, rpcPass, disableWallet }) {
  fs.mkdirSync(datadir, { recursive: true });
  const args = [
    '-regtest',
    '-server=1',
    '-txindex=1',
    '-acceptnonstdtxn=0',
    '-listen=0',
    '-connect=0',
    '-discover=0',
    '-dnsseed=0',
    '-fallbackfee=0.0001',
    '-rpcbind=127.0.0.1',
    `-rpcport=${rpcPort}`,
    `-rpcuser=${rpcUser}`,
    `-rpcpassword=${rpcPass}`,
    `-datadir=${datadir}`
  ];
  if (disableWallet) args.push('-disablewallet');
  const proc = spawn(bitcoindBin, args, { stdio: ['ignore', 'pipe', 'pipe'] });
  let stderr = '';
  proc.stderr.on('data', (chunk) => { stderr += chunk.toString('utf8'); });
  proc.on('exit', (code) => {
    if (code && code !== 0) {
      console.error(`[bitcoind exit ${code}] ${stderr.slice(0, 400)}`);
    }
  });
  return proc;
}

async function fundAssertionOutput(rpc, wallet, minerAddr, p2trSpk, lockSats, feeSats) {
  const unspent = await rpc('listunspent', [1, 9999999], wallet);
  const utxo = unspent
    .filter((u) => Math.round(u.amount * 1e8) >= lockSats + feeSats + 2000 && u.spendable)
    .sort((x, y) => x.amount - y.amount)[0];
  if (!utxo) throw new Error('no spendable funding UTXO available in regtest wallet');
  const inSats = Math.round(utxo.amount * 1e8);
  const changeAddr = await rpc('getnewaddress', ['change', 'bech32'], wallet);
  const changeSpk = (await rpc('getaddressinfo', [changeAddr], wallet)).scriptPubKey;
  const changeSats = inSats - lockSats - feeSats;

  const unsignedHex = tr.serializeUnsignedTx(
    2,
    [{ outpoint: tr.outpoint(utxo.txid, utxo.vout), sequence: 0xfffffffd }],
    [
      { valueSats: lockSats, script: p2trSpk },
      { valueSats: changeSats, script: changeSpk }
    ],
    0
  );
  const signed = await rpc('signrawtransactionwithwallet', [unsignedHex], wallet);
  if (!signed.complete) throw new Error('wallet failed to sign funding transaction');

  const accept = await rpc('testmempoolaccept', [[signed.hex]]);
  if (!accept?.[0]?.allowed) {
    throw new Error(`funding tx rejected by testmempoolaccept: ${JSON.stringify(accept)}`);
  }
  const txid = await rpc('sendrawtransaction', [signed.hex]);
  const [blockHash] = await rpc('generatetoaddress', [1, minerAddr], wallet);
  const rawInfo = await rpc('getrawtransaction', [txid, true, blockHash]);
  return {
    txid,
    wtxid: rawInfo.hash,
    vout: 0,
    amountSats: lockSats,
    blockHash,
    vsize: rawInfo.vsize,
    weight: rawInfo.weight,
    mempoolAccepted: true
  };
}

async function broadcastAndMineSpend(rpc, wallet, minerAddr, witnessTxHex) {
  const accept = await rpc('testmempoolaccept', [[witnessTxHex]]);
  if (!accept?.[0]?.allowed) {
    throw new Error(`spend tx rejected by testmempoolaccept: ${JSON.stringify(accept)}`);
  }
  const txid = await rpc('sendrawtransaction', [witnessTxHex]);
  const [blockHash] = await rpc('generatetoaddress', [1, minerAddr], wallet);
  const rawInfo = await rpc('getrawtransaction', [txid, true, blockHash]);
  const blockInfo = await rpc('getblock', [blockHash]);
  return {
    txid,
    wtxid: rawInfo.hash,
    blockHash,
    blockHeight: blockInfo.height,
    vsize: rawInfo.vsize,
    weight: rawInfo.weight,
    sizeBytes: rawInfo.size,
    mempoolAccepted: true,
    mempoolFeeSats: Math.round((accept[0].fees?.base || 0) * 1e8),
    miningMethod: 'mempool_generatetoaddress'
  };
}

async function main() {
  const startedAt = Date.now();
  const args = parseArgs(process.argv.slice(2));
  const bitcoindBin = args.bitcoind || process.env.BITCOIND_PATH || 'bitcoind';
  const reportPath = args.report || process.env.WHIR_REPORT_PATH;
  const bundlePath = args.bundle || process.env.WHIR_BUNDLE_PATH;
  if (!reportPath || !bundlePath) {
    throw new Error('both --report and --bundle (or WHIR_REPORT_PATH / WHIR_BUNDLE_PATH) are required');
  }

  const outPath = args.out || path.join(__dirname, 'fixtures', 'utxoref_v2_whir_bitvm_regtest_receipt.json');
  const datadir = args.datadir || path.join(os.tmpdir(), `utxoref-whir-bitvm-regtest-${Date.now()}`);
  const rpcPort = Number(args.rpcPort || (19600 + crypto.randomInt(300)));
  const rpcUser = 'whirbitvm';
  const rpcPass = crypto.randomBytes(16).toString('hex');
  const rpcUrl = `http://127.0.0.1:${rpcPort}`;
  const wallet = 'whir_bitvm_wallet';
  const lockSats = 100000;
  const fundFeeSats = 1000;
  const spendFeeSats = 1500;
  const challengeCsvBlocks = 6;
  const recoveryCsvBlocks = 144;

  // 1. Load and authenticate the real TradeLayer-Rust WHIR V3 6-proof report + bundle:
  const report = JSON.parse(fs.readFileSync(reportPath, 'utf8'));
  const bundle = JSON.parse(fs.readFileSync(bundlePath, 'utf8'));
  const v3Check = verifyWhirClearingReportV3(report, bundle, report.wallet_disabled_chain_verification);
  if (!v3Check.ok) throw new Error(`input WHIR V3 report failed verification: ${v3Check.reason}`);

  const claimBinding = extractWhirV3ClaimBinding(report, bundle, {
    chainVerification: report.wallet_disabled_chain_verification
  });

  // Deterministic BIP340 secp256k1 test keys (standard Taproot script-path, zero DLC adaptors):
  const operatorSecret = 0x1a2b3c4d5e6f708192a3b4c5d6e7f8091a2b3c4d5e6f708192a3b4c5d6e7f809n;
  const challengerSecret = 0x9f8e7d6c5b4a39281706f5e4d3c2b1a09f8e7d6c5b4a39281706f5e4d3c2b1a0n;
  const operatorXonly = a.xOnlyPubkey(operatorSecret).toString('hex');
  const challengerXonly = a.xOnlyPubkey(challengerSecret).toString('hex');

  console.log('=== WHIR V3 -> BitVM3 Live Bitcoin Core 31.1 Regtest E2E ===');
  console.log(`Source WHIR V3 settlement txid : ${claimBinding.settlementTxid}`);
  console.log(`Cross-proof bridges verified   : ${claimBinding.linkageChecksPassed}/12`);
  console.log(`KoalaBear prime p              : ${KOALABEAR_P} (0x${KOALABEAR_P.toString(16)})`);
  console.log(`KoalaBear fold tuple           : a=${claimBinding.koalaFold.a}, b=${claimBinding.koalaFold.b}, alpha=${claimBinding.koalaFold.alpha}, y=${claimBinding.koalaFold.y}, q=${claimBinding.koalaFold.q}`);

  // Clean datadir so this run starts from genesis:
  if (fs.existsSync(datadir)) fs.rmSync(datadir, { recursive: true, force: true });

  const rpc = rpcFactory({ rpcUrl, rpcUser, rpcPass, requestId: 'whir-bitvm-regtest', timeoutMs: 30000 });
  let daemon = null;
  let verifyDaemon = null;

  try {
    daemon = startBitcoind({ bitcoindBin, datadir, rpcPort, rpcUser, rpcPass, disableWallet: false });
    await waitForRpc(rpc);
    const netInfo = await rpc('getnetworkinfo');
    if (netInfo.connections !== 0) throw new Error(`expected 0 peer connections, got ${netInfo.connections}`);

    await rpc('createwallet', [wallet]);
    const minerAddr = await rpc('getnewaddress', ['miner', 'bech32'], wallet);
    const operatorDestAddr = await rpc('getnewaddress', ['operator_settle', 'bech32'], wallet);
    const challengerDestAddr = await rpc('getnewaddress', ['challenger_slash', 'bech32'], wallet);
    const operatorDestSpk = (await rpc('getaddressinfo', [operatorDestAddr], wallet)).scriptPubKey;
    const challengerDestSpk = (await rpc('getaddressinfo', [challengerDestAddr], wallet)).scriptPubKey;

    // Mine 110 blocks to mature coinbase outputs for all 4 funding transactions:
    await rpc('generatetoaddress', [110, minerAddr], wallet);

    // ------------------------------------------------------------------------
    // PATH 1: Honest WHIR V3 Claim + KoalaBear Fold -> CSV Timeout Settlement
    // ------------------------------------------------------------------------
    console.log('\n[1/4] Honest WHIR V3 Claim Timeout Settlement...');
    const honestSess = buildWhirBitvmClaimSession({
      mode: 'combined',
      claimBinding,
      network: 'bitcoin-regtest',
      operatorXonly,
      challengerXonly,
      challengeCsvBlocks,
      recoveryCsvBlocks,
      wireSeedHex: '11'.repeat(32)
    });
    const honestFraud = selectWhirFraudEvidence(honestSess.template, honestSess.publicTrace);
    if (honestFraud !== null) throw new Error('honest trace unexpectedly produced fraud evidence');
    const honestSpendable = countSpendableDisproveLeaves(honestSess.template, honestSess.publicTrace);
    if (honestSpendable.spendableCount !== 0) {
      throw new Error(`honest trace exposed ${honestSpendable.spendableCount} spendable disprove leaves`);
    }

    const p1Fund = await fundAssertionOutput(
      rpc, wallet, minerAddr, honestSess.template.p2trScriptPubKey, lockSats, fundFeeSats
    );
    const p1TimeoutTx = buildWhirBitvmTimeoutSettlementTx(honestSess.template, {
      assertionOutpoint: p1Fund,
      operatorSecret,
      operatorAux: Buffer.alloc(32, 0x11),
      feeSats: spendFeeSats,
      operatorScriptPubKeyHex: operatorDestSpk
    });
    const p1Verify = verifyWhirBitvmTimeoutSettlementTx(honestSess.template, p1TimeoutTx, p1Fund);
    if (!p1Verify.ok) throw new Error(`timeout tx verification failed: ${p1Verify.reason}`);

    // Live negative control: premature timeout at 1 confirmation (< 6 CSV blocks) MUST fail BIP68!
    const prematureAccept = await rpc('testmempoolaccept', [[p1TimeoutTx.witnessTxHex]]);
    if (prematureAccept?.[0]?.allowed !== false) {
      throw new Error('premature CSV timeout spend was unexpectedly allowed before 6 confirmations');
    }
    const prematureRejectReason = prematureAccept[0]['reject-reason'];

    // Mine 5 more blocks so assertion funding output reaches exactly 6 confirmations (= CSV):
    await rpc('generatetoaddress', [challengeCsvBlocks - 1, minerAddr], wallet);
    const p1Spend = await broadcastAndMineSpend(rpc, wallet, minerAddr, p1TimeoutTx.witnessTxHex);
    console.log(`  OK  Funded ${p1Fund.txid} -> premature reject (${prematureRejectReason}) -> CSV=${challengeCsvBlocks} timeout settled ${p1Spend.txid} (block ${p1Spend.blockHeight}, ${p1Spend.vsize} vB)`);

    // ------------------------------------------------------------------------
    // PATH 2: Fraud Path 1 — Forged WHIR Cross-Proof / Settlement Binding Slashing
    // ------------------------------------------------------------------------
    console.log('\n[2/4] Fraud Path 1: Forged WHIR Cross-Proof Binding Slashing...');
    const targetBridgeWire = 'whir_b00_lhs_0'; // oracle_handoff_digest bridge bit 0
    const honestBridgeBit = honestSess.expectedInputs[targetBridgeWire];
    const forgedBridgeSess = buildWhirBitvmClaimSession({
      mode: 'combined',
      claimBinding,
      network: 'bitcoin-regtest',
      operatorXonly,
      challengerXonly,
      challengeCsvBlocks,
      recoveryCsvBlocks,
      wireSeedHex: '22'.repeat(32),
      operatorInputOverrides: { [targetBridgeWire]: 1 - honestBridgeBit }
    });
    const p2Fund = await fundAssertionOutput(
      rpc, wallet, minerAddr, forgedBridgeSess.template.p2trScriptPubKey, lockSats, fundFeeSats
    );
    const p2DisproveTx = buildWhirBitvmDisproveTx(forgedBridgeSess.template, forgedBridgeSess.publicTrace, {
      fraudType: 'input',
      assertionOutpoint: p2Fund,
      challengerSecret,
      challengerAux: Buffer.alloc(32, 0x22),
      feeSats: spendFeeSats,
      challengerScriptPubKeyHex: challengerDestSpk
    });
    const p2Verify = verifyWhirBitvmDisproveTx(forgedBridgeSess.template, forgedBridgeSess.publicTrace, p2DisproveTx, p2Fund);
    if (!p2Verify.ok) throw new Error(`input-binding disprove tx verification failed: ${p2Verify.reason}`);
    const p2Spend = await broadcastAndMineSpend(rpc, wallet, minerAddr, p2DisproveTx.witnessTxHex);
    console.log(`  OK  Funded ${p2Fund.txid} -> slashed via ${p2DisproveTx.leafId} -> ${p2Spend.txid} (block ${p2Spend.blockHeight}, ${p2Spend.vsize} vB)`);

    // ------------------------------------------------------------------------
    // PATH 3: Fraud Path 2 — Fraudulent KoalaBear WHIR Fold Gate Slashing
    // ------------------------------------------------------------------------
    console.log('\n[3/4] Fraud Path 2: Fraudulent KoalaBear WHIR Fold Gate Slashing...');
    const kbGateIndex = honestSess.circuit.meta.koalaBearFold.gateStart + 250; // gate inside 31-bit KoalaBear multiplier/adder
    const badKbSess = buildWhirBitvmClaimSession({
      mode: 'combined',
      claimBinding,
      network: 'bitcoin-regtest',
      operatorXonly,
      challengerXonly,
      challengeCsvBlocks,
      recoveryCsvBlocks,
      wireSeedHex: '33'.repeat(32),
      tamperGateIndex: kbGateIndex
    });
    const p3Fund = await fundAssertionOutput(
      rpc, wallet, minerAddr, badKbSess.template.p2trScriptPubKey, lockSats, fundFeeSats
    );
    const p3DisproveTx = buildWhirBitvmDisproveTx(badKbSess.template, badKbSess.publicTrace, {
      fraudType: 'gate',
      assertionOutpoint: p3Fund,
      challengerSecret,
      challengerAux: Buffer.alloc(32, 0x33),
      feeSats: spendFeeSats,
      challengerScriptPubKeyHex: challengerDestSpk
    });
    const p3Verify = verifyWhirBitvmDisproveTx(badKbSess.template, badKbSess.publicTrace, p3DisproveTx, p3Fund);
    if (!p3Verify.ok) throw new Error(`KoalaBear gate disprove tx verification failed: ${p3Verify.reason}`);
    const p3Spend = await broadcastAndMineSpend(rpc, wallet, minerAddr, p3DisproveTx.witnessTxHex);
    console.log(`  OK  Funded ${p3Fund.txid} -> slashed via ${p3DisproveTx.leafId} (gate #${kbGateIndex}) -> ${p3Spend.txid} (block ${p3Spend.blockHeight}, ${p3Spend.vsize} vB)`);

    // ------------------------------------------------------------------------
    // PATH 4: Fraud Path 3 — Operator Wire Equivocation Slashing
    // ------------------------------------------------------------------------
    console.log('\n[4/4] Fraud Path 3: Operator Wire Equivocation Slashing...');
    const equivWire = 'whir_b03_lhs_0'; // statement_digest bridge bit 0
    const equivSess = buildWhirBitvmClaimSession({
      mode: 'combined',
      claimBinding,
      network: 'bitcoin-regtest',
      operatorXonly,
      challengerXonly,
      challengeCsvBlocks,
      recoveryCsvBlocks,
      wireSeedHex: '44'.repeat(32)
    });
    const committedReveal = equivSess.publicTrace.reveals[equivWire];
    const secretWire = equivSess.wireBundle.secretWires[equivWire];
    const conflictingBit = 1 - committedReveal.bit;
    const conflictingPreimage = conflictingBit === 1 ? secretWire.preimage1 : secretWire.preimage0;
    const conflictingReveal = { label: equivWire, bit: conflictingBit, preimage: conflictingPreimage };
    const equivAudit = countSpendableDisproveLeaves(equivSess.template, equivSess.publicTrace, [conflictingPreimage]);
    if (equivAudit.spendableCount < 2) {
      throw new Error(`expected equivocation + input disprove leaves to be spendable, got ${equivAudit.spendableCount}`);
    }

    const p4Fund = await fundAssertionOutput(
      rpc, wallet, minerAddr, equivSess.template.p2trScriptPubKey, lockSats, fundFeeSats
    );
    const p4DisproveTx = buildWhirBitvmDisproveTx(equivSess.template, equivSess.publicTrace, {
      fraudType: 'equivocation',
      conflictingReveal,
      assertionOutpoint: p4Fund,
      challengerSecret,
      challengerAux: Buffer.alloc(32, 0x44),
      feeSats: spendFeeSats,
      challengerScriptPubKeyHex: challengerDestSpk
    });
    const p4Verify = verifyWhirBitvmDisproveTx(equivSess.template, equivSess.publicTrace, p4DisproveTx, p4Fund);
    if (!p4Verify.ok) throw new Error(`equivocation disprove tx verification failed: ${p4Verify.reason}`);
    const p4Spend = await broadcastAndMineSpend(rpc, wallet, minerAddr, p4DisproveTx.witnessTxHex);
    console.log(`  OK  Funded ${p4Fund.txid} -> slashed via ${p4DisproveTx.leafId} -> ${p4Spend.txid} (block ${p4Spend.blockHeight}, ${p4Spend.vsize} vB)`);

    // Cleanly stop mining node before wallet-disabled chain verification:
    await stopBitcoind(daemon, rpc);
    daemon = null;

    // ------------------------------------------------------------------------
    // Wallet-disabled `verifychain 4 0` verification on the exact mined datadir
    // ------------------------------------------------------------------------
    console.log('\n[Verify] Restarting bitcoind with -disablewallet for verifychain 4 0...');
    const verifyPort = rpcPort + 1;
    const verifyRpc = rpcFactory({
      rpcUrl: `http://127.0.0.1:${verifyPort}`,
      rpcUser,
      rpcPass,
      requestId: 'whir-bitvm-verify',
      timeoutMs: 30000
    });
    verifyDaemon = startBitcoind({ bitcoindBin, datadir, rpcPort: verifyPort, rpcUser, rpcPass, disableWallet: true });
    const vChainInfo = await waitForRpc(verifyRpc);
    const vNetInfo = await verifyRpc('getnetworkinfo');
    if (vNetInfo.connections !== 0) throw new Error(`verify node had ${vNetInfo.connections} peers`);

    const vcStart = Date.now();
    const verifyChainOk = await verifyRpc('verifychain', [4, 0]);
    const verifyChainMs = Date.now() - vcStart;
    if (verifyChainOk !== true) throw new Error('verifychain 4 0 returned false');

    // Confirm all 8 transactions are indexed and confirmed in the wallet-disabled node:
    const allTxids = [
      p1Fund.txid, p1Spend.txid,
      p2Fund.txid, p2Spend.txid,
      p3Fund.txid, p3Spend.txid,
      p4Fund.txid, p4Spend.txid
    ];
    for (const txid of allTxids) {
      const tx = await verifyRpc('getrawtransaction', [txid, true]);
      if (!tx || !tx.blockhash || (tx.confirmations || 0) < 1) {
        throw new Error(`tx ${txid} not confirmed in wallet-disabled node`);
      }
    }
    await stopBitcoind(verifyDaemon, verifyRpc);
    verifyDaemon = null;

    const budget = computeFullWhirL1EngineeringBudget({
      combinedTotalLeaves: honestSess.template.counts.totalLeaves,
      combinedMerkleDepth: honestSess.template.counts.maxMerkleDepth,
      fundingTxVbytes: p1Fund.vsize,
      timeoutSettlementTxVbytes: p1Spend.vsize,
      inputDisproveTxVbytes: p2Spend.vsize,
      gateDisproveTxVbytes: p3Spend.vsize,
      equivocationDisproveTxVbytes: p4Spend.vsize
    }, report);

    const receipt = {
      schema: 'utxoref-whir-v3-bitvm3-regtest-e2e-receipt/v1',
      status: 'PASS',
      qualification: {
        productionQualified: false,
        fullWhirL1ScriptVerified: false,
        dlcOrAdaptorSignaturesUsed: false,
        custodyAuthorized: false,
        mainnetFundedVerdictBinding: false
      },
      custodyBoundary: {
        model: 'bitvm3-nums-taproot-assertion-disprove-no-dlc',
        internalKeyPolicy: honestSess.template.internalKeyPolicy,
        internalXonly: honestSess.template.internalXonly,
        keyPathSpendable: false,
        dlcOrAdaptorSignaturesUsed: false,
        l1EnforcedScope: 'WHIR V3 12-bridge linkage + 6 pinned VKs + statement digest binding + 31-bit KoalaBear fold-check sub-circuit + wire equivocation + BIP68 CSV challenge window',
        offchainQuorumScope: 'Full 6-proof Spartan-WHIR verification (~8.95M V3 R1CS constraints + Espresso release proof) via pure-CPU shz-whir-verifier'
      },
      sourceWhirV3Claim: {
        sourceRepo: 'TradeLayer-Rust',
        sourceCommit: 'a67ffa7f2471af1631f0b55a19550f7553ce49d2',
        sourceSchema: report.schema,
        mode: report.mode,
        sourceNetwork: claimBinding.network,
        sourceGenesisHash: claimBinding.genesisHash,
        sourceSettlementTxid: claimBinding.settlementTxid,
        statementDigest: claimBinding.statementDigest,
        checkpointDigest: claimBinding.checkpointDigest,
        whirRecordSha256: claimBinding.whirRecordSha256,
        expectedVkSetDigest: claimBinding.expectedVkSetDigest,
        claimedStatementDigest: claimBinding.claimedStatementDigest,
        claimDigest: claimBinding.claimDigest,
        linkageChecksPassed: claimBinding.linkageChecksPassed,
        winnerPaidSats: claimBinding.winnerPaidSats,
        residualSats: claimBinding.residualSats,
        feeSats: claimBinding.feeSats,
        koalaBearPrime: KOALABEAR_P,
        koalaFold: claimBinding.koalaFold,
        bridges: claimBinding.bridges
      },
      bitcoinNode: {
        subversion: vNetInfo.subversion,
        chain: vChainInfo.chain,
        acceptnonstdtxn: 0,
        txindex: 1,
        connections: vNetInfo.connections,
        listen: false,
        walletDisabledVerifyChain: {
          walletEnabled: false,
          verifychainLevel: 4,
          verifychainNblocks: 0,
          verifychainOk: true,
          verifychainMs: verifyChainMs,
          blocks: vChainInfo.blocks,
          bestBlockHash: vChainInfo.bestblockhash,
          confirmedTransactionsVerified: allTxids.length
        }
      },
      unifiedCircuitSummary: {
        circuitId: honestSess.circuit.circuitId,
        predicatePolicy: honestSess.template.predicatePolicy,
        challengeCsvBlocks,
        recoveryCsvBlocks,
        operatorXonly,
        challengerXonly,
        counts: honestSess.template.counts
      },
      liveExecutionPaths: {
        path1_honestTimeoutSettlement: {
          outcome: 'SETTLED_AFTER_CSV',
          traceRoot: honestSess.publicTrace.traceRoot,
          assertionTreeRoot: honestSess.template.assertionTreeRoot,
          p2trScriptPubKey: honestSess.template.p2trScriptPubKey,
          terminalOutputBit: honestSess.publicTrace.reveals[honestSess.template.terminalOutput].bit,
          selectFraudEvidenceNull: true,
          spendableDisproveLeaves: honestSpendable.spendableCount,
          prematureCsvControl: {
            confirmationsAtAttempt: 1,
            requiredCsvBlocks: challengeCsvBlocks,
            mempoolAllowed: false,
            rejectReason: prematureRejectReason
          },
          fundingTx: p1Fund,
          timeoutSettlementTx: {
            ...p1Spend,
            leafId: p1TimeoutTx.leafId,
            leafKind: p1TimeoutTx.leafKind,
            leafHash: p1TimeoutTx.leafHash,
            merkleDepth: p1TimeoutTx.merkleDepth,
            csvBlocks: p1TimeoutTx.csvBlocks,
            nSequence: p1TimeoutTx.nSequence,
            scriptBytes: p1TimeoutTx.scriptBytes,
            controlBlockBytes: p1TimeoutTx.controlBlockBytes,
            witnessItemCount: p1TimeoutTx.witnessItemCount,
            witnessBytes: p1TimeoutTx.witnessBytes,
            payoutSats: p1TimeoutTx.payoutSats
          }
        },
        path2_forgedWhirLinkageSlashing: {
          outcome: 'SLASHED_ON_L1_INPUT_BINDING',
          tamperedWire: targetBridgeWire,
          expectedBit: honestBridgeBit,
          operatorClaimedBit: 1 - honestBridgeBit,
          traceRoot: forgedBridgeSess.publicTrace.traceRoot,
          assertionTreeRoot: forgedBridgeSess.template.assertionTreeRoot,
          p2trScriptPubKey: forgedBridgeSess.template.p2trScriptPubKey,
          fundingTx: p2Fund,
          disproveSlashingTx: {
            ...p2Spend,
            fraudKind: p2DisproveTx.fraudKind,
            leafId: p2DisproveTx.leafId,
            leafKind: p2DisproveTx.leafKind,
            leafHash: p2DisproveTx.leafHash,
            merkleDepth: p2DisproveTx.merkleDepth,
            scriptBytes: p2DisproveTx.scriptBytes,
            controlBlockBytes: p2DisproveTx.controlBlockBytes,
            witnessItemCount: p2DisproveTx.witnessItemCount,
            witnessBytes: p2DisproveTx.witnessBytes,
            payoutSats: p2DisproveTx.payoutSats
          }
        },
        path3_koalaBearFoldGateSlashing: {
          outcome: 'SLASHED_ON_L1_KOALABEAR_GATE',
          koalaBearPrime: KOALABEAR_P,
          tamperedGateIndex: kbGateIndex,
          tamperedGate: badKbSess.circuit.gates[kbGateIndex],
          traceRoot: badKbSess.publicTrace.traceRoot,
          assertionTreeRoot: badKbSess.template.assertionTreeRoot,
          p2trScriptPubKey: badKbSess.template.p2trScriptPubKey,
          fundingTx: p3Fund,
          disproveSlashingTx: {
            ...p3Spend,
            fraudKind: p3DisproveTx.fraudKind,
            leafId: p3DisproveTx.leafId,
            leafKind: p3DisproveTx.leafKind,
            leafHash: p3DisproveTx.leafHash,
            merkleDepth: p3DisproveTx.merkleDepth,
            scriptBytes: p3DisproveTx.scriptBytes,
            controlBlockBytes: p3DisproveTx.controlBlockBytes,
            witnessItemCount: p3DisproveTx.witnessItemCount,
            witnessBytes: p3DisproveTx.witnessBytes,
            payoutSats: p3DisproveTx.payoutSats
          }
        },
        path4_wireEquivocationSlashing: {
          outcome: 'SLASHED_ON_L1_EQUIVOCATION',
          equivocatedWire: equivWire,
          committedBit: committedReveal.bit,
          conflictingBit,
          spendableDisproveLeavesAfterEquivocation: equivAudit.spendableCount,
          spendableLeafSample: equivAudit.spendableLeafIds,
          traceRoot: equivSess.publicTrace.traceRoot,
          assertionTreeRoot: equivSess.template.assertionTreeRoot,
          p2trScriptPubKey: equivSess.template.p2trScriptPubKey,
          fundingTx: p4Fund,
          disproveSlashingTx: {
            ...p4Spend,
            fraudKind: p4DisproveTx.fraudKind,
            leafId: p4DisproveTx.leafId,
            leafKind: p4DisproveTx.leafKind,
            leafHash: p4DisproveTx.leafHash,
            merkleDepth: p4DisproveTx.merkleDepth,
            scriptBytes: p4DisproveTx.scriptBytes,
            controlBlockBytes: p4DisproveTx.controlBlockBytes,
            witnessItemCount: p4DisproveTx.witnessItemCount,
            witnessBytes: p4DisproveTx.witnessBytes,
            payoutSats: p4DisproveTx.payoutSats
          }
        }
      },
      engineeringBudget: budget,
      elapsedSecs: Number(((Date.now() - startedAt) / 1000).toFixed(2))
    };

    const jsonText = JSON.stringify(receipt, null, 2) + '\n';
    assertCleanScrubbedJson(jsonText);
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    fs.writeFileSync(outPath, jsonText, 'utf8');

    console.log(`\nPASS: All 4 live Bitcoin Core 31.1 Taproot paths + wallet-disabled verifychain 4 0 succeeded!`);
    console.log(`Receipt written (${Buffer.byteLength(jsonText)} bytes), elapsed ${receipt.elapsedSecs}s.`);
  } finally {
    if (daemon) await stopBitcoind(daemon, rpc);
    if (verifyDaemon) {
      try { verifyDaemon.kill('SIGTERM'); } catch (_e) {}
    }
    try {
      if (fs.existsSync(datadir)) fs.rmSync(datadir, { recursive: true, force: true });
    } catch (_e) {
      // ignore Windows transient handle cleanup
    }
  }
}

if (require.main === module) {
  main().catch((err) => {
    console.error('E2E FAILED:', err.stack || err.message);
    process.exit(1);
  });
}

module.exports = { assertCleanScrubbedJson };
