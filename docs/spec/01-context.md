> Part of the Uplifta spec. [CLAUDE.md](../../CLAUDE.md) holds the always-on rules and the index. Section numbers never change.

## 1. Why this system is consequential

A bug here is not a broken page. It is a family that does not get paid, gets paid twice, or gets paid to a fraudster. Lessons from the domain shape every requirement below:

- **Fraud follows reduced verification.** In real programs, cutting in-person beneficiary contact (DRC, Malawi) lined up with higher fraud. A shortcut that let *staff* register SIM cards for beneficiaries enabled a large insider fraud. → Separation of duties, independent verification and audit trails are not optional.
- **The target fraud-loss rate is < 0.5% of disbursed value.** Uplifta must be able to *measure* this, not just claim it.
- **Scale jumps ~10x** (hundreds of millions → billions of dollars a year). No "spreadsheet as database": one ledger, one registry, a standard program design.
- **Disaster response target: cash in hand within 5 days of a crisis.** A new program is configuration, not a code change.
- **Beneficiaries first.** When beneficiary experience and operational convenience conflict, the beneficiary wins: clear SMS in their language, no fees deducted from the transfer, a working grievance channel.
- **Census before payment.** A pre-program census stops outsiders moving in to qualify.
- **Governments can suspend programs.** A program must pause instantly and resume cleanly, with nothing stuck half-sent.
