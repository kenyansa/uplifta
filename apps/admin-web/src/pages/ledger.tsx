import { useQuery } from "@tanstack/react-query";
import { DataTable, EmptyState } from "@uplifta/ui";
import { useState } from "react";
import { Link } from "react-router";
import { api } from "../api.ts";
import { Amount, LINK, Page, Show } from "../parts.tsx";
import { useProgrammeNames } from "../programmes.ts";
import { ACCOUNT_TYPES, accountName, text } from "../text.ts";

export const statementPath = (code: string, currency: string): string =>
  `/trace/ledger/accounts/${encodeURIComponent(code)}?currency=${currency}`;

export function LedgerPage() {
  const words = text.ledger;
  const names = useProgrammeNames();
  const accounts = useQuery({ queryKey: ["accounts"], queryFn: api.accounts });
  const [zeros, setZeros] = useState(false);
  return (
    <Page title={words.title} lead={words.lead}>
      <label className="flex w-fit cursor-pointer items-center gap-3">
        <input
          type="checkbox"
          checked={zeros}
          onChange={({ target }) => {
            setZeros(target.checked);
          }}
          className="size-4 accent-forest"
        />
        {words.zeros}
      </label>
      <Show query={accounts}>
        {(found) => (
          <DataTable
            caption={words.table}
            // One row for each currency: amounts in different ones are never added up.
            rows={found.flatMap(({ balances, ...account }) =>
              balances
                .filter(({ amount_minor }) => zeros || amount_minor !== "0")
                .map((balance) => ({ ...account, balance })),
            )}
            rowKey={({ code, balance }) => `${code} ${balance.currency}`}
            empty={<EmptyState title={words.empty} description={words.emptyHint} />}
            columns={[
              {
                key: "account",
                header: words.account,
                rowHeader: true,
                cell: ({ code, balance }) => (
                  <Link to={statementPath(code, balance.currency)} className={LINK} title={code}>
                    {accountName(code, names)}
                    <span className="sr-only"> {balance.currency}</span>
                  </Link>
                ),
              },
              { key: "type", header: words.type, cell: ({ type }) => ACCOUNT_TYPES[type] },
              {
                key: "balance",
                header: words.balance,
                align: "end",
                cell: ({ balance }) => <Amount value={balance} />,
              },
            ]}
          />
        )}
      </Show>
    </Page>
  );
}
