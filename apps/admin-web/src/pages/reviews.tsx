import { useQuery } from "@tanstack/react-query";
import { DataTable, EmptyState } from "@uplifta/ui";
import { api } from "../api.ts";
import { Amount, BatchLink, Page, Pager, Show, TransferLink, usePages } from "../parts.tsx";
import { useProgrammeNames } from "../programmes.ts";
import { railName, text, words as plain } from "../text.ts";

export function ReviewsPage() {
  const words = text.reviews;
  const names = useProgrammeNames();
  const pages = usePages();
  const reviews = useQuery({
    queryKey: ["reviews", pages.at],
    queryFn: () => api.reviews(pages.at),
    refetchInterval: 10_000,
  });
  return (
    <Page title={words.title} lead={words.lead}>
      <Show query={reviews}>
        {({ transfers, next }) => (
          <div className="flex flex-col gap-3">
            <DataTable
              caption={words.table}
              rows={transfers}
              rowKey={({ transfer_id }) => transfer_id}
              empty={<EmptyState title={words.empty} description={words.emptyHint} />}
              columns={[
                {
                  key: "payment",
                  header: text.batch.payment,
                  rowHeader: true,
                  cell: ({ transfer_id }) => <TransferLink id={transfer_id} />,
                },
                {
                  key: "why",
                  header: text.batch.why,
                  cell: ({ reason }) => (reason === null ? text.none : plain(reason)),
                },
                {
                  key: "amount",
                  header: text.transfer.amount,
                  align: "end",
                  cell: ({ amount }) => <Amount value={amount} />,
                },
                { key: "rail", header: text.batch.rail, cell: ({ rail }) => railName(rail) },
                {
                  key: "programme",
                  header: text.batch.programme,
                  cell: ({ programme_id }) => names.get(programme_id) ?? text.none,
                },
                {
                  key: "batch",
                  header: text.transfer.batch,
                  cell: ({ batch_id }) => <BatchLink id={batch_id} />,
                },
              ]}
            />
            <Pager pages={pages} next={next} />
          </div>
        )}
      </Show>
    </Page>
  );
}
