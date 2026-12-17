import { DataTable, EmptyState, StatusBadge } from "@uplifta/ui";
import { Link } from "react-router";
import { LINK, Page, Show } from "../parts.tsx";
import { useProgrammes } from "../programmes.ts";
import { COUNTRY_NAMES, text } from "../text.ts";

export function ProgrammesPage() {
  const words = text.programmes;
  const programmes = useProgrammes();
  return (
    <Page title={words.title} lead={words.lead}>
      <Show query={programmes}>
        {(found) => (
          <DataTable
            caption={words.table}
            rows={found}
            rowKey={({ programme_id }) => programme_id}
            empty={<EmptyState title={words.empty} description={words.emptyHint} />}
            columns={[
              {
                key: "name",
                header: words.name,
                rowHeader: true,
                cell: ({ programme_id, name }) => (
                  <Link to={`/programmes/${programme_id}`} className={LINK}>
                    {name}
                  </Link>
                ),
              },
              {
                key: "country",
                header: words.country,
                cell: ({ country }) => COUNTRY_NAMES[country],
              },
              { key: "currency", header: words.currency, cell: ({ currency }) => currency },
              {
                key: "state",
                header: words.state,
                cell: ({ ready }) => (
                  <StatusBadge tone={ready ? "success" : "progress"}>
                    {ready ? words.ready : words.notReady}
                  </StatusBadge>
                ),
              },
            ]}
          />
        )}
      </Show>
    </Page>
  );
}
