import { useQuery } from "@tanstack/react-query";
import { Button, Card, DataTable, EmptyState, Input, StatusBadge } from "@uplifta/ui";
import { useState } from "react";
import { useParams } from "react-router";
import { useAction } from "../action.ts";
import {
  api,
  type Outcome,
  type Resolution,
  type TransferDetail,
  type TransferStatus,
} from "../api.ts";
import { shortId } from "../ids.ts";
import { FINANCE, hasRole, mayApprove } from "../modules.ts";
import {
  Amount,
  BatchLink,
  Facts,
  Page,
  ReasonInput,
  Show,
  TransferBadge,
  Who,
} from "../parts.tsx";
import { useSession } from "../session.tsx";
import {
  ATTEMPT_STATUS,
  OUTCOMES,
  count,
  moment,
  railName,
  text,
  words as plain,
} from "../text.ts";

const OVER: readonly TransferStatus[] = ["booked", "reserve_released", "cancelled", "held"];

function Attempts({ transfer }: { transfer: TransferDetail }) {
  const words = text.transfer;
  return (
    <DataTable
      caption={words.attempts}
      rows={transfer.attempts}
      rowKey={({ attempt_id }) => attempt_id}
      empty={<EmptyState title={words.attemptsNone} />}
      columns={[
        { key: "number", header: words.number, rowHeader: true, cell: ({ number }) => number },
        {
          key: "status",
          header: words.status,
          cell: ({ status }) => (
            <StatusBadge tone={ATTEMPT_STATUS[status].tone}>
              {ATTEMPT_STATUS[status].label}
            </StatusBadge>
          ),
        },
        {
          key: "failure",
          header: words.failure,
          cell: ({ failure_code }) => (failure_code === null ? text.none : plain(failure_code)),
        },
        {
          key: "sent",
          header: words.sent,
          cell: ({ submitted_at }) => (submitted_at === null ? text.none : moment(submitted_at)),
        },
        {
          key: "ended",
          header: words.ended,
          cell: ({ ended_at }) => (ended_at === null ? text.none : moment(ended_at)),
        },
        { key: "asks", header: words.asks, align: "end", cell: ({ asks }) => count(asks) },
        {
          key: "reference",
          header: words.reference,
          cell: ({ reference }) => <span className="whitespace-nowrap">{reference}</span>,
        },
        { key: "rail-id", header: words.railId, cell: ({ rail_id }) => rail_id ?? text.none },
      ]}
    />
  );
}

/** One person says what happened, with how they know. Nothing changes until another agrees (ADR-0005). */
function Propose({ transfer }: { transfer: TransferDetail }) {
  const words = text.transfer;
  const [outcome, setOutcome] = useState<Outcome>("paid");
  const [railId, setRailId] = useState("");
  const [reason, setReason] = useState("");
  // With an id from the provider it was paid: the service takes nothing else.
  const known = transfer.attempts.some(({ rail_id }) => rail_id !== null);
  const propose = useAction((said: { outcome: Outcome; reason: string; rail_id?: string }, key) =>
    api.propose(transfer.transfer_id, said, key),
  );
  const outcomes = (Object.keys(OUTCOMES) as Outcome[]).filter((o) => !known || o === "paid");
  return (
    <Card title={words.review}>
      <form
        className="flex max-w-xl flex-col gap-5"
        onSubmit={(event) => {
          event.preventDefault();
          propose.run({
            outcome,
            reason: reason.trim(),
            ...(outcome === "paid" ? { rail_id: railId.trim() } : {}),
          });
        }}
      >
        <p>{words.reviewLead}</p>
        <fieldset className="flex flex-col gap-3">
          <legend className="mb-2 text-sm font-semibold">{words.outcome}</legend>
          {outcomes.map((value) => (
            <label key={value} className="flex cursor-pointer items-start gap-3">
              <input
                type="radio"
                name="outcome"
                value={value}
                checked={outcome === value}
                onChange={() => {
                  setOutcome(value);
                }}
                className="mt-1 size-4 accent-forest"
              />
              <span>
                <span className="font-semibold">{OUTCOMES[value].label}</span>
                <span className="block text-sm text-forest/75">{OUTCOMES[value].hint}</span>
              </span>
            </label>
          ))}
        </fieldset>
        {outcome === "paid" && (
          <Input
            label={words.railId}
            hint={words.railIdHint}
            value={railId}
            required
            maxLength={100}
            autoComplete="off"
            onChange={({ target }) => {
              setRailId(target.value);
            }}
          />
        )}
        <ReasonInput label={words.how} value={reason} onChange={setReason} />
        <div>
          <Button type="submit" pending={propose.isPending}>
            {words.propose}
          </Button>
        </div>
      </form>
    </Card>
  );
}

