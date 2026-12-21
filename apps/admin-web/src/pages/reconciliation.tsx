// Pay → Reconciliation (§8.5): the report, the queue of cases, and a day
// matched again on request.
import { useQuery } from "@tanstack/react-query";
import { Button, Card, DataTable, EmptyState, Input, Select, StatusBadge } from "@uplifta/ui";
import { useState } from "react";
import { Link } from "react-router";
import { useAction } from "../action.ts";
import { api, type ReconCase, type ReconReport } from "../api.ts";
import { shortId } from "../ids.ts";
import { FINANCE, hasRole } from "../modules.ts";
import { Amount, LINK, Page, Show, Who } from "../parts.tsx";
import { useSession } from "../session.tsx";
import {
  RAIL_NAMES,
  RECON_KIND,
  RECON_STATUS,
  count,
  day,
  moment,
  railName,
  text,
} from "../text.ts";

const words = text.recon;

export const CaseLink = ({ id }: { id: string }) => (
  <Link to={`/pay/reconciliation/${id}`} className={LINK}>
    {text.reconCase.name(shortId(id))}
  </Link>
);

function Report({ report }: { report: ReconReport }) {
  const open = report.open.reduce((sum, row) => sum + row.count, 0);
  const overdue = report.open.reduce((sum, row) => sum + row.overdue, 0);
  const ages = (["under_1_day", "1_to_3_days", "over_3_days"] as const).map((age) => ({
    age,
    count: report.open.filter((row) => row.age === age).reduce((sum, row) => sum + row.count, 0),
  }));
  return (
    <div className="grid gap-4 md:grid-cols-3">
      <Card title={words.rate}>
        {report.rails.length === 0 ? (
          <p>{words.rateNone}</p>
        ) : (
          <ul className="flex flex-col gap-2">
            {report.rails.map((rail) => (
              <li key={rail.rail} className="flex flex-col">
                <span className="text-sm font-semibold">{railName(rail.rail)}</span>
                <span>
                  <span className="text-2xl font-bold">
                    {rail.items === 0
                      ? "100%"
                      : `${(Math.floor((rail.matched * 1000) / rail.items) / 10).toString()}%`}
                  </span>{" "}
                  <span className="text-sm">{words.lines(rail.matched, rail.items)}</span>
                </span>
              </li>
            ))}
          </ul>
        )}
      </Card>
      <Card title={words.openCases}>
        <p className="text-2xl font-bold">{count(open)}</p>
        {overdue > 0 && <StatusBadge tone="danger">{words.overdue(overdue)}</StatusBadge>}
        <dl className="mt-3 grid grid-cols-2 gap-1 text-sm">
          {ages.map(({ age, count: n }) => (
            <div key={age} className="contents">
              <dt>{words.ages[age]}</dt>
              <dd className="text-end font-semibold">{count(n)}</dd>
            </div>
          ))}
        </dl>
      </Card>
      <Card title={words.atRisk}>
        {report.at_risk.length === 0 ? (
          <p>{words.atRiskNone}</p>
        ) : (
          <ul className="flex flex-col gap-1 text-xl font-bold">
            {report.at_risk.map((amount) => (
              <li key={amount.currency}>
                <Amount value={amount} />
              </li>
            ))}
          </ul>
        )}
      </Card>
    </div>
  );
}

function Queue({ cases, settled }: { cases: ReconCase[]; settled: boolean }) {
  return (
    <DataTable
      caption={settled ? words.settled : words.queue}
      rows={cases}
      rowKey={({ case_id }) => case_id}
      empty={
        settled ? (
          <EmptyState title={words.settledEmpty} />
        ) : (
          <EmptyState title={words.empty} description={words.emptyHint} />
        )
      }
      columns={[
        {
          key: "case",
          header: words.case,
          rowHeader: true,
          cell: ({ case_id }) => <CaseLink id={case_id} />,
        },
        { key: "kind", header: words.kind, cell: ({ kind }) => RECON_KIND[kind] },
        {
          key: "status",
          header: text.transfer.status,
          cell: ({ status }) => (
            <StatusBadge tone={RECON_STATUS[status].tone}>{RECON_STATUS[status].label}</StatusBadge>
          ),
        },
        {
          key: "amount",
          header: words.amount,
          align: "end",
          cell: ({ amount }) => <Amount value={amount} />,
        },
        { key: "rail", header: words.provider, cell: ({ rail }) => railName(rail) },
        { key: "day", header: words.day, cell: ({ day: on }) => day(on) },
        {
          key: "due",
          header: words.due,
          cell: ({ due_at, status }) =>
            status !== "resolved" && Date.parse(due_at) < Date.now() ? (
              <StatusBadge tone="danger">{moment(due_at)}</StatusBadge>
            ) : (
              moment(due_at)
            ),
        },
        {
          key: "owner",
          header: words.owner,
          cell: ({ owner }) => (owner === null ? words.nobody : <Who id={owner} />),
        },
      ]}
    />
  );
}

function MatchDay() {
  const [yesterday] = useState(() => new Date(Date.now() - 86_400_000).toISOString().slice(0, 10));
  const [rail, setRail] = useState("mpesa-ke");
  const [on, setOn] = useState(yesterday);
  const [done, setDone] = useState<string | null>(null);
  const match = useAction(
    (input: { rail: string; day: string }, key) => api.matchDay(input.rail, input.day, key),
    (result) => {
      setDone(words.matched(result));
    },
  );
  return (
    <Card title={words.match}>
      <form
        className="flex flex-col gap-4"
        onSubmit={(event) => {
          event.preventDefault();
          setDone(null);
          match.run({ rail, day: on });
        }}
      >
        <p>{words.matchLead}</p>
        <div className="flex flex-wrap items-end gap-4">
          <Select
            label={words.matchRail}
            value={rail}
            onChange={({ target }) => {
              setRail(target.value);
            }}
          >
            {Object.entries(RAIL_NAMES).map(([id, { name }]) => (
              <option key={id} value={id}>
                {name}
              </option>
            ))}
          </Select>
          <Input
            label={words.matchDay}
            type="date"
            value={on}
            max={yesterday}
            required
            onChange={({ target }) => {
              setOn(target.value);
            }}
          />
          <Button type="submit" pending={match.isPending}>
            {words.matchRun}
          </Button>
        </div>
        {done !== null && <p role="status">{done}</p>}
      </form>
    </Card>
  );
}

export function ReconciliationPage() {
  const { staff } = useSession();
  const [settled, setSettled] = useState(false);
  const report = useQuery({
    queryKey: ["recon-report"],
    queryFn: () => api.reconReport(),
    refetchInterval: 30_000,
  });
  const cases = useQuery({
    queryKey: ["recon-cases", settled],
    queryFn: () => api.reconCases(settled ? "resolved" : "unresolved"),
    refetchInterval: 15_000,
  });
  return (
    <Page title={words.title} lead={words.lead}>
      <Show query={report}>{(found) => <Report report={found} />}</Show>
      <div className="flex gap-2" role="group" aria-label={words.queue}>
        {([false, true] as const).map((which) => (
          <Button
            key={String(which)}
            variant={settled === which ? "primary" : "outline"}
            aria-pressed={settled === which}
            onClick={() => {
              setSettled(which);
            }}
          >
            {which ? words.show.resolved : words.show.unresolved}
          </Button>
        ))}
      </div>
      <Show query={cases}>{(found) => <Queue cases={found} settled={settled} />}</Show>
      {hasRole(staff, FINANCE) && <MatchDay />}
    </Page>
  );
}
