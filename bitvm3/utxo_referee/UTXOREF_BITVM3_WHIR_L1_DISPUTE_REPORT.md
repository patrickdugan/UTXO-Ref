# UTXO-Ref BitVM3 WHIR V3 L1 Dispute & Verification Bridge Report

> **Qualification & Honesty Boundary (Strictly Enforced):**
> - `productionQualified = false`
> - `fullWhirL1ScriptVerified = false`
> - `dlcOrAdaptorSignaturesUsed = false`
> - `custodyAuthorized = false`
> - `mainnetFundedVerdictBinding = false`
>
> **What Bitcoin L1 enforces today:** Deterministic NUMS-keyed Taproot (`P2TR`, zero key-path spend, zero DLC adaptor signatures) operator bond custody, the BIP68 `OP_CHECKSEQUENCEVERIFY` challenge window (`>= 6` blocks), and live Tapscript slashing for disputed WHIR V3 12-bridge linkage + pinned 6-VK/statement binding (Circuit A), exact 31-bit KoalaBear ($p = 2^{31} - 2^{24} + 1 = 2130706433$) WHIR folding arithmetic (Circuit B), and dual-preimage wire equivocation.
>
> **What remains off-chain quorum-gated:** Full verification of all 6 Spartan-WHIR proofs (`8,944,972` V3 R1CS constraints + Espresso release proof, `8,100,083` bytes total proof envelopes, `1,085,587,565` bytes across the 5 V3 VKs) via pure-CPU `shz-whir-verifier` across `guardian0`, `guardian1`, and `pqsb`.

---

## 1. Architecture & Source WHIR V3 Claim Binding

This bridge binds the live 6-proof pure-CPU WHIR V3 clearing claim from `TradeLayer-Rust` PR #164 (`a67ffa7f2471af1631f0b55a19550f7553ce49d2`, `fixtures/testnet_1000block_whir_liquidation_report.json` + `fixtures/testnet_1000block_whir_liquidation_bundle.json`) into `UTXO-Ref`'s `bitvm_trace_v2` Boolean verification circuit framework and real Bitcoin BIP341/BIP342 Taproot assertion/disprove script trees (`bitvm3/utxo_referee/utxoref_v2_whir_bitvm_dispute.js`).

| Claim Field | Value |
| --- | --- |
| Source Commit | `TradeLayer-Rust` @ `a67ffa7f2471af1631f0b55a19550f7553ce49d2` |
| Source Schema / Mode | `tl-espresso-whir-testnet-1000block-liquidation-report-v1` / `testnet_clearing_v3` |
| Source Settlement Txid | `0eee552524b010d7757f5f60538aae3036168a9f9ed7c25a27bfa395e2ea3d40` |
| Statement Digest | `510f552fe4d75f1f3d75d9247552860cf3d78e2cf62b16f5e5c433c7c384957f` |
| Checkpoint Digest | `1e1878213b3e36b61250c5f392a735564e5c9db548b6532a845c331257025b7a` |
| Espresso WHIR Record SHA-256 | `93b1a38a672d6e47fc05a9aa1a6f8b4e9c126b3d6e57658e257e329bb0b8f0a2` |
| Pinned 6-VK Set Digest | `23fd5deb8eede274dc9d98dc0f3397762a3fb3489ba7892369ac2782ba7c4c4c` |
| Statement Binding Digest | `b949178a78ba517decd3e72d84ec80e8451ef864eb3ae9e0a885844e8e250a74` |
| Combined Claim Digest | `c3c793d99713b0c4fb67f18cb3bbbe278f3bd04e7889491d43ba84ea21be57e2` |
| Cross-Proof Bridges Verified | `12 / 12` (`verifyWhirCrossProofLinkageV3`) |
| Clearing Payout / Residual / Fee | `595,000` sats / `402,500` sats / `2,500` sats |
| KoalaBear Prime $p$ | $2^{31} - 2^{24} + 1 = 2,130,706,433$ (`0x7f000001`) |
| Derived KoalaBear Fold Tuple | `a = 510223063`, `b = 858392648`, `alpha = 317379016`, `y = 1697881908`, `q = 127861731` |

