'use strict';

const assert = require('assert');
const crypto = require('crypto');
const http = require('http');
const Module = require('module');

const { createNodeRpcClient } = require('./rpc_broadcaster');

let passed = 0;
let failed = 0;

async function test(name, fn) {
  try {
    await fn();
    console.log(`PASS ${name}`);
    passed += 1;
  } catch (error) {
    console.log(`FAIL ${name}`);
    console.log(`  ${error.message}`);
    failed += 1;
  }
}

function loadSignerDaemonWithStubs() {
  const originalLoad = Module._load;
  const pubkeysByPriv = new Map();

  function fakePubkeyHex(privHex) {
    if (!pubkeysByPriv.has(privHex)) {
      pubkeysByPriv.set(
        privHex,
        crypto.createHash('sha256').update(`pub:${privHex}`).digest('hex')
      );
    }
    return pubkeysByPriv.get(privHex);
  }

  function makeFakeSignature(privHex, hashBuf) {
    return crypto.createHash('sha512')
      .update(Buffer.from(fakePubkeyHex(privHex), 'hex'))
      .update(hashBuf)
      .digest();
  }

  const fakeTinysecp = {
    pointFromScalar(scalarBuf) {
      const pubHex = fakePubkeyHex(Buffer.from(scalarBuf).toString('hex'));
      return Buffer.concat([Buffer.from([0x02]), Buffer.from(pubHex, 'hex')]);
    }
  };

  const fakeSchnorr = {
    sign(privHex, msgBuf) {
      return makeFakeSignature(privHex, msgBuf);
    },
    verify(pubBuf, msgBuf, sigBuf) {
      const expectedPubHex = Buffer.from(pubBuf).toString('hex');
      const expected = crypto.createHash('sha512')
        .update(Buffer.from(expectedPubHex, 'hex'))
        .update(msgBuf)
        .digest();
      if (!expected.equals(Buffer.from(sigBuf))) {
        throw new Error('invalid schnorr signature');
      }
      return true;
    }
  };

  class FakeTransaction {
    constructor(data) {
      this.ins = data.ins;
      this.outs = data.outs;
      this.rawHex = data.rawHex;
      this.txId = data.txId;
    }
    getId() {
      return this.txId;
    }
    toHex() {
      return this.rawHex;
    }
    toBuffer() {
      return Buffer.from(JSON.stringify({
        ins: this.ins,
        outs: this.outs.map((o) => ({ value: o.value, scriptHex: o.script.toString('hex') })),
        rawHex: this.rawHex,
        txId: this.txId
      }), 'utf8');
    }
    static fromBuffer(buf) {
      const parsed = JSON.parse(buf.toString('utf8'));
      return new FakeTransaction({
        ins: parsed.ins,
        outs: parsed.outs.map((o) => ({ value: o.value, script: Buffer.from(o.scriptHex, 'hex') })),
        rawHex: parsed.rawHex,
        txId: parsed.txId
      });
    }
    static fromHex(hex) {
      return new FakeTransaction({
        ins: [{}],
        outs: [],
        rawHex: hex,
        txId: crypto.createHash('sha256').update(hex).digest('hex')
      });
    }
  }
  FakeTransaction.SIGHASH_DEFAULT = 0x00;

  class FakePsbt {
    constructor(serialized) {
      const parsed = JSON.parse(Buffer.from(serialized, 'base64').toString('utf8'));
      const unsignedTx = new FakeTransaction({
        ins: parsed.ins,
        outs: parsed.outs.map((o) => ({ value: o.value, script: Buffer.from(o.scriptHex, 'hex') })),
        rawHex: parsed.rawHex,
        txId: parsed.txId
      });
      this._tx = unsignedTx;
      this.data = {
        globalMap: { unsignedTx },
        inputs: parsed.inputs.map((inp) => ({
          witnessUtxo: inp.witnessUtxo
            ? { script: Buffer.from(inp.witnessUtxo.scriptHex, 'hex'), value: inp.witnessUtxo.value }
            : null,
          tapLeafScript: (inp.tapLeafScript || []).map((leaf) => ({
            leafVersion: leaf.leafVersion,
            script: Buffer.from(leaf.scriptHex, 'hex'),
            controlBlock: Buffer.from(leaf.controlBlockHex, 'hex')
          })),
          tapScriptSig: []
        }))
      };
    }
    static fromBase64(b64) {
      return new FakePsbt(b64);
    }
    signInput(index, signer) {
      const input = this.data.inputs[index];
      const leaf = input.tapLeafScript[0];
      const leafHash = crypto.createHash('sha256').update(leaf.script).digest();
      const pubkey = signer.publicKey.slice(1, 33);
      const signature = signer.signSchnorr(Buffer.from(this._tx.txId, 'hex'));
      input.tapScriptSig.push({ leafHash, pubkey, signature });
    }
    finalizeTaprootInput() {}
    extractTransaction() {
      return this._tx;
    }
  }

  const fakeBitcoin = {
    Psbt: FakePsbt,
    Transaction: FakeTransaction,
    address: {
      fromOutputScript(scriptBuf) {
        return `bcrt1p${scriptBuf.toString('hex').slice(0, 16)}`;
      }
    }
  };

  const fakeEscrow = {
    onchain: {
      normalizeNetwork(network) {
        return { name: network || 'regtest' };
      }
    }
  };

  Module._load = function patchedLoad(request, parent, isMain) {
    if (request.includes('bitcoinjs-lib/src/psbt/psbtutils')) {
      return { witnessStackToScriptWitness: (stack) => Buffer.concat(stack) };
    }
    if (request.includes('bitcoinjs-lib/src/payments/bip341')) {
      return { tapleafHash: ({ output }) => crypto.createHash('sha256').update(output).digest() };
    }
    if (request.includes('bitcoinjs-lib/src')) {
      return fakeBitcoin;
    }
    if (request.includes('tiny-secp256k1')) {
      return fakeTinysecp;
    }
    if (request.includes('bip-schnorr')) {
      return fakeSchnorr;
    }
    if (request === '../bitvm_escrow') {
      return fakeEscrow;
    }
    return originalLoad.call(this, request, parent, isMain);
  };

  try {
    // Clear cached modules that depend on stubbed libraries
    for (const id of Object.keys(require.cache)) {
      if (id.includes('signer_daemon') || id.includes('nostr_agent')) {
        delete require.cache[id];
      }
    }
    const nostr = require('../nostr_agent');
    const signerDaemon = require('./signer_daemon');
    return { nostr, signerDaemon };
  } finally {
    Module._load = originalLoad;
  }
}

