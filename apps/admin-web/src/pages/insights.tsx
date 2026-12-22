// Insights (§10, D47): figures from insights-svc's read models, for every
// staff role, within the countries they work in. No personal data.
import { useQuery } from "@tanstack/react-query";
import { Card, DataTable, EmptyState, StatusBadge } from "@uplifta/ui";
import type { ReactNode } from "react";
import { api, type Dashboard } from "../api.ts";
import { shortId } from "../ids.ts";
import { covers } from "../modules.ts";
import { Amount, Page, Show } from "../parts.tsx";
import { useProgrammeNames } from "../programmes.ts";
import { useSession } from "../session.tsx";
import { COUNTRY_NAMES, count, railName, text } from "../text.ts";

const words = text.insights;
type PageId = "insights-programmes" | "insights-payouts" | "insights-money" | "insights-risk";

function Insights({ page, children }: { page: PageId; children: (d: Dashboard) => ReactNode }) {
  const { staff } = useSession();
  const dashboard = useQuery({ queryKey: ["insights"], queryFn: api.dashboard, staleTime: 15_000 });
  const everywhere = covers(staff.countries, "*");
  return (
    <Page
      title={text.pages[page].name}
      lead={
        <>
          {text.pages[page].about}{" "}
          {dashboard.data !== undefined && words.updated(dashboard.data.updated_at)}
          {!everywhere && <> {words.yourScope}</>}
        </>
      }
    >
      <Show query={dashboard}>{children}</Show>
    </Page>
  );
}

/** A label and a number, the number large (a stat tile). */
const Tile = ({ label, value, hint }: { label: string; value: ReactNode; hint?: string }) => (
  <Card title={label}>
    <p className="text-3xl font-semibold">{value}</p>
    {hint !== undefined && <p className="mt-1 text-sm">{hint}</p>}
  </Card>
);

/**
 * A share as a bar on a track of the same colour (a meter), with its figure
 * beside it in text: the bar is never the only way to read it.
 */
const Meter = ({ share, label }: { share: number | null; label: string }) =>
  share === null ? (
    <span>{text.none}</span>
  ) : (
    <div className="flex items-center gap-3">
      <div
        role="meter"
        aria-label={label}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={Math.round(share * 100)}
        className="h-2 w-32 shrink-0 rounded-full bg-sage/20"
      >
        {share > 0 && (
          <div
            className="h-2 rounded-full bg-sage"
            style={{ width: `${String(Math.min(share, 1) * 100)}%` }}
          />
        )}
      </div>
      <span className="font-semibold tabular-nums">{words.rate(share)}</span>
    </div>
  );

const STAGES = ["censused", "enrolled", "verified", "approved", "paid"] as const;

/** One programme's stages as bars on one baseline, each with its count. */
function Funnel({ programme, name }: { programme: Dashboard["programmes"][number]; name: string }) {
  const most = Math.max(programme.censused, 1);
  return (
    <Card title={words.funnelOf(name)}>
      <ol className="flex flex-col gap-2">
        {STAGES.map((stage) => (
          <li key={stage} className="grid grid-cols-[7rem_1fr_4rem] items-center gap-3">
            <span className="text-sm">{words.stages[stage]}</span>
            <span className="h-3 rounded-e bg-sage/20" aria-hidden="true">
              {programme[stage] > 0 && (
                <span
                  className="block h-3 rounded-e bg-sage"
                  style={{ width: `${String((programme[stage] / most) * 100)}%` }}
                />
              )}
            </span>
            <span className="text-end font-semibold tabular-nums">{count(programme[stage])}</span>
          </li>
        ))}
      </ol>
      <dl className="mt-4 grid grid-cols-2 gap-1 text-sm">
        <dt>{words.averageDays}</dt>
        <dd className="text-end font-semibold">{words.days(programme.average_days_to_cash)}</dd>
        <dt>{words.medianDays}</dt>
        <dd className="text-end font-semibold">{words.days(programme.median_days_to_cash)}</dd>
      </dl>
    </Card>
  );
}

export function InsightsProgrammesPage() {
  const names = useProgrammeNames();
  const nameOf = (id: string) => names.get(id) ?? shortId(id);
  return (
    <Insights page="insights-programmes">
      {({ programmes }) =>
        programmes.length === 0 ? (
          <EmptyState title={words.noProgrammes} description={words.noProgrammesHint} />
        ) : (
          <div className="flex flex-col gap-6">
            <div className="grid gap-4 md:grid-cols-2">
              {programmes.map((programme) => (
                <Funnel
                  key={programme.programme_id}
                  programme={programme}
                  name={nameOf(programme.programme_id)}
                />
              ))}
            </div>
            <DataTable
              caption={words.funnel}
              rows={programmes}
              empty={<EmptyState title={words.noProgrammes} />}
              rowKey={(p) => p.programme_id}
              columns={[
                {
                  key: "programme",
                  header: words.programme,
                  rowHeader: true,
                  cell: (p) => nameOf(p.programme_id),
                },
                { key: "country", header: words.country, cell: (p) => COUNTRY_NAMES[p.country] },
                ...STAGES.map((stage) => ({
                  key: stage,
                  header: words.stages[stage],
                  align: "end" as const,
                  cell: (p: Dashboard["programmes"][number]) => count(p[stage]),
                })),
                {
                  key: "days",
                  header: words.averageDays,
                  align: "end",
                  cell: (p) => words.days(p.average_days_to_cash),
                },
              ]}
            />
          </div>
        )
      }
    </Insights>
  );
}