### No-DLC Custody Boundary
- **Internal key:** Deterministic NUMS x-only key `d556900d0d4dbf64b541ff6d5cb0477f560758afe869f7853ce31efe4d19b4c2` (`deterministic-nums-no-keypath-v2`, unspendable key-path).
- **Zero DLC adaptor signatures:** No CET presignatures, no oracle adaptor points, and no DLC funding scripts are used. Every L1 spend executes a BIP342 Tapscript leaf verified directly by Bitcoin Core consensus (`OP_SHA256`, `OP_EQUALVERIFY`, `OP_CHECKSEQUENCEVERIFY`, BIP340 `OP_CHECKSIG`).

---

## 2. Compiled Circuits & Taproot Assertion Tree

| Component | Gates | Wires | Primary Inputs | Disprove / Control Leaves |
| --- | ---: | ---: | ---: | ---: |
| **Circuit A** — WHIR V3 12-bridge linkage + 6 pinned VKs + statement binding | `687` | `1,151` | `464` | `3,916` disprove leaves |
| **Circuit B** — 31-bit KoalaBear fold $y \equiv a + \alpha \cdot b \pmod{p}$ | `6,456` | `6,611` | `155` | `32,465` disprove leaves |
| **Unified Bond (`Circuit A ∧ Circuit B`)** | **`7,144`** | **`7,763`** | **`619`** | **`36,387` total Taproot leaves** |

Breakdown of the **36,387 Taproot leaves** (Merkle depth `15–16`, `513`-byte control block at depth 15) committed into every live P2TR assertion output:
- `28,002` `gate-disprove-v2` leaves (all invalid truth-table rows for all `7,144` Boolean gates)
- `619` `input-binding-disprove-v2` leaves (verifier-derived primary input enforcement, policy `verifier-derived-inputs-terminal-one-v1`)
- `1` `output-binding-disprove-v2` leaf (enforces terminal output `whir_bitvm_claim_valid == 1`)
- `7,763` `equivocation-disprove-v2` leaves (per-wire dual-preimage hashlock punishment)
- `1` `trace-root-commitment-v2` leaf (`OP_RETURN PUSH32 <traceRoot>`)
- `1` `timeout-settlement-csv-v2` leaf (`<6> OP_CHECKSEQUENCEVERIFY OP_DROP <operatorXonly> OP_CHECKSIG`)

### Exact KoalaBear Fold Arithmetic in Circuit B
For 31-bit unsigned operands $a, b, \alpha, y, q \in [0, 2^{31}-1]$ and $p = 2^{31} - 2^{24} + 1 = \text{0x7f000001}$:
1. **30-gate canonicality check ($x < p$):** $\text{NAND}(\bigwedge_{i=24}^{30} x_i,\; \bigvee_{i=0}^{23} x_i)$ is proved equivalent to $x < p$ in `WhirBitVMDispute.koalaBearBitLtP_iff_lt`.
2. **Exact 63-bit subtraction-free fold check:**
   $$a + \alpha \cdot b + (q \ll 24) = (q \ll 31) + q + y$$
   Both sides are proved strictly $< 2^{63}$ for all 31-bit inputs (`koalaBearFold_no_63bit_overflow`), eliminating modulo-$2^{63}$ wraparound, and the conjunction with canonical bounds is proved equivalent to $y = (a + \alpha \cdot b) \bmod p \land q = \lfloor (a + \alpha \cdot b) / p \rfloor$ (`koalaBearFoldValid_iff`).

---

## 3. Live Bitcoin Core 31.1 Regtest Execution & `verifychain 4 0`

Executed via `bitvm3/utxo_referee/utxoref_v2_whir_bitvm_regtest_e2e.js` on an isolated `/Satoshi:31.1.0/` regtest daemon (`-acceptnonstdtxn=0`, `-txindex=1`, `-listen=0`, `-connect=0`, `0` peers). Full scrubbed receipt: `bitvm3/utxo_referee/fixtures/utxoref_v2_whir_bitvm_regtest_receipt.json`.

