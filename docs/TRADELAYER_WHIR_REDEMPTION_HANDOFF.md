# TradeLayer WHIR redemption recovery

**Research only. Production qualification, deployment, public Signet and real funds remain off. Leave [TradeLayer-Rust PR #164](https://github.com/patrickdugan/TradeLayer-Rust/pull/164) in draft. Do not merge.**

## Where to resume

The implementation lives in `patrickdugan/TradeLayer-Rust` on `codex/espresso-whir-oracle-custody`, based on `eb6a0269f13babebf210561add647dda73428f8c`. The first transition implementation commit is `7bc22c778d84d1a89e7fd6305af1e154ac4c3980` after `4e00035ebcf77cf02628edf2f640b3de0d711a2a`. The latter release-only revision passed hosted CI #1237. Its result does not cover the new proof.

Use the latest descendant of the implementation commit. That checkpoint was taken before replacing the public Signet vector. If working from that commit alone, regenerate the entire vector before running the receipt tests. Check `git status -sb` and `git log -3 --oneline` first. Preserve any newer local work.

The companion branches are `codex/tradelayer-whir-handoff-164` in UTXO-Ref and EspressoVM. Their starting points are `research/tl-espresso-01` at `af771f5d2f74368ca013437f608e24ebf230c5b1` and `cc8a7bfd3d47d5f202cc798b3652c8e2fbd4bafb` respectively. Neither companion repository needs a custody implementation change.

## UTXO-Ref boundary

Keep the [UTXORef Espresso authorization profile](UTXOREF_ESPRESSO_PROFILE.md) and the existing Taproot default unchanged. This is a downstream TradeLayer integration. Its private challenge-51 chain and non-standard marker are specific to that fixture. Do not translate its approval to a generic `bitcoin-signet-custom` authorization or a public relay. The two guardians sign the second input with SIGHASH_ALL. Bind both prevouts, payout, receipt marker, locktime, sequences and residual before any release. A miner receipt by itself grants no authorization.

## What the checkpoint covers

TradeLayer constructs an isolated one-deposit receipt book for property 164. Each signer must replay the transition, authenticate the State Oracle quorum and get two verifications from the unchanged CPU verifier before reservation. The existing Espresso release and the new `tl/private-signet-redemption/v1` relation bind the same checkpoint and exact statement. The latter constrains both canonical TL roots, receipt identity, full burn to zero balance and supply, spent event, both coins and every unsigned withdrawal byte. The guardian coin funds the one-satoshi marker, fee and residual. No DLC, CET or adaptor signatures participate.

The [implementation guide](https://github.com/patrickdugan/TradeLayer-Rust/blob/codex/espresso-whir-oracle-custody/docs/ESPRESSOVM_WHIR_ORACLE_CUSTODY_EVAL.md) in the TradeLayer checkout describes the pinned external build. Use a scratch copy of SatsHedgeZero `c6e99c5a7e58848400b8e930a44ae4b9fc8ebf92` and PQSB `3580b122962cca4089b92ae11cbd0ab1791682c5`. The 828-byte record uses 1,391,429 constraints. The independently generated transition VK pin is `ad104507dad9964c124429a01dd11a43109dca52aa9a5abea0b5a1a84b11e23e`. Never replace the pin with a value supplied by a prover.

## Recovery checklist

1. In TradeLayer, inspect `adapters/pqsb-espresso-bridge/whir/tl-redeem.rs`, `redemption_record.py`, `espresso_whir_custody.py` and `adapters/pqsb-rollover-regtest/regtest_espresso_whir_oracle_custody.py`. The CPU verifier accepted a proof generated from the previous public Signet vector. The offline harness rejected 24 invalid relations and proof reuse on another locktime. The separate isolated regtest passed. The executable contract and its seven harness self-tests passed.
2. Check the latest TradeLayer fixtures together. Expect `private_signet_whir_redemption.json`, `private_signet_redemption.shzw01`, `private_signet_redemption_verification.json` and `private_signet_chain_verification.json`. Match the transaction ID, record digest, proof digest and unsigned bytes. Keep the chain and proof from the same run. Reproduce with the guide only in the TradeLayer test environment.
3. With the pinned binaries, run `python3 adapters/pqsb-espresso-bridge/verify_redemption_whir.py` and `python3 -m unittest discover -s adapters/pqsb-espresso-bridge -v` from TradeLayer. Require three independent receipts, no signatures and unchanged journal hashes on every refusal, and exact inclusion at height 119 after the standard policy refusal.
4. Verify `bash scripts/ci-preflight.sh --full` passed for the Rust change before pushing the TradeLayer branch. Check the actual draft head with `gh pr view 164 --repo patrickdugan/TradeLayer-Rust --json headRefOid,isDraft,statusCheckRollup`. Monitor hosted checks through completion and update the draft with results for that SHA. Never infer the new result from the earlier run.

The live run, local preflight and hosted checks are separate. At this implementation checkpoint the fresh Signet evidence and new CI were pending. Consult later TradeLayer commits and the draft for final results. Keep general economic validity, post-quantum certification, on-chain WHIR verification and production readiness UNVERIFIED. The test uses disposable identities and one shared node. No evidence here establishes a Bitcoin cross-input covenant or atomic recovery across signers.
