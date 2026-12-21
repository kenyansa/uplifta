import { Card, EmptyState, StatusBadge, buttonClass } from "@uplifta/ui";
import { Link } from "react-router";
import { useOpen } from "../field.tsx";
import { Page } from "../parts.tsx";
import type { AssignedProgramme, FieldRecord, HouseholdRecord } from "../records.ts";
import { recordIdOf, type Outgoing, type Track } from "../sync.ts";
import { useText, type Text } from "../text.ts";

const HELD: Record<string, keyof Text> = {
  conflict: "heldConflict",
  late_correction: "heldLate",
  quarantined: "heldQuarantined",
};

/** What became of it: sent, waiting, held, refused, or asked to be corrected. */
function StateOf({ record, tracks, outbox }: { record: FieldRecord } & Lists) {
  const text = useText();
  const id = recordIdOf(record);
  const track = tracks.find((t) => t.recordId === id);
  const out = outbox.find((o) => o.recordId === id);
  const name = record.body.full_name;
  let state: { tone: "success" | "attention" | "danger"; label: string };
  if (out?.refused !== undefined) state = { tone: "danger", label: text.notTaken };
  else if (track !== undefined && track.held !== null) {
    const key = HELD[track.held.reason] ?? "heldOther";
    state = { tone: "attention", label: text[key] as string };
  } else if (track?.needsCorrection === true) {
    state = { tone: "attention", label: text.askedToCorrect };
  } else if (out !== undefined || track === undefined || track.revision === 0) {
    state = { tone: "attention", label: text.notSent };
  } else state = { tone: "success", label: text.sent };
  return (
    <span className="flex flex-wrap items-center gap-2">
      <StatusBadge tone={state.tone}>{state.label}</StatusBadge>
      {track?.done !== true && (
        <Link
          to={`/correct/${id}`}
          aria-label={`${text.correct}: ${name}, ${record.kind === "household" ? text.householdWord : text.enrollmentWord}`}
          className="text-sm font-semibold text-forest underline underline-offset-4"
        >
          {text.correct}
        </Link>
      )}
    </span>
  );
}
interface Lists {
  tracks: readonly Track[];
  outbox: readonly Outgoing[];
}

const isHousehold = (record: FieldRecord): record is HouseholdRecord => record.kind === "household";

function Programme(
  props: { programme: AssignedProgramme; records: readonly FieldRecord[] } & Lists,
) {
  const { programme, records, tracks, outbox } = props;
  const text = useText();
  const enrolled = new Map(
    records.filter((r) => r.kind === "enrollment").map((r) => [r.body.beneficiary_id, r]),
  );
  const counted = records.filter(isHousehold);
  const others = records.filter(
    (r) =>
      r.kind === "enrollment" &&
      !counted.some((h) => h.body.beneficiary_id === r.body.beneficiary_id),
  );
  return (
    <Card title={programme.name}>
      <div className="flex flex-col gap-4">
        <p className="text-sm text-forest/75">
          {programme.areas.length === 0
            ? text.noAreas
            : programme.areas.map(({ name }) => name).join(", ")}
        </p>
        <div className="flex flex-col gap-2">
          <Link to={`/count/${programme.id}`} className={buttonClass()}>
            {text.countHousehold}
          </Link>
          <Link to={`/enroll/${programme.id}`} className={buttonClass("outline")}>
            {text.enrollOther}
          </Link>
        </div>
        <h3 className="font-bold">{text.onThisPhone}</h3>
        {records.length === 0 ? (
          <p className="text-sm text-forest/75">{text.nothingYet}</p>
        ) : (
          <ul className="flex flex-col divide-y divide-forest/15">
            {[...counted].reverse().map((record) => (
              <li
                key={record.body.household_id}
                className="flex flex-wrap items-center justify-between gap-2 py-2"
              >
                <span className="flex min-w-0 flex-col gap-1">
                  <span className="block font-semibold wrap-anywhere">{record.body.full_name}</span>
                  <span className="block text-sm text-forest/75">
                    {text.people(record.body.members)}
                  </span>
                  <StateOf record={record} tracks={tracks} outbox={outbox} />
                </span>
                {enrolled.has(record.body.beneficiary_id) ? (
                  <span className="flex flex-col items-end gap-1">
                    <StatusBadge tone="success">{text.enrolled}</StatusBadge>
                    <StateOf
                      record={enrolled.get(record.body.beneficiary_id) ?? record}
                      tracks={tracks}
                      outbox={outbox}
                    />
                  </span>
                ) : (
                  <Link
                    to={`/enroll/${programme.id}/${record.body.beneficiary_id}`}
                    aria-label={`${text.enroll}: ${record.body.full_name}`}
                    className={buttonClass("secondary")}
                  >
                    {text.enroll}
                  </Link>
                )}
              </li>
            ))}
            {[...others].reverse().map((record) => (
              <li
                key={record.body.beneficiary_id}
                className="flex flex-wrap items-center justify-between gap-2 py-2"
              >
                <span className="flex min-w-0 flex-col gap-1">
                  <span className="font-semibold wrap-anywhere">{record.body.full_name}</span>
                  <StateOf record={record} tracks={tracks} outbox={outbox} />
                </span>
                <StatusBadge tone="success">{text.enrolled}</StatusBadge>
              </li>
            ))}
          </ul>
        )}
      </div>
    </Card>
  );
}

export function Home() {
  const { assignments, records, tracks, outbox } = useOpen();
  const text = useText();
  const programmes = assignments?.programmes ?? [];
  return (
    <Page title={text.myWork}>
      {programmes.length === 0 && (
        <EmptyState
          title={text.noAssignments}
          description={text.noAssignmentsHint}
          action={
            <Link to="/sync" className={buttonClass()}>
              {text.sync}
            </Link>
          }
        />
      )}
      {programmes.map((programme) => (
        <Programme
          key={programme.id}
          programme={programme}
          tracks={tracks}
          outbox={outbox}
          records={records.filter((record) => record.programme_id === programme.id)}
        />
      ))}
    </Page>
  );
}