export function InsightsPayoutsPage() {
  return (
    <Insights page="insights-payouts">
      {({ rails }) => (
        <DataTable
          caption={words.successTitle}
          rows={rails}
          rowKey={(r) => r.rail}
          empty={<EmptyState title={words.noRails} />}
          columns={[
            { key: "rail", header: words.rail, rowHeader: true, cell: (r) => railName(r.rail) },
            { key: "paid", header: words.paidCount, align: "end", cell: (r) => count(r.paid) },
            { key: "failed", header: words.failed, align: "end", cell: (r) => count(r.failed) },
            { key: "pending", header: words.pending, align: "end", cell: (r) => count(r.pending) },
            {
              key: "success",
              header: words.success,
              cell: (r) => (
                <Meter share={r.success_rate} label={`${railName(r.rail)}: ${words.success}`} />
              ),
            },
            {
              key: "matched",
              header: words.matched,
              cell: (r) => (
                <Meter share={r.match_rate} label={`${railName(r.rail)}: ${words.matched}`} />
              ),
            },
            {
              key: "open",
              header: words.openRecon,
              align: "end",
              cell: (r) => (
                <span className="inline-flex items-center gap-2">
                  {count(r.open_recon_cases)}
                  {r.overdue_recon_cases > 0 && (
                    <StatusBadge tone="danger">{`${words.overdue}: ${count(r.overdue_recon_cases)}`}</StatusBadge>
                  )}
                </span>
              ),
            },
          ]}
        />
      )}
    </Insights>
  );
}

export function InsightsMoneyPage() {
  const names = useProgrammeNames();
  return (
    <Insights page="insights-money">
      {({ money, programmes }) => (
        <div className="flex flex-col gap-6">
          <div className="grid gap-4 md:grid-cols-4">
            <Tile label={words.received} value={<Amount value={money.received} />} />
            <Tile label={words.delivered} value={<Amount value={money.delivered} />} />
            <Tile label={words.feesInDollars} value={<Amount value={money.fees_in_dollars} />} />
            <Tile
              label={words.costPerDollar}
              value={words.cents(money.cost_per_dollar)}
              hint={words.costHint}
            />
          </div>
          {money.fees_without_rate.length > 0 && (
            <p>{words.withoutRate(money.fees_without_rate)}</p>
          )}
          <DataTable
            caption={words.raised}
            rows={money.by_currency}
            empty={<EmptyState title={words.noGifts} />}
            rowKey={(c) => c.currency}
            columns={[
              { key: "currency", header: words.currency, rowHeader: true, cell: (c) => c.currency },
              {
                key: "raised",
                header: words.raised,
                align: "end",
                cell: (c) => <Amount value={c.raised} />,
              },
              {
                key: "fees",
                header: words.fees,
                align: "end",
                cell: (c) => <Amount value={c.fees} />,
              },
            ]}
          />
          <DataTable
            caption={`${words.received} / ${words.delivered}`}
            rows={programmes}
            rowKey={(p) => p.programme_id}
            empty={<EmptyState title={words.noProgrammes} />}
            columns={[
              {
                key: "programme",
                header: words.programme,
                rowHeader: true,
                cell: (p) => names.get(p.programme_id) ?? shortId(p.programme_id),
              },
              {
                key: "received",
                header: words.received,
                align: "end",
                cell: (p) => <Amount value={p.received} />,
              },
              {
                key: "delivered",
                header: words.delivered,
                align: "end",
                cell: (p) => <Amount value={p.delivered} />,
              },
            ]}
          />
        </div>
      )}
    </Insights>
  );
}

export function InsightsRiskPage() {
  return (
    <Insights page="insights-risk">
      {({ fraud }) => (
        <div className="flex flex-col gap-6">
          <div className="grid gap-4 md:grid-cols-2">
            <Tile
              label={words.openFraud}
              value={count(fraud.reduce((n, f) => n + f.open_cases, 0))}
              hint={words.lossTarget}
            />
          </div>
          <DataTable
            caption={words.lost}
            rows={fraud}
            rowKey={(f) => f.country}
            empty={<EmptyState title={words.noFraud} />}
            columns={[
              {
                key: "country",
                header: words.country,
                rowHeader: true,
                cell: (f) => COUNTRY_NAMES[f.country],
              },
              {
                key: "open",
                header: words.openFraud,
                align: "end",
                cell: (f) => count(f.open_cases),
              },
              {
                key: "paid",
                header: words.paidOut,
                align: "end",
                cell: (f) => <Amount value={f.paid} />,
              },
              {
                key: "lost",
                header: words.lost,
                align: "end",
                cell: (f) => <Amount value={f.lost} />,
              },
              {
                key: "rate",
                header: words.lossRate,
                cell: (f) => (
                  <Meter share={f.rate} label={`${COUNTRY_NAMES[f.country]}: ${words.lossRate}`} />
                ),
              },
            ]}
          />
        </div>
      )}
    </Insights>
  );
}
