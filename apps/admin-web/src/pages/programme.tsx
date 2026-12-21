import { useQuery } from "@tanstack/react-query";
import { Card, DataTable, EmptyState, buttonClass } from "@uplifta/ui";
import { Link, useParams } from "react-router";
import { api } from "../api.ts";
import { AreaMap } from "../area-map.tsx";
import { FINANCE, READ_REGISTRY, hasRole } from "../modules.ts";
import { Amount, Facts, Page, Show } from "../parts.tsx";
import { Rules } from "../rules.tsx";
import { useSession } from "../session.tsx";
import { COUNTRY_NAMES, count, day, text, words as plain } from "../text.ts";

/** The programme's two accounts in the ledger. Only for those who may read the books. */
export function FundBalance({ programme, account }: { programme: string; account: string }) {
  const code = `${account}:${programme}`;
  const query = useQuery({ queryKey: ["account", code], queryFn: () => api.account(code) });
  if (query.data === undefined) return query.error === null ? text.loading : text.none;
  return <Amount value={query.data.balances[0] ?? null} />;
}

export function ProgrammePage() {
  const words = text.programmes;
  const { id = "" } = useParams();
  const { staff } = useSession();
  const programme = useQuery({ queryKey: ["programme", id], queryFn: () => api.programme(id) });
  const cycles = useQuery({ queryKey: ["cycles", id], queryFn: () => api.cycles(id) });
  const seesBooks = hasRole(staff, [...FINANCE, "auditor"]);
  const makes = hasRole(staff, ["finance_maker"]);
  const readsRegistry = hasRole(staff, READ_REGISTRY);
  const areas = useQuery({
    queryKey: ["areas", id],
    queryFn: () => api.areas(id),
    enabled: readsRegistry,
  });
  return (
    <Page title={programme.data?.name ?? words.name}>
      <Show query={programme}>
        {(found) => {
          const people = Object.entries(found.beneficiaries);
          return (
            <div className="grid items-start gap-4 md:grid-cols-2">
              <Card title={text.batch.details}>
                <Facts
                  rows={[
                    [words.country, COUNTRY_NAMES[found.country]],
                    [words.currency, found.currency],
                    [text.rules.template, text.rules.templates[found.template] ?? found.template],
                    [words.state, found.ready ? words.ready : words.notReady],
                    [words.since, day(found.created_at.slice(0, 10))],
                    ...(seesBooks && found.ready
                      ? ([
                          [
                            words.fund,
                            <FundBalance key="" programme={id} account="programme_fund" />,
                          ],
                          [
                            words.reserved,
                            <FundBalance key="" programme={id} account="payout_reserved" />,
                          ],
                        ] as const)
                      : []),
                  ]}
                />
              </Card>
              <Card title={words.people}>
                {people.length === 0 ? (
                  <p>{words.noPeople}</p>
                ) : (
                  <Facts rows={people.map(([status, n]) => [plain(status), count(n ?? 0)])} />
                )}
              </Card>
            </div>
          );
        }}
      </Show>
      {readsRegistry && (
        <div className="grid items-start gap-4 lg:grid-cols-2">
          <Card title={text.areas.title}>
            <p className="mb-4 text-sm text-forest/80">{text.areas.lead}</p>
            <Show query={areas}>{(found) => <AreaMap areas={found} />}</Show>
          </Card>
          <Rules programme={id} manages={hasRole(staff, ["programme_manager"])} />
        </div>
      )}
      <Show query={cycles}>
        {(found) => (
          <DataTable
            caption={words.cycles}
            rows={found}
            rowKey={({ cycle_id }) => cycle_id}
            empty={<EmptyState title={words.noCycles} />}
            columns={[
              { key: "name", header: words.cycle, rowHeader: true, cell: ({ name }) => name },
              { key: "pay-on", header: words.payOn, cell: ({ pay_on }) => day(pay_on) },
              {
                key: "amount",
                header: words.each,
                align: "end",
                cell: ({ amount }) => <Amount value={amount} />,
              },
              ...(makes
                ? [
                    {
                      key: "new",
                      header: text.batches.new,
                      cell: ({ cycle_id, name }: { cycle_id: string; name: string }) => (
                        <Link
                          to={`/pay/batches/new?programme=${id}&cycle=${cycle_id}`}
                          className={buttonClass("outline", "sm")}
                        >
                          {words.newBatch}
                          <span className="sr-only">: {name}</span>
                        </Link>
                      ),
                    },
                  ]
                : []),
            ]}
          />
        )}
      </Show>
    </Page>
  );
}
