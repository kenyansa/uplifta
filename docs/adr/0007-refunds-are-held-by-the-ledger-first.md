# ADR-0007: Hold a refund in the ledger before asking the gateway for it

- **Status:** Accepted
- **Date:** 2026-12-16
- **Spec:** CLAUDE.md §6.1 ING-7, §7 LED-8, D23 (replaces D20 and D22 for refunds)

## Context

A gift is allocated to a programme within seconds (PLAN 1.8), and from then on payouts may use it. Until now `donation-svc` asked PayPal for a refund first and the ledger heard of it afterwards. If the gift was with a programme, the ledger refused the entry (D22): the donor had their money, the books said the programme did, and a person had to sort it out.

The owner set the rules for who may have a gift back, by how far it has come. They only hold if a refund and a payout can never take the same money at the same moment.

One thing is missing for those rules. A programme's fund is one pool. It cannot say whose dollar a payout used, so "has this gift been disbursed?" has no answer yet.

## Decision

1. **Hold, then refund.** `donation-svc` marks the gift `refund_pending` and asks the ledger for a hold. Only when the ledger has confirmed it does `donation-svc` ask the gateway. The hold is repeated with the same id until the answer is known.
2. **The hold is one transaction.** It locks the gift, then the programme's fund: the same row a payout reservation locks. It takes the gift back from its programmes, at the rate it was allocated at, and moves it to `refund_clearing`. All of it, or nothing.
3. **Oldest first.** Payouts use a programme's gifts in the order they were allocated. A gift's `disbursement` is:
   - `not_started` while the fund still holds it and everything that came after it;
   - `disbursed` when all of it has been paid out;
   - `pending` in between, also when only part of it has been reserved.
4. **Who may have it back:**

   | The gift is              | Donor                                                                 | Finance (`finance_approver`)                                     |
   | ------------------------ | --------------------------------------------------------------------- | ---------------------------------------------------------------- |
   | with no programme        | at once, for `REFUND_WINDOW_HOURS` (48) after giving; then on request | at once                                                          |
   | allocated, `not_started` | at once                                                               | at once                                                          |
   | `pending` or `disbursed` | on request, with the choice to let it help elsewhere                  | only with `override_disbursed`, a reason and a `coverage_source` |

   "On request" makes a refund request, `pending_admin_review`, that finance approves by refunding the gift or declines with a reason.

5. **The reserve pays for what is gone.** With an override, the part that beneficiaries have comes from `general_reserve`, which is the organisation's own money and never below zero. The beneficiaries keep theirs, and the allocation stands.
6. **Nothing is rewritten.** A reversed allocation is a new row in `allocation_reversals`. The books get new entries:

   | When                        | Debit                                                          | Credit                                         |
   | --------------------------- | -------------------------------------------------------------- | ---------------------------------------------- |
   | De-allocation               | `programme_fund`                                               | `unallocated_donations`, through `fx_clearing` |
   | Hold                        | `unallocated_donations`, or `general_reserve` for what is gone | `refund_clearing`                              |
   | The gateway has refunded it | `refund_clearing`                                              | `gateway_receivable`                           |
   | and kept its fee            | `fee_adjustments`                                              | `processing_fees`                              |
   | The gateway refused         | `refund_clearing`                                              | where it came from                             |

## Consequences

**Easier**

- The books and the gateway agree, also when a payout and a refund race.
- Finance sees what refunds cost in fees, apart from what raising money costs.
- Every donor can be told how far their gift has come.

**Harder, and what we must do about it**

- No refunds while the ledger is down. They wait as `refund_pending` and go on by themselves.
- Asking the ledger is a synchronous call that changes state, as a payout's reservation already is. Everything after it travels by event.
- "Oldest first" is a rule about bookkeeping. No one can say which donor's dollar a family really got, so Connect must not claim more than that.
- A gift whose programme has started paying is soon out of reach. That is the point, but donors need to hear it before they give.
- `general_reserve` starts empty. `recon-svc` books the organisation's own money into it from the bank statement (PLAN 4.1); until then every override is refused for lack of funds.
- The donor's wish to help elsewhere is recorded and shown to finance. Nothing carries it out yet: the money is with beneficiaries, so it would have to come from the reserve too.
- **Disputes keep rule D22.** PayPal takes that money without asking us, so there is nothing to hold first. The ledger still refuses a dispute of an allocated gift, for a person to see to.

## Alternatives considered

- **Refund first, correct the books later.** What we had. Rejected: a payout can use the money in between.
- **Mark each payout with the gifts that paid for it.** Exact, but thousands of links for every batch, and the choice of gifts would still be arbitrary.
- **Share each payout over all gifts in the fund.** Then every gift is partly disbursed after the first payout, and none could go back.
- **Wait some days before allocating.** Simple, but it keeps money from families to spare us a rare case.
