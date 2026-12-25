// Our impact (§10, D46): what came in and reached families, per country and
// in all, from Insights. Small groups of families are never shown.
import { useQuery } from "@tanstack/react-query";
import { format } from "@uplifta/money";
import { DataTable, EmptyState } from "@uplifta/ui";
import { api, toMoney, type Impact } from "../api.ts";
import { Failure, Loading, Page } from "../parts.tsx";
import { COUNTRY_NAMES, text } from "../text.ts";

const words = text.impact;

/** A headline figure: large, with what it is under it. */
const Figure = ({ value, label }: { value: string; label: string }) => (
  <div className="flex min-w-0 flex-col gap-1 rounded-3xl border border-forest/15 bg-white p-6">
    <dd className="order-1 text-3xl font-extrabold tabular-nums">{value}</dd>
    <dt className="order-2 text-forest/80">{label}</dt>
  </div>
);

/** An amount may reach millions and must stay on one line, so its size follows its box. */
const Amount = ({ value, label }: { value: string; label: string }) => (
  <div className="flex min-w-0 flex-col gap-1 rounded-3xl border border-forest/15 bg-white p-6 sm:col-span-2">
    <dd className="@container order-1 font-extrabold tabular-nums">
      <span className="block text-[clamp(1.25rem,9cqi,2.5rem)] leading-tight">{value}</span>
    </dd>
    <dt className="order-2 text-forest/80">{label}</dt>
  </div>
);

function Figures({ impact }: { impact: Impact }) {
  const hidden = words.hidden(impact.smallest_group);
  const money = (m: Impact["delivered"]) => (m === null ? hidden : format(toMoney(m)));
  return (
    <>
      <dl className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
        <Amount value={format(toMoney(impact.raised))} label={words.raised} />
        <Amount value={money(impact.delivered)} label={words.delivered} />
        <Figure
          value={impact.beneficiaries === null ? hidden : impact.beneficiaries.toLocaleString()}
          label={words.families}
        />
        <Figure value={String(impact.countries)} label={words.countries} />
        <Figure
          value={
            impact.average_days_to_cash === null
              ? words.none
              : words.dayCount(impact.average_days_to_cash)
          }
          label={words.days}
        />
        <Figure
          value={
            impact.fraud_loss_rate === null ? words.none : words.percent(impact.fraud_loss_rate)
          }
          label={words.fraud}
        />
      </dl>
      <DataTable
        caption={words.byCountry}
        rows={impact.by_country}
        rowKey={(c) => c.country}
        empty={<EmptyState title={words.empty} />}
        columns={[
          {
            key: "country",
            header: words.country,
            rowHeader: true,
            cell: (c) => COUNTRY_NAMES[c.country],
          },
          {
            key: "raised",
            header: words.raised,
            align: "end",
            cell: (c) => format(toMoney(c.raised)),
          },
          {
            key: "delivered",
            header: words.delivered,
            align: "end",
            cell: (c) => money(c.delivered),
          },
          {
            key: "families",
            header: words.families,
            align: "end",
            cell: (c) => (c.beneficiaries === null ? hidden : c.beneficiaries.toLocaleString()),
          },
          {
            key: "days",
            header: words.days,
            align: "end",
            cell: (c) =>
              c.beneficiaries === null
                ? hidden
                : c.average_days_to_cash === null
                  ? words.none
                  : words.dayCount(c.average_days_to_cash),
          },
        ]}
      />
      <p className="text-sm text-forest/80">{words.hiddenNote(impact.smallest_group)}</p>
    </>
  );
}

export function ImpactPage() {
  const impact = useQuery({ queryKey: ["impact"], queryFn: api.impact, staleTime: 60_000 });
  return (
    <Page
      title={words.title}
      wide
      lead={
        <>
          {words.lead} {impact.data !== undefined && words.updated(impact.data.updated_at)}
        </>
      }
    >
      {impact.isPending && <Loading />}
      {impact.isError && <Failure error={impact.error} onRetry={() => void impact.refetch()} />}
      {impact.data !== undefined && <Figures impact={impact.data} />}
    </Page>
  );
}
