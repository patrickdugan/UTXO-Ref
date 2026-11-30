import assert from "node:assert/strict";
import test from "node:test";
import { modelWitness, varint } from "./pq_witness_cost.mjs";

test("compactSize boundary and item framing are consistent", () => {
  assert.equal(varint(252), 1);
  assert.equal(varint(253), 3);
  assert.equal(varint(65536), 5);
  assert.equal(modelWitness("schnorr_bip340", 1, false).perInputWitnessBytes, 66);
  assert.equal(modelWitness("schnorr_bip340", 2, false).aggregateWitnessBytes, 132);
});
test("large PQ signatures pay witness bytes even without public-key stack element", () => {
  const base = modelWitness("schnorr_bip340", 2);
  const slh = modelWitness("slhdsa_sha2_128s", 2);
  const ml = modelWitness("mldsa65", 2);
  assert(slh.aggregateWitnessBytes > ml.aggregateWitnessBytes);
  assert(ml.aggregateWitnessBytes > base.aggregateWitnessBytes);
  assert.equal(slh.signatureStandardToday, false);
  assert.equal(ml.signatureStandardToday, false);
});
test("fail closed on unknown algorithms and input counts", () => {
  assert.throws(() => modelWitness("unknown", 1), /unknown/);
  assert.throws(() => modelWitness("mldsa65", 0), /invalid/);
});
