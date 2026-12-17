import { useQuery } from "@tanstack/react-query";
import { format } from "@uplifta/money";
import { Button, Card, DataTable, EmptyState } from "@uplifta/ui";
import { Link, useParams } from "react-router";
import { useAction } from "../action.ts";
import { api, toMoney, type BatchDetail, type BatchStatus, type TransferStatus } from "../api.ts";
import { shortId } from "../ids.ts";
import { FINANCE, hasRole, mayApprove } from "../modules.ts";
import {
  Amount,
  AskWhy,
  BatchBadge,
  Facts,
  LINK,
  Notice,
  Page,
  Pager,
  Show,
  TransferBadge,
  TransferLink,
  Who,
  usePages,
} from "../parts.tsx";
import { useProgrammeNames } from "../programmes.ts";
import { useSession } from "../session.tsx";
import { count, day, moment, railName, text, words as plain } from "../text.ts";

const WAY = ["draft", "risk_screened", "approved", "funded", "dispatching", "completed"] as const;
/** Nothing more happens to these by itself or by anybody. */
const OVER: readonly BatchStatus[] = ["completed", "partially_failed", "cancelled"];

/** How often to look again: often while things move by themselves, seldom while people are asked. */
function lookAgain(batch: BatchDetail | undefined): number | false {
  if (batch === undefined) return false;
  if (OVER.includes(batch.status)) return false;
  return batch.status === "risk_screened" || batch.funding_problem !== null ? 5000 : 1500;
}

function Way({ status }: { status: BatchStatus }) {
  if (status === "cancelled") return null;
  const at = WAY.indexOf(status === "partially_failed" ? "completed" : status);
  return (
    <ol
      aria-label={text.batch.way}
      className="grid grid-cols-2 gap-2 sm:grid-cols-3 lg:grid-cols-6"
    >
      {WAY.map((step, i) => {
        const reached = i <= at;
        return (
          <li
            key={step}
            aria-current={i === at ? "step" : undefined}
            className={`rounded-lg border-t-4 bg-white px-3 py-2 text-sm ${
              reached ? "border-sage font-bold" : "border-forest/20 text-forest/75"
            }`}
          >
            {text.batch.steps[step]}
          </li>
        );
      })}
    </ol>
  );
}

const GROUPS: Record<keyof typeof text.batch.groups, readonly TransferStatus[]> = {
  paid: ["confirmed", "booked"],
  moving: ["funds_reserved", "risk_cleared", "submitted", "accepted_by_rail", "unknown"],
  waiting: ["pending"],
  person: ["manual_review"],
  failed: ["failed", "reserve_released"],
  held: ["held"],
  cancelled: ["cancelled"],
};

function Progress({ batch }: { batch: BatchDetail }) {
  const words = text.batch;
  const sum = (statuses: readonly TransferStatus[]) =>
    statuses.reduce((all, status) => all + (batch.progress[status] ?? 0), 0);
  const all = batch.payable ?? 0;
  const paid = sum(GROUPS.paid);
  if (all === 0 || batch.status === "cancelled") return null;
  return (
    <Card title={words.progress}>
      <p className="mb-2 font-semibold tabular-nums">{words.paid(count(paid), count(all))}</p>
      <progress
        aria-label={words.progress}
        value={paid}
        max={all}
        className="block h-3 w-full appearance-none overflow-hidden rounded-full border border-forest/30 bg-ivory [&::-moz-progress-bar]:bg-sage [&::-webkit-progress-bar]:bg-ivory [&::-webkit-progress-value]:bg-sage"
      />
      <Facts
        rows={Object.entries(GROUPS).map(([group, statuses]) => {
          const n = sum(statuses);
          return n === 0 ? null : [words.groups[group as keyof typeof GROUPS], count(n)];
        })}
      />
    </Card>
  );
}

/** What can be done with the batch now, by this person; or why they have to wait. */
function Next({ batch }: { batch: BatchDetail }) {
  const words = text.batch;
  const { staff } = useSession();
  const { batch_id: id, status } = batch;
  const approve = useAction((input: { version: number }, key) =>
    api.approveBatch(id, input.version, key),
  );
  const cancel = useAction((input: { reason: string }, key) =>
    api.cancelBatch(id, input.reason, key),
  );
  const fund = useAction((_: { again: true }, key) => api.fundBatch(id, key));
  const isFinance = hasRole(staff, FINANCE);

  const approval = () => {
    if (!mayApprove(staff)) return <p>{words.waiting}</p>;
    // The service refuses this too, and so does its database (§5.4).
    if (batch.created_by === staff.id) return <p>{words.own}</p>;
    if (batch.approvals.some(({ approver_id }) => approver_id === staff.id)) {
      return <p>{words.approved}</p>;
    }
    if (batch.total === null || batch.fund_total === null) return null;
    return (
      <>
        <p>
          {words.approveLead(
            count(batch.payable ?? 0),
            format(toMoney(batch.total)),
            format(toMoney(batch.fund_total)),
          )}
        </p>
        <Button
          pending={approve.isPending}
          onClick={() => {
            // The version on the screen: if the batch has changed since, this is refused.
            approve.run({ version: batch.version });
          }}
        >
          {words.approve}
        </Button>
      </>
    );
  };
  const funding = () =>
    batch.funding_problem === null ? (
      <p>{words.funding}</p>
    ) : (
      <>
        <Notice tone="attention">
          {batch.funding_problem === "insufficient_funds"
            ? words.noFunds
            : `${words.fundingRefused} ${plain(batch.funding_problem)}.`}
        </Notice>
        {isFinance && (
          <Button
            variant="secondary"
            pending={fund.isPending}
            onClick={() => {
              fund.run({ again: true });
            }}
          >
            {words.askAgain}
          </Button>
        )}
      </>
    );
  const now = {
    draft: () => <p>{words.screening}</p>,
    risk_screened: approval,
    approved: funding,
    funded: () => <p>{words.sending}</p>,
    dispatching: () => <p>{words.sending}</p>,
    completed: () => <p>{words.done}</p>,
    partially_failed: () => <p>{words.partly}</p>,
    cancelled: () => <p>{words.wasCancelled}</p>,
  } satisfies Record<BatchStatus, () => unknown>;
  const canCancel =
    isFinance &&
    (status === "draft" ||
      status === "risk_screened" ||
      (status === "approved" && batch.funding_problem !== null));
  return (
    <Card title={OVER.includes(status) ? words.ended : words.next}>
      <div className="flex flex-col items-start gap-4">
        {now[status]()}
        {canCancel && (
          <AskWhy
            label={words.cancel}
            question={words.cancelReason}
            variant="danger"
            size="sm"
            pending={cancel.isPending}
            onAnswer={(reason) => {
              cancel.run({ reason });
            }}
          />
        )}
      </div>
    </Card>
  );
}

