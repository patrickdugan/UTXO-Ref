/**
 * UTXORef V2/V3 WHIR-to-BitVM3 Bitcoin L1 Dispute & Verification Bridge.
 *
 * Binds a real 6-proof pure-CPU WHIR V3 clearing claim (TradeLayer-Rust PR #164:
 * `oracle_top`, `oracle_bot`, `chain_freshness`, `clearing_inclusion`,
 * `clearing_settlement`, plus the 6th Espresso proof `shz/espresso-release-pqgc05/v1`)
 * into deterministic `bitvm_trace_v2` Boolean verification circuits and real
 * Bitcoin Taproot (BIP341/BIP342) `bitvm_assertion_graph_v2`-style assertion/disprove
 * script trees:
 *
 *   - Circuit A (`buildWhirLinkageCircuitV3`):
 *       Bit-level XNOR equality checks over all 12 WHIR V3 cross-proof bridges plus
 *       pinned 6-VK digest binding and statement/payout digest binding.
 *   - Circuit B (`buildKoalaBearFoldCircuit`):
 *       Full 31-bit KoalaBear (p = 2^31 - 2^24 + 1 = 2130706433 = 0x7f000001) WHIR
 *       verifier linear-combination fold check:
 *         y === a + alpha * b (mod p), with a, b, alpha, y, q < p
 *       verified exactly over 63-bit unsigned integer arithmetic:
 *         a + alpha * b + (q << 24) == (q << 31) + q + y.
 *   - Combined Circuit (`buildCombinedWhirBitvmCircuit`):
 *       Conjoins Circuit A and Circuit B into a single terminal output committed into
 *       one NUMS-keyed Taproot assertion bond output (zero key-path spend, zero DLC
 *       adaptor signatures).
 *
 * Every Taproot bond commits:
 *   1. Gate-disprove leaves (`gate-disprove-v2`) for every invalid truth-table row;
 *   2. Input-binding disprove leaves (`input-binding-disprove-v2`) for verifier-derived
 *      primary inputs (BVM-1);
 *   3. Output-binding disprove leaf (`output-binding-disprove-v2`) requiring terminal = 1;
 *   4. Per-wire equivocation-punishment leaves (`equivocation-disprove-v2`) spending on
 *      conflicting (preimage0, preimage1) disclosure for the same wire;
 *   5. Unspendable trace-root commitment leaf (`OP_RETURN PUSH32 <traceRoot>`);
 *   6. CSV timeout settlement leaf (`<csv>=6 OP_CSV OP_DROP <operator> OP_CHECKSIG`).
 *
 * Custody & Honesty Boundary:
 *   - NO DLC adaptor signatures (`dlcOrAdaptorSignaturesUsed: false`).
 *   - Bitcoin L1 enforces operator bond custody, the CSV challenge window, and slashing
 *     of disputed claim linkage / KoalaBear fold-check / wire equivocation traces.
 *   - Bitcoin L1 does NOT yet verify the full 6-proof Spartan-WHIR verifier in Script
 *     (`fullWhirL1ScriptVerified: false`, `productionQualified: false`).
 *   - Zero external npm dependencies.
 */

'use strict';

const crypto = require('crypto');
const { canonicalStringify } = require('./m1_spec');
const a = require('./tradelayer_dlc_adaptor_sig');
const tr = require('./tradelayer_taproot');
const ts = require('./tradelayer_taproot_script');
const { buildTaprootTree, controlBlockWithPath } = require('./tradelayer_taproot_tree');
const { GATES, buildRevealScript } = require('./tradelayer_bitvm_circuit');
const { buildEquivocationPunishmentScript } = require('./tradelayer_bitvm_gadgets');
const { buildTimeoutLeafScript, csvSequence } = require('./tradelayer_bitvm_dispute');
const { buildSha256Circuit } = require('./tradelayer_bitvm_sha256');
const {
  buildWireSecretSetV2,
  buildPublicTraceV2,
  verifyPublicTraceV2,
  validateCircuitStructure,
  buildGateDisproveLeavesV2,
  buildInputBindingLeavesV2,
  findGateDisproveV2,
  findInputBindingDisproveV2
} = require('./bitvm_trace_v2');
const {
  MIN_CHALLENGE_CSV_BLOCKS,
  PREDICATE_POLICY,
  deriveAssertionNumsXonly,
  buildTraceCommitmentLeafScript
} = require('./bitvm_assertion_graph_v2');
const { MIN_PAYOUT_SATS, strictUnsignedTx } = require('./utxoref_v2');
const {
  ESPRESSO_RELEASE_VK_PIN,
  WHIR_PROFILE_ID,
  WHIR_SOUNDNESS_REGIME,
  WHIR_V3_PROOF_ORDER,
  WHIR_V3_PROOF_SPECS,
  verifyWhirCrossProofLinkageV3,
  verifyWhirClearingReportV3
} = require('./utxoref_v2_whir_verifier');

const VERSION = 1;
const KOALABEAR_P = 2130706433; // 2^31 - 2^24 + 1 = 0x7f000001
const KOALABEAR_P_BIG = BigInt(KOALABEAR_P);
const KOALABEAR_BITS = 31;
const DEFAULT_BRIDGE_DIGEST_BITS = 16;
const DEFAULT_BINDING_DIGEST_BITS = 16;
const DEFAULT_CHALLENGE_CSV_BLOCKS = 6;
const DEFAULT_RECOVERY_CSV_BLOCKS = 144;

const TAG_BRIDGE_SIDE = Buffer.from('UTXOREF_WHIR_V3_BRIDGE_SIDE_V1\0', 'ascii');
const TAG_VK_SET = Buffer.from('UTXOREF_WHIR_V3_VK_SET_V1\0', 'ascii');
const TAG_STATEMENT_BIND = Buffer.from('UTXOREF_WHIR_V3_STATEMENT_BIND_V1\0', 'ascii');
const TAG_FOLD_DERIVE = Buffer.from('UTXOREF_WHIR_V3_KOALABEAR_FOLD_V1\0', 'ascii');
const TAG_WHIR_TEMPLATE = Buffer.from('UTXOREF_WHIR_BITVM_TEMPLATE_V1\0', 'ascii');

/**
 * Exact 12 WHIR V3 cross-proof bridges matching `utxoref_v2_whir_verifier.js`
 * and `formal/UTXORefFormal/WhirClearingV3.lean`.
 */
const WHIR_V3_BRIDGES = Object.freeze([
  Object.freeze({ index: 0, name: 'oracle_handoff_digest', leftProof: 'oracle_top', leftStart: 128, leftEnd: 160, rightProof: 'oracle_bot', rightStart: 0, rightEnd: 32 }),
  Object.freeze({ index: 1, name: 'attestation_root', leftProof: 'oracle_top', leftStart: 32, leftEnd: 64, rightProof: 'clearing_settlement', rightStart: 364, rightEnd: 396 }),
  Object.freeze({ index: 2, name: 'checkpoint_digest', leftProof: 'oracle_top', leftStart: 64, leftEnd: 96, rightProof: 'clearing_settlement', rightStart: 404, rightEnd: 436 }),
  Object.freeze({ index: 3, name: 'statement_digest', leftProof: 'oracle_top', leftStart: 96, leftEnd: 128, rightProof: 'clearing_settlement', rightStart: 436, rightEnd: 468 }),
  Object.freeze({ index: 4, name: 'deposit_merkle_root', leftProof: 'chain_freshness', leftStart: 176, leftEnd: 208, rightProof: 'clearing_inclusion', rightStart: 0, rightEnd: 32 }),
  Object.freeze({ index: 5, name: 'checkpoint_merkle_root', leftProof: 'chain_freshness', leftStart: 208, leftEnd: 240, rightProof: 'clearing_inclusion', rightStart: 32, rightEnd: 64 }),
  Object.freeze({ index: 6, name: 'prev_height_and_hash', leftProof: 'chain_freshness', leftStart: 40, leftEnd: 80, rightProof: 'clearing_settlement', rightStart: 188, rightEnd: 228 }),
  Object.freeze({ index: 7, name: 'checkpoint_height_and_hash', leftProof: 'chain_freshness', leftStart: 80, leftEnd: 120, rightProof: 'clearing_settlement', rightStart: 260, rightEnd: 300 }),
  Object.freeze({ index: 8, name: 'expiry_height', leftProof: 'chain_freshness', leftStart: 164, leftEnd: 172, rightProof: 'clearing_settlement', rightStart: 396, rightEnd: 404 }),
  Object.freeze({ index: 9, name: 'tx_locktime_209b', leftProof: 'chain_freshness', leftStart: 172, leftEnd: 176, rightProof: 'clearing_settlement', rightStart: 673, rightEnd: 677 }),
  Object.freeze({ index: 10, name: 'funding_coins', leftProof: 'clearing_inclusion', leftStart: 64, leftEnd: 220, rightProof: 'clearing_settlement', rightStart: 0, rightEnd: 156 }),
  Object.freeze({ index: 11, name: 'block_tx_batch_digest', leftProof: 'clearing_inclusion', leftStart: 220, leftEnd: 252, rightProof: 'clearing_settlement', rightStart: 332, rightEnd: 364 })
]);

function sha256(buf) {
  return crypto.createHash('sha256').update(buf).digest();
}

function sha256Hex(buf) {
  return sha256(buf).toString('hex');
}

function taggedObjectHash(tag, obj) {
  return sha256Hex(Buffer.concat([tag, Buffer.from(canonicalStringify(obj), 'utf8')]));
}

function assertHex(value, bytes, fieldName) {
  const text = String(value || '').toLowerCase();
  if (!new RegExp(`^[0-9a-f]{${bytes * 2}}$`).test(text)) {
    throw new Error(`${fieldName} must be ${bytes} bytes of hex`);
  }
  return text;
}

function assertHexAny(value, fieldName) {
  const text = String(value || '').toLowerCase();
  if (!text.length || !/^[0-9a-f]+$/.test(text) || text.length % 2) {
    throw new Error(`${fieldName} must be non-empty even-length hex`);
  }
  return text;
}

function assertXonly(value, fieldName) {
  const text = assertHex(value, 32, fieldName);
  try {
    a.liftX(a.bufToBig(Buffer.from(text, 'hex')));
  } catch (err) {
    throw new Error(`${fieldName} is not a valid x-only secp256k1 key: ${err.message}`);
  }
  return text;
}

