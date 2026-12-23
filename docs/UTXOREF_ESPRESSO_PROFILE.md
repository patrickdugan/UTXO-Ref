# UTXORef V2 Espresso Authorization Profile (`utxoref-espresso-pqsb-v1`)

**Status: research-only, UNVERIFIED, not production-qualified (`productionQualified: false`, `postQuantumCertified: false`, `publicSignetBroadcastApproved: false`).**

## 1. Custody Decision & Profile Coexistence

Based on the live Bitcoin Core v31.1.0 (`-acceptnonstdtxn=0`) multisignature compatibility study (`EspressoVM/receipts/tl_espresso_multisig_study.json`):

- **Existing UTXORef V2 Taproot custody (`utxoref-taproot-v2`) is retained unchanged as the default baseline.**
  - Adding even 1 guardian `OP_CHECKSIG` inline to published PQSB L64 (`2,686 B`, `201 ops`) reaches `202 ops` and is rejected on both mempool and block consensus (`Operation limit exceeded`).
  - Combining the reduced dual-pool EspressoVM reserve wrapper (`3,573 B`, `195 ops`) with an inline `2-of-3` guardian check reaches `3,679 B > 3,600 B` and is rejected as `bad-witness-nonstandard`.
  - Inline reduced `n=74` + `2-of-3` (`1,946 B`, `187 ops`) fits 2-of-3 classical guardians only by discarding PQ recovery and incurring a ~68.2x signing-work penalty at L80, and still cannot fit a 15-guardian quorum (`206 > 201 ops`).
- **Opt-in Bitcoin-only separated-domain profile (`utxoref-espresso-pqsb-v1`)** for default public relay (`<= 3,600 B`, `<= 201 ops`, `<= 100` items):
  - Custody domain: unmodified published PQSB L64 P2WSH (`2,686 B`, `201 ops`, `44` witness stack items).
  - Separated guardian / intake domain: independent P2WSH `2-of-3` input(s) (`105 B`, `4 ops`) combined atomically inside the same standard Bitcoin transaction (`1,316 vB` for 2-in/2-out; `1,462 vB` for 3-in/3-out Epoch 1 consolidation).
  - **Explicit security boundary**: Stock Bitcoin does NOT enforce cross-input covenants (`regtest_covenant_gap_unilateral_pqsb_spend_without_guardian_input` empirically confirmed a unilateral 1-input PQSB spend mines without the guardian input). Cross-input co-authorization depends on the external Espresso authorization provider.
- **Opt-in Miner-Direct Inline Custody Profile (`utxoref-espresso-inline-m1-v1`)** for P2Pool v2 + cooperating-miner inclusion under stock Bitcoin Core v31.1.0 consensus bounds (`<= 10,000 B`, `<= 201 ops`, `<= 1,000` items, `<= 520 B` stack item, `<= 4,000,000 WU` — ZERO soft forks):
  - Supports `bitcoin-regtest`, `bitcoin-signet` (read-only), and `bitcoin-signet-custom` (`tb` HRP).
  - Places Dual-Pool PQSB AND inline `2-of-3` guardian `OP_CHECKMULTISIGVERIFY` AND disjoint PQ CSV recovery inside **ONE** P2WSH UTXO (`M1`: `3,679 B / 200 ops`; `M1-Opt` `n=90`: `4,223 B / 201 ops`; `M2` `n=78` with inline BitVM3 `SHA256` disprove: `3,784 B / 201 ops`).
  - **Covenant gap closed for guardian approval**: Live 4-node BIP-325 Signet testing (`EspressoVM/receipts/tl_espresso_signet_miner_direct_demo.json`) confirmed Bitcoin Core v31.1.0 block consensus itself rejects a unilateral PQSB spend without the 2-of-3 guardian signatures (`Script failed an OP_CHECKMULTISIGVERIFY operation`), while strict `-acceptnonstdtxn=0` default nodes reject mempool relay (`bad-witness-nonstandard`) yet accept P2Pool v2 / cooperating-miner Signet blocks over P2P.
  - **Single PQSB input per transaction rule**: Because BIP-143 `SIGHASH_ALL` binds `hashSequence` and `nLockTime` across all inputs, multi-participant deposits still consolidate via guardian intake inputs alongside one inline-M1 PQSB reserve input per epoch.
