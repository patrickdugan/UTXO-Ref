# PQ-WITNESS-01: signature cost envelope for BitVM / UTXO-Ref

Run `node research/pq_witness_cost.mjs 2`; test with
`node --test research/pq_witness_cost.test.mjs`.

This **read-only arithmetic model** computes CompactSize-framed witness stack
bytes for a declared count of signature-bearing inputs. Reference sizes are
illustrative: 64-byte BIP340, 73-byte DER ECDSA, 3309-byte ML-DSA-65,
7856-byte SLH-DSA-SHA2-128s, and an illustrative 666-byte Falcon-512
signature. It omits transaction base bytes, scripts, control blocks,
annexes, proof transcript publication and onchain activation. Actual Falcon
signature encoding can vary; experimental comparison requires the precise
scheme, parameter set and standardized encoding.

No new PQ signature scheme is executable on Bitcoin consensus today.
A SHA-2-based stateless hash signature avoids the lattice assumption family
but carries a large witness cost. Host, verifier and signer timing must be
measured on the same CPU. For BitVM/UTXO-Ref preserve original presigned
refund, dispute and timeout ownership rules in any future migration.

Required proof categories: exposed Taproot key path; script-revealed keys;
legacy hash-locked public keys in mempool; reused public keys; multi-party
escrow signature thresholds; recovery rights after funds change owners.

Bitcoin, Litecoin and Dogecoin need separate consensus migrations and
wallet capability negotiation. This utility is a byte estimator, not a
claim of post-quantum protection.