function secretScalar(value, fieldName) {
  const scalar = a.mod(
    typeof value === 'bigint' ? value : BigInt(`0x${assertHex(value, 32, fieldName)}`),
    a.N
  );
  if (scalar === 0n) throw new Error(`${fieldName} is invalid`);
  return scalar;
}

function signForXonly(secretValue, expectedXonly, fieldName, sighash, aux) {
  const secret = secretScalar(secretValue, fieldName);
  const actualXonly = a.xOnlyPubkey(secret).toString('hex');
  if (actualXonly !== expectedXonly) throw new Error(`${fieldName} does not match its public key`);
  return a.schnorrSign(secret, sighash, aux || crypto.randomBytes(32)).toString('hex');
}

function toU64(value, fieldName) {
  let out;
  try {
    out = BigInt(value);
  } catch (_err) {
    throw new Error(`${fieldName} must be an unsigned integer`);
  }
  if (out < 0n || out > 0xffffffffffffffffn) throw new Error(`${fieldName} must fit u64`);
  return out;
}

function hexBitsMsb(hex, count) {
  const buf = Buffer.from(assertHex(hex, 32, 'digest'), 'hex');
  const bits = [];
  for (let i = 0; i < count; i++) {
    bits.push((buf[Math.floor(i / 8)] >> (7 - (i % 8))) & 1);
  }
  return bits;
}

function u31ToBitsLsb(value, fieldName) {
  const n = Number(value);
  if (!Number.isInteger(n) || n < 0 || n >= 0x80000000) {
    throw new Error(`${fieldName} must be an integer in 0..2^31-1`);
  }
  const bits = [];
  for (let i = 0; i < KOALABEAR_BITS; i++) bits.push((n >>> i) & 1);
  return bits;
}

/**
 * Deterministic PRNG stream for reproducible wire commitments when a seed is
 * supplied (defaults to crypto.randomBytes for fresh live runs).
 */
function deterministicRandomBytesFactory(seedHex) {
  const seed = Buffer.from(assertHex(seedHex, 32, 'wireSeedHex'), 'hex');
  let counter = 0;
  return function randomBytes(len) {
    const chunks = [];
    let total = 0;
    while (total < len) {
      const ctr = Buffer.alloc(4);
      ctr.writeUInt32BE(counter++, 0);
      const digest = sha256(Buffer.concat([seed, ctr]));
      chunks.push(digest);
      total += digest.length;
    }
    return Buffer.concat(chunks).subarray(0, len);
  };
}

/**
 * Minimal gate-builder helper over `bitvm_trace_v2` primitives (`and`, `or`, `xor`,
 * `nand`, `not`). Supports constant folding (0/1 literals) and canonical
 * zero-based indexing so `verifyPublicTraceV2` accepts every built circuit.
 */
class BooleanCircuitBuilder {
  constructor(prefix = 'g') {
    this.prefix = prefix;
    this.gates = [];
    this.nextWire = 0;
    this.primaryInputs = new Set();
  }

  input(label) {
    this.primaryInputs.add(label);
    return label;
  }

  fresh(tag = 'w') {
    return `${this.prefix}_${tag}_${this.nextWire++}`;
  }

  emit(type, inputs, outputLabel = null) {
    const output = outputLabel || this.fresh(type);
    this.gates.push({ index: this.gates.length, type, inputs, output });
    return output;
  }

  not(x, out = null) {
    if (typeof x === 'number' && !out) return 1 - x;
    if (typeof x === 'number') throw new Error('cannot name constant wire');
    return this.emit('not', [x], out);
  }

  and(x, y, out = null) {
    if (!out) {
      if (x === 0 || y === 0) return 0;
      if (x === 1) return y;
      if (y === 1) return x;
      if (typeof x === 'number' && typeof y === 'number') return x & y;
    }
    if (typeof x === 'number' || typeof y === 'number') {
      throw new Error('named gate requires wire operands');
    }
    return this.emit('and', [x, y], out);
  }

  or(x, y, out = null) {
    if (!out) {
      if (x === 1 || y === 1) return 1;
      if (x === 0) return y;
      if (y === 0) return x;
      if (typeof x === 'number' && typeof y === 'number') return x | y;
    }
    if (typeof x === 'number' || typeof y === 'number') {
      throw new Error('named gate requires wire operands');
    }
    return this.emit('or', [x, y], out);
  }

  xor(x, y, out = null) {
    if (!out) {
      if (x === 0) return y;
      if (y === 0) return x;
      if (x === 1) return this.not(y);
      if (y === 1) return this.not(x);
      if (typeof x === 'number' && typeof y === 'number') return x ^ y;
    }
    if (typeof x === 'number' || typeof y === 'number') {
      throw new Error('named gate requires wire operands');
    }
    return this.emit('xor', [x, y], out);
  }

  nand(x, y, out = null) {
    if (!out) {
      if (x === 0 || y === 0) return 1;
      if (x === 1) return this.not(y);
      if (y === 1) return this.not(x);
      if (typeof x === 'number' && typeof y === 'number') return 1 - (x & y);
    }
    if (typeof x === 'number' || typeof y === 'number') {
      throw new Error('named gate requires wire operands');
    }
    return this.emit('nand', [x, y], out);
  }

  xnor(x, y, out = null) {
    const d = this.xor(x, y);
    return this.not(d, out);
  }

  reduceTree(type, wires, outLabel = null) {
    if (!wires.length) throw new Error(`reduceTree(${type}) requires at least one wire`);
    let level = [...wires];
    while (level.length > 1) {
      const next = [];
      for (let i = 0; i < level.length; i += 2) {
        if (i + 1 < level.length) {
          const isFinal = level.length === 2 && outLabel !== null;
          next.push(this[type](level[i], level[i + 1], isFinal ? outLabel : null));
        } else {
          next.push(level[i]);
        }
      }
      level = next;
    }
    return level[0];
  }

  halfAdder(x, y) {
    return { sum: this.xor(x, y), carry: this.and(x, y) };
  }

  fullAdder(x, y, c) {
    if (c === 0) return this.halfAdder(x, y);
    if (x === 0) return this.halfAdder(y, c);
    if (y === 0) return this.halfAdder(x, c);
    const axb = this.xor(x, y);
    const sum = this.xor(axb, c);
    const carry = this.or(this.and(x, y), this.and(c, axb));
    return { sum, carry };
  }

  /**
   * Fixed-width unsigned addition returning `width` sum bits (LSB-first).
   * Does not emit a carry-out gate at the final bit so no orphan carry wire is produced.
   */
  addFixed(lhsBits, rhsBits, width) {
    const out = new Array(width);
    let carry = 0;
    for (let i = 0; i < width; i++) {
      const aBit = i < lhsBits.length ? lhsBits[i] : 0;
      const bBit = i < rhsBits.length ? rhsBits[i] : 0;
      if (i === width - 1) {
        out[i] = this.xor(this.xor(aBit, bBit), carry);
      } else {
        const step = this.fullAdder(aBit, bBit, carry);
        out[i] = step.sum;
        carry = step.carry;
      }
    }
    return out;
  }

  /**
   * Exact unsigned binary multiplication of two n-bit LSB-first operands -> 2n-bit product.
   */
  mulUnsigned(xBits, yBits) {
    const n = xBits.length;
    const m = yBits.length;
    const width = n + m;
    let acc = new Array(width).fill(0);
    for (let i = 0; i < n; i++) {
      const row = new Array(width).fill(0);
      for (let j = 0; j < m; j++) {
        row[i + j] = this.and(xBits[i], yBits[j]);
      }
      if (i === 0) {
        acc = row;
      } else {
        // Only add across active range [i .. i + m] (plus carry propagation up to width-1)
        const next = acc.slice(0, i);
        let carry = 0;
        const limit = Math.min(width, i + m + 1);
        for (let k = i; k < limit; k++) {
          if (k === width - 1) {
            next[k] = this.xor(this.xor(acc[k], row[k]), carry);
            carry = 0;
          } else {
            const step = this.fullAdder(acc[k], row[k], carry);
            next[k] = step.sum;
            carry = step.carry;
          }
        }
        for (let k = limit; k < width; k++) {
          if (carry === 0) {
            next[k] = acc[k];
          } else if (k === width - 1) {
            next[k] = this.xor(acc[k], carry);
            carry = 0;
          } else {
            const step = this.halfAdder(acc[k], carry);
            next[k] = step.sum;
            carry = step.carry;
          }
        }
        acc = next;
      }
    }
    return acc;
  }

  /**
   * Exact 31-bit KoalaBear canonicality predicate: x < p where p = 2^31 - 2^24 + 1 = 0x7f000001.
   * For any 31-bit x = sum_{i=0}^{30} x_i * 2^i:
   *   x < 0x7f000001  <==>  NOT( AND(x[24..30]) AND OR(x[0..23]) )
   *                    <==>  NAND( AND(x[24..30]), OR(x[0..23]) ).
   */
  koalaBearLessThanP(xBits) {
    if (xBits.length !== KOALABEAR_BITS) throw new Error('KoalaBear element must have 31 bits');
    const topAllOne = this.reduceTree('and', xBits.slice(24, 31));
    const lowAnyOne = this.reduceTree('or', xBits.slice(0, 24));
    return this.nand(topAllOne, lowAnyOne);
  }

  allLabels() {
    const set = new Set(this.primaryInputs);
    for (const g of this.gates) {
      for (const inp of g.inputs) set.add(inp);
      set.add(g.output);
    }
    return [...set].sort();
  }
}

function evaluateGates(gates, inputValues) {
  const values = { ...inputValues };
  for (const g of gates) {
    const inBits = g.inputs.map((label) => {
      const bit = values[label];
      if (bit !== 0 && bit !== 1) throw new Error(`missing input value for wire ${label} at gate ${g.index}`);
      return bit;
    });
    values[g.output] = GATES[g.type].f(...inBits);
  }
  return values;
}

/* ============================================================================
 * WHIR V3 Claim Extraction & KoalaBear Fold Arithmetic
 * ========================================================================== */

function computeExpectedPinnedVkSetDigest() {
  return sha256Hex(Buffer.concat([
    TAG_VK_SET,
    Buffer.from(ESPRESSO_RELEASE_VK_PIN, 'hex'),
    ...WHIR_V3_PROOF_ORDER.map((k) => Buffer.from(WHIR_V3_PROOF_SPECS[k].vkPin, 'hex'))
  ]));
}

