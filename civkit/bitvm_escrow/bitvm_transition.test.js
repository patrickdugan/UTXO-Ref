'use strict';

const assert = require('assert');
const {
  verifyEscrowBitvmTransition,
  generateEscrowBitvmCircuit,
  toEscrowBitvmWitness
} = require('./bitvm_transition');
const { feeFromBps } = require('../p2p_platform/fees');

const U64_MASK = (1n << 64n) - 1n;

function evaluateCircuit(built, witness) {
  const { circuit, inputs } = built;
  const wires = new Uint8Array(circuit.wireCount);

  for (const [name, wireSpec] of Object.entries(inputs)) {
    const value = witness[name];
    if (Array.isArray(wireSpec)) {
      assert.strictEqual(value.length, wireSpec.length, `bit width mismatch for ${name}`);
      for (let i = 0; i < wireSpec.length; i++) {
        wires[wireSpec[i]] = value[i] ? 1 : 0;
      }
    } else {
      wires[wireSpec] = value ? 1 : 0;
    }
  }

  for (const gate of circuit.gates) {
    if (gate.type === 'AND') {
      wires[gate.outputs[0]] = wires[gate.inputs[0]] & wires[gate.inputs[1]];
    } else if (gate.type === 'XOR') {
      wires[gate.outputs[0]] = wires[gate.inputs[0]] ^ wires[gate.inputs[1]];
    } else if (gate.type === 'INV') {
      wires[gate.outputs[0]] = wires[gate.inputs[0]] ^ 1;
    } else {
      throw new Error(`Unsupported gate type: ${gate.type}`);
    }
  }

  return wires[circuit.outputWires[0]];
}

let passed = 0;
let failed = 0;

function test(name, fn) {
  try {
    fn();
    console.log(`PASS ${name}`);
    passed += 1;
  } catch (error) {
    console.log(`FAIL ${name}`);
    console.log(`  ${error.message}`);
    failed += 1;
  }
}

const built = generateEscrowBitvmCircuit({ splitRequiresNotary: false });
const builtNotarySplit = generateEscrowBitvmCircuit({ splitRequiresNotary: true });

console.log('\n=== CivKit BitVM Transition Soundness Tests ===\n');

test('circuit accepts valid release, refund, split, and mature timeout transitions', () => {
  const cases = [
    {
      route: 'release',
      escrowAmountSats: 100000n,
      fixedFeesSumSats: 1000n,
      sellerAmountSats: 99000n,
      buyerAmountSats: 0n,
      resolverFeeSats: 0n,
      expiryBlock: 800000n,
      currentBlock: 799990n,
      signerSet: { buyerSigned: true, sellerSigned: true, notarySigned: false }
    },
    {
      route: 'refund',
      escrowAmountSats: 100000n,
      fixedFeesSumSats: 1000n,
      sellerAmountSats: 0n,
      buyerAmountSats: 99000n,
      resolverFeeSats: 0n,
      expiryBlock: 800000n,
      currentBlock: 799990n,
      signerSet: { buyerSigned: true, sellerSigned: false, notarySigned: true }
    },
    {
      route: 'split',
      escrowAmountSats: 100000n,
      fixedFeesSumSats: 1000n,
      sellerAmountSats: 60000n,
      buyerAmountSats: 37000n,
      resolverFeeSats: 2000n,
      expiryBlock: 800000n,
      currentBlock: 800005n,
      signerSet: { buyerSigned: true, sellerSigned: false, notarySigned: true }
    },
    {
      route: 'timeout',
      escrowAmountSats: 100000n,
      fixedFeesSumSats: 1000n,
      sellerAmountSats: 0n,
      buyerAmountSats: 99000n,
      resolverFeeSats: 0n,
      expiryBlock: 800000n,
      currentBlock: 800000n,
      signerSet: { buyerSigned: true, sellerSigned: false, notarySigned: false }
    }
  ];

  for (const state of cases) {
    assert.strictEqual(verifyEscrowBitvmTransition(state).ok, true, `${state.route} JS check failed`);
    assert.strictEqual(
      evaluateCircuit(built, toEscrowBitvmWitness(state)),
      1,
      `${state.route} circuit check failed`
    );
  }
});

