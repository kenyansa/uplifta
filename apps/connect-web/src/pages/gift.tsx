import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { format } from "@uplifta/money";
import { Button, Card, Select } from "@uplifta/ui";
import { useState } from "react";
import { Link, useParams } from "react-router";
import {
  COUNTRIES,
  api,
  toMoney,
  type Country,
  type Donation,
  type RefundOutlook,
  type RefundRequest,
} from "../api.ts";
import { Failure, Loading, Notice, Page, Receipt } from "../parts.tsx";
import { COUNTRY_NAMES, dayAndTime, text } from "../text.ts";
import { DonorsOnly } from "./giving.tsx";

const words = text.gift;

const WHY: Record<RefundRequest["cause"], string> = {
  disbursed: words.disbursed,
  window_passed: words.windowPassed,
  method: words.method,
};

function Asked({ request }: { request: RefundRequest }) {
  if (request.status === "approved") return <Notice>{words.refunding}</Notice>;
  if (request.status === "declined") {
    return <Notice>{words.declined(request.decision_reason ?? "")}</Notice>;
  }
  const wish = request.reallocate_to;
  return (
    <Notice>
      {wish?.kind === "country"
        ? words.pendingElsewhere(COUNTRY_NAMES[wish.country])
        : words.pending}
    </Notice>
  );
}

function Refund({ gift, outlook }: { gift: Donation; outlook: RefundOutlook }) {
  const queries = useQueryClient();
  const [asking, setAsking] = useState(false);
  const [country, setCountry] = useState<Country>("KE");
  const request = useMutation({
    mutationFn: (reallocateTo: Country | undefined) =>
      api.askRefund(gift.donation_id, reallocateTo),
    // Also after an error: a payout may have used the gift since the page was opened.
    onSettled: () =>
      Promise.all([
        queries.invalidateQueries({ queryKey: ["donation", gift.donation_id] }),
        queries.invalidateQueries({ queryKey: ["donations"] }),
        queries.invalidateQueries({ queryKey: ["refund", gift.donation_id] }),
      ]),
  });
  if (outlook.request !== null && outlook.request.status !== "declined") {
    return <Asked request={outlook.request} />;
  }
  if (outlook.refund === "no") {
    return outlook.request === null ? null : <Asked request={outlook.request} />;
  }
  return (
    <Card title={words.refundTitle}>
      <div className="flex flex-col gap-4">
        {outlook.request !== null && <Asked request={outlook.request} />}
        {request.isError && <Failure error={request.error} />}
        {outlook.refund === "now" ? (
          <>
            <p>
              {words.refundNow}
              {outlook.until !== null && ` ${words.refundUntil(dayAndTime(outlook.until))}`}
            </p>
            {asking ? (
              <div role="group" aria-label={words.refundButton} className="flex flex-col gap-3">
                <p className="font-semibold">{words.refundAsk(format(toMoney(gift.amount)))}</p>
                <div className="flex flex-wrap gap-3">
                  <Button
                    variant="danger"
                    autoFocus
                    pending={request.isPending}
                    onClick={() => {
                      request.mutate(undefined);
                    }}
                  >
                    {words.refundYes}
                  </Button>
                  <Button
                    variant="outline"
                    onClick={() => {
                      setAsking(false);
                    }}
                  >
                    {words.refundNo}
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
                  {words.refundButton}
                </Button>
              </div>
            )}
          </>
        ) : (
          <>
            <p>{outlook.cause === null ? words.windowPassed : WHY[outlook.cause]}</p>
            <div>
              <Button
                variant="outline"
                pending={request.isPending}
                onClick={() => {
                  request.mutate(undefined);
                }}
              >
                {words.ask}
              </Button>
            </div>
            {outlook.cause === "disbursed" && (
              <div className="flex flex-col gap-3 border-t border-forest/15 pt-4">
                <Select
                  label={words.elsewhere}
                  value={country}
                  onChange={(event) => {
                    setCountry(event.currentTarget.value as Country);
                  }}
                >
                  {COUNTRIES.map((code) => (
                    <option key={code} value={code}>
                      {COUNTRY_NAMES[code]}
                    </option>
                  ))}
                </Select>
                <div>
                  <Button
                    variant="secondary"
                    pending={request.isPending}
                    onClick={() => {
                      request.mutate(country);
                    }}
                  >
                    {words.elsewhereButton}
                  </Button>
                </div>
              </div>
            )}
          </>
        )}
      </div>
    </Card>
  );
}

function Gift() {
  const { id = "" } = useParams();
  const donation = useQuery({
    queryKey: ["donation", id],
    queryFn: () => api.donation(id),
    refetchInterval: ({ state }) => (state.data?.status === "refund_pending" ? 2000 : false),
  });
  const paid = donation.data?.status === "succeeded";
  const outlook = useQuery({
    queryKey: ["refund", id],
    queryFn: () => api.refundOutlook(id),
    enabled: paid,
  });
  const failed = [donation, outlook].find((query) => query.isError);
  return (
    <Page title={words.title}>
      <Link to="/giving" className="inline-flex min-h-11 items-center font-semibold underline">
        {words.back}
      </Link>
      {failed !== undefined && (
        <Failure error={failed.error} onRetry={() => void failed.refetch()} />
      )}
      {donation.isPending && <Loading />}
      {donation.data !== undefined && (
        <Card title={text.thanks.receiptTitle}>
          <Receipt gift={donation.data} />
        </Card>
      )}
      {donation.data?.status === "succeeded" && <WhereItWent id={id} />}
      {donation.data?.status === "refund_pending" && <Notice>{words.refunding}</Notice>}
      {donation.data?.status === "succeeded" && outlook.data !== undefined && (
        <Refund gift={donation.data} outlook={outlook.data} />
      )}
    </Page>
  );
}

export const GiftPage = () => (
  <DonorsOnly title={words.title}>
    <Gift />
  </DonorsOnly>
);

/** Where this gift went, by programme (§10): never a family. */
function WhereItWent({ id }: { id: string }) {
  // Insights hears of a gift moments after it is paid: ask again until it has.
  const went = useQuery({
    queryKey: ["gifts-went"],
    queryFn: api.whereGiftsWent,
    refetchInterval: ({ state }) =>
      state.data?.gifts.some((one) => one.donation_id === id) === true ? false : 3_000,
  });
  const gift = went.data?.gifts.find((one) => one.donation_id === id);
  if (went.isError) return <Failure error={went.error} onRetry={() => void went.refetch()} />;
  if (gift === undefined) return null;
  const words_ = text.went;
  return (
    <Card title={words_.title}>
      {gift.programmes.length === 0 ? (
        <p>{words_.notYet}</p>
      ) : (
        <ul className="flex flex-col gap-4">
          {gift.programmes.map((programme) => (
            <li key={programme.programme_id} className="flex flex-col gap-1">
              <span className="font-semibold">
                {words_.programme(COUNTRY_NAMES[programme.country])}:{" "}
                {words_.share(
                  format(toMoney(programme.amount)),
                  format(toMoney(programme.in_dollars)),
                )}
              </span>
              {programme.programme_delivered_share !== null && (
                <span>
                  {text.impact.percent(programme.programme_delivered_share)} {words_.paidOut}
                </span>
              )}
            </li>
          ))}
        </ul>
      )}
    </Card>
  );
}