function computeClaimedVkSetDigest(report) {
  const espressoVk = assertHex(report?.signers?.pqsb?.receipt?.vk_sha256, 32, 'report.signers.pqsb.receipt.vk_sha256');
  const circuitVks = WHIR_V3_PROOF_ORDER.map((k) =>
    assertHex(report?.v3_proofs?.[k]?.vk_sha256, 32, `report.v3_proofs.${k}.vk_sha256`)
  );
  return sha256Hex(Buffer.concat([
    TAG_VK_SET,
    Buffer.from(espressoVk, 'hex'),
    ...circuitVks.map((h) => Buffer.from(h, 'hex'))
  ]));
}

function computeStatementBindingDigest(report) {
  const payload = {
    network: String(report?.network || ''),
    genesisHash: assertHex(report?.genesis_hash, 32, 'report.genesis_hash'),
    statementDigest: assertHex(report?.statement_digest, 32, 'report.statement_digest'),
    checkpointDigest: assertHex(report?.checkpoint_digest, 32, 'report.checkpoint_digest'),
    whirRecordSha256: assertHex(report?.whir_record_sha256, 32, 'report.whir_record_sha256'),
    orderedPayoutVectorHashV2: assertHex(
      report?.statement?.ordered_payout_vector_hash_v2,
      32,
      'report.statement.ordered_payout_vector_hash_v2'
    ),
    winnerPaidSats: String(report?.settlement?.winner_paid_sats ?? '0'),
    residualSats: String(report?.settlement?.residual_vault_backing_sats ?? '0'),
    feeSats: String(report?.statement?.fee_sats ?? '0'),
    settlementTxid: assertHex(report?.settlement?.txid, 32, 'report.settlement.txid')
  };
  return {
    digest: taggedObjectHash(TAG_STATEMENT_BIND, payload),
    payload
  };
}

/**
 * Extract all 12 WHIR V3 cross-proof bridges, VK-set digest, statement binding,
 * and deterministic KoalaBear fold challenge tuple from a WHIR V3 report + bundle.
 */
function extractWhirV3ClaimBinding(report, bundle, options = {}) {
  if (!report || !bundle || !bundle.public_hex) {
    throw new Error('report and bundle.public_hex are required');
  }
  const pubs = {};
  for (const k of WHIR_V3_PROOF_ORDER) {
    const hex = bundle.public_hex[k];
    if (typeof hex !== 'string' || !/^[0-9a-f]+$/i.test(hex)) {
      throw new Error(`missing or non-hex public record for ${k}`);
    }
    const buf = Buffer.from(hex, 'hex');
    if (buf.length !== WHIR_V3_PROOF_SPECS[k].publicBytes) {
      throw new Error(`${k} public length ${buf.length} != ${WHIR_V3_PROOF_SPECS[k].publicBytes}`);
    }
    pubs[k] = buf;
  }

  const bridges = WHIR_V3_BRIDGES.map((spec) => {
    const leftSlice = pubs[spec.leftProof].subarray(spec.leftStart, spec.leftEnd);
    const rightSlice = pubs[spec.rightProof].subarray(spec.rightStart, spec.rightEnd);
    const nameBuf = Buffer.from(spec.name, 'ascii');
    const leftDigest = sha256Hex(Buffer.concat([TAG_BRIDGE_SIDE, nameBuf, leftSlice]));
    const rightDigest = sha256Hex(Buffer.concat([TAG_BRIDGE_SIDE, nameBuf, rightSlice]));
    const exactMatch = leftSlice.equals(rightSlice);
    return {
      index: spec.index,
      name: spec.name,
      byteLength: leftSlice.length,
      leftProof: spec.leftProof,
      rightProof: spec.rightProof,
      leftDigest,
      rightDigest,
      exactMatch
    };
  });

  const linkageCheck = verifyWhirCrossProofLinkageV3(bundle.public_hex);
  const fullReportCheck = verifyWhirClearingReportV3(
    report,
    bundle,
    options.chainVerification || null,
    options.proofVerification || null
  );

  const expectedVkSetDigest = computeExpectedPinnedVkSetDigest();
  const claimedVkSetDigest = computeClaimedVkSetDigest(report);
  const statementInfo = computeStatementBindingDigest(report);
  const expectedStatementDigest = options.expectedStatementDigest
    ? assertHex(options.expectedStatementDigest, 32, 'expectedStatementDigest')
    : statementInfo.digest;

  const signerRoles = ['guardian0', 'guardian1', 'pqsb'];
  const signerUnsigned = new Set(signerRoles.map((r) => report?.signers?.[r]?.unsigned_sha256).filter(Boolean));
  const signerFingerprints = new Set(signerRoles.map((r) => report?.signers?.[r]?.fingerprint).filter(Boolean));
  const signerPolicies = new Set(signerRoles.map((r) => report?.signers?.[r]?.policy_sha256).filter(Boolean));
  const quorumUnanimous = (
    signerUnsigned.size === 1
    && signerFingerprints.size === 1
    && signerPolicies.size === signerRoles.length
  );
  const qualificationHonestFalse = Boolean(
    report.qualification
    && Object.values(report.qualification).every((v) => v === false)
    && report.testnet4_verifier_config?.allow_public_broadcast === false
  );

  // Derive deterministic KoalaBear fold inputs from the real WHIR V3 claim transcript:
  const foldSeed = sha256(Buffer.concat([
    TAG_FOLD_DERIVE,
    Buffer.from(statementInfo.digest, 'hex'),
    Buffer.from(expectedVkSetDigest, 'hex'),
    Buffer.from(assertHex(report.v3_proofs.clearing_settlement.envelope_sha256, 32, 'clearing_settlement.envelope_sha256'), 'hex')
  ]));
  const koalaFold = deriveKoalaBearFoldFromSeed(foldSeed, options.koalaFoldOverride || null);

  const claimCore = {
    kind: 'utxoref_whir_v3_bitvm_claim_binding_v1',
    version: VERSION,
    whirProfileId: WHIR_PROFILE_ID,
    whirSoundnessRegime: WHIR_SOUNDNESS_REGIME,
    network: statementInfo.payload.network,
    genesisHash: statementInfo.payload.genesisHash,
    settlementTxid: statementInfo.payload.settlementTxid,
    statementDigest: statementInfo.payload.statementDigest,
    checkpointDigest: statementInfo.payload.checkpointDigest,
    whirRecordSha256: statementInfo.payload.whirRecordSha256,
    expectedVkSetDigest,
    claimedVkSetDigest,
    expectedStatementDigest,
    claimedStatementDigest: statementInfo.digest,
    winnerPaidSats: statementInfo.payload.winnerPaidSats,
    residualSats: statementInfo.payload.residualSats,
    feeSats: statementInfo.payload.feeSats,
    bridges: bridges.map((b) => ({
      index: b.index,
      name: b.name,
      leftDigest: b.leftDigest,
      rightDigest: b.rightDigest,
      exactMatch: b.exactMatch
    })),
    koalaBearPrime: KOALABEAR_P,
    koalaFold: {
      a: koalaFold.a,
      b: koalaFold.b,
      alpha: koalaFold.alpha,
      y: koalaFold.y,
      q: koalaFold.q
    },
    quorumUnanimous,
    qualificationHonestFalse,
    linkageChecksPassed: linkageCheck.ok ? linkageCheck.checksPassed : bridges.filter((b) => b.exactMatch).length,
    reportVerifiedOk: fullReportCheck.ok,
    dlcOrAdaptorSignaturesUsed: false,
    fullWhirL1ScriptVerified: false,
    productionQualified: false
  };

  return {
    ...claimCore,
    claimDigest: taggedObjectHash(TAG_STATEMENT_BIND, claimCore),
    fullReportCheck
  };
}

function koalaBearFoldEval(aVal, bVal, alphaVal) {
  const aBig = BigInt(aVal);
  const bBig = BigInt(bVal);
  const alphaBig = BigInt(alphaVal);
  if (aBig < 0n || aBig >= KOALABEAR_P_BIG) throw new Error('a out of KoalaBear range');
  if (bBig < 0n || bBig >= KOALABEAR_P_BIG) throw new Error('b out of KoalaBear range');
  if (alphaBig < 0n || alphaBig >= KOALABEAR_P_BIG) throw new Error('alpha out of KoalaBear range');
  const total = aBig + alphaBig * bBig;
  const q = Number(total / KOALABEAR_P_BIG);
  const y = Number(total % KOALABEAR_P_BIG);
  return { a: Number(aBig), b: Number(bBig), alpha: Number(alphaBig), y, q, total: total.toString() };
}

function checkKoalaBearFoldTuple(tuple) {
  const { a: av, b: bv, alpha, y, q } = tuple;
  for (const [k, v] of [['a', av], ['b', bv], ['alpha', alpha], ['y', y], ['q', q]]) {
    if (!Number.isInteger(v) || v < 0 || v >= 0x80000000) {
      return { ok: false, reason: `${k} does not fit 31 unsigned bits` };
    }
  }
  const inRange = av < KOALABEAR_P && bv < KOALABEAR_P && alpha < KOALABEAR_P && y < KOALABEAR_P && q < KOALABEAR_P;
  const lhs = BigInt(av) + BigInt(alpha) * BigInt(bv) + (BigInt(q) << 24n);
  const rhs = (BigInt(q) << 31n) + BigInt(q) + BigInt(y);
  return {
    ok: inRange && lhs === rhs,
    inRange,
    lhs: lhs.toString(),
    rhs: rhs.toString(),
    equationHolds: lhs === rhs
  };
}

function deriveKoalaBearFoldFromSeed(seedBuf, override = null) {
  if (override) {
    const aVal = Number(override.a);
    const bVal = Number(override.b);
    const alphaVal = Number(override.alpha);
    if (override.y !== undefined && override.q !== undefined) {
      return { a: aVal, b: bVal, alpha: alphaVal, y: Number(override.y), q: Number(override.q) };
    }
    return koalaBearFoldEval(aVal, bVal, alphaVal);
  }
  const hA = sha256(Buffer.concat([seedBuf, Buffer.from('A', 'ascii')]));
  const hB = sha256(Buffer.concat([seedBuf, Buffer.from('B', 'ascii')]));
  const hAlpha = sha256(Buffer.concat([seedBuf, Buffer.from('ALPHA', 'ascii')]));
  const aVal = hA.readUInt32LE(0) % KOALABEAR_P;
  const bVal = hB.readUInt32LE(0) % KOALABEAR_P;
  const alphaVal = hAlpha.readUInt32LE(0) % KOALABEAR_P;
  return koalaBearFoldEval(aVal, bVal, alphaVal);
}

