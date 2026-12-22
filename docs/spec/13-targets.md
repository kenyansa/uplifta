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

### 13.1 Operations dashboards and alerts

Grafana dashboards are provisioned from `infra/grafana/dashboards/`, and alert rules from `infra/grafana/alerts.yml` (D48). Locally, Alertmanager sends firing alerts to Mailpit. Each alert names its runbook in `docs/runbooks/alerts.md`.

- **Dashboards:** payouts (success by rail, saga state counts, payments in manual review or of unknown outcome, kill switches), queues (depth per rail, dead letters in RabbitMQ and Kafka, consumer lag), services (up, restarts, error rate, p95 against the targets above) and reconciliation (match rate by rail, open and overdue cases).
- **Money alerts (critical):** the ledger's balance check finds a problem; the audit chain is broken; either nightly check has not run for 26 hours; a payment was confirmed twice by its rail.
- **Operations alerts:** a rail fails more than 10% of its payments; payments wait in manual review, or with an unknown outcome for over 30 minutes; anything is in a dead-letter queue or topic; a rail's queue backs up; a service is down or restarts; 5xx above 5%; donation or ledger p95 over target; a rail's last reconciliation matched under 99%, or a case is past due.
- Labels on metrics come from small fixed sets (rail, status, kind, service): never ids or anything personal.
