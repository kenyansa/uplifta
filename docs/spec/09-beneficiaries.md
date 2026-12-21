> Part of the Uplifta spec. [CLAUDE.md](../../CLAUDE.md) holds the always-on rules and the index. Section numbers never change.

## 9. Data & verification pipeline — Know Your Beneficiary (Registry, Verify, Field)

### 9.1 Beneficiary lifecycle

```
CENSUSED ─▶ ENROLLED ─▶ VERIFIED ─▶ ELIGIBLE ─▶ APPROVED ─▶ ACTIVE ─▶ GRADUATED
     └───────── REJECTED / ON_HOLD / FLAGGED / WITHDRAWN (from any pre-active or active state) ─────────
```

### 9.2 Requirements

- **KYB-1 Census:** a programme defines target areas (villages / H3 cells). Households are censused before the programme is announced. Anyone not in the census needs extra review.
- **KYB-2 Consent:** informed consent (signature or audio, plus language) before collecting data.
- **KYB-3 Payout instrument:** beneficiaries register their SIM / wallet **with an independent agent**; the agent ID is recorded. Staff cannot type in a payout number.
- **KYB-4 Verification** (by a different person than the enroller):
  - ID check against a mock national ID registry per country.
  - Wallet **name match** (rail account name vs. ID name, fuzzy) where the rail supports lookup.
  - **Back-check calls** by an independent team on a random sample plus all flagged records.
- **KYB-5 Deduplication:**
  - Exact: blind-index match on national ID and phone.
  - Fuzzy: Jaro-Winkler / Levenshtein on normalised names (handles name order and spelling variants), date-of-birth window. All of it inside `vault-svc`, which returns only tokens and scores: the registry holds no names (§5.5, D30, ADR-0009).
  - Candidates: whoever is enrolled in the same or a neighbouring **H3 cell** (res ~9), and whoever in the country shares a keyed lookup of name sounds and birth date, made and kept by `vault-svc` alone.
  - A scoring function for decisions: high → auto-flag; middle → human review. A person always decides, and nobody is ever merged.
  - One phone or one agent linked to unusually many beneficiaries → flag.
- **Search** (Registry module): by programme, status, officer and area, or by an exact national ID or phone through the vault's blind index. Never by name (D34).
- **KYB-6 Eligibility:** versioned, data-driven rules per programme (e.g. "in census", "in target area", or universal-in-village). Decisions store which rules passed and the rule-set version.
- **KYB-7 Grievances:** beneficiaries raise issues by USSD, SMS or hotline (Africa's Talking sandbox). A grievance can freeze payouts pending review. Allegations against staff go to a restricted queue.
  - Kept by `registry-svc` (D40, ADR-0013); `notify-svc` runs the USSD menu and takes SMS.
  - Anyone may file (D43). A number known to the registry, matched by the vault's blind index, sees the beneficiary's status and last payment; an unknown number sees nothing and files a grievance linked to nobody. No phone number is kept or logged.
  - A grievance about a payment freezes the beneficiary's payouts when it is filed, until a person reviews it (D42). Other kinds freeze only if staff decide.
  - Allegations against staff are read only by `integrity_officer` (D41).
  - Each grievance has a number to quote, which the caller is told.

### 9.3 Uplifta Field — offline-first sync

- Works for days without connectivity: assignments, census, enrollment, consent, photos, all in IndexedDB.
- **Two-way sync** when online:
  - **Up:** each record has a client UUID (idempotent upload), is signed with the device key, and carries `(device_id, seq)`. Uploads are batched and resumable; photos upload separately in chunks.
  - **Down:** assignments, programme config, form definitions, and status updates for records the officer created (e.g. "verified", "needs correction"), fetched by a per-device cursor.
- Officers may correct their own records (D32). Each change names the revision it was made from. Conflicts are never silently overwritten; they become review tasks. Server-only fields (status, verification) always win.
- Photos, consent evidence and records waiting for a person are kept by `vault-svc` (D31, ADR-0010).
- Device lost → revoke its key; its unsynced records are quarantined on arrival.
- Local data is encrypted at rest (WebCrypto key unlocked by officer PIN), and wiped after N failed PIN attempts.
- Sync status always visible: pending count, last sync, errors.

### 9.4 Fraud and insider-risk signals (risk-svc)

- Officer-level: unusually many enrollments, identical GPS points, enrollments at odd hours, reused photos (perceptual hash), shared phones/agents.
- Payout-level: payout number changed shortly before a payment, SIM-swap signal (mocked), low name-match score, beneficiary outside programme area.
- Output: score + reasons, thresholds per programme. Confirmed fraud feeds the **fraud-loss-rate** metric (confirmed fraud value ÷ disbursed value).