/* ============================================================================
 * Circuit A — WHIR V3 Cross-Proof Linkage & Statement-Binding Circuit
 * ========================================================================== */

function addWhirLinkageSubcircuit(builder, options = {}) {
  const bridgeBits = options.bridgeDigestBits ?? DEFAULT_BRIDGE_DIGEST_BITS;
  const bindingBits = options.bindingDigestBits ?? DEFAULT_BINDING_DIGEST_BITS;
  if (!Number.isInteger(bridgeBits) || bridgeBits < 1 || bridgeBits > 64) {
    throw new Error('bridgeDigestBits must be an integer in 1..64');
  }
  if (!Number.isInteger(bindingBits) || bindingBits < 1 || bindingBits > 64) {
    throw new Error('bindingDigestBits must be an integer in 1..64');
  }

  const checkWires = [];
  for (let b = 0; b < WHIR_V3_BRIDGES.length; b++) {
    const tag = String(b).padStart(2, '0');
    const exactWire = builder.input(`whir_b${tag}_exact`);
    checkWires.push(exactWire);
    for (let k = 0; k < bridgeBits; k++) {
      const lhs = builder.input(`whir_b${tag}_lhs_${k}`);
      const rhs = builder.input(`whir_b${tag}_rhs_${k}`);
      checkWires.push(builder.xnor(lhs, rhs));
    }
  }

  // Pinned 6-VK digest equality (claimed vs verifier-expected):
  const vkExact = builder.input('whir_vk_pins_exact');
  checkWires.push(vkExact);
  for (let k = 0; k < bindingBits; k++) {
    const c = builder.input(`whir_vk_claimed_${k}`);
    const e = builder.input(`whir_vk_expected_${k}`);
    checkWires.push(builder.xnor(c, e));
  }

  // Statement + payout digest equality (claimed vs verifier-expected):
  const stmtExact = builder.input('whir_stmt_exact');
  checkWires.push(stmtExact);
  for (let k = 0; k < bindingBits; k++) {
    const c = builder.input(`whir_stmt_claimed_${k}`);
    const e = builder.input(`whir_stmt_expected_${k}`);
    checkWires.push(builder.xnor(c, e));
  }

  // Quorum unanimity & honest non-qualification flags:
  checkWires.push(builder.input('whir_quorum_unanimous'));
  checkWires.push(builder.input('whir_qualification_honest_false'));

  const terminal = builder.reduceTree('and', checkWires, options.terminalLabel || 'whir_linkage_ok');
  return {
    bridgeDigestBits: bridgeBits,
    bindingDigestBits: bindingBits,
    checkedPredicateCount: checkWires.length,
    terminalOutput: terminal
  };
}

function buildWhirLinkageCircuitV3(options = {}) {
  const builder = new BooleanCircuitBuilder('wl');
  const meta = addWhirLinkageSubcircuit(builder, {
    ...options,
    terminalLabel: 'whir_linkage_ok'
  });
  return {
    circuitId: 'utxoref-whir-v3-linkage-v1',
    gates: builder.gates,
    labels: builder.allLabels(),
    primaryInputs: [...builder.primaryInputs].sort(),
    terminalOutput: meta.terminalOutput,
    meta
  };
}

function deriveWhirLinkageExpectedInputs(claimBinding, options = {}) {
  const bridgeBits = options.bridgeDigestBits ?? DEFAULT_BRIDGE_DIGEST_BITS;
  const bindingBits = options.bindingDigestBits ?? DEFAULT_BINDING_DIGEST_BITS;
  const inputs = {};

  for (const b of claimBinding.bridges) {
    const tag = String(b.index).padStart(2, '0');
    inputs[`whir_b${tag}_exact`] = b.exactMatch ? 1 : 0;
    const lBits = hexBitsMsb(b.leftDigest, bridgeBits);
    const rBits = hexBitsMsb(b.rightDigest, bridgeBits);
    for (let k = 0; k < bridgeBits; k++) {
      inputs[`whir_b${tag}_lhs_${k}`] = lBits[k];
      inputs[`whir_b${tag}_rhs_${k}`] = rBits[k];
    }
  }

  inputs.whir_vk_pins_exact = claimBinding.claimedVkSetDigest === claimBinding.expectedVkSetDigest ? 1 : 0;
  const vkC = hexBitsMsb(claimBinding.claimedVkSetDigest, bindingBits);
  const vkE = hexBitsMsb(claimBinding.expectedVkSetDigest, bindingBits);
  for (let k = 0; k < bindingBits; k++) {
    inputs[`whir_vk_claimed_${k}`] = vkC[k];
    inputs[`whir_vk_expected_${k}`] = vkE[k];
  }

  inputs.whir_stmt_exact = claimBinding.claimedStatementDigest === claimBinding.expectedStatementDigest ? 1 : 0;
  const stC = hexBitsMsb(claimBinding.claimedStatementDigest, bindingBits);
  const stE = hexBitsMsb(claimBinding.expectedStatementDigest, bindingBits);
  for (let k = 0; k < bindingBits; k++) {
    inputs[`whir_stmt_claimed_${k}`] = stC[k];
    inputs[`whir_stmt_expected_${k}`] = stE[k];
  }

  inputs.whir_quorum_unanimous = claimBinding.quorumUnanimous ? 1 : 0;
  inputs.whir_qualification_honest_false = claimBinding.qualificationHonestFalse ? 1 : 0;
  return inputs;
}

/* ============================================================================
 * Circuit B — KoalaBear (p = 2^31 - 2^24 + 1 = 2130706433) WHIR Fold Circuit
 * ========================================================================== */

function addKoalaBearFoldSubcircuit(builder, options = {}) {
  const aBits = [];
  const bBits = [];
  const alphaBits = [];
  const yBits = [];
  const qBits = [];
  for (let i = 0; i < KOALABEAR_BITS; i++) {
    aBits.push(builder.input(`kb_a_${i}`));
    bBits.push(builder.input(`kb_b_${i}`));
    alphaBits.push(builder.input(`kb_alpha_${i}`));
    yBits.push(builder.input(`kb_y_${i}`));
    qBits.push(builder.input(`kb_q_${i}`));
  }

  // 1. Canonical range checks in F_p (p = 0x7f000001):
  const aLtP = builder.koalaBearLessThanP(aBits);
  const bLtP = builder.koalaBearLessThanP(bBits);
  const alphaLtP = builder.koalaBearLessThanP(alphaBits);
  const yLtP = builder.koalaBearLessThanP(yBits);
  const qLtP = builder.koalaBearLessThanP(qBits);

  // 2. Exact 63-bit LHS = a + alpha * b + (q << 24):
  const prod = builder.mulUnsigned(alphaBits, bBits); // 62 bits
  const prodPlusA = builder.addFixed(prod, aBits, 63);
  const qShift24 = new Array(24).fill(0).concat(qBits); // 55 bits
  const lhs = builder.addFixed(prodPlusA, qShift24, 63);

  // 3. Exact 63-bit RHS = (q << 31) + q + y:
  const qPlusY = builder.addFixed(qBits, yBits, 32); // 32 bits
  const qShift31 = new Array(31).fill(0).concat(qBits); // 62 bits
  const rhs = builder.addFixed(qShift31, qPlusY, 63);

  // 4. Bitwise 63-bit equality LHS == RHS + canonicality conjunction:
  const checks = [aLtP, bLtP, alphaLtP, yLtP, qLtP];
  for (let i = 0; i < 63; i++) {
    checks.push(builder.xnor(lhs[i], rhs[i]));
  }
  const terminal = builder.reduceTree('and', checks, options.terminalLabel || 'koalabear_fold_ok');
  return {
    prime: KOALABEAR_P,
    fieldBits: KOALABEAR_BITS,
    arithmeticWidthBits: 63,
    checkedPredicateCount: checks.length,
    terminalOutput: terminal
  };
}

function buildKoalaBearFoldCircuit() {
  const builder = new BooleanCircuitBuilder('kb');
  const meta = addKoalaBearFoldSubcircuit(builder, { terminalLabel: 'koalabear_fold_ok' });
  return {
    circuitId: 'utxoref-koalabear-whir-fold-v1',
    gates: builder.gates,
    labels: builder.allLabels(),
    primaryInputs: [...builder.primaryInputs].sort(),
    terminalOutput: meta.terminalOutput,
    meta
  };
}

function deriveKoalaBearFoldExpectedInputs(foldTuple) {
  const inputs = {};
  const sets = [
    ['kb_a', u31ToBitsLsb(foldTuple.a, 'koalaFold.a')],
    ['kb_b', u31ToBitsLsb(foldTuple.b, 'koalaFold.b')],
    ['kb_alpha', u31ToBitsLsb(foldTuple.alpha, 'koalaFold.alpha')],
    ['kb_y', u31ToBitsLsb(foldTuple.y, 'koalaFold.y')],
    ['kb_q', u31ToBitsLsb(foldTuple.q, 'koalaFold.q')]
  ];
  for (const [prefix, bits] of sets) {
    for (let i = 0; i < KOALABEAR_BITS; i++) {
      inputs[`${prefix}_${i}`] = bits[i];
    }
  }
  return inputs;
}

/* ============================================================================
 * Combined Circuit (Circuit A AND Circuit B)
 * ========================================================================== */

function buildCombinedWhirBitvmCircuit(options = {}) {
  const builder = new BooleanCircuitBuilder('wb');
  const linkageStart = builder.gates.length;
  const linkageMeta = addWhirLinkageSubcircuit(builder, {
    ...options,
    terminalLabel: 'whir_linkage_ok'
  });
  const linkageGateCount = builder.gates.length - linkageStart;

  const foldStart = builder.gates.length;
  const foldMeta = addKoalaBearFoldSubcircuit(builder, {
    terminalLabel: 'koalabear_fold_ok'
  });
  const foldGateCount = builder.gates.length - foldStart;

  const terminal = builder.and(
    linkageMeta.terminalOutput,
    foldMeta.terminalOutput,
    'whir_bitvm_claim_valid'
  );

  return {
    circuitId: 'utxoref-whir-v3-koalabear-combined-v1',
    gates: builder.gates,
    labels: builder.allLabels(),
    primaryInputs: [...builder.primaryInputs].sort(),
    terminalOutput: terminal,
    meta: {
      linkage: { ...linkageMeta, gateStart: linkageStart, gateCount: linkageGateCount },
      koalaBearFold: { ...foldMeta, gateStart: foldStart, gateCount: foldGateCount },
      combinerGateIndex: builder.gates.length - 1
    }
  };
}

