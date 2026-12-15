> Part of the Uplifta spec. [CLAUDE.md](../../CLAUDE.md) holds the always-on rules and the index. Section numbers never change.

## 10. Uplifta Insights

- Public (Connect): total raised, total delivered, beneficiaries reached, countries, average time from approval to cash, fraud-loss rate. Aggregated and anonymised; small counts suppressed.
- Donor: where their restricted gifts went (programme level, never individuals).
- Staff: programme funnel (censused → enrolled → verified → paid), payout success rate by rail, time-to-cash, recon match rate, open fraud cases, cost per dollar delivered.
- Built from Kafka events into read models in `insights-svc`; can be rebuilt by replay.
