> Part of the Uplifta spec. [CLAUDE.md](../../CLAUDE.md) holds the always-on rules and the index. Section numbers never change.

## 13. Non-functional targets

| Area | Target |
|---|---|
| Donation API p95 | < 300 ms excluding the gateway |
| Ledger posting p95 | < 50 ms |
| Payout throughput (simulator) | ≥ 50 transfers/s per rail, bounded by configured rail limit |
| Double payments | **0** across the chaos suite |
| Ledger imbalance | **0**, checked by a nightly job and in CI |
| Audit chain | Tamper test detects an edited row |
| Recovery | Kill any service mid-batch → restart → batch completes, no duplicates, nothing lost |
| Offline | Field app enrolls 200 households offline and syncs them with no loss or duplicates |
