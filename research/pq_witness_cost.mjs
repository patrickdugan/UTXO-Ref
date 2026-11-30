/** Research-only witness cost estimator for experimental PQ signatures.
 * Algorithm sizes are fixed illustrative inputs. These are not currently
 * valid Bitcoin/Litecoin/Dogecoin consensus signatures.
 */
import { pathToFileURL } from "node:url";
import { argv } from "node:process";

export const ALGORITHMS = Object.freeze({
  schnorr_bip340: { signatureBytes: 64, publicKeyBytes: 32, status: "current-bitcoin" },
  ecdsa_max_der: { signatureBytes: 73, publicKeyBytes: 33, status: "current-bitcoin" },
  mldsa65: { signatureBytes: 3309, publicKeyBytes: 1952, status: "hypothetical-future" },
  slhdsa_sha2_128s: { signatureBytes: 7856, publicKeyBytes: 32, status: "hypothetical-future" },
  falcon512: { signatureBytes: 666, publicKeyBytes: 897, status: "hypothetical-future-reference" }
});
export function varint(n) {
  if (!Number.isSafeInteger(n) || n < 0) throw new Error("invalid length");
  return n < 253 ? 1 : n <= 65535 ? 3 : n <= 4294967295 ? 5 : 9;
}
export function witnessItemBytes(n) { return varint(n) + n; }
export function modelWitness(algorithm, inputs, includePublicKey = true) {
  if (!Object.hasOwn(ALGORITHMS, algorithm)) throw new Error("unknown algorithm");
  if (!Number.isSafeInteger(inputs) || inputs < 1 || inputs > 1000) throw new Error("invalid input count");
  const a = ALGORITHMS[algorithm];
  const items = [a.signatureBytes, ...(includePublicKey ? [a.publicKeyBytes] : [])];
  const perInputWitnessBytes = varint(items.length) + items.reduce((s, n) => s + witnessItemBytes(n), 0);
  const aggregateWitnessBytes = perInputWitnessBytes * inputs;
  return {
    algorithm, inputs, includePublicKey, signatureBytes: a.signatureBytes,
    publicKeyBytes: a.publicKeyBytes, perInputWitnessBytes, aggregateWitnessBytes,
    witnessVbytesRounded: Math.ceil(aggregateWitnessBytes / 4),
    signatureStandardToday: a.status === "current-bitcoin",
    assumptions: "Witness stack framing only, excludes base transaction bytes, script/control blocks, annex, proofs, and consensus limits"
  };
}
if (argv[1] && import.meta.url === pathToFileURL(argv[1]).href) {
  const rows = Object.keys(ALGORITHMS).map(name => modelWitness(name, Number(argv[2] || 2)));
  console.log(JSON.stringify({ schema: "utxoref.pq_witness_cost.v1", estimates: rows }, null, 2));
}