function deriveCombinedWhirExpectedInputs(claimBinding, options = {}) {
  return {
    ...deriveWhirLinkageExpectedInputs(claimBinding, options),
    ...deriveKoalaBearFoldExpectedInputs(claimBinding.koalaFold)
  };
}

/* ============================================================================
 * Taproot BitVM3 Assertion Template, Fraud Extraction & Transaction Builders
 * ========================================================================== */

function buildEquivocationDisproveLeavesV2(publicWires, challengerXonly) {
  return Object.keys(publicWires).sort().map((label) => {
    const wire = publicWires[label];
    return {
      kind: 'equivocation-disprove-v2',
      label,
      scriptHex: buildEquivocationPunishmentScript({
        hash0: wire.hash0,
        hash1: wire.hash1,
        challengerXonly
      })
    };
  });
}

function buildOutputBindingLeavesV2(terminalOutput, publicWires, challengerXonly) {
  return buildInputBindingLeavesV2({ [terminalOutput]: 1 }, publicWires, challengerXonly)
    .map((leaf) => ({ ...leaf, kind: 'output-binding-disprove-v2' }));
}

function whirLeafId(leaf, index) {
  if (leaf.kind === 'gate-disprove-v2') return `gate:${leaf.gateIndex}:${leaf.row.inputs.join('')}:${leaf.row.output}`;
  if (leaf.kind === 'input-binding-disprove-v2') return `input:${leaf.label}:${leaf.wrongBit}`;
  if (leaf.kind === 'output-binding-disprove-v2') return `output:${leaf.label}:${leaf.wrongBit}`;
  if (leaf.kind === 'equivocation-disprove-v2') return `equivocation:${leaf.label}`;
  if (leaf.kind === 'trace-root-commitment-v2') return 'trace-commitment';
  if (leaf.kind === 'timeout-settlement-csv-v2') return 'timeout-settlement';
  return `leaf:${index}`;
}

function buildWhirBitvmAssertionTemplate(input = {}) {
  const traceCheck = verifyPublicTraceV2(input.publicTrace);
  if (!traceCheck.ok) throw new Error(`invalid public trace: ${traceCheck.reason}`);
  const network = String(input.network || '').toLowerCase();
  if (!network) throw new Error('network is required');
  const operatorXonly = assertXonly(input.operatorXonly, 'operatorXonly');
  const challengerXonly = assertXonly(input.challengerXonly, 'challengerXonly');
  if (operatorXonly === challengerXonly) throw new Error('operator and challenger keys must differ');

  const challengeCsvBlocks = csvSequence(input.challengeCsvBlocks ?? DEFAULT_CHALLENGE_CSV_BLOCKS);
  if (challengeCsvBlocks < MIN_CHALLENGE_CSV_BLOCKS) {
    throw new Error(`challengeCsvBlocks must be at least ${MIN_CHALLENGE_CSV_BLOCKS}`);
  }
  const recoveryCsvBlocks = csvSequence(input.recoveryCsvBlocks ?? DEFAULT_RECOVERY_CSV_BLOCKS);
  if (recoveryCsvBlocks <= challengeCsvBlocks) {
    throw new Error('recoveryCsvBlocks must exceed challengeCsvBlocks');
  }

  const circuit = validateCircuitStructure(input.publicTrace.gates, input.publicTrace.publicWires);
  const expectedInputs = {};
  for (const label of circuit.primaryInputs) {
    if (input.expectedInputs?.[label] !== 0 && input.expectedInputs?.[label] !== 1) {
      throw new Error(`expectedInputs missing verifier-derived bit for ${label}`);
    }
    expectedInputs[label] = input.expectedInputs[label];
  }
  const extraInputKeys = Object.keys(input.expectedInputs || {}).filter((k) => !circuit.primaryInputs.includes(k));
  if (extraInputKeys.length) {
    throw new Error(`expectedInputs contains non-primary wires: ${extraInputKeys.slice(0, 4).join(',')}`);
  }

  const internalXonly = deriveAssertionNumsXonly(network);
  if (input.internalXonly && assertHex(input.internalXonly, 32, 'internalXonly') !== internalXonly) {
    throw new Error('custom internal key is forbidden; deterministic NUMS key required');
  }

  const gateLeaves = buildGateDisproveLeavesV2(input.publicTrace.gates, input.publicTrace.publicWires, challengerXonly);
  const inputLeaves = buildInputBindingLeavesV2(expectedInputs, input.publicTrace.publicWires, challengerXonly);
  const outputLeaves = buildOutputBindingLeavesV2(circuit.terminalOutput, input.publicTrace.publicWires, challengerXonly);
  const equivocationLeaves = buildEquivocationDisproveLeavesV2(input.publicTrace.publicWires, challengerXonly);
  const traceCommitmentScript = buildTraceCommitmentLeafScript(input.publicTrace.traceRoot);
  const timeoutScript = buildTimeoutLeafScript(operatorXonly, challengeCsvBlocks);

  const drafts = [
    ...gateLeaves,
    ...inputLeaves,
    ...outputLeaves,
    ...equivocationLeaves,
    { kind: 'trace-root-commitment-v2', scriptHex: traceCommitmentScript },
    { kind: 'timeout-settlement-csv-v2', scriptHex: timeoutScript }
  ];
  const tree = buildTaprootTree(drafts.map((d, idx) => ({ idx, scriptHex: d.scriptHex })));
  const internalBuf = Buffer.from(internalXonly, 'hex');
  const tweak = ts.taprootTweakWithRoot(internalBuf, tree.root);
  const p2trScriptPubKey = ts.taprootScriptPubKeyWithRoot(internalBuf, tree.root).toString('hex');

  const leaves = tree.leaves.map((node, index) => {
    const meta = drafts[node.idx];
    const entry = {
      id: whirLeafId(meta, index),
      kind: meta.kind,
      scriptHex: node.scriptHex,
      leafVersion: node.leafVersion,
      leafHash: node.leafHash.toString('hex'),
      merkleDepth: node.path.length,
      controlBlock: controlBlockWithPath(internalBuf, tweak.parity, node.leafVersion, node.path).toString('hex')
    };
    if (meta.gateIndex !== undefined) entry.gateIndex = meta.gateIndex;
    if (meta.gate) entry.gate = meta.gate;
    if (meta.row) entry.row = meta.row;
    if (meta.label !== undefined) entry.label = meta.label;
    if (meta.expectedBit !== undefined) entry.expectedBit = meta.expectedBit;
    if (meta.wrongBit !== undefined) entry.wrongBit = meta.wrongBit;
    return entry;
  });

  const maxMerkleDepth = leaves.reduce((m, l) => Math.max(m, l.merkleDepth), 0);
  const minMerkleDepth = leaves.reduce((m, l) => Math.min(m, l.merkleDepth), Infinity);
  const summaryCore = {
    kind: 'utxoref_whir_bitvm_assertion_template_v1',
    version: VERSION,
    network,
    circuitId: input.publicTrace.circuitId,
    predicatePolicy: PREDICATE_POLICY,
    internalKeyPolicy: 'deterministic-nums-no-keypath-v2',
    dlcOrAdaptorSignaturesUsed: false,
    fullWhirL1ScriptVerified: false,
    productionQualified: false,
    traceRoot: input.publicTrace.traceRoot,
    traceBindingHash: input.publicTrace.bindingHash,
    terminalOutput: circuit.terminalOutput,
    operatorXonly,
    challengerXonly,
    challengeCsvBlocks,
    recoveryCsvBlocks,
    internalXonly,
    assertionTreeRoot: tree.root.toString('hex'),
    outputKeyXonly: tweak.xonly.toString('hex'),
    outputParity: tweak.parity,
    p2trScriptPubKey,
    counts: {
      wires: Object.keys(input.publicTrace.publicWires).length,
      primaryInputs: circuit.primaryInputs.length,
      gates: input.publicTrace.gates.length,
      gateDisproveLeaves: gateLeaves.length,
      inputDisproveLeaves: inputLeaves.length,
      outputDisproveLeaves: outputLeaves.length,
      equivocationDisproveLeaves: equivocationLeaves.length,
      totalDisproveLeaves: gateLeaves.length + inputLeaves.length + outputLeaves.length + equivocationLeaves.length,
      traceCommitmentLeaves: 1,
      timeoutSettlementLeaves: 1,
      totalLeaves: leaves.length,
      minMerkleDepth,
      maxMerkleDepth
    }
  };

  return {
    ...summaryCore,
    expectedInputs,
    leaves,
    templateHash: taggedObjectHash(TAG_WHIR_TEMPLATE, summaryCore)
  };
}

/**
 * Find an equivocation fraud witness if a conflicting second reveal `(bit, preimage)`
 * is presented for any wire of `publicTrace`.
 */
function findEquivocationDisproveV2(publicTrace, conflictingReveal, challengerXonly) {
  const traceCheck = verifyPublicTraceV2(publicTrace);
  if (!traceCheck.ok) throw new Error(`invalid public trace: ${traceCheck.reason}`);
  if (!conflictingReveal || typeof conflictingReveal !== 'object') return null;
  const label = String(conflictingReveal.label || '');
  const wire = publicTrace.publicWires[label];
  const existing = publicTrace.reveals[label];
  if (!wire || !existing) throw new Error(`equivocation references unknown wire ${label}`);
  const altBit = Number(conflictingReveal.bit);
  if (altBit !== 0 && altBit !== 1) throw new Error('conflictingReveal.bit must be 0 or 1');
  if (altBit === existing.bit) return null;
  const altPre = assertHex(conflictingReveal.preimage, 32, 'conflictingReveal.preimage');
  const expectedHash = altBit === 1 ? wire.hash1 : wire.hash0;
  if (sha256Hex(Buffer.from(altPre, 'hex')) !== expectedHash) {
    throw new Error(`conflicting preimage does not match wire ${label} hash${altBit}`);
  }
  const preimage0 = existing.bit === 0 ? existing.preimage : altPre;
  const preimage1 = existing.bit === 1 ? existing.preimage : altPre;
  return {
    kind: 'utxoref_bitvm_equivocation_disprove_v2',
    traceRoot: publicTrace.traceRoot,
    label,
    committedBit: existing.bit,
    conflictingBit: altBit,
    scriptHex: buildEquivocationPunishmentScript({
      hash0: wire.hash0,
      hash1: wire.hash1,
      challengerXonly
    }),
    revealPreimages: [preimage0, preimage1]
  };
}

