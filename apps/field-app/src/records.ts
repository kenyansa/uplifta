// What an officer takes down, and what the app knows about their work.
import type { Country } from "./checks.ts";

/** Where to work: what the registry lets this officer see. */
export interface Assignments {
  officerId: string;
  downloadedAt: string;
  programmes: {
    id: string;
    name: string;
    country: Country;
    areas: { id: string; name: string }[];
  }[];
}
export type AssignedProgramme = Assignments["programmes"][number];

/** A photo, signature or recording, kept under `file:<id>`. The hash proves which one it was. */
export interface KeptFile {
  id: string;
  type: string;
  bytes: number;
  sha256: string;
}

/** As the registry takes it. */
export interface Consent {
  language: string;
  method: "signature" | "audio";
  statement: string;
  evidence_sha256: string;
  given_at: string;
}
interface Common {
  programme_id: string;
  /** The phone's own time. The registry's is when it arrives, maybe days later. */
  recorded_at: string;
  evidence: KeptFile | null;
  photo: KeptFile | null;
  /** In metres, of the place. */
  gps_accuracy: number;
}
/** `body` is what `POST /programmes/:id/households` takes. */
export interface HouseholdRecord extends Common {
  kind: "household";
  body: {
    household_id: string;
    beneficiary_id: string;
    full_name: string;
    language: string;
    gps: string;
    members: number;
    consent: Consent;
  };
}
/** `body` is what `POST /programmes/:id/enrollments` takes. */
export interface EnrollmentRecord extends Common {
  kind: "enrollment";
  body: {
    enrollment_id: string;
    beneficiary_id: string;
    full_name: string;
    national_id: string;
    date_of_birth: string;
    gps: string;
    language: string;
    /** Only for somebody who was not counted. */
    consent?: Consent;
  };
}
export type FieldRecord = HouseholdRecord | EnrollmentRecord;

export const recordKey = (record: FieldRecord): string =>
  `record:${record.kind === "household" ? record.body.household_id : record.body.enrollment_id}`;

/** Half a form. It is saved with every change: opening the camera can end the app. */
export interface Draft {
  id: string;
  beneficiaryId: string;
  language: string;
  consent: Consent | null;
  evidence: KeptFile | null;
  fullName: string;
  members: string;
  nationalId: string;
  dateOfBirth: string;
  place: { gps: string; accuracy: number } | null;
  photo: KeptFile | null;
}
