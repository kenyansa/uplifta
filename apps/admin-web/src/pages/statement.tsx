import { useQuery } from "@tanstack/react-query";
import { Card, DataTable, EmptyState } from "@uplifta/ui";
import { Link, useParams, useSearchParams } from "react-router";
import { api, type Side, type Statement } from "../api.ts";
import { Amount, Facts, LINK, Page, Pager, Show, usePages } from "../parts.tsx";
import { useProgrammeNames } from "../programmes.ts";
import { accountName, moment, text, words as plain } from "../text.ts";

type Line = Statement["lines"][number];

export function StatementPage() {
  const words = text.ledger;
  const { code = "" } = useParams();
  const [search] = useSearchParams();
  const currency = search.get("currency") ?? "USD";
  const names = useProgrammeNames();
  const pages = usePages();
  const statement = useQuery({
    queryKey: ["statement", code, currency, pages.at],
    queryFn: () => api.statement(code, currency, pages.at),
  });
  const column = (side: Side) => ({
    key: side,
    header: words[side],
    align: "end" as const,
    cell: (line: Line) => (line.side === side ? <Amount value={line.amount} /> : ""),
  });
  return (
    <Page title={words.statement(accountName(code, names), currency)} lead={code}>
      <Show query={statement}>
        {({ closing_balance, lines, next_cursor }) => (
          <>
            <Card>
              <Facts rows={[[words.now, <Amount key="" value={closing_balance} />]]} />
            </Card>
            <div className="flex flex-col gap-3">
              <DataTable
                caption={words.lines}
                rows={lines}
                rowKey={({ entry_id, line_no }) => `${entry_id} ${String(line_no)}`}
                empty={<EmptyState title={words.noLines} />}
                columns={[
                  {
                    key: "entry",
                    header: words.entry,
                    rowHeader: true,
                    cell: ({ entry_id, posting_kind }) => (
                      <Link to={`/trace/ledger/entries/${entry_id}`} className={LINK}>
                        {plain(posting_kind)}
                      </Link>
                    ),
                  },
                  {
                    key: "when",
                    header: words.when,
                    cell: ({ posted_at }) => (
                      <span className="whitespace-nowrap">{moment(posted_at)}</span>
                    ),
                  },
                  {
                    key: "source",
                    header: words.source,
                    cell: ({ source_type }) => plain(source_type),
                  },
                  column("debit"),
                  column("credit"),
                  {
                    key: "balance",
                    header: words.balance,
                    align: "end",
                    cell: ({ balance }) => <Amount value={balance} />,
                  },
                ]}
              />
              <Pager pages={pages} next={next_cursor} />
            </div>
          </>
        )}
      </Show>
    </Page>
  );
}
