# ADR-0003: Represent money as integer minor units with an explicit currency

- **Status:** Accepted
- **Date:** 2026-12-14
- **Spec:** CLAUDE.md §5.1, §7 (LED-1, LED-4), §18

## Context

Every amount in Uplifta ends up in a ledger that must balance to the last minor unit, per currency, forever (LED-1, §13: ledger imbalance = 0).

- JavaScript's `number` is a binary float. `0.1 + 0.2 !== 0.3`, and integers are exact only up to 2^53. Once an amount has passed through a float, nobody can prove the books are exact.
- Currencies have different minor units. Donors give in USD, GBP, EUR, CAD, AUD, CHF, KES (2 decimal places) and **JPY (0)**; beneficiaries receive KES, TZS, MWK, BWP (2) and **UGX (0)**. A "¥1,000.50" or "UGX 10,000.5" amount is not just unusual, it is invalid.
- Money crosses currencies at locked FX rates (§2.1 step 3). Conversion produces fractions of a minor unit, which must be rounded exactly once, and the rounding difference must be booked, not lost (LED-4).
- Splitting money (e.g. an allocation across programmes, or fees across lines) must not create or lose a minor unit.
- Amounts travel through Postgres, JSON over HTTP, Kafka and RabbitMQ. Each of these has its own way of quietly turning a big integer into a float.

## Decision

1. **Storage.** Every amount is a `BIGINT` of **minor units** plus an ISO 4217 currency code column. Never `REAL`/`DOUBLE`. `NUMERIC` appears only in reporting views, never in tables that are written to.
2. **In code.** `packages/money` defines `Money = { amount: bigint; currency: CurrencyCode }` and is **the only place amount arithmetic happens**. Other code passes `Money` values around and never touches `amount` arithmetically.
3. **Currency registry.** `packages/money` holds the supported currencies and their minor-unit digits (CLAUDE.md §5.1 table). An unknown currency is an error.
4. **Parsing and formatting.** Amounts are parsed from **decimal strings** (`"50.00"`, `"1000"`), never from JS numbers. A string with more decimals than the currency allows (`"1000.5"` JPY) is rejected, not rounded. Formatting for display always shows the currency code (§11.3).
5. **Arithmetic.** Add and subtract work only on the same currency; mixing currencies throws. There is no multiplication of `Money` by a float.
6. **Splitting.** `allocate(money, ratios)` splits by integer ratios using the largest-remainder method with a fixed tie-break, so the parts always sum exactly to the original.
7. **FX conversion.** A rate is a snapshot with a `rate_id`, stored as an **integer ratio** (numerator and denominator as `BIGINT`), never as a decimal JS number. `convert` scales between the two currencies' minor units, rounds **once, at the end, half-up** (half away from zero for negative amounts, so a conversion and its reversal mirror each other), and **returns the rounding remainder** so the caller books it to `fx_rounding`. Every conversion records its `rate_id`.
8. **On the wire.** In JSON, events and messages, an amount is a **string** of minor units plus a currency: `{ "amount_minor": "5000", "currency": "GBP" }`. Zod schemas in `packages/contracts` parse it straight to `bigint`. In Postgres clients, `BIGINT` is parsed to `bigint`, never to `number`.
9. **Payouts** are whole local units even where the currency has minor units (e.g. KES 3,000.00), as mobile-money rails expect.
10. **Lint guard.** `parseFloat` is banned in TypeScript by ESLint (PLAN 0.1); further rules can be added as patterns appear.
11. **Test-first.** `packages/money` and ledger balancing are built test-first, with fast-check property tests (§18): split-then-sum equals the original, conversion never goes through a float, JPY and UGX reject decimals, mixing currencies throws.

## Consequences

**Easier**

- The ledger's balance check is exact integer equality, in SQL and in code, so "balanced" is provable, not approximately true.
- Rounding happens in one place, once, with the difference visible in an account, so an auditor can see every fraction of a cent.
- Zero-decimal currencies (JPY, UGX) are handled by the registry, not by special cases scattered through the code.
- `BIGINT` holds up to about 9.2 × 10^18 minor units, far beyond any amount Uplifta handles, and `bigint` arithmetic in JS never overflows, so intermediate FX products are exact too.

**Harder, and what we must do about it**

- `bigint` does not mix with `number` (`1n + 1` is a type error), and `JSON.stringify` throws on it. That is the point, but it means explicit conversion at every boundary: the contracts package and the DB layer do it once, so services don't.
- APIs carry amounts as strings, which is less convenient for front-end developers. The UI uses `packages/money` for formatting and the shared `MoneyDisplay` component (PLAN 0.9).
- Charts and averages in Insights need decimals. Those are computed in `NUMERIC` reporting views or converted at display time, never written back.
- Every developer must use `packages/money` rather than "just adding the numbers". Code review, the lint rule and CLAUDE.md §18 ("never floats for money") enforce it.

## Alternatives considered

- **JS `number` holding major units (e.g. `50.25`).** Rejected outright: binary floating point cannot represent most decimal amounts exactly, so sums drift and balance checks fail or, worse, pass with tolerances that hide real errors.
- **JS `number` holding integer minor units.** Exact up to 2^53, which covers any single amount here. Rejected because FX conversion multiplies amounts by scaled rates, and those intermediate products can pass 2^53 and silently lose precision; and because `number` still allows `amount * 1.27` to compile. `bigint` makes that a type error.
- **Arbitrary-precision decimals everywhere (`NUMERIC` columns and a decimal library such as decimal.js).** Correct arithmetic, but it lets fractional minor units (`£10.005`) be stored and carried silently, spreads rounding decisions across the codebase, and is slower in hot paths like batch creation. We want one representation in which an invalid amount cannot exist.
- **An existing money library (e.g. Dinero.js).** Considered. We would still need our own integer-ratio FX with an explicit rounding remainder, our own currency registry (§5.1 list) and our own wire format, and we would have to wrap the library to stop other code using its float-friendly APIs. The rules fit in a small package we own and property-test.
- **Store amounts as decimal strings in the database.** Rejected: no arithmetic or sum checks in SQL, which the ledger's balance trigger needs (LED-1).