function Details({ batch }: { batch: BatchDetail }) {
  const words = text.batch;
  const names = useProgrammeNames();
  const cycle = useQuery({
    queryKey: ["cycle", batch.cycle_id],
    queryFn: () => api.cycle(batch.cycle_id),
    staleTime: 60_000,
  });
  const { approvals, approvals_needed: needed } = batch;
  return (
    <Card title={words.details}>
      <Facts
        rows={[
          [
            words.programme,
            <Link key="" to={`/programmes/${batch.programme_id}`} className={LINK}>
              {names.get(batch.programme_id) ?? shortId(batch.programme_id)}
            </Link>,
          ],
          [words.cycle, cycle.data?.name ?? text.none],
          [words.planned, day(batch.pay_on)],
          [words.each, <Amount key="" value={batch.amount} />],
          [words.payable, batch.payable === null ? text.none : count(batch.payable)],
          (batch.held ?? 0) > 0 ? [words.held, count(batch.held ?? 0)] : null,
          batch.skipped > 0 ? [words.skipped, count(batch.skipped)] : null,
          [words.total, <Amount key="" value={batch.total} />],
          [words.fundTotal, <Amount key="" value={batch.fund_total} />],
          [words.rate, batch.fx_rate_id],
          [
            words.maker,
            <span key="">
              <Who id={batch.created_by} />, {moment(batch.created_at)}
            </span>,
          ],
          needed === null
            ? null
            : [
                words.approvals,
                <span key="" className="flex flex-col items-end">
                  <span>{words.of(count(approvals.length), count(needed))}</span>
                  {approvals.map(({ approver_id, approved_at }) => (
                    <span key={approver_id}>
                      <Who id={approver_id} />, {moment(approved_at)}
                    </span>
                  ))}
                </span>,
              ],
          batch.cancelled_by === null
            ? null
            : [words.cancelled, <Who key="" id={batch.cancelled_by} />],
          batch.cancel_reason === null ? null : [words.reason, batch.cancel_reason],
        ]}
      />
    </Card>
  );
}

function Transfers({ batch }: { batch: BatchDetail }) {
  const words = text.batch;
  const pages = usePages();
  const transfers = useQuery({
    queryKey: ["transfers", batch.batch_id, pages.at],
    queryFn: () => api.transfers(batch.batch_id, pages.at),
    refetchInterval: lookAgain(batch),
  });
  return (
    <Show query={transfers}>
      {({ transfers: found, next }) => (
        <div className="flex flex-col gap-3">
          <DataTable
            caption={words.transfers}
            rows={found}
            rowKey={({ transfer_id }) => transfer_id}
            empty={<EmptyState title={words.noTransfers} description={words.noTransfersHint} />}
            columns={[
              {
                key: "payment",
                header: words.payment,
                rowHeader: true,
                cell: ({ transfer_id }) => <TransferLink id={transfer_id} />,
              },
              {
                key: "beneficiary",
                header: words.beneficiary,
                cell: ({ beneficiary_id }) => shortId(beneficiary_id),
              },
              { key: "rail", header: words.rail, cell: ({ rail }) => railName(rail) },
              {
                key: "status",
                header: words.status,
                cell: ({ status }) => <TransferBadge status={status} />,
              },
              {
                key: "why",
                header: words.why,
                cell: ({ held_for, reason }) =>
                  held_for?.map(plain).join(", ") ?? (reason === null ? text.none : plain(reason)),
              },
            ]}
          />
          <Pager pages={pages} next={next} />
        </div>
      )}
    </Show>
  );
}

export function BatchPage() {
  const { id = "" } = useParams();
  const query = useQuery({
    queryKey: ["batch", id],
    queryFn: () => api.batch(id),
    refetchInterval: ({ state }) => lookAgain(state.data),
  });
  return (
    <Page
      title={text.batches.name(shortId(id))}
      lead={
        query.data !== undefined && (
          <div role="status">
            <BatchBadge status={query.data.status} />
          </div>
        )
      }
    >
      <Show query={query}>
        {(batch) => (
          <>
            <Way status={batch.status} />
            <div className="grid items-start gap-4 md:grid-cols-2">
              <div className="flex flex-col gap-4">
                <Next batch={batch} />
                <Progress batch={batch} />
              </div>
              <Details batch={batch} />
            </div>
            <Transfers batch={batch} />
          </>
        )}
      </Show>
    </Page>
  );
}
