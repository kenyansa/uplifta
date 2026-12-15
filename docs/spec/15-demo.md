> Part of the Uplifta spec. [CLAUDE.md](../../CLAUDE.md) holds the always-on rules and the index. Section numbers never change.

## 15. The demo (résumé and pitch)

The project is judged in about 10 minutes, so the demo is a requirement, not an afterthought.

- **Seeded story:** a programme "Kenya – Siaya pilot" and "Malawi – Emergency response", ~500 censused households, some duplicates and one planted insider-fraud pattern.
- **Scripted walkthrough** (`docs/demo-script.md`): donor gives £50 → Insights updates → field officer enrolls offline, syncs → dedup catches a duplicate → verifier approves → finance maker/checker approve a batch → payouts go to Daraja / MTN sandboxes and the simulator → one transfer times out and is resolved safely by status query → recon runs → Trace verifies the audit chain and catches a tampered row.
- **Architecture write-up** (`docs/architecture.md`) with diagrams and ADRs for every major decision.
- Short screen recording and README with screenshots.
- Web apps permanently hosted (free); backend woken with `npm run aws:up` for live demos (§14.2).
