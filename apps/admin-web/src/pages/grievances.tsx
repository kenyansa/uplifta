// Beneficiary → Grievances (§9.2 KYB-7): what beneficiaries reported by USSD
// or SMS. registry-svc decides which ones somebody sees, and how much of each
// (D41): integrity officers see only allegations against staff, the others
// none of them, and auditors that they exist.
import { useQuery } from "@tanstack/react-query";
import { Button, DataTable, EmptyState, StatusBadge } from "@uplifta/ui";
import { useState } from "react";
import { Link } from "react-router";
import { api, type Grievance, type GrievanceStatus } from "../api.ts";
import { GRIEVANCE_HANDLERS, INTEGRITY, hasRole } from "../modules.ts";
import { LINK, Page, Show, Who } from "../parts.tsx";
import { useSession } from "../session.tsx";
import {
  CHANNEL_NAMES,
  COUNTRY_NAMES,
  GRIEVANCE_KIND,
  GRIEVANCE_STATUS,
  moment,
  text,
} from "../text.ts";

const words = text.grievances;

export const GrievanceLink = ({
  grievance,
}: {
  grievance: Pick<Grievance, "grievance_id" | "number">;
}) => (
  <Link to={`/beneficiary/grievances/${grievance.grievance_id}`} className={`${LINK} font-mono`}>
    {grievance.number}
  </Link>
);

export const GrievanceBadge = ({ status }: { status: GrievanceStatus }) => (
  <StatusBadge tone={GRIEVANCE_STATUS[status].tone}>{GRIEVANCE_STATUS[status].label}</StatusBadge>
);

function Queue({ grievances }: { grievances: Grievance[] }) {
  return (
    <DataTable
      caption={words.queue}
      rows={grievances}
      rowKey={({ grievance_id }) => grievance_id}
      empty={<EmptyState title={words.empty} description={words.emptyHint} />}
      columns={[
        {
          key: "number",
          header: words.number,
          rowHeader: true,
          cell: (grievance) => <GrievanceLink grievance={grievance} />,
        },
        { key: "kind", header: words.kind, cell: ({ kind }) => GRIEVANCE_KIND[kind] },
        {
          key: "status",
          header: text.transfer.status,
          cell: ({ status }) => <GrievanceBadge status={status} />,
        },
        {
          key: "holding",
          header: words.holding,
          cell: ({ holding }) =>
            holding ? <StatusBadge tone="attention">{words.paused}</StatusBadge> : text.none,
        },
        { key: "channel", header: words.channel, cell: ({ channel }) => CHANNEL_NAMES[channel] },
        {
          key: "country",
          header: words.country,
          cell: ({ country }) => COUNTRY_NAMES[country],
        },
        { key: "filed", header: words.filed, cell: ({ filed_at }) => moment(filed_at) },
        {
          key: "owner",
          header: words.owner,
          cell: ({ owner, complete }) =>
            !complete ? text.none : owner === null ? words.nobody : <Who id={owner} />,
        },
      ]}
    />
  );
}

export function GrievancesPage() {
  const { staff } = useSession();
  const [status, setStatus] = useState<GrievanceStatus>("open");
  const grievances = useQuery({
    queryKey: ["grievances", status],
    queryFn: async () =>
      (await api.grievances({ status })).toSorted((a, b) => a.filed_at.localeCompare(b.filed_at)),
    refetchInterval: 15_000,
  });
  const lead = hasRole(staff, GRIEVANCE_HANDLERS)
    ? words.lead
    : hasRole(staff, INTEGRITY)
      ? words.integrityLead
      : words.auditorLead;
  return (
    <Page title={words.title} lead={lead}>
      <div className="flex gap-2" role="group" aria-label={words.queue}>
        {(["open", "taken", "resolved"] as const).map((which) => (
          <Button
            key={which}
            variant={status === which ? "primary" : "outline"}
            aria-pressed={status === which}
            onClick={() => {
              setStatus(which);
            }}
          >
            {words.show[which]}
          </Button>
        ))}
      </div>
      <Show query={grievances}>{(found) => <Queue grievances={found} />}</Show>
    </Page>
  );
}
