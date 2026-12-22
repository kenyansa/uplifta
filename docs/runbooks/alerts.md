# Alerts: what each means and what to do

Every alert in [`infra/grafana/alerts.yml`](../../infra/grafana/alerts.yml) points here (§13.1). Locally, Alertmanager emails them to Mailpit (<http://127.0.0.1:18025>); Prometheus lists them at <http://127.0.0.1:9090/alerts>; Grafana's **Uplifta** folder (<http://127.0.0.1:3300>) has the dashboards.

**Critical** alerts are about money: the books, the audit trail, or a beneficiary paid twice. Stop and look now. **Warnings** are about operations: someone should look today. When the two conflict, the beneficiary wins: never "fix" an alert by paying again, deleting a row, or turning a check off.

## LedgerBooksWrong

The ledger's balance check found an account whose balance does not equal its entries, an entry whose debits and credits differ, or a gift whose postings do not add up (`kind` says which).

1. Pause payouts with a kill switch (Admin → Pay → Kill switches) if the account is a fund, reserve or float.
2. `GET /ledger/check` as an auditor shows the problems. Look for the posting that started them in `ledger_entries`.
3. Correct it with a reversing entry, through maker-checker. Never `UPDATE` or `DELETE` ledger rows: the database refuses, and it must.

## AuditChainBroken

The audit chain's verifier found a row whose hash does not follow from the one before: a row was changed or removed.

1. `GET /audit/verify` as an auditor gives the first break.
2. Treat it as an incident: who could reach the audit database? The broken chain is never anchored, so the last anchor still vouches for what came before it.

## NightlyCheckLate

ledger-svc's balance check or audit-svc's chain verification has not run for 26 hours, though the service has been up that long. Its logs say why the job failed. Run the check by hand once the cause is fixed.

## DoublePayment

A rail confirmed one payment more than once: a beneficiary was paid twice. This must never happen (§13); it means a retry was made without asking first (§8.3), or a rail paid twice on its own.

1. Stop the rail with a kill switch.
2. Find the payment: `SELECT transfer_id FROM transfer_attempts WHERE status = 'confirmed' GROUP BY transfer_id HAVING count(*) > 1` in payout-svc's database.
3. Reconciliation will open a `duplicate_on_rail` case; recover the money with the rail, and record it as an adjustment through maker-checker.

## RailFailingPayments

Over 10% of a rail's payments failed in 15 minutes. Failed payments are tried again or go to a person, so nobody is lost, but the rail or its float may be in trouble.

1. Payouts → the rail in Grafana: is it one failure code (e.g. insufficient float) or many?
2. Top up the float if that is the cause. If the rail is down, stop it with a kill switch so that payments wait instead of failing.

## PaymentsInManualReview

Payments have waited 15 minutes for a person: three failed attempts, a number no rail knows, or an outcome still unknown after the window (§8.3). Admin → Pay → Manual review. Decide "pay again" only once the rail says it was not paid, and two people agree.

## PaymentOutcomeUnknown

A payment was sent and the rail has not said what came of it for 30 minutes. payout-svc keeps asking with our reference; it never sends again before it knows. If the rail's status API is down, the payment goes to manual review at the end of the window. Check the rail's status page and the simulator or sandbox logs.

## DeadLettersInRabbitMQ

A payout command could not be taken and was set aside in `payout.<rail>.dead`. Each one is a payment. Look at it in RabbitMQ's console (<http://127.0.0.1:15672>): the payment's attempt is still in payout-svc's database, and the dispatcher sends a new command for it once the cause is fixed. Do not move dead letters back by hand.

## DeadLettersInKafka

A consumer could not take an event, even after its retries, and put it in `dlq.<consumer>` (§12). Its logs name the event and why. Fix the cause, then replay the event to the consumer; its inbox makes a replay safe. Old dead letters stay in the topic; the alert is for new ones.

## RailQueueBackingUp

Over 500 commands have waited in a rail's queue for 10 minutes. The rail is slower than its rate limit allows, or payout-svc is not taking commands. Check that payout-svc is up, and the rail's latency in its logs. Commands wait safely; nothing is lost.

## ServiceDown

Prometheus has not reached a service for 2 minutes. `npm run dev` shows its log; `/ready` says which of its dependencies is missing. Payouts fail closed: while risk-svc or the ledger is down, nothing is sent.

## ServiceRestarted

A service started again in the last 15 minutes. Once is a deploy or a crash; again and again is a crash loop. Its log, just before it stopped, says which.

## ServiceErrors

Over 5% of a service's answers are 5xx. Its logs, by `trace_id`, lead to the failing calls in Tempo. A dependency that is down (database, Vault, a broker) is the usual cause.

## DonationApiSlow

The donation API's own p95, without the time spent waiting for PayPal or Daraja, is over 300 ms (§13). Look at the slowest routes in Tempo: risk screening and database time are ours.

## LedgerPostingSlow

The ledger's posting p95 is over 50 ms (§13). Postings take locks on the accounts they touch; a slow one is usually waiting for another. Look at `pg_stat_activity` in the ledger's database.

## ReconciliationMatchLow

A rail's latest day matched less than 99% three ways (§8.5). Pay → Reconciliation lists its cases. They are due in one working day where money may be lost, three otherwise.

## ReconciliationCaseOverdue

A reconciliation case is past its due time (D38). Whoever took it owns it; an open one waits for a finance maker to take it.
