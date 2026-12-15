> Part of the Uplifta spec. [CLAUDE.md](../../CLAUDE.md) holds the always-on rules and the index. Section numbers never change.

## 12. Events (Kafka topics)

`donation.events`, `ledger.entries`, `allocation.events`, `registry.beneficiary.events`, `field.sync.events`, `payout.batch.events`, `payout.transfer.events`, `risk.decisions`, `recon.exceptions`, `grievance.events`, `audit.events`.

Envelope: `event_id` (UUIDv7), `type`, `version`, `occurred_at`, `producer`, `trace_id`, `aggregate_id`, `aggregate_version`, `payload` (tokens only, no raw PII). Schemas in `packages/contracts` (Zod → JSON Schema), versioned.
