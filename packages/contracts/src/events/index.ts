import { createRegistry } from "../event.ts";
import { AllocationMadeV1, AllocationReversedV1 } from "./allocation.ts";
import { AuditRecordedV1 } from "./audit.ts";
import {
  DonationDisputeClosedV1,
  DonationDisputedV1,
  DonationPaymentDeclinedV1,
  DonationRefundFailedV1,
  DonationRefundedV1,
  DonationSucceededV1,
  DonationSucceededV2,
  DonationSucceededV3,
} from "./donation.ts";
import { GrievanceChangedV1 } from "./grievance.ts";
import { LedgerEntryPostedV1 } from "./ledger.ts";
import {
  PayoutBatchChangedV1,
  PayoutTransferChangedV1,
  PayoutTransferChangedV2,
  PayoutTransferChangedV3,
} from "./payout.ts";
import {
  BeneficiaryChangedV1,
  BeneficiaryEnrolledV1,
  BeneficiaryEnrolledV2,
  PayoutNumberRegisteredV1,
  PhotoCheckedV1,
} from "./registry.ts";
import { ReconCaseChangedV1, ReconRunCompletedV1 } from "./recon.ts";
import { RiskCaseChangedV1, RiskDecisionMadeV1 } from "./risk.ts";

export {
  AllocationMadeV1,
  AllocationReversedV1,
  AuditRecordedV1,
  BeneficiaryChangedV1,
  BeneficiaryEnrolledV1,
  BeneficiaryEnrolledV2,
  DonationDisputeClosedV1,
  DonationDisputedV1,
  DonationPaymentDeclinedV1,
  DonationRefundFailedV1,
  DonationRefundedV1,
  DonationSucceededV1,
  DonationSucceededV2,
  DonationSucceededV3,
  GrievanceChangedV1,
  LedgerEntryPostedV1,
  PayoutBatchChangedV1,
  PayoutNumberRegisteredV1,
  PayoutTransferChangedV1,
  PayoutTransferChangedV2,
  PayoutTransferChangedV3,
  PhotoCheckedV1,
  ReconCaseChangedV1,
  ReconRunCompletedV1,
  RiskCaseChangedV1,
  RiskDecisionMadeV1,
};

/** Everything on donation.events, for those who read it. */
export const donationEvents = createRegistry([
  DonationSucceededV1,
  DonationSucceededV2,
  DonationSucceededV3,
  DonationRefundedV1,
  DonationRefundFailedV1,
  DonationDisputedV1,
  DonationDisputeClosedV1,
  DonationPaymentDeclinedV1,
]);
export { giftRestriction } from "./donation.ts";
export { ledgerLines } from "./ledger.ts";
export { beneficiaryStatus } from "./registry.ts";
export { grievanceKind, grievanceStatus } from "./grievance.ts";
export { fraudCaseStatus } from "./risk.ts";
export { reconCaseKind, reconCaseStatus } from "./recon.ts";
export { payoutBatchStatus, payoutTransferStatus } from "./payout.ts";

/** Every event Uplifta knows. Add a definition here when it is created. */
export const events = createRegistry([
  ...donationEvents.definitions,
  AllocationMadeV1,
  AllocationReversedV1,
  LedgerEntryPostedV1,
  AuditRecordedV1,
  RiskDecisionMadeV1,
  RiskCaseChangedV1,
  BeneficiaryChangedV1,
  BeneficiaryEnrolledV1,
  BeneficiaryEnrolledV2,
  PhotoCheckedV1,
  PayoutNumberRegisteredV1,
  PayoutBatchChangedV1,
  PayoutTransferChangedV1,
  PayoutTransferChangedV2,
  PayoutTransferChangedV3,
  GrievanceChangedV1,
  ReconCaseChangedV1,
  ReconRunCompletedV1,
]);
