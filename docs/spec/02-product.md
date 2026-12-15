> Part of the Uplifta spec. [CLAUDE.md](../../CLAUDE.md) holds the always-on rules and the index. Section numbers never change.

## 2. Product architecture

**Uplifta** is the parent brand and one platform. Experiences are role-based modules, not separate products.

| Experience / module | Who | What | Built as |
|---|---|---|---|
| **Uplifta Connect** | Donors, partners | Give, receipts, recurring gifts, impact view | `apps/connect-web` |
| **Uplifta Admin** | Staff | Organisation, programmes, configuration, users, kill switches | module in `apps/admin-web` |
| **Uplifta Programmes** | Programme managers | Programme templates, target areas, cycles, transfer schedules | module in `admin-web` |
| **Beneficiary Registry** | Staff | Census, beneficiary records, dedup review | module in `admin-web` |
| **Uplifta Verify** | Verifiers, risk analysts | Verification queue, back-checks, fraud cases | module in `admin-web` |
| **Uplifta Pay** | Finance | Payout batches, approvals, transfer tracking, reconciliation | module in `admin-web` |
| **Uplifta Insights** | Everyone (by role) | Impact analytics, programme monitoring, financial accountability | module in `admin-web` + public pages in `connect-web` |
| **Uplifta Trace** | Auditors | Immutable audit log, chain verification, ledger explorer | module in `admin-web` |
| **Uplifta Field** | Field officers | Offline-first census, enrollment, consent, sync | `apps/field-app` (PWA) |
| **Uplifta Beneficiary** | Beneficiaries | Status, payment history, grievances | **USSD + SMS first** (most beneficiaries have feature phones), plus a light web view |

Three front-end apps, not ten: `connect-web`, `admin-web`, `field-app`.

### 2.1 The flow of one dollar

1. Donor gives £50 in **Connect** → card captured by PayPal's hosted card fields (we never see the card number) → `donation.succeeded` via webhook.
2. Ledger books it: debit *Gateway Receivable (GBP)*, credit *Unallocated Donations (GBP)*. Fees booked separately.
3. Allocation moves funds to a programme fund (e.g. *Kenya – Siaya 2027*) at a **locked FX rate**. USD is the reporting currency.
4. **Registry** and **Verify** produce a list of verified, eligible, approved beneficiaries for a programme cycle.
5. Finance creates a payout batch in **Pay** → risk screens it → **a second person approves** (maker-checker) → ledger reserves funds.
6. The payout saga sends each transfer to its rail, retries safely, takes the callback, and books *Reserved → Paid*, or releases the reserve.
7. Next morning, reconciliation matches the rail statement to the ledger. Any mismatch opens a case. Everything is visible in **Trace**.

```
 DONORS (cards, wallets, M-Pesa; GBP/USD/EUR/JPY/...)       BENEFICIARIES (M-Pesa, MTN, Airtel, Orange, bank)
        │                                                          ▲
        ▼                                                          │
 ┌──────────────┐   ┌────────────┐   ┌──────────────┐   ┌──────────────────┐
 │ INGRESS      │──▶│  LEDGER    │◀──│ EGRESS       │──▶│ Rail adapters    │
 │ Connect +    │   │ double-    │   │ Uplifta Pay  │   │ sandboxes +      │
 │ PayPal       │   │ entry, FX  │   │ saga         │   │ simulator        │
 └──────────────┘   └────────────┘   └──────────────┘   └──────────────────┘
        │                 ▲                 ▲                    │ callbacks +
        ▼                 │                 │                    ▼ statements
 ┌──────────────┐   ┌────────────┐   ┌──────────────┐   ┌──────────────────┐
 │ RISK / FRAUD │   │ TRACE      │   │ REGISTRY +   │   │ RECONCILIATION   │
 │ donor +      │   │ hash-      │   │ VERIFY (KYB) │   │ 3-way match      │
 │ beneficiary    │   │ chained    │   │              │   │                  │
 └──────────────┘   └────────────┘   └──────────────┘   └──────────────────┘
                                            ▲
                                    Uplifta Field (offline PWA)
```