test('circuit rejects u64 split addition overflow wraparound (party, fee, and total carries)', () => {
  const halfOverflow = (1n << 63n) + 50000n;

  // Party carry wraparound: seller + buyer = 2^64 + 100000 === 100000 (mod 2^64)
  const partyOverflowState = {
    route: 'split',
    escrowAmountSats: 100000n,
    fixedFeesSumSats: 0n,
    sellerAmountSats: halfOverflow,
    buyerAmountSats: halfOverflow,
    resolverFeeSats: 0n,
    expiryBlock: 800000n,
    currentBlock: 800000n,
    signerSet: { buyerSigned: true, sellerSigned: true, notarySigned: true }
  };
  assert.strictEqual(verifyEscrowBitvmTransition(partyOverflowState).ok, false);
  assert.strictEqual(evaluateCircuit(built, toEscrowBitvmWitness(partyOverflowState)), 0);
  assert.strictEqual(evaluateCircuit(builtNotarySplit, toEscrowBitvmWitness(partyOverflowState)), 0);

  // Fee carry wraparound: fixed + resolver = 2^64 + 100000 === 100000 (mod 2^64)
  const feeOverflowState = {
    route: 'split',
    escrowAmountSats: 100000n,
    fixedFeesSumSats: halfOverflow,
    sellerAmountSats: 0n,
    buyerAmountSats: 0n,
    resolverFeeSats: halfOverflow,
    expiryBlock: 800000n,
    currentBlock: 800000n,
    signerSet: { buyerSigned: true, sellerSigned: true, notarySigned: true }
  };
  assert.strictEqual(verifyEscrowBitvmTransition(feeOverflowState).ok, false);
  assert.strictEqual(evaluateCircuit(built, toEscrowBitvmWitness(feeOverflowState)), 0);

  // Total sum carry wraparound: (seller + buyer) + (fixed + resolver) = 2^64 + 100000
  const totalOverflowState = {
    route: 'split',
    escrowAmountSats: 100000n,
    fixedFeesSumSats: 50000n,
    sellerAmountSats: (1n << 64n) - 1n,
    buyerAmountSats: 0n,
    resolverFeeSats: 50001n,
    expiryBlock: 800000n,
    currentBlock: 800000n,
    signerSet: { buyerSigned: true, sellerSigned: true, notarySigned: true }
  };
  assert.strictEqual(verifyEscrowBitvmTransition(totalOverflowState).ok, false);
  assert.strictEqual(evaluateCircuit(built, toEscrowBitvmWitness(totalOverflowState)), 0);
});

test('circuit rejects u64 underflow when fixedFeesSumSats > escrowAmountSats', () => {
  const wrappedRemainder = (100000n - 200000n) & U64_MASK;
  const underflowRelease = {
    route: 'release',
    escrowAmountSats: 100000n,
    fixedFeesSumSats: 200000n,
    sellerAmountSats: wrappedRemainder,
    buyerAmountSats: 0n,
    resolverFeeSats: 0n,
    expiryBlock: 800000n,
    currentBlock: 800000n,
    signerSet: { buyerSigned: true, sellerSigned: true, notarySigned: false }
  };
  assert.strictEqual(verifyEscrowBitvmTransition(underflowRelease).ok, false);
  assert.strictEqual(evaluateCircuit(built, toEscrowBitvmWitness(underflowRelease)), 0);

  const underflowRefund = {
    ...underflowRelease,
    route: 'refund',
    sellerAmountSats: 0n,
    buyerAmountSats: wrappedRemainder
  };
  assert.strictEqual(verifyEscrowBitvmTransition(underflowRefund).ok, false);
  assert.strictEqual(evaluateCircuit(built, toEscrowBitvmWitness(underflowRefund)), 0);
});

test('circuit rejects timeout route when expiryBlock is zero', () => {
  const zeroExpiryTimeout = {
    route: 'timeout',
    escrowAmountSats: 100000n,
    fixedFeesSumSats: 1000n,
    sellerAmountSats: 0n,
    buyerAmountSats: 99000n,
    resolverFeeSats: 0n,
    expiryBlock: 0n,
    currentBlock: 0n,
    signerSet: { buyerSigned: true, sellerSigned: false, notarySigned: false }
  };
  assert.strictEqual(verifyEscrowBitvmTransition(zeroExpiryTimeout).ok, false);
  assert.strictEqual(evaluateCircuit(built, toEscrowBitvmWitness(zeroExpiryTimeout)), 0);
});

test('verifyEscrowBitvmTransition and toEscrowBitvmWitness reject negative and >u64 amounts', () => {
  const negativeSplit = {
    route: 'split',
    escrowAmountSats: 100000n,
    fixedFeesSumSats: 0n,
    sellerAmountSats: 10000000n,
    buyerAmountSats: -9900000n,
    resolverFeeSats: 0n,
    expiryBlock: 800000n,
    currentBlock: 800000n,
    signerSet: { buyerSigned: true, sellerSigned: true, notarySigned: true }
  };
  const negResult = verifyEscrowBitvmTransition(negativeSplit);
  assert.strictEqual(negResult.ok, false);
  assert(negResult.reason.includes('unsigned 64-bit integer'), negResult.reason);
  assert.throws(() => toEscrowBitvmWitness(negativeSplit), /out of 64-bit unsigned range/);

  const hugeSplit = {
    route: 'split',
    escrowAmountSats: 1n << 64n,
    fixedFeesSumSats: 0n,
    sellerAmountSats: 1n << 64n,
    buyerAmountSats: 0n,
    resolverFeeSats: 0n,
    expiryBlock: 800000n,
    currentBlock: 800000n,
    signerSet: { buyerSigned: true, sellerSigned: true, notarySigned: true }
  };
  assert.strictEqual(verifyEscrowBitvmTransition(hugeSplit).ok, false);
  assert.throws(() => toEscrowBitvmWitness(hugeSplit), /out of 64-bit unsigned range/);
});

test('feeFromBps rejects negative amounts and out-of-range basis points', () => {
  assert.strictEqual(feeFromBps(100000n, 50), 500n);
  assert.strictEqual(feeFromBps(100000n, 0), 0n);
  assert.throws(() => feeFromBps(-1n, 50), /non-negative/);
  assert.throws(() => feeFromBps(100000n, -1), /between 0 and 10000/);
  assert.throws(() => feeFromBps(100000n, 10001), /between 0 and 10000/);
});

console.log(`\nPassed: ${passed}\nFailed: ${failed}\n`);
if (failed > 0) {
  process.exit(1);
}
