// Counting a household, and enrolling whoever is paid for it. Every change is
// kept at once as an encrypted draft, so a closed app loses nothing.
import { Button, Card, Input, StatusBadge, buttonClass, useToast } from "@uplifta/ui";
import { useEffect, useRef, useState } from "react";
import { useNavigate, useParams } from "react-router";
import { isBirthDate, isHouseholdSize, isName, isNationalId } from "../checks.ts";
import { ConsentStep } from "../consent.tsx";
import { useField, useOpen } from "../field.tsx";
import { newId } from "../ids.ts";
import { findPlace, sha256, shrink } from "../media.ts";
import { KeptMedia, Note, Page } from "../parts.tsx";
import type {
  AssignedProgramme,
  Draft,
  FieldRecord,
  HouseholdRecord,
  KeptFile,
} from "../records.ts";
import type { Safe } from "../safe.ts";
import { recordIdOf } from "../sync.ts";
import { SPOKEN, STATEMENT, useText } from "../text.ts";

type Kind = FieldRecord["kind"];
/** A home can be told from its neighbours within this. */
const EXACT_METRES = 50;

async function keepFile(safe: Safe, blob: Blob): Promise<KeptFile> {
  const bytes = await blob.arrayBuffer();
  const id = newId();
  await safe.putBytes(`file:${id}`, bytes);
  return { id, type: blob.type, bytes: bytes.byteLength, sha256: await sha256(bytes) };
}

/** A record as it was saved, to be corrected. Its id stays: it is the same record. */
const draftOf = (record: FieldRecord): Draft => ({
  id: recordIdOf(record),
  beneficiaryId: record.body.beneficiary_id,
  language: record.body.language,
  consent: record.body.consent ?? null,
  evidence: record.evidence,
  fullName: record.body.full_name,
  members: record.kind === "household" ? String(record.body.members) : "",
  nationalId: record.kind === "enrollment" ? record.body.national_id : "",
  dateOfBirth: record.kind === "enrollment" ? record.body.date_of_birth : "",
  place: { gps: record.body.gps, accuracy: record.gps_accuracy },
  photo: record.photo,
});

/** A new record of this kind, or, without one, a correction of the record in the address. */
export function Register({ kind: newKind }: { kind?: Kind }) {
  const params = useParams();
  const { safe, assignments, records } = useOpen();
  const text = useText();
  const existing =
    params["record"] === undefined
      ? undefined
      : records.find((record) => recordIdOf(record) === params["record"]);
  const kind = existing?.kind ?? newKind ?? "household";
  const programmeId = existing?.programme_id ?? params["programme"] ?? "";
  const beneficiary = existing?.body.beneficiary_id ?? params["beneficiary"];
  const key =
    existing === undefined
      ? `draft:${kind}:${programmeId}:${beneficiary ?? ""}`
      : `draft:correct:${recordIdOf(existing)}`;
  const [loaded, setLoaded] = useState<{ key: string; draft: Draft } | null>(null);

  const programme = assignments?.programmes.find(({ id }) => id === programmeId);
  const household = records.find(
    (record): record is HouseholdRecord =>
      record.kind === "household" && record.body.beneficiary_id === beneficiary,
  );
  const country = programme?.country;
  useEffect(() => {
    if (country === undefined) return;
    let current = true;
    void safe.get(key).then((found) => {
      const fresh: Draft =
        existing !== undefined
          ? draftOf(existing)
          : {
              id: newId(),
              beneficiaryId: household?.body.beneficiary_id ?? newId(),
              language: household?.body.language ?? SPOKEN[country][0],
              consent: null,
              evidence: null,
              fullName: household?.body.full_name ?? "",
              members: "",
              nationalId: "",
              dateOfBirth: "",
              place: null,
              photo: null,
            };
      if (current) setLoaded({ key, draft: (found as Draft | undefined) ?? fresh });
    });
    return () => {
      current = false;
    };
  }, [safe, key, country, household, existing]);

  const title =
    existing !== undefined
      ? text.correctTitle
      : kind === "household"
        ? text.countHousehold
        : text.enrollTitle;
  const missing =
    existing === undefined ? params["beneficiary"] !== undefined && household === undefined : false;
  if (
    programme === undefined ||
    missing ||
    (params["record"] !== undefined && existing === undefined)
  ) {
    return (
      <Page title={title}>
        <Note tone="danger">{text.unknownProgramme}</Note>
      </Page>
    );
  }
  return (
    <Page title={title}>
      <p className="text-forest/75">{programme.name}</p>
      {loaded?.key === key && (
        <Form
          key={loaded.draft.id}
          kind={kind}
          programme={programme}
          counted={household !== undefined || existing !== undefined}
          draftKey={key}
          first={loaded.draft}
          keep={[existing?.photo?.id, existing?.evidence?.id].filter((id) => id !== undefined)}
        />
      )}
    </Page>
  );
}