- **Opt-in V3 6-Proof Pure-CPU WHIR Clearing & Standard-Relay Profile (`utxoref-espresso-whir-clearing-v3`)** aligned with `TradeLayer-Rust` PR `#164` (`5942719bdaf933dce7d5b494de63d740f5a7507f`):
  - Supports `bitcoin-regtest`, `bitcoin-signet`, `bitcoin-signet-custom`, and `bitcoin-testnet4` (`genesis = 00000000da84f2bafbbc53dee25a72ae507ff4914b867c565be350b0da8bf043`, `pow_limit = 0x1d00ffff <= 0x1e0377ae` verified against Bitcoin Core 31.1's BIP94 Testnet4 genesis header) with `allowPublicBroadcast = false`.
  - Uses a **209-byte mempool-standard SegWit withdrawal** (`595,000` sats winner payout P2WPKH, `0`-sat push-only `OP_RETURN PUSH32 <redemption_event_v2>` `6a20...` 34B `TX_NULL_DATA`, `402,500` sats residual PQSB P2WSH vault, `2,500` sats fee, `1,363 vB`) accepted directly by Bitcoin Core 31.1's live mempool under `-acceptnonstdtxn=0` (`testmempoolaccept` `allowed: true` -> `sendrawtransaction` -> `generatetoaddress`, no `generateblock` bypass).
  - Pins all 6 witness-independent pure-CPU WHIR VKs (`r1_f6_4_p16`, `JohnsonBound`, `--strict-interactive >= 96b`, 16/16 parser controls):
    - `shz/espresso-release-pqgc05/v1`: `ee146cd80b0ec03b78ecbcbb0c86dfcfcb524f65507dbc104b7f5a4e5d9eb39a`
    - `tl/oracle-ed25519-top/v2` (`1,831,809` cons): `7386109450732486866a09fc0eb2da434db5e68dcb8f7282c387c168978294e6`
    - `tl/oracle-ed25519-bot/v2` (`1,488,209` cons): `08da03051d1982edde7df1bdd61f894594fa12a7473325ad047014df1980b1b5`
    - `tl/chain-freshness/v2` (`1,545,477` cons): `7f0b94a72ade96e44afabe251752ac0df12cef496686c1ff5590923388e7fbd2`
    - `tl/clearing-inclusion/v3` (`2,032,420` cons): `701bfdba724c54f1184c73acf235e49f91eba823ed8e3a6ad378bcd246d95e46`
    - `tl/clearing-settlement/v3` (`2,047,057` cons): `cc48cbe938cafd7474d7c6140db9a012e0262b0058b85cdc03ffe9bfaef841f4`

## 2. Preserved V2 Commitment Formats

All existing UTXORef V2 commitment formats are preserved without breaking changes:
- `buildFundingSetV2` (`fundingRoot`, `fundingTotalSats`)
- `buildTradeLayerWithdrawalQueue` (`queueHash`, `withdrawalRootHex`, `commitmentHashHex`)
- `buildPayoutSetV2` (`payoutRoot`, ordered payout entries)
- `outputVectorHashV2` (`SHA256("UTXOREF_OUTPUT_VECTOR_V2\0" || compact_size(len) || (u64_le || compact_size || spk)*)`) — verified bit-for-bit identical across `UTXO-Ref` (Node.js), `TradeLayer-Rust` (`src/espresso_vault.rs`), and `zk-rusto-no-bitcoino` (`src/p2wsh_policy.rs`)!
- `tradelayer_reserve_reconciliation_referee.js` backward-compatibly accepts `reserve.kind === 'espresso-reserve-vault-set'` alongside `taproot-reserve-vault-set`.

## 3. Modules Added Under `bitvm3/utxo_referee/`

- `utxoref_v2_espresso_profile.js`: Profile catalog (`utxoref-taproot-v2` + `utxoref-espresso-pqsb-v1`), Bitcoin-only enforcement (`bitcoin-regtest`, `bitcoin-signet`), `espresso_reserve_vault_manifest`, `espresso-reserve-vault-set`.
- `utxoref_v2_espresso_statement.js`: Versioned `tl-espresso-withdrawal-epoch-statement/v1` binding checkpoint, funding set, withdrawal queue, ordered payouts, `outputVectorHashV2`, non-reused residual rollover, fees, and reconciliation, emitting common EspressoVM `ProofStatement` JSON with explicit `tradelayerEconomicValidity.verified = false`.
- `utxoref_v2_espresso_accounting.js`: Single coherent Bitcoin-only accounting bridge connecting `ReceiptDepositIndexer` + `ReceiptLedger` to TradeLayer collateral reserve/release, balance transfers, multi-epoch withdrawal batching, residual rollover, and exact conservation reconciliation (`credited == confirmedWithdrawals + confirmedFees + remainingReserve`).
- `utxoref_v2_whir_verifier.js`: Pure-JS Testnet4 WHIR verifier configuration, BIP94 Testnet4 genesis header compact PoW compatibility check, V2/V3 12-bridge cross-proof linkage verifier, and V3 clearing/mempool-relay report verifier.
- Tests: `utxoref_v2_espresso_profile.test.js`, `utxoref_v2_espresso_accounting.test.js`, `utxoref_v2_whir_verifier.test.js`.

## 4. Reproduce

```bash
node bitvm3/utxo_referee/utxoref_v2_espresso_profile.test.js
node bitvm3/utxo_referee/utxoref_v2_espresso_accounting.test.js
node bitvm3/utxo_referee/utxoref_v2_whir_verifier.test.js
node bitvm3/utxo_referee/utxoref_v2.test.js
node bitvm3/utxo_referee/tradelayer_reserve_reconciliation_referee.test.js
node bitvm3/utxo_referee/tradelayer_withdrawal_queue_referee.test.js
node bitvm3/utxo_referee/taproot_reserve_vault.test.js
```