| Path | Outcome | Funding Txid (`153 vB`) | Spend / Slashing Txid | Block Height & Hash | Spend Metrics |
| --- | --- | --- | --- | --- | --- |
| **1. Honest Claim Timeout** | `SETTLED_AFTER_CSV` (premature CSV=1 rejected: `non-BIP68-final`; `0` spendable disprove leaves) | `7243b939a3d6594274913b6a909e52455426525502de40c9419510739c7e639c` | `f0d0abf87292e2051572714ad0ae44b76a56767ab8fb9ee5970dfe193fc83152` | `#117` `51e7c500bd141fe0d04e64442462840df22ea231e453d36104f6851f2eb30341` | `238 vB` (`950 WU`), `614 B` witness, `37 B` script, `513 B` ctrl, `timeout-settlement` (`CSV=6`) |
| **2. Fraud Path 1 (Forged WHIR Bridge Bit)** | `SLASHED_ON_L1_INPUT_BINDING` (`whir_b00_lhs_0`: expected `1`, claimed `0`) | `5548bc47ed19ed6fedd12f3b46eaa05e3cffe97ef74dbc9570b7461404a01d58` | `f0004ba5685ba77b38130abdfa70579270447819ce76575b5b6e338cfb2c778c` | `#119` `3a229f1f496cae14c36acbc9908377c51a8644d4449742b836751a28703f7e3e` | `254 vB` (`1015 WU`), `678 B` witness, `69 B` script, `513 B` ctrl, `input:whir_b00_lhs_0:0` |
| **3. Fraud Path 2 (KoalaBear Fold Gate)** | `SLASHED_ON_L1_KOALABEAR_GATE` (tampered gate `#937` `xor(wb_xor_935, wb_or_934) -> wb_xor_936`) | `4b2713c39550756f88529ff53b12db88f3244edb0ee76a2791dd8b93f5c348aa` | `615256be6d4f8c3aafc50f906d29f5367f71bfabf933c53e54e301c0f01f206a` | `#121` `7e8e1f4848090f8439078711630c4d063018b55a553d5212b34acc4fcf1b5bce` | `288 vB` (`1151 WU`), `812 B` witness, `139 B` script, `513 B` ctrl, `gate:937:00:1` |
| **4. Fraud Path 3 (Wire Equivocation)** | `SLASHED_ON_L1_EQUIVOCATION` (`whir_b03_lhs_0` dual reveal unlocked `3` disprove leaves) | `a0acf2ebbefd474582d68fe2f415504e3b5efcc106f4992b9fa1e103b9c65367` | `f797083ae008afbf13d10565030fd827afb918f531d67f49219545a62bdad8d3` | `#123` `2907cba62fb064aec66867b3882ed0ff835017c5a15af8634502e27b9ed99ec1` | `271 vB` (`1083 WU`), `745 B` witness, `104 B` script, `513 B` ctrl, `equivocation:whir_b03_lhs_0` |

### Independent Wallet-Disabled Chain Verification
After cleanly shutting down the mining node, a separate `bitcoind -disablewallet -regtest` process opened the exact datadir and verified the entire chain:
- `walletEnabled = false`, `connections = 0`, `acceptnonstdtxn = 0`
- `verifychain 4 0`: **`true`** (`496 ms`, `123` blocks checked, tip `2907cba62fb064aec66867b3882ed0ff835017c5a15af8634502e27b9ed99ec1`)
- Confirmed transactions re-read via `getrawtransaction`: **`8 / 8`** (`4` funding + `4` Taproot script-path spends).

---

## 4. Full WHIR L1 Script Engineering Budget

Comparing what Bitcoin L1 enforces in this bridge today against full Bitcoin-enforced verification of all 6 `shz-whir-verifier` proofs (`r1_f6_4_p16`, `JohnsonBound`, KoalaBear $\mathbb{F}_{p^4}$, domain $2^{22}$):

