# @uplifta/contracts

The event envelope and every event schema (CLAUDE.md §12). Zod is the
source; JSON Schema is generated from it for consumers that do not use
TypeScript.

## Using it

```ts
import { DonationSucceededV2, createEvent, encodeEvent, events } from "@uplifta/contracts";

// Producing: fills in a UUIDv7 event_id and occurred_at, validates, returns Money values.
const event = createEvent(DonationSucceededV2, {
  producer,
  trace_id,
  aggregate_id,
  aggregate_version,
  payload,
});
const wire = encodeEvent(DonationSucceededV2, event); // JSON-safe: money as strings; goes in the outbox

// Consuming: validates and decodes by type and version; throws ContractError.
const incoming = events.parse(JSON.parse(message));
```

`ContractError.code` is `INVALID_EVENT` (bad or missing field), `UNKNOWN_EVENT`
(no such type and version), `INVALID_DEFINITION` or `PII_FIELD` (a mistake in
an event definition, caught when the module loads).

## Rules every event follows

- **The envelope is fixed:** `event_id` (UUIDv7), `type`, `version`,
  `occurred_at` (UTC), `producer`, `trace_id`, `aggregate_id`,
  `aggregate_version`, `payload`. Nothing else, and nothing missing.
- **No PII.** A payload field named like PII (`phone`, `national_id`,
  `full_name`, `email`, …) is refused when the event is defined. Carry vault
  tokens instead: `phone_token: token("phone")`. The list of names is
  `isSensitiveKey`, the same one the logger redacts.
- **Strict objects only.** `z.object`, `z.record` and other open shapes are
  refused, because they would let unknown fields (PII among them) through.
- **Money is `moneyWire` / `moneyWireOf(currencies)`:** `{ "amount_minor": "5000", "currency": "GBP" }`,
  never a JSON number (ADR-0003).

## Version rules

A version, once published, is a promise to every consumer and to every event
already sitting in Kafka.

1. **A published schema never changes.** `schemas/` holds the published JSON
   Schema of every version, and a test fails if the generated schema differs
   from it by a single byte. To change an event, add the next version.
2. **A published version stays registered** so old events can still be
   parsed on replay. Every file in `schemas/` must have a definition in the
   registry, and the reverse.
3. **Versions run 1, 2, 3 with no gaps,** and every version of a type uses
   the same topic. The registry refuses anything else.

Adding an event or a version:

1. Define it in `src/events/` with `defineEvent` and add it to the registry
   in `src/events/index.ts`.
2. Run `npm run schemas:publish -w @uplifta/contracts`. It writes new
   versions only and refuses to overwrite a changed published one.
3. Commit the new file in `schemas/` with the code.

`npm run build` also writes every schema to `dist/schemas/`.
