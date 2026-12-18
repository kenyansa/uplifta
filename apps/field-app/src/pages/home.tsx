import { Card, EmptyState, StatusBadge, buttonClass } from "@uplifta/ui";
import { Link } from "react-router";
import { useOpen } from "../field.tsx";
import { Page } from "../parts.tsx";
import type { AssignedProgramme, FieldRecord, HouseholdRecord } from "../records.ts";
import { useText } from "../text.ts";

const isHousehold = (record: FieldRecord): record is HouseholdRecord => record.kind === "household";

function Programme(props: { programme: AssignedProgramme; records: readonly FieldRecord[] }) {
  const { programme, records } = props;
  const text = useText();
  const enrolled = new Set(
    records.filter((r) => r.kind === "enrollment").map((r) => r.body.beneficiary_id),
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
            {[...counted].reverse().map(({ body }) => (
              <li
                key={body.household_id}
                className="flex flex-wrap items-center justify-between gap-2 py-2"
              >
                <span className="min-w-0">
                  <span className="block font-semibold wrap-anywhere">{body.full_name}</span>
                  <span className="block text-sm text-forest/75">{text.people(body.members)}</span>
                </span>
                {enrolled.has(body.beneficiary_id) ? (
                  <StatusBadge tone="success">{text.enrolled}</StatusBadge>
                ) : (
                  <Link
                    to={`/enroll/${programme.id}/${body.beneficiary_id}`}
                    aria-label={`${text.enroll}: ${body.full_name}`}
                    className={buttonClass("secondary")}
                  >
                    {text.enroll}
                  </Link>
                )}
              </li>
            ))}
            {[...others].reverse().map(({ body }) => (
              <li
                key={body.beneficiary_id}
                className="flex flex-wrap items-center justify-between gap-2 py-2"
              >
                <span className="font-semibold wrap-anywhere">{body.full_name}</span>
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
  const { assignments, records } = useOpen();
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
          records={records.filter((record) => record.programme_id === programme.id)}
        />
      ))}
    </Page>
  );
}
