# @uplifta/audit-client

How a service records who changed what (spec §5.6). Every state change calls it, in the transaction that makes the change:

```ts
await recordAudit(client, {
  producer: "payout-svc",
  actor: { type: "user", id: principalId },
  action: "payout_batch.approved",
  target: { type: "payout_batch", id: batch.id },
  before: { status: "risk_screened" },
  after: { status: "approved" },
  reason, // where a person had to give one
});
```

- The event goes through the service's outbox, so it is sent if and only if the change commits. `audit-svc` adds it to the hash chain.
- Only hashes of `before` and `after` leave the service, never the records. `canonicalJson` gives equal records equal hashes whatever their key order.
- A record with a PII field (`phone`, `full_name`, ...) is refused: there are so few phone numbers that a hash would give one away. Pass vault tokens. PII patterns in `reason` are scrubbed.
- `actor.id` is an id, never an email address.
