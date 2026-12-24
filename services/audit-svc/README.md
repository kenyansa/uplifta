# audit-svc

The audit trail behind Uplifta Trace: who did what, when and why, in a form that shows tampering (spec §5.6). Runs on port 4008, with its own database (ADR-0001).

Migrations run as `audit_svc_owner`; the service connects as `audit_svc`, which can add rows but never change them (see "Databases" in [`infra/README.md`](../../infra/README.md)).

```sh
npm run dev -w @uplifta/audit-svc   # needs `npm run infra:up`
npm test -- --project audit-svc     # needs Docker
```

| Path                | Answers                                                                 |
| ------------------- | ----------------------------------------------------------------------- |
| `/health`           | the process is up (dependencies not checked)                            |
| `/ready`            | its dependencies are usable; 503 and the failing check when not         |
| `/metrics`          | Prometheus metrics                                                      |
| `GET /audit/verify` | walks the whole chain and names the first break                         |
| `GET /audit/events` | the trail, latest first; by record (`target_id`) or person (`actor_id`) |

Only the `auditor` role may call the two under `/audit`; from outside they are `GET /api/audit/verify` and `/api/audit/events` on the gateway.

## How it works

Services call `recordAudit` from `packages/audit-client` in the transaction that makes a change. The event goes through their outbox and the `audit.events` topic, and this service adds it to `audit_events`. An event delivered twice is one row, and one that cannot be stored is retried until it can.

Each row's `hash` is SHA-256 of the hash before it and the row's canonical JSON, which covers every other column. `GET /audit/verify` recomputes them all:

| `reason`          | What happened                                                              |
| ----------------- | -------------------------------------------------------------------------- |
| `row_changed`     | the row no longer matches its hash: it was edited                          |
| `row_missing`     | the row was deleted                                                        |
| `row_replaced`    | the row was edited and its hash recomputed, but the next row gives it away |
| `anchor_mismatch` | the chain was rewritten, at this row or before it                          |

**Anchors.** A chain alone cannot show that its newest rows were deleted, or that all of it was rewritten with new hashes. So every day at 02:00 UTC, and at start, the service verifies the chain and saves its last hash outside the database. A broken chain is never anchored. Rows newer than the last anchor do not have this protection yet.

Locally, anchors are files in `.data/audit-anchors` (`AUDIT_ANCHOR_DIR` changes it), which `infra:reset` deletes along with the chain. Someone who can write there can remove them, so watch that `checked_anchors` does not fall. On AWS they go to S3 with Object Lock, where nobody can: set `AUDIT_ANCHOR_BUCKET`, and `AUDIT_ANCHOR_PREFIX` to a name for this chain.

The metric `audit_chain_intact` should always be 1.

The code: `src/chain.ts` adds and hashes rows, `src/verify.ts` walks them, `src/anchors.ts` keeps anchors, `src/nightly.ts` is the daily job, and `src/server.ts` wires it together.