| Scope / Primitive | Measured or Estimated Gates | Proof / Script Footprint | Status & Feasibility |
| --- | ---: | --- | --- |
| **Current Unified L1 Bridge (`Circuit A + B`)** | `7,144` gates (measured) | `36,387` Taproot leaves (depth `16`); `238–288 vB` live spends | **LIVE on Bitcoin Core 31.1 today** |
| Single KoalaBear $\mathbb{F}_p$ multiply-add (`Circuit B`) | `6,456` gates (measured) | `32,465` disprove leaves | **Measured in repo** |
| Single 32-byte SHA-256 block (`tradelayer_bitvm_sha256.js`) | `114,097` gates (measured) | `~456k` disprove leaves | **Measured in repo** |
| Single $\mathbb{F}_{p^4}$ multiplication (Karatsuba / schoolbook) | `58,104` / `103,296` gates | `9x` / `16x` $\mathbb{F}_p$ mul-add | Derived from Circuit B |
| Full 1-proof `shz-whir-verifier` (SHA-256 transcript + Merkle + sumcheck + queries) | `~1.15 × 10^9` gates (`570M` Merkle + `20.5M` sumcheck + `557.8M` WHIR queries) | `~1.39–1.45 MB` proof envelope, `~169–249 MB` VK | Off-chain quorum-gated today |
| Full 1-proof `shz-whir-verifier` (Poseidon2 width-16 transcript) | `~5.36 × 10^9` gates (`4.78B` Poseidon2 S-boxes in Boolean gates) | Algebraic hash is ~8.4x **more** expensive than SHA-256 in Boolean BitVM circuits | Off-chain quorum-gated today |
| **All 6 WHIR V3 proofs (SHA-256 transcript)** | **`~6.89 × 10^9` gates** (`964,784x` current bridge) | **`8,100,083` bytes** total envelopes (`> 4 MWU` single Bitcoin block!), `8.94M` V3 R1CS constraints | **Flat Taproot tree infeasible** (`~27.6B` leaves) |

### Architectural Tradeoffs to Reach Full L1 Verification
1. **Flat gate-disprove Taproot tree:** Works cleanly up to `~10^4–10^5` gates (as demonstrated here with `7,144` gates / `36,387` leaves); infeasible for `~6.89B` gates.
2. **BitVM2 chunked Tapscript disprove:** Splitting each WHIR verifier into `1,000–4,000` Bitcoin Script chunks (`<= 4 MB` / `<= 1,000` stack items per chunk, intermediate state chained via Winternitz/BLAKE3 commitments) makes L1 execution structurally possible, but the raw 6-proof WHIR envelopes (`8.10 MB`) still exceed a single Bitcoin block and require recursive aggregation or multi-tx assertion publication.
3. **Groth16-over-BN254 recursive wrapper + BitVM3 garbled circuits:** Wrapping all 6 WHIR proofs + 12 cross-proof bridges into a single `192–256 B` BN254 Groth16 proof cuts the L1 disprove witness to `< 1 KB` (with a `~50–150 MB` off-chain garbled circuit). **Critical post-quantum tradeoff:** wrapping post-quantum WHIR inside classical BN254 Groth16 sacrifices post-quantum soundness at the L1 bridge layer; preserving end-to-end post-quantum L1 verification requires either PQ hash-based recursion chunked in BitVM2/BitVM3 or future Bitcoin Script upgrades (`OP_CAT` + native 64-bit arithmetic).

---

## 5. Formal Verification Summary (`formal/UTXORefFormal/WhirBitVMDispute.lean`)

All core soundness properties of this bridge are machine-checked in Lean 4 (zero Mathlib, zero `sorry`, zero `admit`, zero `native_decide`, zero new axioms — repository total remains strictly 2 axioms in `UTXORefAxioms.lean`):
- `koalabear_prime_spec`, `koalaBearBitLtP_iff_lt`, `koalaBearFold_no_63bit_overflow`, `koalaBearFoldValid_iff`
- `evidence_spendable_by_challenger`
- `honest_whir_bitvm_claim_unslashable`
- `fraudulent_whir_linkage_slashable`
- `fraudulent_koalabear_gate_slashable` & `fraudulent_koalabear_fold_slashable`
- `equivocating_whir_operator_slashable`, `equivocation_script_unspendable_honest`, `equivocation_script_spendable_on_dual_reveal`

See `docs/FORMAL_SECURITY.md` Section 9 for theorem-to-code mappings and explicit "What is not proven" boundaries (including full 2M-constraint WHIR polynomial verification, 1-of-N challenger liveness, and Bitcoin mempool fee griefing).