function selectWhirFraudEvidence(template, publicTrace, options = {}) {
  const gate = findGateDisproveV2(publicTrace, template.challengerXonly);
  const input = findInputBindingDisproveV2(publicTrace, template.expectedInputs, template.challengerXonly);
  const rawOut = findInputBindingDisproveV2(publicTrace, { [template.terminalOutput]: 1 }, template.challengerXonly);
  const output = rawOut ? { ...rawOut, kind: 'utxoref_bitvm_output_disprove_v2' } : null;
  const equivocation = options.conflictingReveal
    ? findEquivocationDisproveV2(publicTrace, options.conflictingReveal, template.challengerXonly)
    : null;

  if (options.fraudType === 'gate') return gate;
  if (options.fraudType === 'input') return input;
  if (options.fraudType === 'output') return output;
  if (options.fraudType === 'equivocation') return equivocation;
  return equivocation || gate || input || output;
}

/**
 * Audit every disprove leaf in `template` against the set of published preimages
 * (returns count of spendable disprove leaves; strictly 0 for an honest trace).
 */
function countSpendableDisproveLeaves(template, publicTrace, extraPreimages = []) {
  const knownByHash = new Map();
  for (const label of Object.keys(publicTrace.reveals)) {
    const pre = publicTrace.reveals[label].preimage;
    knownByHash.set(sha256Hex(Buffer.from(pre, 'hex')), pre);
  }
  for (const pre of extraPreimages) {
    const h = sha256Hex(Buffer.from(assertHex(pre, 32, 'extraPreimage'), 'hex'));
    knownByHash.set(h, pre.toLowerCase());
  }

  let spendable = 0;
  const spendableLeafIds = [];
  for (const leaf of template.leaves) {
    if (!leaf.kind.includes('disprove')) continue;
    let requiredHashes;
    if (leaf.kind === 'gate-disprove-v2') {
      requiredHashes = leaf.row.inputs.map((bit, i) => {
        const w = publicTrace.publicWires[leaf.gate.inputs[i]];
        return bit ? w.hash1 : w.hash0;
      });
      const wo = publicTrace.publicWires[leaf.gate.output];
      requiredHashes.push(leaf.row.output ? wo.hash1 : wo.hash0);
    } else if (leaf.kind === 'input-binding-disprove-v2' || leaf.kind === 'output-binding-disprove-v2') {
      const w = publicTrace.publicWires[leaf.label];
      requiredHashes = [leaf.wrongBit ? w.hash1 : w.hash0];
    } else if (leaf.kind === 'equivocation-disprove-v2') {
      const w = publicTrace.publicWires[leaf.label];
      requiredHashes = [w.hash0, w.hash1];
    } else {
      continue;
    }
    if (requiredHashes.every((h) => knownByHash.has(h))) {
      spendable++;
      if (spendableLeafIds.length < 16) spendableLeafIds.push(leaf.id);
    }
  }
  return { spendableCount: spendable, spendableLeafIds };
}

function witnessTxFromUnsigned(unsignedTxHex, witnessItems) {
  const parsed = strictUnsignedTx(unsignedTxHex);
  return tr.serializeWitnessTx(
    parsed.version,
    parsed.vin.map((vin, idx) => ({
      outpoint: vin.outpoint.toString('hex'),
      sequence: vin.sequence,
      witness: idx === 0 ? witnessItems : []
    })),
    parsed.vout.map((o) => ({ valueSats: o.value, script: o.script.toString('hex') })),
    parsed.locktime
  );
}

/**
 * Build a real Bitcoin Taproot script-path disprove transaction spending the
 * BitVM3 assertion bond via the matched disprove leaf (`gate`, `input`, `output`,
 * or `equivocation`).
 */
function buildWhirBitvmDisproveTx(template, publicTrace, input = {}) {
  const evidence = selectWhirFraudEvidence(template, publicTrace, {
    fraudType: input.fraudType,
    conflictingReveal: input.conflictingReveal
  });
  if (!evidence) throw new Error('no constructible fraud proof found for this WHIR BitVM3 trace');

  const leaf = template.leaves.find((l) => l.scriptHex === evidence.scriptHex);
  if (!leaf || !leaf.kind.includes('disprove')) {
    throw new Error('matched disprove leaf is not committed in the assertion Taproot tree');
  }

  const outpoint = input.assertionOutpoint;
  const txid = assertHex(outpoint?.txid, 32, 'assertionOutpoint.txid');
  const vout = Number(outpoint?.vout);
  if (!Number.isSafeInteger(vout) || vout < 0) throw new Error('assertionOutpoint.vout must be non-negative integer');
  const amountSats = toU64(outpoint?.amountSats, 'assertionOutpoint.amountSats');
  const feeSats = toU64(input.feeSats ?? 1000, 'feeSats');
  const payoutSats = amountSats - feeSats;
  if (payoutSats < MIN_PAYOUT_SATS) throw new Error('disprove output below dust floor');
  const challengerDestSpk = assertHexAny(input.challengerScriptPubKeyHex, 'challengerScriptPubKeyHex');

  const unsignedTxHex = tr.serializeUnsignedTx(2, [{
    outpoint: tr.outpoint(txid, vout),
    sequence: 0xfffffffd
  }], [{ valueSats: payoutSats, script: challengerDestSpk }], 0);

  const parsed = strictUnsignedTx(unsignedTxHex);
  const sighash = ts.scriptPathSighash(
    parsed,
    [{ amountSats: amountSats.toString(), scriptPubKey: template.p2trScriptPubKey }],
    0,
    Buffer.from(leaf.leafHash, 'hex')
  );
  const challengerSignature = signForXonly(
    input.challengerSecret,
    template.challengerXonly,
    'challengerSecret',
    sighash,
    input.challengerAux
  );
  if (!a.schnorrVerify(
    Buffer.from(template.challengerXonly, 'hex'),
    sighash,
    Buffer.from(challengerSignature, 'hex')
  )) {
    throw new Error('internal challenger signature verification failed');
  }

  const witness = [challengerSignature, ...evidence.revealPreimages, leaf.scriptHex, leaf.controlBlock];
  const witnessTxHex = witnessTxFromUnsigned(unsignedTxHex, witness);
  const witnessBytes = witness.reduce((sum, hex) => sum + hex.length / 2, 0);

  return {
    kind: 'utxoref_whir_bitvm_disprove_tx_v1',
    version: VERSION,
    templateHash: template.templateHash,
    fraudKind: evidence.kind,
    leafId: leaf.id,
    leafKind: leaf.kind,
    leafHash: leaf.leafHash,
    merkleDepth: leaf.merkleDepth,
    scriptBytes: leaf.scriptHex.length / 2,
    controlBlockBytes: leaf.controlBlock.length / 2,
    witnessItemCount: witness.length,
    witnessBytes,
    feeSats: feeSats.toString(),
    payoutSats: payoutSats.toString(),
    sighash: sighash.toString('hex'),
    challengerSignature,
    evidence,
    witness,
    unsignedTxHex,
    witnessTxHex
  };
}

/**
 * Build a real Bitcoin Taproot CSV timeout-settlement transaction spending the
 * honest BitVM3 assertion bond after `challengeCsvBlocks` confirmations.
 */
function buildWhirBitvmTimeoutSettlementTx(template, input = {}) {
  const leaf = template.leaves.find((l) => l.id === 'timeout-settlement');
  if (!leaf) throw new Error('timeout-settlement leaf missing from template');

  const outpoint = input.assertionOutpoint;
  const txid = assertHex(outpoint?.txid, 32, 'assertionOutpoint.txid');
  const vout = Number(outpoint?.vout);
  if (!Number.isSafeInteger(vout) || vout < 0) throw new Error('assertionOutpoint.vout must be non-negative integer');
  const amountSats = toU64(outpoint?.amountSats, 'assertionOutpoint.amountSats');
  const feeSats = toU64(input.feeSats ?? 1000, 'feeSats');
  const payoutSats = amountSats - feeSats;
  if (payoutSats < MIN_PAYOUT_SATS) throw new Error('timeout settlement output below dust floor');
  const operatorDestSpk = assertHexAny(input.operatorScriptPubKeyHex, 'operatorScriptPubKeyHex');
  const seq = csvSequence(template.challengeCsvBlocks);

  const unsignedTxHex = tr.serializeUnsignedTx(2, [{
    outpoint: tr.outpoint(txid, vout),
    sequence: seq
  }], [{ valueSats: payoutSats, script: operatorDestSpk }], 0);

  const parsed = strictUnsignedTx(unsignedTxHex);
  const sighash = ts.scriptPathSighash(
    parsed,
    [{ amountSats: amountSats.toString(), scriptPubKey: template.p2trScriptPubKey }],
    0,
    Buffer.from(leaf.leafHash, 'hex')
  );
  const operatorSignature = signForXonly(
    input.operatorSecret,
    template.operatorXonly,
    'operatorSecret',
    sighash,
    input.operatorAux
  );
  if (!a.schnorrVerify(
    Buffer.from(template.operatorXonly, 'hex'),
    sighash,
    Buffer.from(operatorSignature, 'hex')
  )) {
    throw new Error('internal operator signature verification failed');
  }

  const witness = [operatorSignature, leaf.scriptHex, leaf.controlBlock];
  const witnessTxHex = witnessTxFromUnsigned(unsignedTxHex, witness);
  const witnessBytes = witness.reduce((sum, hex) => sum + hex.length / 2, 0);

  return {
    kind: 'utxoref_whir_bitvm_timeout_settlement_tx_v1',
    version: VERSION,
    templateHash: template.templateHash,
    leafId: leaf.id,
    leafKind: leaf.kind,
    leafHash: leaf.leafHash,
    merkleDepth: leaf.merkleDepth,
    csvBlocks: template.challengeCsvBlocks,
    nSequence: seq,
    scriptBytes: leaf.scriptHex.length / 2,
    controlBlockBytes: leaf.controlBlock.length / 2,
    witnessItemCount: witness.length,
    witnessBytes,
    feeSats: feeSats.toString(),
    payoutSats: payoutSats.toString(),
    sighash: sighash.toString('hex'),
    operatorSignature,
    witness,
    unsignedTxHex,
    witnessTxHex
  };
}

