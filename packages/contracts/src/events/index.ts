import { createRegistry } from "../event.ts";
import { AuditRecordedV1 } from "./audit.ts";
import { DonationSucceededV1, DonationSucceededV2 } from "./donation.ts";
import { LedgerEntryPostedV1 } from "./ledger.ts";

export { AuditRecordedV1, DonationSucceededV1, DonationSucceededV2, LedgerEntryPostedV1 };
export { giftRestriction } from "./donation.ts";
export { ledgerLines } from "./ledger.ts";

/** Every event Uplifta knows. Add a definition here when it is created. */
export const events = createRegistry([
  DonationSucceededV1,
  DonationSucceededV2,
  LedgerEntryPostedV1,
  AuditRecordedV1,
]);
