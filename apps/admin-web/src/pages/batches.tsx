import { useQuery } from "@tanstack/react-query";
import { DataTable, EmptyState, Select, buttonClass } from "@uplifta/ui";
import { Link, useSearchParams } from "react-router";
import { api, type BatchStatus } from "../api.ts";
import { hasRole } from "../modules.ts";
import { Amount, BatchBadge, BatchLink, Page, Show, Who } from "../parts.tsx";
import { useProgrammeNames } from "../programmes.ts";
import { useSession } from "../session.tsx";
import { BATCH_STATUS, count, moment, text } from "../text.ts";

const STATUSES = Object.keys(BATCH_STATUS) as BatchStatus[];

export function BatchesPage() {
  const words = text.batches;
  const { staff } = useSession();
  const names = useProgrammeNames();
  const [search, setSearch] = useSearchParams();
  const status = STATUSES.find((known) => known === search.get("status")) ?? null;
  const batches = useQuery({
    queryKey: ["batches", status],
    queryFn: () => api.batches(status),
    refetchInterval: 5000,
  });
  return (
    <Page
      title={words.title}
      lead={words.lead}
      action={
        hasRole(staff, ["finance_maker"]) && (
          <Link to="/pay/batches/new" className={buttonClass()}>
            {words.new}
          </Link>
        )
      }
    >
      <div className="max-w-xs">
        <Select
          label={words.filter}
          value={status ?? ""}
          onChange={({ target }) => {
            setSearch(target.value === "" ? {} : { status: target.value }, { replace: true });
          }}
        >
          <option value="">{words.all}</option>
          {STATUSES.map((known) => (
            <option key={known} value={known}>
              {BATCH_STATUS[known].label}
            </option>
          ))}
        </Select>
      </div>
      <Show query={batches}>
        {(found) => (
          <DataTable
            caption={words.table}
            rows={found}
            rowKey={({ batch_id }) => batch_id}
            empty={<EmptyState title={words.empty} description={words.emptyHint} />}
            columns={[
              {
                key: "batch",
                header: words.batch,
                rowHeader: true,
                cell: ({ batch_id }) => <BatchLink id={batch_id} />,
              },
              {
                key: "programme",
                header: words.programme,
                cell: ({ programme_id }) => names.get(programme_id) ?? text.none,
              },
              {
                key: "status",
                header: words.status,
                cell: (batch) => <BatchBadge status={batch.status} />,
              },
              {
                key: "people",
                header: words.people,
                align: "end",
                cell: ({ payable }) => (payable === null ? text.none : count(payable)),
              },
              {
                key: "total",
                header: words.total,
                align: "end",
                cell: ({ total }) => <Amount value={total} />,
              },
              {
                key: "fund",
                header: words.fundTotal,
                align: "end",
                cell: ({ fund_total }) => <Amount value={fund_total} />,
              },
              {
                key: "maker",
                header: words.maker,
                cell: ({ created_by }) => <Who id={created_by} />,
              },
              {
                key: "made",
                header: words.made,
                cell: ({ created_at }) => (
                  <span className="whitespace-nowrap">{moment(created_at)}</span>
                ),
              },
            ]}
          />
        )}
      </Show>
    </Page>
  );
}
