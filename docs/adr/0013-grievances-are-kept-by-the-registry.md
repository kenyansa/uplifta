# ADR-0013: Grievances are kept by the registry, and allegations against staff by one role

- **Status:** Accepted
- **Date:** 2026-12-21
- **Spec:** §9.2 KYB-7, §5.4, §3 (D40–D43)

## Context

Beneficiaries raise grievances by USSD and SMS (§9.2 KYB-7), mostly on feature phones. A grievance can freeze their payouts until it is reviewed, and allegations against staff must go to a restricted queue. §3 gives USSD sessions and SMS to `notify-svc`; nothing owned grievances.

Payouts already stop for a beneficiary whom `registry-svc` puts on hold: `payout-svc` asks the registry just before sending, and a hold since approval fails the attempt (`payee_changed`). Phone numbers are PII, held by `vault-svc`; the registry finds a beneficiary by an exact phone through the vault's blind index (D34).

## Decision

1. **`registry-svc` keeps grievances** (D40), in its own database, beside the beneficiaries and their holds, so that a grievance and the hold it puts on are one transaction. `notify-svc` runs the USSD menu and takes SMS, and files a grievance with the registry over HTTP, as a service only it may call.
2. **The caller's number is used once and never kept** (D43). `notify-svc` passes it to the registry, which asks the vault for its blind index and finds the beneficiary, or nobody. The grievance keeps the beneficiary's id, or none; neither service stores or logs the number. A caller who is nobody may still file, and sees no status or payment.
3. **A grievance about a payment holds the beneficiary when it is filed** (D42): `not_received`, `wrong_person` and `money_taken`. They go `on_hold` with the reason `grievance`, and only a person who reviews the grievance lifts it. Other kinds hold only if staff decide.
4. **Allegations against staff are a kind of their own, `staff_misconduct`, read only by `integrity_officer`** (D41), a new staff role. Other staff, admins included, never see their text, caller or beneficiary; listing them shows auditors only that one exists. The caller chooses the kind on the menu, so it is restricted from the moment it is filed.
5. **What the caller said is kept by `vault-svc`**, like all personal data (§5.5): it may name them or others. The registry keeps its token. The vault knows two kinds, `grievance`, read by verifiers and risk analysts, and `allegation`, read by integrity officers alone, so that the vault also enforces 4. Words are never compared or looked up.
6. **Each grievance has a short number** that the caller is told and may quote, and its events on `grievance.events` carry ids and kinds, never text or numbers.

## Consequences

**Easier**

- A freeze uses the hold that payouts already respect; nothing new in `payout-svc`.
- The restricted queue is a role and a kind, checked in one place in the registry.

**Harder, and what we must do about it**

- The registry grows a module. Its staff, admins included, share a database with allegations about them; the database role is the service's, so the line is drawn in code and tested, and by the vault for what was said, not by a separate database.
- A new role must be added to Keycloak and to every role list.
- What a beneficiary writes may hold their name or others': it is personal data, kept by the vault and read through the gateway with a reason, never in events or logs.

## Alternatives considered

- **A new `grievance-svc`** with its own database. A stronger line around allegations, but a new service, and a freeze becomes a call to the registry that can fail. Rejected for now.
- **`risk_analyst` reads allegations.** No new role, but an analyst could read an allegation against themselves or a colleague. Rejected.
- **Registered numbers only.** Simpler, but people wrongly left out, and witnesses, could not file. Rejected.
