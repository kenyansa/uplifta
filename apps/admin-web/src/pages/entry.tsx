import { useQuery } from "@tanstack/react-query";
import { Card, DataTable } from "@uplifta/ui";
import { Link, useParams } from "react-router";
import { api, type Entry, type Side } from "../api.ts";
import { shortId } from "../ids.ts";
import { hasRole } from "../modules.ts";
import { Amount, Facts, LINK, Page, Show } from "../parts.tsx";
import { useProgrammeNames } from "../programmes.ts";
import { useSession } from "../session.tsx";
import { accountName, moment, text, words as plain } from "../text.ts";
import { statementPath } from "./ledger.tsx";

type Line = Entry["lines"][number] & { number: number };

export function EntryPage() {
  const words = text.ledger;
  const { id = "" } = useParams();
  const { staff } = useSession();
  const names = useProgrammeNames();
  const entry = useQuery({ queryKey: ["entry", id], queryFn: () => api.entry(id) });
  const column = (side: Side) => ({
    key: side,
    header: words[side],
    align: "end" as const,
    cell: (line: Line) => (line.side === side ? <Amount value={line.amount} /> : ""),
  });
  return (
    <Page title={words.entryName(shortId(id))}>
      <Show query={entry}>
        {(found) => (
          <>
            <Card>
              <Facts
                rows={[
                  [words.entry, plain(found.posting_kind)],
                  [words.posted, moment(found.posted_at)],
                  [
                    words.source,
                    <span key="" className="flex flex-col items-end">
                      {`${plain(found.source_type)} ${found.source_id}`}
                      {/* A batch's reservation has the batch's own id. */}
                      {found.source_type === "payout_reservation" && (
                        <Link to={`/pay/batches/${found.source_id}`} className={LINK}>
                          {words.batch}
                        </Link>
                      )}
                    </span>,
                  ],
                  found.fx_rate_id === null ? null : [words.rate, found.fx_rate_id],
                ]}
              />
              {hasRole(staff, ["auditor"]) && (
                <p className="mt-3">
                  <Link to={`/trace/audit?record=${found.entry_id}`} className={LINK}>
                    {words.trail}
                  </Link>
                </p>
              )}
            </Card>
            <DataTable
              caption={words.entryLines}
              rows={found.lines.map((line, number): Line => ({ ...line, number }))}
              rowKey={({ number }) => String(number)}
              empty={null}
              columns={[
                {
                  key: "account",
                  header: words.account,
                  rowHeader: true,
                  cell: ({ account, amount }) => (
                    <Link
                      to={statementPath(account, amount.currency)}
                      className={LINK}
                      title={account}
                    >
                      {accountName(account, names)}
                    </Link>
                  ),
                },
                column("debit"),
                column("credit"),
              ]}
            />
          </>
        )}
      </Show>
    </Page>
  );
}