const DECISION = {
  approved: { tone: "success", label: text.transfer.approved },
  rejected: { tone: "neutral", label: text.transfer.rejected },
} as const;

function Proposal({ resolution }: { resolution: Resolution }) {
  const words = text.transfer;
  const { staff } = useSession();
  const { resolution_id: id, decision, outcome } = resolution;
  const decide = useAction((input: { decision: "approve" | "reject" }, key) =>
    api.decide(id, input.decision, key),
  );
  const own = resolution.proposed_by === staff.id;
  const button = (what: "approve" | "reject") => (
    <Button
      variant={what === "approve" ? "primary" : "outline"}
      pending={decide.isPending && decide.input?.decision === what}
      disabled={decide.isPending}
      onClick={() => {
        decide.run({ decision: what });
      }}
    >
      {what === "approve" ? words.agree : words.reject}
    </Button>
  );
  return (
    <li className="flex flex-col gap-3 py-4">
      <div className="flex flex-wrap items-center gap-3">
        <span className="font-bold">{OUTCOMES[outcome].label}</span>
        {decision === null ? (
          <StatusBadge tone="attention">{words.waiting}</StatusBadge>
        ) : (
          <StatusBadge tone={DECISION[decision].tone}>{DECISION[decision].label}</StatusBadge>
        )}
      </div>
      <Facts
        rows={[
          [words.how, resolution.reason],
          resolution.rail_id === null ? null : [words.railId, resolution.rail_id],
          [
            words.proposedBy,
            <span key="">
              <Who id={resolution.proposed_by} />, {moment(resolution.proposed_at)}
            </span>,
          ],
          resolution.decided_at === null
            ? null
            : [
                words.decidedBy,
                <span key="">
                  <Who id={resolution.decided_by} />, {moment(resolution.decided_at)}
                </span>,
              ],
        ]}
      />
      {decision === null && hasRole(staff, FINANCE) && !hasRole(staff, ["admin"]) && (
        <div className="flex flex-wrap items-center gap-3">
          {mayApprove(staff) && !own && button("approve")}
          {button("reject")}
          {own && <p className="text-sm">{words.own}</p>}
        </div>
      )}
    </li>
  );
}

export function TransferPage() {
  const words = text.transfer;
  const { id = "" } = useParams();
  const { staff } = useSession();
  const query = useQuery({
    queryKey: ["transfer", id],
    queryFn: () => api.transfer(id),
    refetchInterval: ({ state }) =>
      state.data !== undefined && OVER.includes(state.data.status) ? false : 3000,
  });
  return (
    <Page
      title={words.name(shortId(id))}
      lead={
        query.data !== undefined && (
          <div role="status">
            <TransferBadge status={query.data.status} />
          </div>
        )
      }
    >
      <Show query={query}>
        {(transfer) => {
          const open = transfer.resolutions.some(({ decision }) => decision === null);
          const proposes = hasRole(staff, FINANCE) && !hasRole(staff, ["admin"]);
          return (
            <>
              <Card title={words.details}>
                <Facts
                  rows={[
                    [words.batch, <BatchLink key="" id={transfer.batch_id} />],
                    [words.beneficiary, shortId(transfer.beneficiary_id)],
                    [words.amount, <Amount key="" value={transfer.amount} />],
                    [words.rail, railName(transfer.rail)],
                    transfer.reason === null ? null : [words.reason, plain(transfer.reason)],
                    transfer.booking_problem === null
                      ? null
                      : [words.booking, plain(transfer.booking_problem)],
                  ]}
                />
              </Card>
              <Attempts transfer={transfer} />
              {transfer.resolutions.length > 0 && (
                <Card title={words.proposals}>
                  <ul className="divide-y divide-forest/15">
                    {transfer.resolutions.map((resolution) => (
                      <Proposal key={resolution.resolution_id} resolution={resolution} />
                    ))}
                  </ul>
                </Card>
              )}
              {transfer.status === "manual_review" && !open && proposes && (
                <Propose transfer={transfer} />
              )}
            </>
          );
        }}
      </Show>
    </Page>
  );
}