function Form(props: {
  kind: Kind;
  programme: AssignedProgramme;
  /** They agreed when they were counted. */
  counted: boolean;
  draftKey: string;
  first: Draft;
  /** Files of the record being corrected: what was sent with it is not taken back. */
  keep: readonly string[];
}) {
  const { kind, programme, counted, draftKey } = props;
  const kept = new Set(props.keep);
  const { keep } = useField();
  const { safe } = useOpen();
  const text = useText();
  const toast = useToast();
  const navigate = useNavigate();
  const [draft, setDraft] = useState(props.first);
  const [checked, setChecked] = useState(false);
  const [notKept, setNotKept] = useState(false);
  const [busy, setBusy] = useState<"place" | "photo" | "save" | null>(null);
  const [failed, setFailed] = useState<"place" | "photo" | null>(null);
  // One after the other, or an older draft could be written over a newer one.
  const writing = useRef<Promise<unknown>>(Promise.resolve());
  const latest = useRef(props.first);

  const inTurn = (write: () => Promise<void>): Promise<void> => {
    const turn = writing.current.then(write);
    writing.current = turn.catch(() => undefined);
    return turn;
  };
  const change = (fields: Partial<Draft>) => {
    const next = { ...latest.current, ...fields };
    latest.current = next;
    setDraft(next);
    inTurn(() => safe.put(draftKey, next)).then(
      () => {
        setNotKept(false);
      },
      () => {
        setNotKept(true);
      },
    );
  };
  const filesOf = (of: Draft) =>
    [of.evidence, of.photo]
      .filter((file) => file !== null && !kept.has(file.id))
      .map((file) => `file:${file?.id ?? ""}`);

  /** Nothing of it stays on the phone. */
  const discard = async () => {
    await inTurn(() => safe.remove([draftKey, ...filesOf(latest.current)]));
    await navigate("/");
  };
  const agree = async (method: "signature" | "audio", blob: Blob) => {
    try {
      const evidence = await keepFile(safe, blob);
      change({
        evidence,
        consent: {
          language: latest.current.language,
          method,
          statement: STATEMENT,
          evidence_sha256: evidence.sha256,
          given_at: new Date().toISOString(),
        },
      });
    } catch {
      setNotKept(true);
    }
  };
  const locate = async () => {
    setBusy("place");
    setFailed(null);
    try {
      change({ place: await findPlace() });
    } catch {
      setFailed("place");
    }
    setBusy(null);
  };
  const photograph = async (photo: File | undefined) => {
    if (photo === undefined) return;
    setBusy("photo");
    setFailed(null);
    try {
      const small = await shrink(photo);
      const before = latest.current.photo;
      change({ photo: await keepFile(safe, small) });
      if (before !== null && !kept.has(before.id)) {
        await inTurn(() => safe.remove([`file:${before.id}`]));
      }
    } catch {
      setFailed("photo");
    }
    setBusy(null);
  };

  const wrong = {
    fullName: !isName(draft.fullName),
    members: kind === "household" && !isHouseholdSize(draft.members),
    nationalId: kind === "enrollment" && !isNationalId(draft.nationalId, programme.country),
    dateOfBirth: kind === "enrollment" && !isBirthDate(draft.dateOfBirth),
    place: draft.place === null,
  };
  const save = async () => {
    setChecked(true);
    const { place, consent } = draft;
    if (Object.values(wrong).includes(true) || place === null) return;
    const common = {
      programme_id: programme.id,
      recorded_at: new Date().toISOString(),
      evidence: draft.evidence,
      photo: draft.photo,
      gps_accuracy: place.accuracy,
    };
    const person = {
      beneficiary_id: draft.beneficiaryId,
      full_name: draft.fullName.trim().replace(/\s+/g, " "),
      language: draft.language,
      gps: place.gps,
    };
    let record: FieldRecord;
    if (kind === "enrollment") {
      record = {
        kind,
        ...common,
        body: {
          ...person,
          enrollment_id: draft.id,
          national_id: draft.nationalId.trim(),
          date_of_birth: draft.dateOfBirth,
          ...(consent === null ? {} : { consent }),
        },
      };
    } else {
      if (consent === null) return;
      record = {
        kind,
        ...common,
        body: {
          ...person,
          household_id: draft.id,
          members: Number(draft.members),
          consent,
        },
      };
    }
    setBusy("save");
    try {
      await inTurn(() => keep(record, draftKey));
      // Without the name: the message outlasts the page, and the lock.
      toast({ tone: "success", title: text.saved });
      await navigate("/");
    } catch {
      setNotKept(true);
      setBusy(null);
    }
  };

  if (!counted && draft.consent === null) {
    return (
      <>
        {notKept && <Note tone="danger">{text.notKept}</Note>}
        <ConsentStep
          languages={SPOKEN[programme.country]}
          language={draft.language}
          onLanguage={(language) => {
            change({ language });
          }}
          onGiven={(method, evidence) => void agree(method, evidence)}
          onRefused={() => void discard()}
        />
      </>
    );
  }
  const show = (is: boolean, message: string) => (checked && is ? message : undefined);
  return (
    <>
      <Card title={text.consent} headingLevel={2}>
        <div className="flex flex-col gap-3">
          <div>
            <StatusBadge tone="success">{text.consentGiven}</StatusBadge>
          </div>
          {counted && <p className="text-sm">{text.consentBefore}</p>}
          {draft.evidence !== null && (
            <KeptMedia
              safe={safe}
              file={draft.evidence}
              alt={draft.consent?.method === "audio" ? text.byVoice : text.bySignature}
            />
          )}
        </div>
      </Card>
      <Card title={text.details}>
        <form
          noValidate
          autoComplete="off"
          className="flex flex-col gap-5"
          onSubmit={(event) => {
            event.preventDefault();
            void save();
          }}
        >
          <Input
            label={text.fullName}
            hint={text.fullNameHint}
            autoComplete="off"
            maxLength={200}
            value={draft.fullName}
            error={show(wrong.fullName, text.nameWrong)}
            onChange={(event) => {
              change({ fullName: event.target.value });
            }}
          />
          {kind === "household" ? (
            <Input
              label={text.members}
              inputMode="numeric"
              autoComplete="off"
              value={draft.members}
              error={show(wrong.members, text.membersWrong)}
              onChange={(event) => {
                change({ members: event.target.value });
              }}
            />
          ) : (
            <>
              <Input
                label={text.nationalId}
                autoComplete="off"
                maxLength={40}
                value={draft.nationalId}
                error={show(wrong.nationalId, text.nationalIdWrong)}
                onChange={(event) => {
                  change({ nationalId: event.target.value });
                }}
              />
              <Input
                label={text.birthDate}
                type="date"
                autoComplete="off"
                value={draft.dateOfBirth}
                error={show(wrong.dateOfBirth, text.birthDateWrong)}
                onChange={(event) => {
                  change({ dateOfBirth: event.target.value });
                }}
              />
            </>
          )}
          <div className="flex flex-col gap-2">
            <h3 className="text-sm font-semibold">{text.place}</h3>
            {draft.place !== null && (
              <div>
                {" "}
                <StatusBadge tone={draft.place.accuracy <= EXACT_METRES ? "success" : "attention"}>
                  {text.placeFound(draft.place.accuracy)}
                </StatusBadge>
              </div>
            )}
            {draft.place !== null && draft.place.accuracy > EXACT_METRES && (
              <p className="text-sm">{text.placeRough}</p>
            )}
            {failed === "place" && <Note tone="danger">{text.placeFailed}</Note>}
            {checked && wrong.place && failed !== "place" && (
              <Note tone="danger">{text.placeWrong}</Note>
            )}
            <Button variant="outline" pending={busy === "place"} onClick={() => void locate()}>
              {busy === "place" ? text.finding : text.findPlace}
            </Button>
          </div>
          <div className="flex flex-col gap-2">
            <h3 className="text-sm font-semibold">
              {kind === "household" ? text.photo : text.photoPerson}
            </h3>
            <p id="photo-hint" className="text-sm text-forest/75">
              {text.photoHint}
            </p>
            {failed === "photo" && <Note tone="danger">{text.photoFailed}</Note>}
            {/* The browser's own button speaks the browser's language. */}
            <label
              className={`${buttonClass("outline")} has-focus-visible:outline-2 has-focus-visible:outline-offset-2`}
            >
              <input
                type="file"
                accept="image/*"
                capture="environment"
                aria-describedby="photo-hint"
                disabled={busy === "photo"}
                className="sr-only"
                onChange={(event) => void photograph(event.target.files?.[0])}
              />
              {text.takePhoto}
            </label>
            {draft.photo !== null && (
              <>
                <KeptMedia safe={safe} file={draft.photo} alt={text.photoAlt} />
                <p className="text-sm tabular-nums">{Math.ceil(draft.photo.bytes / 1024)} KB</p>
                <Button
                  variant="outline"
                  size="sm"
                  onClick={() => {
                    const { photo } = draft;
                    change({ photo: null });
                    if (photo !== null) void inTurn(() => safe.remove([`file:${photo.id}`]));
                  }}
                >
                  {text.removePhoto}
                </Button>
              </>
            )}
          </div>
          {notKept && <Note tone="danger">{text.notKept}</Note>}
          <Button type="submit" pending={busy === "save"} disabled={busy !== null}>
            {text.save}
          </Button>
          <Button variant="outline" onClick={() => void discard()}>
            {text.startOver}
          </Button>
        </form>
      </Card>
    </>
  );
}