/**
 * Verify a disprove transaction's Taproot leaf membership, preimage-to-hash
 * opening, BIP341 script-path sighash, and BIP340 challenger Schnorr signature.
 */
function verifyWhirBitvmDisproveTx(template, publicTrace, disproveTx, assertionOutpoint) {
  try {
    if (!disproveTx || disproveTx.kind !== 'utxoref_whir_bitvm_disprove_tx_v1') {
      return { ok: false, reason: 'wrong disprove tx kind' };
    }
    if (disproveTx.templateHash !== template.templateHash) {
      return { ok: false, reason: 'templateHash mismatch' };
    }
    const leaf = template.leaves.find((l) => l.id === disproveTx.leafId);
    if (!leaf || !leaf.kind.includes('disprove')) {
      return { ok: false, reason: 'disprove leaf not found in template' };
    }
    if (leaf.scriptHex !== disproveTx.evidence.scriptHex) {
      return { ok: false, reason: 'disprove script mismatch' };
    }
    const parsed = strictUnsignedTx(disproveTx.unsignedTxHex);
    const sighash = ts.scriptPathSighash(
      parsed,
      [{ amountSats: String(assertionOutpoint.amountSats), scriptPubKey: template.p2trScriptPubKey }],
      0,
      Buffer.from(leaf.leafHash, 'hex')
    );
    if (sighash.toString('hex') !== disproveTx.sighash) {
      return { ok: false, reason: 'sighash mismatch' };
    }
    if (!a.schnorrVerify(
      Buffer.from(template.challengerXonly, 'hex'),
      sighash,
      Buffer.from(assertHex(disproveTx.challengerSignature, 64, 'challengerSignature'), 'hex')
    )) {
      return { ok: false, reason: 'invalid challenger BIP340 signature' };
    }
    // Re-check every revealed preimage opens its committed hash in the Tapscript:
    const expectedScript = disproveTx.leafKind === 'equivocation-disprove-v2'
      ? buildEquivocationPunishmentScript({
          hash0: sha256Hex(Buffer.from(disproveTx.evidence.revealPreimages[0], 'hex')),
          hash1: sha256Hex(Buffer.from(disproveTx.evidence.revealPreimages[1], 'hex')),
          challengerXonly: template.challengerXonly
        })
      : buildRevealScript(
          disproveTx.evidence.revealPreimages.map((p) => sha256Hex(Buffer.from(p, 'hex'))),
          template.challengerXonly
        );
    if (expectedScript !== leaf.scriptHex) {
      return { ok: false, reason: 'revealed preimages do not satisfy committed Tapscript hashlocks' };
    }
    return { ok: true, leafId: leaf.id, leafKind: leaf.kind, fraudKind: disproveTx.fraudKind };
  } catch (err) {
    return { ok: false, reason: err.message };
  }
}

/**
 * Verify a timeout-settlement transaction's CSV sequence, BIP341 sighash,
 * and BIP340 operator Schnorr signature against the committed timeout leaf.
 */
function verifyWhirBitvmTimeoutSettlementTx(template, timeoutTx, assertionOutpoint) {
  try {
    if (!timeoutTx || timeoutTx.kind !== 'utxoref_whir_bitvm_timeout_settlement_tx_v1') {
      return { ok: false, reason: 'wrong timeout settlement tx kind' };
    }
    if (timeoutTx.templateHash !== template.templateHash) {
      return { ok: false, reason: 'templateHash mismatch' };
    }
    const leaf = template.leaves.find((l) => l.id === 'timeout-settlement');
    if (!leaf) return { ok: false, reason: 'timeout-settlement leaf missing' };
    const parsed = strictUnsignedTx(timeoutTx.unsignedTxHex);
    if (parsed.vin.length !== 1 || parsed.vin[0].sequence !== template.challengeCsvBlocks) {
      return { ok: false, reason: 'CSV sequence mismatch' };
    }
    const sighash = ts.scriptPathSighash(
      parsed,
      [{ amountSats: String(assertionOutpoint.amountSats), scriptPubKey: template.p2trScriptPubKey }],
      0,
      Buffer.from(leaf.leafHash, 'hex')
    );
    if (sighash.toString('hex') !== timeoutTx.sighash) {
      return { ok: false, reason: 'sighash mismatch' };
    }
    if (!a.schnorrVerify(
      Buffer.from(template.operatorXonly, 'hex'),
      sighash,
      Buffer.from(assertHex(timeoutTx.operatorSignature, 64, 'operatorSignature'), 'hex')
    )) {
      return { ok: false, reason: 'invalid operator BIP340 signature' };
    }
    return { ok: true, leafId: leaf.id, csvBlocks: template.challengeCsvBlocks };
  } catch (err) {
    return { ok: false, reason: err.message };
  }
}

/**
 * Convenience builder: compiles the selected circuit ('linkage' | 'koalabear' | 'combined'),
 * creates wire commitments, builds the public trace (with optional operator tampering),
 * and commits the Taproot assertion template.
 */
function buildWhirBitvmClaimSession(input = {}) {
  const mode = input.mode || 'combined';
  let circuit;
  let expectedInputs;
  if (mode === 'linkage') {
    circuit = buildWhirLinkageCircuitV3(input.circuitOptions || {});
    expectedInputs = deriveWhirLinkageExpectedInputs(input.claimBinding, input.circuitOptions || {});
  } else if (mode === 'koalabear') {
    circuit = buildKoalaBearFoldCircuit();
    expectedInputs = deriveKoalaBearFoldExpectedInputs(input.koalaFold || input.claimBinding.koalaFold);
  } else if (mode === 'combined') {
    circuit = buildCombinedWhirBitvmCircuit(input.circuitOptions || {});
    expectedInputs = deriveCombinedWhirExpectedInputs(input.claimBinding, input.circuitOptions || {});
  } else {
    throw new Error(`unsupported circuit mode: ${mode}`);
  }

  // Operator-claimed primary inputs (equal to verifier-derived inputs unless operator cheats):
  const claimedInputs = { ...expectedInputs, ...(input.operatorInputOverrides || {}) };
  const values = evaluateGates(circuit.gates, claimedInputs);

  // Optional gate output tamper (simulates operator cheating on a Boolean gate):
  if (input.tamperGateIndex !== undefined && input.tamperGateIndex !== null) {
    const idx = Number(input.tamperGateIndex);
    const gate = circuit.gates[idx];
    if (!gate) throw new Error(`tamperGateIndex ${idx} out of range`);
    values[gate.output] = 1 - values[gate.output];
  }
  if (input.operatorWireOverrides) {
    Object.assign(values, input.operatorWireOverrides);
  }

  const wireOptions = input.wireSeedHex
    ? { randomBytes: deterministicRandomBytesFactory(input.wireSeedHex) }
    : {};
  const wireBundle = buildWireSecretSetV2(circuit.labels, wireOptions);
  const publicTrace = buildPublicTraceV2({
    circuitId: circuit.circuitId,
    binding: input.traceBinding || {
      claimDigest: input.claimBinding?.claimDigest || null,
      koalaBearPrime: KOALABEAR_P,
      mode
    },
    gates: circuit.gates,
    wireBundle,
    values
  });

  const template = buildWhirBitvmAssertionTemplate({
    network: input.network || 'bitcoin-regtest',
    publicTrace,
    expectedInputs,
    operatorXonly: input.operatorXonly,
    challengerXonly: input.challengerXonly,
    challengeCsvBlocks: input.challengeCsvBlocks ?? DEFAULT_CHALLENGE_CSV_BLOCKS,
    recoveryCsvBlocks: input.recoveryCsvBlocks ?? DEFAULT_RECOVERY_CSV_BLOCKS
  });

  return {
    mode,
    circuit,
    expectedInputs,
    claimedInputs,
    wireBundle,
    publicTrace,
    template
  };
}

/* ============================================================================
 * Full WHIR L1 Script Engineering Budget Calculator
 * ========================================================================== */