function makeFakePsbtBase64({ txId, rawHex, outs, witnessScriptHex }) {
  const payload = {
    txId,
    rawHex,
    ins: [{ hash: '11'.repeat(32), index: 0 }],
    outs,
    inputs: [
      {
        witnessUtxo: { scriptHex: witnessScriptHex, value: 100000 },
        tapLeafScript: [
          { leafVersion: 0xc0, scriptHex: '51', controlBlockHex: 'c0' + '22'.repeat(32) }
        ]
      }
    ]
  };
  return Buffer.from(JSON.stringify(payload), 'utf8').toString('base64');
}

async function main() {
  console.log('\n=== CivKit Control Plane Security Tests ===\n');

  await test('rpc client rejects non-http/https protocols and invalid params', async () => {
    assert.throws(
      () => createNodeRpcClient({ rpcUrl: 'file:///etc/passwd', rpcUser: 'u', rpcPass: 'p' }),
      /Unsupported RPC URL protocol/
    );
    assert.throws(
      () => createNodeRpcClient({ rpcUrl: 'ftp://127.0.0.1:21', rpcUser: 'u', rpcPass: 'p' }),
      /Unsupported RPC URL protocol/
    );
    assert.throws(
      () => createNodeRpcClient({ rpcUrl: 'http://127.0.0.1:18443', rpcUser: null, rpcPass: 'p' }),
      /must be strings/
    );
  });

  await test('rpc client bounds response body size and rejects non-2xx HTTP status', async () => {
    const server = http.createServer((req, res) => {
      if (req.url === '/oversized') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end('"' + 'a'.repeat(5000) + '"');
        return;
      }
      if (req.url === '/error500') {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ result: null, error: null }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ result: 'ok', error: null }));
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address();
    try {
      const oversizedRpc = createNodeRpcClient({
        rpcUrl: `http://127.0.0.1:${port}/oversized`,
        rpcUser: 'u',
        rpcPass: 'p',
        maxResponseBytes: 1024
      });
      await assert.rejects(() => oversizedRpc('getblockchaininfo'), /exceeded 1024 bytes/);

      const errorRpc = createNodeRpcClient({
        rpcUrl: `http://127.0.0.1:${port}/error500`,
        rpcUser: 'u',
        rpcPass: 'p'
      });
      await assert.rejects(() => errorRpc('getblockchaininfo'), /HTTP status 500/);

      const okRpc = createNodeRpcClient({
        rpcUrl: `http://127.0.0.1:${port}/ok`,
        rpcUser: 'u',
        rpcPass: 'p'
      });
      assert.strictEqual(await okRpc('getblockchaininfo'), 'ok');
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });

  const { nostr, signerDaemon } = loadSignerDaemonWithStubs();
  const decisionPriv = '33'.repeat(32);
  const sellerPriv = '44'.repeat(32);
  const buyerPriv = '55'.repeat(32);
  const notaryPriv = '66'.repeat(32);
  const keyring = {
    buyerPrivateKeyHex: buyerPriv,
    sellerPrivateKeyHex: sellerPriv,
    notaryPrivateKeyHex: notaryPriv
  };
  const threadId = 'trade-sec-1';
  const witnessScriptHex = '5120' + 'aa'.repeat(32);
  const taprootAddress = `bcrt1p${witnessScriptHex.slice(0, 16)}`;
  const goodTxId = 'ab'.repeat(32);
  const goodRawHex = '0200000001good';
  const goodOutputs = [{ role: 'seller', amountSats: '99000', scriptPubKeyHex: '0014' + '11'.repeat(20) }];
  const goodPsbtB64 = makeFakePsbtBase64({
    txId: goodTxId,
    rawHex: goodRawHex,
    outs: [{ value: 99000, scriptHex: '0014' + '11'.repeat(20) }],
    witnessScriptHex
  });

  function makeDecisionContent(overrides = {}) {
    return {
      tradeId: threadId,
      route: 'release',
      taprootAddress,
      txId: goodTxId,
      txHex: goodRawHex,
      psbtBase64: goodPsbtB64,
      outputs: goodOutputs,
      bitvmChallenge: { verification: { ok: true, reason: null } },
      authorization: {
        witnessPlan: {
          signatureSlots: [
            { signerRole: 'buyer', signed: true, keyField: 'refundPubkey' },
            { signerRole: 'seller', signed: true, keyField: 'releasePubkey' }
          ]
        }
      },
      ...overrides
    };
  }

  function signDecision(content, overrides = {}) {
    return nostr.signEvent({
      kind: nostr.EVENT_KINDS.settlementDecision,
      created_at: 1000,
      tags: [['d', threadId]],
      content,
      ...overrides
    }, decisionPriv);
  }

  await test('signer daemon signs valid verified decision and rejects forged Nostr signature', async () => {
    const validEvent = signDecision(makeDecisionContent());
    const signed = signerDaemon.buildSignedSettlement({
      decisionEvent: validEvent,
      keyring,
      network: 'regtest',
      threadId
    });
    assert.strictEqual(signed.txId, goodTxId);

    // Tamper signature -> must fail verification BEFORE signing PSBT
    const forgedEvent = { ...validEvent, sig: '00'.repeat(64) };
    assert.throws(
      () => signerDaemon.buildSignedSettlement({ decisionEvent: forgedEvent, keyring, network: 'regtest', threadId }),
      /failed Nostr Schnorr signature verification/
    );

    // Injected forged newer event in thread store must be ignored/rejected
    const forgedNewer = { ...validEvent, created_at: 9999, sig: 'ff'.repeat(64) };
    const eventStore = { listThread: () => [forgedNewer] };
    assert.throws(
      () => signerDaemon.signThreadSettlement({ threadId, eventStore, keyring, network: 'regtest' }),
      /No verified settlement decision event/
    );
  });

  await test('signer daemon rejects PSBT whose outputs or txId diverge from signed decision content', async () => {
    const attackerPsbtB64 = makeFakePsbtBase64({
      txId: 'cd'.repeat(32),
      rawHex: '0200000001evil',
      outs: [{ value: 99000, scriptHex: '0014' + 'ee'.repeat(20) }],
      witnessScriptHex
    });
    const mismatchedTxIdEvent = signDecision(makeDecisionContent({ psbtBase64: attackerPsbtB64 }));
    assert.throws(
      () => signerDaemon.buildSignedSettlement({
        decisionEvent: mismatchedTxIdEvent,
        keyring,
        network: 'regtest',
        threadId
      }),
      /does not match signed decision content\.txId/
    );

    // Same txId/txHex claimed, but outputs list differs from PSBT output script
    const mismatchedOutputPsbtB64 = makeFakePsbtBase64({
      txId: goodTxId,
      rawHex: goodRawHex,
      outs: [{ value: 99000, scriptHex: '0014' + 'ee'.repeat(20) }],
      witnessScriptHex
    });
    const mismatchedOutputEvent = signDecision(makeDecisionContent({ psbtBase64: mismatchedOutputPsbtB64 }));
    assert.throws(
      () => signerDaemon.buildSignedSettlement({
        decisionEvent: mismatchedOutputEvent,
        keyring,
        network: 'regtest',
        threadId
      }),
      /output 0 does not match/
    );
  });

  await test('signer daemon stays signing and broadcast when thread has a pending appeal', async () => {
    const validEvent = signDecision(makeDecisionContent());
    const appealEvent = nostr.signEvent({
      kind: nostr.EVENT_KINDS.appealRequest,
      created_at: 1005,
      tags: [['d', threadId]],
      content: { threadId, status: 'pending' }
    }, buyerPriv);

    const eventStore = { listThread: () => [validEvent, appealEvent] };
    assert.throws(
      () => signerDaemon.signThreadSettlement({ threadId, eventStore, keyring, network: 'regtest' }),
      /stayed by a pending appeal/
    );

    // Also confirm broadcast_signed_settlement refuses to broadcast when appeal is pending
    let broadcasted = false;
    const controlStore = {
      async getCase() {
        return {
          caseId: 'case-1',
          threadId,
          status: 'decision_ready',
          signerJob: { preparedTxHex: goodRawHex },
          toJSON() { return this; }
        };
      }
    };
    await assert.rejects(
      () => signerDaemon.processSignerJob({
        job: { jobId: 'job-b', caseId: 'case-1', threadId, action: 'broadcast_signed_settlement' },
        controlStore,
        eventStore,
        keyring,
        broadcaster: {
          async broadcastSignedSettlement() {
            broadcasted = true;
            return { txId: goodTxId };
          }
        }
      }),
      /stayed by a pending appeal/
    );
    assert.strictEqual(broadcasted, false, 'broadcaster must not be invoked during pending appeal');
  });

  await test('signer daemon refuses decision with failed BitVM verification', async () => {
    const failedBitvmEvent = signDecision(makeDecisionContent({
      bitvmChallenge: { verification: { ok: false, reason: 'conservation failed' } }
    }));
    assert.throws(
      () => signerDaemon.buildSignedSettlement({
        decisionEvent: failedBitvmEvent,
        keyring,
        network: 'regtest',
        threadId
      }),
      /BitVM transition verification failed/
    );
  });

  console.log(`\nPassed: ${passed}\nFailed: ${failed}\n`);
  if (failed > 0) {
    process.exit(1);
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
