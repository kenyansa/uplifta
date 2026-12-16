import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { format } from "@uplifta/money";
import { Button, EmptyState, StatusBadge, buttonClass } from "@uplifta/ui";
import { useState, type ReactNode } from "react";
import { Link, Navigate, useLocation } from "react-router";
import { api, toMoney, type Donation, type MonthlyGift } from "../api.ts";
import { DonationStatus, Failure, Loading, Page, cardName, whereOf } from "../parts.tsx";
import { useSession } from "../session.tsx";
import { MONTHLY_STATUS, day, text } from "../text.ts";

const words = text.giving;

/** Shows a page to signed-in donors, and the way in to everyone else. */
export function DonorsOnly({ title, children }: { title: string; children: ReactNode }) {
  const { state } = useSession();
  const { pathname } = useLocation();
  if (state === "loading") {
    return (
      <Page title={title}>
        <Loading />
      </Page>
    );
  }
  if (state === "guest") {
    return (
      <Navigate replace to={`/sign-in?${new URLSearchParams({ next: pathname }).toString()}`} />
    );
  }
  return <>{children}</>;
}

function Monthly({ gift }: { gift: MonthlyGift }) {
  const queries = useQueryClient();
  const [asking, setAsking] = useState(false);
  const stopping = useMutation({
    mutationFn: () => api.stopMonthly(gift.monthly_gift_id),
    onSuccess: () => {
      setAsking(false);
      return queries.invalidateQueries({ queryKey: ["monthly-gifts"] });
    },
  });
  const status = MONTHLY_STATUS[gift.status];
  return (
    <li className="flex flex-col gap-3 rounded-2xl border border-forest/15 bg-white p-5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="text-lg font-bold tabular-nums">
          {format(toMoney(gift.amount))} {words.each}
        </p>
        <StatusBadge tone={status.tone}>{status.label}</StatusBadge>
      </div>
      <p className="text-forest/80">
        {whereOf(gift)}
        {gift.card !== null && `. ${cardName(gift.card)}`}
        {gift.status === "active" &&
          `. ${gift.next_charge_on === null ? words.charging : words.next(day(gift.next_charge_on))}`}
      </p>
      {stopping.isError && <Failure error={stopping.error} />}
      {gift.status === "active" &&
        (asking ? (
          <div role="group" aria-label={words.stop} className="flex flex-col gap-3">
            <p className="font-semibold">{words.stopAsk}</p>
            <div className="flex flex-wrap gap-3">
              <Button
                variant="danger"
                pending={stopping.isPending}
                autoFocus
                onClick={() => {
                  stopping.mutate();
                }}
              >
                {words.stopYes}
              </Button>
              <Button
                variant="outline"
                onClick={() => {
                  setAsking(false);
                }}
              >
                {words.keep}
              </Button>
            </div>
          </div>
        ) : (
          <div>
            <Button
              variant="outline"
              onClick={() => {
                setAsking(true);
              }}
            >
              {words.stop}
            </Button>
          </div>
        ))}
    </li>
  );
}

const Gift = ({ gift }: { gift: Donation }) => (
  <li>
    <Link
      to={`/giving/${gift.donation_id}`}
      className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 px-1 py-4 hover:bg-white"
    >
      <span>
        <span className="block font-bold tabular-nums underline">
          {format(toMoney(gift.amount))}
        </span>
        <span className="text-forest/80">
          {day(gift.succeeded_at ?? gift.created_at)}. {whereOf(gift)}
        </span>
      </span>
      <DonationStatus status={gift.status} />
    </Link>
  </li>
);

function Giving() {
  const { email } = useSession();
  const gifts = useQuery({ queryKey: ["donations"], queryFn: api.donations });
  const monthly = useQuery({ queryKey: ["monthly-gifts"], queryFn: api.monthlyGifts });
  const failed = [gifts, monthly].find((query) => query.isError);
  // Forms that were opened and left are not gifts.
  const made = gifts.data?.filter(
    (gift) => !["created", "requires_action", "canceled"].includes(gift.status),
  );
  return (
    <Page title={words.title} lead={words.signedInAs(email)} wide>
      {failed !== undefined && (
        <Failure error={failed.error} onRetry={() => void failed.refetch()} />
      )}
      {failed === undefined && (made === undefined || monthly.data === undefined) && <Loading />}
      {monthly.data !== undefined && monthly.data.length > 0 && (
        <section aria-labelledby="monthly">
          <h2 id="monthly" className="text-xl font-bold">
            {words.monthlyTitle}
          </h2>
          <ul className="mt-4 grid gap-4 sm:grid-cols-2">
            {monthly.data.map((gift) => (
              <Monthly key={gift.monthly_gift_id} gift={gift} />
            ))}
          </ul>
        </section>
      )}
      {made?.length === 0 && (
        <EmptyState
          title={words.none}
          description={words.noneBody}
          action={
            <Link to="/give" className={buttonClass()}>
              {text.give.title}
            </Link>
          }
        />
      )}
      {made !== undefined && made.length > 0 && (
        <section aria-labelledby="history">
          <h2 id="history" className="text-xl font-bold">
            {words.historyTitle}
          </h2>
          <ul className="mt-2 divide-y divide-forest/15 border-y border-forest/15">
            {made.map((gift) => (
              <Gift key={gift.donation_id} gift={gift} />
            ))}
          </ul>
        </section>
      )}
    </Page>
  );
}

export const GivingPage = () => (
  <DonorsOnly title={words.title}>
    <Giving />
  </DonorsOnly>
);
