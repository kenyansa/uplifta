import { useQuery } from "@tanstack/react-query";
import { Button, Card, DataTable, EmptyState, Select, useToast } from "@uplifta/ui";
import { useState } from "react";
import { useAction } from "../action.ts";
import { api, type Country, type Stop, type StopKind } from "../api.ts";
import { STOP_PAYOUTS, covers, hasRole, mayApprove } from "../modules.ts";
import { AskWhy, Page, ReasonInput, Show, Who } from "../parts.tsx";
import { useProgrammeNames } from "../programmes.ts";
import { useSession } from "../session.tsx";
import { COUNTRY_NAMES, RAIL_NAMES, moment, railName, text } from "../text.ts";

function Lift({ stop }: { stop: Stop }) {
  const words = text.stops;
  const toast = useToast();
  const lift = useAction(
    (input: { reason: string }, key) => api.lift(stop.stop_id, input.reason, key),
    () => {
      toast({ tone: "success", title: words.lifted });
    },
  );
  return (
    <AskWhy
      label={words.lift}
      question={words.liftReason}
      size="sm"
      pending={lift.isPending}
      onAnswer={(reason) => {
        lift.run({ reason });
      }}
    />
  );
}

function NewStop() {
  const words = text.stops;
  const toast = useToast();
  const { staff } = useSession();
  const names = useProgrammeNames();
  const [kind, setKind] = useState<StopKind>("programme");
  const [subject, setSubject] = useState("");
  const [reason, setReason] = useState("");
  const stop = useAction(
    (input: { kind: StopKind; subject: string; reason: string }, key) => api.stop(input, key),
    () => {
      setSubject("");
      setReason("");
      toast({ tone: "attention", title: words.stopped });
    },
  );
  // Only where they work: anything else is refused.
  const subjects: Record<StopKind, readonly (readonly [string, string])[]> = {
    programme: [...names],
    country: (Object.entries(COUNTRY_NAMES) as [Country, string][]).filter(([country]) =>
      covers(staff.countries, country),
    ),
    rail: Object.entries(RAIL_NAMES)
      .filter(([, { country }]) => covers(staff.countries, country))
      .map(([rail, { name }]) => [rail, name]),
  };
  return (
    <Card title={words.new}>
      <form
        className="flex max-w-xl flex-col gap-4"
        onSubmit={(event) => {
          event.preventDefault();
          stop.run({ kind, subject, reason: reason.trim() });
        }}
      >
        <Select
          label={words.kind}
          value={kind}
          onChange={({ target }) => {
            setKind(target.value as StopKind);
            setSubject("");
          }}
        >
          {Object.entries(words.kinds).map(([value, label]) => (
            <option key={value} value={value}>
              {label}
            </option>
          ))}
        </Select>
        <Select
          label={words.subject}
          value={subject}
          required
          onChange={({ target }) => {
            setSubject(target.value);
          }}
        >
          <option value="">{words.choose}</option>
          {subjects[kind].map(([value, label]) => (
            <option key={value} value={value}>
              {label}
            </option>
          ))}
        </Select>
        <ReasonInput label={words.why} value={reason} onChange={setReason} />
        <div>
          <Button type="submit" variant="danger" pending={stop.isPending}>
            {words.button}
          </Button>
        </div>
      </form>
    </Card>
  );
}

export function StopsPage() {
  const words = text.stops;
  const { staff } = useSession();
  const names = useProgrammeNames();
  const stops = useQuery({ queryKey: ["stops"], queryFn: api.stops, refetchInterval: 5000 });
  const nameOf = ({ kind, subject }: Stop) =>
    ({
      programme: () => names.get(subject) ?? subject,
      country: () => COUNTRY_NAMES[subject as Country],
      rail: () => railName(subject),
    })[kind]();
  return (
    <Page title={words.title} lead={words.lead}>
      <Show query={stops}>
        {(found) => (
          <DataTable
            caption={words.table}
            rows={found}
            rowKey={({ stop_id }) => stop_id}
            empty={<EmptyState title={words.empty} description={words.emptyHint} />}
            columns={[
              { key: "what", header: words.what, rowHeader: true, cell: nameOf },
              { key: "reason", header: words.reason, cell: ({ reason }) => reason },
              {
                key: "by",
                header: words.by,
                cell: ({ stopped_by }) => <Who id={stopped_by} />,
              },
              {
                key: "at",
                header: words.at,
                cell: ({ stopped_at }) => (
                  <span className="whitespace-nowrap">{moment(stopped_at)}</span>
                ),
              },
              ...(mayApprove(staff)
                ? [{ key: "lift", header: words.lift, cell: (stop: Stop) => <Lift stop={stop} /> }]
                : []),
            ]}
          />
        )}
      </Show>
      {hasRole(staff, STOP_PAYOUTS) && <NewStop />}
    </Page>
  );
}