function computeFullWhirL1EngineeringBudget(measured = {}, report = null) {
  // Measure actual repo circuits for grounded baseline numbers:
  const linkageCircuit = measured.linkageCircuit || buildWhirLinkageCircuitV3();
  const koalaCircuit = measured.koalaCircuit || buildKoalaBearFoldCircuit();
  const combinedCircuit = measured.combinedCircuit || buildCombinedWhirBitvmCircuit();
  const sha256SingleBlockGates = measured.sha256SingleBlockGates ?? buildSha256Circuit(32).gates.length;

  const kbMulAddGates = koalaCircuit.gates.length;
  // Quartic extension F_{p^4} multiplication over KoalaBear (Karatsuba: 9 F_p muls + ~20 adds,
  // conservative schoolbook upper bound: 16 F_p muls):
  const fp4MulGatesKaratsuba = 9 * kbMulAddGates;
  const fp4MulGatesSchoolbook = 16 * kbMulAddGates;

  // Real 6-proof WHIR V3 inventory from TradeLayer-Rust PR #164 (`a67ffa7f`):
  const v3Specs = WHIR_V3_PROOF_ORDER.map((k) => {
    const spec = WHIR_V3_PROOF_SPECS[k];
    const meta = report?.v3_proofs?.[k];
    return {
      name: k,
      relationId: spec.relationId,
      constraints: meta?.constraints ?? spec.constraints,
      envelopeBytes: meta?.envelope_bytes ?? 1415000,
      vkBytes: meta?.vk_bytes ?? 217000000,
      valueDomainSize: meta?.value_domain_size ?? 4194304
    };
  });
  const espressoEnvelopeBytes = report?.signers?.pqsb?.receipt?.envelope_bytes ?? 1025610;
  const totalV3Constraints = v3Specs.reduce((s, p) => s + p.constraints, 0);
  const totalEnvelopeBytes6Proofs = v3Specs.reduce((s, p) => s + p.envelopeBytes, 0) + espressoEnvelopeBytes;
  const totalVkBytes5V3 = v3Specs.reduce((s, p) => s + p.vkBytes, 0);

  // Per-proof `shz-whir-verifier` (`r1_f6_4_p16`, JohnsonBound, domain 2^22, ~100-120-bit security):
  //   1. Merkle authentication + Fiat-Shamir transcript hashing:
  //      ~250 queries x ~20 Merkle levels ~= 5,000 2-to-1 hash compressions per proof.
  const merkleCompressionsPerProof = 5000;
  const sha256MerkleGatesPerProof = merkleCompressionsPerProof * sha256SingleBlockGates;
  //      Poseidon2 over KoalaBear width-16 (8 full rounds x 16 + 20 partial rounds = 148 x^3 S-boxes
  //      = 296 F_p multiplications per permutation x 2,500 permutations). Notice Poseidon2 is cheap in
  //      algebraic R1CS/AIR provers but ~8.4x more expensive than Boolean-native SHA-256 inside BitVM!
  const poseidon2SboxesPerPerm = 8 * 16 + 20;
  const poseidon2FpMulsPerPerm = 2 * poseidon2SboxesPerPerm;
  const poseidon2PermGates = poseidon2FpMulsPerPerm * kbMulAddGates;
  const poseidon2MerkleGatesPerProof = 2500 * poseidon2PermGates;
  //   2. Spartan R1CS sumcheck (log2(2^22) = 22 rounds x ~16 F_{p^4} muls per round):
  const sumcheckFp4OpsPerProof = 22 * 16;
  const sumcheckGatesPerProof = sumcheckFp4OpsPerProof * fp4MulGatesKaratsuba;
  //   3. WHIR folding & STIR/FRI query consistency (~150 queries x 4 rounds x 16-way fold = ~9,600 F_{p^4} muls):
  const whirQueryFp4OpsPerProof = 150 * 4 * 16;
  const whirQueryGatesPerProof = whirQueryFp4OpsPerProof * fp4MulGatesKaratsuba;

  const fullSingleProofGatesSha256 = sha256MerkleGatesPerProof + sumcheckGatesPerProof + whirQueryGatesPerProof;
  const fullSingleProofGatesPoseidon2 = poseidon2MerkleGatesPerProof + sumcheckGatesPerProof + whirQueryGatesPerProof;
  const fullSixProofGatesSha256 = 6 * fullSingleProofGatesSha256;
  const fullSixProofGatesPoseidon2 = 6 * fullSingleProofGatesPoseidon2;

  return {
    schema: 'utxoref-whir-bitvm3-l1-engineering-budget/v1',
    qualification: {
      fullWhirL1ScriptVerified: false,
      productionQualified: false,
      dlcOrAdaptorSignaturesUsed: false
    },
    l1EnforcedToday: {
      description: 'Live Bitcoin Core 31.1 Taproot assertion/disprove bridge (NUMS internal key, no key-path, no DLC adaptor signatures)',
      enforcedProperties: [
        'Bond custody locked in deterministic NUMS Taproot script tree (zero key-path, zero DLC adaptor signatures)',
        'BIP68 CSV challenge window (>= 6 blocks) enforced in Bitcoin consensus prior to operator timeout settlement',
        'Circuit A: 12 WHIR V3 cross-proof bridges + pinned 6-VK digest + statement/payout digest binding slashable on L1',
        'Circuit B: Exact 31-bit KoalaBear (p = 2^31 - 2^24 + 1 = 2130706433) WHIR fold step y === a + alpha*b (mod p) slashable on L1',
        'Wire equivocation (dual preimage disclosure) directly slashable on L1 via OP_SHA256 hashlock Tapscript'
      ],
      offchainQuorumGatedRemaining: [
        'Full 6-proof Spartan-WHIR verification (~8.95M V3 R1CS constraints + Espresso release proof; ~8.1 MB total proof envelopes)',
        'Pure-CPU shz-whir-verifier execution by guardian0, guardian1, and pqsb signers',
        '1-of-N honest challenger liveness and fee-market inclusion during the 6-block challenge window'
      ],
      measuredCircuits: {
        circuitA_whirLinkage: {
          gates: linkageCircuit.gates.length,
          wires: linkageCircuit.labels.length,
          primaryInputs: linkageCircuit.primaryInputs.length,
          approxDisproveLeaves: linkageCircuit.gates.reduce((s, g) => s + (g.type === 'not' ? 2 : 4), 0)
            + linkageCircuit.primaryInputs.length + 1 + linkageCircuit.labels.length
        },
        circuitB_koalaBearFold: {
          prime: KOALABEAR_P,
          gates: koalaCircuit.gates.length,
          wires: koalaCircuit.labels.length,
          primaryInputs: koalaCircuit.primaryInputs.length,
          approxDisproveLeaves: koalaCircuit.gates.reduce((s, g) => s + (g.type === 'not' ? 2 : 4), 0)
            + koalaCircuit.primaryInputs.length + 1 + koalaCircuit.labels.length
        },
        combinedUnifiedBond: {
          gates: combinedCircuit.gates.length,
          wires: combinedCircuit.labels.length,
          primaryInputs: combinedCircuit.primaryInputs.length,
          totalTaprootLeaves: measured.combinedTotalLeaves ?? null,
          merkleDepth: measured.combinedMerkleDepth ?? null,
          fundingTxVbytes: measured.fundingTxVbytes ?? null,
          timeoutSettlementTxVbytes: measured.timeoutSettlementTxVbytes ?? null,
          inputDisproveTxVbytes: measured.inputDisproveTxVbytes ?? null,
          gateDisproveTxVbytes: measured.gateDisproveTxVbytes ?? null,
          equivocationDisproveTxVbytes: measured.equivocationDisproveTxVbytes ?? null
        }
      },
      repoMeasuredPrimitives: {
        koalaBearFpMulAddGates: kbMulAddGates,
        sha256Single32ByteBlockGates: sha256SingleBlockGates
      }
    },
    fullWhirL1VerifierBudget: {
      sixProofInventory: {
        v3Circuits: v3Specs,
        totalV3R1csConstraints: totalV3Constraints,
        espressoProofEnvelopeBytes: espressoEnvelopeBytes,
        totalSixProofEnvelopeBytes: totalEnvelopeBytes6Proofs,
        totalFiveV3VkBytes: totalVkBytes5V3,
        exceedsSingleBitcoinBlockWeight: totalEnvelopeBytes6Proofs > 4000000
      },
      fieldArithmeticScale: {
        koalaBearPrime: KOALABEAR_P,
        fpMulAddBooleanGatesMeasured: kbMulAddGates,
        fp4MulBooleanGatesKaratsubaEst: fp4MulGatesKaratsuba,
        fp4MulBooleanGatesSchoolbookEst: fp4MulGatesSchoolbook
      },
      perWhirProofBooleanGatesEst: {
        merkleCompressionsPerProof,
        sha256MerkleGates: sha256MerkleGatesPerProof,
        poseidon2MerkleGates: poseidon2MerkleGatesPerProof,
        sumcheckFp4Ops: sumcheckFp4OpsPerProof,
        sumcheckGates: sumcheckGatesPerProof,
        whirQueryFp4Ops: whirQueryFp4OpsPerProof,
        whirQueryGates: whirQueryGatesPerProof,
        totalPerProofSha256Gates: fullSingleProofGatesSha256,
        totalPerProofPoseidon2Gates: fullSingleProofGatesPoseidon2
      },
      sixProofTotalBooleanGatesEst: {
        sha256TranscriptTotalGates: fullSixProofGatesSha256,
        poseidon2TranscriptTotalGates: fullSixProofGatesPoseidon2,
        scaleFactorVsCurrentCombinedBridge: Number((fullSixProofGatesSha256 / combinedCircuit.gates.length).toFixed(1))
      },
      architectureTradeoffs: {
        flatGateDisproveTree: {
          feasible: false,
          reason: `~${(fullSixProofGatesSha256 / 1e9).toFixed(2)}B Boolean gates (~${(4 * fullSixProofGatesSha256 / 1e9).toFixed(1)}B Taproot leaves) exceeds practical tree construction and pre-signing limits by ~5 orders of magnitude.`
        },
        bitvm2TapscriptChunking: {
          feasibleWithHeavyEngineering: true,
          estimatedScriptChunksPerProof: '1,000 - 4,000 Tapscript chunks (each <= 4 MB / <= 1,000 stack items, intermediate state linked via Winternitz/BLAKE3 commitments)',
          challenge: 'Raw 6-proof WHIR envelopes total ~8.1 MB (> 1 full Bitcoin 4 MWU block), requiring multi-tx assertion publication or recursive aggregation before L1 submission.'
        },
        groth16WrapperBitvm3: {
          feasibleTodayInResearch: true,
          proofBytesOnL1: '192 - 256 bytes (single BN254 Groth16 proof wrapping all 6 WHIR proofs + 12 cross-proof bridges)',
          bitvm3GarbledCircuitScale: '~50 - 150 MB off-chain garbled circuit; < 1 KB on-chain disprove witness',
          postQuantumTradeoff: 'CRITICAL: Wrapping post-quantum WHIR inside classical BN254 Groth16 forfeits post-quantum soundness at the L1 bridge layer. Preserving end-to-end PQ L1 enforcement requires either PQ chunked BitVM2/BitVM3 over hash-based recursion or future Bitcoin Script upgrades (OP_CAT + 64-bit arithmetic).'
        }
      }
    }
  };
}

module.exports = {
  VERSION,
  KOALABEAR_P,
  KOALABEAR_P_BIG,
  KOALABEAR_BITS,
  DEFAULT_BRIDGE_DIGEST_BITS,
  DEFAULT_BINDING_DIGEST_BITS,
  DEFAULT_CHALLENGE_CSV_BLOCKS,
  DEFAULT_RECOVERY_CSV_BLOCKS,
  WHIR_V3_BRIDGES,
  BooleanCircuitBuilder,
  evaluateGates,
  koalaBearFoldEval,
  checkKoalaBearFoldTuple,
  computeExpectedPinnedVkSetDigest,
  computeClaimedVkSetDigest,
  computeStatementBindingDigest,
  extractWhirV3ClaimBinding,
  buildWhirLinkageCircuitV3,
  deriveWhirLinkageExpectedInputs,
  buildKoalaBearFoldCircuit,
  deriveKoalaBearFoldExpectedInputs,
  buildCombinedWhirBitvmCircuit,
  deriveCombinedWhirExpectedInputs,
  buildEquivocationDisproveLeavesV2,
  buildWhirBitvmAssertionTemplate,
  findEquivocationDisproveV2,
  selectWhirFraudEvidence,
  countSpendableDisproveLeaves,
  buildWhirBitvmDisproveTx,
  verifyWhirBitvmDisproveTx,
  buildWhirBitvmTimeoutSettlementTx,
  verifyWhirBitvmTimeoutSettlementTx,
  buildWhirBitvmClaimSession,
  computeFullWhirL1EngineeringBudget
};
