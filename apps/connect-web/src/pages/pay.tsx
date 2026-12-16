import { useQuery, useQueryClient } from "@tanstack/react-query";
import { format } from "@uplifta/money";
import { Button, COLORS, Card, Input, buttonClass } from "@uplifta/ui";
import { useEffect, useRef, useState, type SyntheticEvent } from "react";
import { Link, Navigate, useLocation, useParams } from "react-router";
import { api, toMoney, type Donation } from "../api.ts";
import { isComplete, loadPayPal, type CardFields } from "../card-fields.ts";
import { useGivingOptions } from "../gift-form.tsx";
import { Facts, Failure, Loading, Notice, Page, whereOf } from "../parts.tsx";
import { text, whyItFailed } from "../text.ts";

const words = text.pay;
const ASK_EVERY_MS = 1500;
/** M-Pesa waits a minute for the PIN, and then we still have to hear about it. */
const SLOW_AFTER_MS = 90_000;

/** PayPal draws the field itself, border and focus ring too, with six pixels of space around it. */
const FIELD = "-mx-1.5 -my-1 min-h-[62px]";

/** Waits for the payment. Only the gateway's word counts, so we ask our own server (§6.2). */
function Waiting({ phone }: { phone: boolean }) {
  const [slow, setSlow] = useState(false);
  useEffect(() => {
    const timer = setTimeout(() => {
      setSlow(true);
    }, SLOW_AFTER_MS);
    return () => {
      clearTimeout(timer);
    };
  }, []);
  return (
    <Notice>
      <p className="font-bold">{words.waiting}</p>
      <p className="mt-1">{slow ? words.slow : phone ? words.waitingPhone : words.waitingCard}</p>
    </Notice>
  );
}

function CardPayment({ gift, onSent }: { gift: Donation; onSent: (after: Donation) => void }) {
  const clientId = useGivingOptions().data?.paypal_client_id;
  const [state, setState] = useState<"loading" | "ready" | "missing" | "paying">("loading");
  const [problem, setProblem] = useState<string>();
  const [error, setError] = useState<unknown>();
  const fields = useRef<CardFields>(undefined);
  const places = {
    name: useRef<HTMLDivElement>(null),
    number: useRef<HTMLDivElement>(null),
    expiry: useRef<HTMLDivElement>(null),
    cvv: useRef<HTMLDivElement>(null),
  };
  const { name, number, expiry, cvv } = places;
  const { donation_id: id, gateway_order: order } = gift;
  const { currency } = gift.amount;
  /** PayPal has the card. After that a new try only repeats our own call, never the card. */
  const approved = useRef(false);
  const finish = useRef(() => Promise.resolve());
  useEffect(() => {
    finish.current = async () => {
      try {
        onSent(await api.confirm(id));
      } catch (why) {
        setError(why);
        setState("ready");
      }
    };
  }, [id, onSent]);

  useEffect(() => {
    if (clientId === undefined || order === null) return;
    const shown = { current: true };
    const isGone = () => !shown.current;
    const boxes = [name, number, expiry, cvv].map((ref) => ref.current);
    const show = async () => {
      const paypal = await loadPayPal(clientId, currency);
      if (isGone()) return;
      const made = paypal.CardFields({
        // Our server made the order already, for an amount this page cannot change.
        createOrder: () => Promise.resolve(order),
        onApprove: () => {
          approved.current = true;
          void finish.current();
        },
        onCancel: () => {
          setProblem(words.canceled);
          setState("ready");
        },
        onError: () => {
          setProblem(words.refusedFields);
          setState("ready");
        },
        style: {
          input: {
            "font-size": "16px",
            "font-family": "sans-serif",
            padding: "12px",
            color: COLORS.forest,
          },
        },
      });
      if (!made.isEligible()) throw new Error("card fields are not offered");
      const [nameBox, numberBox, expiryBox, cvvBox] = boxes;
      if (!nameBox || !numberBox || !expiryBox || !cvvBox) return;
      await Promise.all([
        made.NameField().render(nameBox),
        made.NumberField().render(numberBox),
        made.ExpiryField().render(expiryBox),
        made.CVVField().render(cvvBox),
      ]);
      if (isGone()) return;
      fields.current = made;
      setState("ready");
    };
    show().catch(() => {
      if (!isGone()) setState("missing");
    });
    return () => {
      shown.current = false;
      fields.current = undefined;
      for (const box of boxes) box?.replaceChildren();
    };
  }, [clientId, currency, id, order, name, number, expiry, cvv]);

  const submit = async (event: SyntheticEvent) => {
    event.preventDefault();
    const card = fields.current;
    if (card === undefined || state !== "ready") return;
    setState("paying");
    setProblem(undefined);
    setError(undefined);
    if (approved.current) return finish.current();
    try {
      if (await isComplete(card)) {
        await card.submit();
        return;
      }
      setProblem(words.incomplete);
    } catch {
      setProblem(words.refusedFields);
    }
    setState("ready");
  };

  const box = (label: string, ref: (typeof places)["name"]) => (
    <div role="group" aria-label={label}>
      <p aria-hidden="true" className="mb-1.5 text-sm font-semibold">
        {label}
      </p>
      <div ref={ref} className={FIELD} />
    </div>
  );
  if (state === "missing") {
    return (
      <Notice tone="danger">
        <p>{words.noFields}</p>
        <div className="mt-3">
          <Button
            variant="outline"
            onClick={() => {
              window.location.reload();
            }}
          >
            {text.tryAgain}
          </Button>
        </div>
      </Notice>
    );
  }
  return (
    <form onSubmit={(event) => void submit(event)} className="flex flex-col gap-5">
      <div>
        <h2 className="text-xl font-bold">{words.cardTitle}</h2>
        <p className="mt-1 text-forest/80">{words.cardSafe}</p>
        <p className="mt-1 text-forest/80">{words.cardTest}</p>
      </div>
      {box(words.name, name)}
      {box(words.number, number)}
      <div className="grid grid-cols-2 gap-4">
        {box(words.expiry, expiry)}
        {box(words.cvv, cvv)}
      </div>
      {state === "loading" && <p role="status">{words.loadingFields}</p>}
      {problem !== undefined && <Notice tone="danger">{problem}</Notice>}
      {error !== undefined && <Failure error={error} />}
      {gift.schedule === "monthly" && <p>{words.monthlyNote}</p>}
      <Button type="submit" pending={state === "paying"} disabled={state === "loading"}>
        {words.give(format(toMoney(gift.amount)))}
      </Button>
    </form>
  );
}

/** 07… and 01…, with or without the country code. The server checks it again. */
const PHONE = /^(?:\+?254|0)(?:7|1)\d{8}$/;

function PhonePayment({ gift, onSent }: { gift: Donation; onSent: (after: Donation) => void }) {
  const [phone, setPhone] = useState("");
  const [wrong, setWrong] = useState(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<unknown>();
  const submit = async (event: SyntheticEvent) => {
    event.preventDefault();
    if (pending) return;
    const digits = phone.replace(/[\s()-]/g, "");
    const good = PHONE.test(digits);
    setWrong(!good);
    if (!good) return;
    setPending(true);
    setError(undefined);
    try {
      onSent(await api.confirm(gift.donation_id, digits));
    } catch (why) {
      setError(why);
    } finally {
      setPending(false);
    }
  };
  return (
    <form noValidate onSubmit={(event) => void submit(event)} className="flex flex-col gap-5">
      <Input
        label={words.phone}
        hint={`${words.phoneHint} ${words.phoneTest}`}
        type="tel"
        autoComplete="tel"
        value={phone}
        onChange={(event) => {
          setPhone(event.currentTarget.value);
        }}
        error={wrong ? words.phoneWrong : undefined}
      />
      {error !== undefined && <Failure error={error} />}
      <Button type="submit" pending={pending}>
        {words.ask}
      </Button>
    </form>
  );
}

export function PayPage() {
  const { id = "" } = useParams();
  const location = useLocation();
  const queries = useQueryClient();
  const from = location.state as { choices?: string; emailed?: boolean } | null;
  const key = ["donation", id];
  /** Each answer that asks for another try gets a fresh form, also the same answer twice. */
  const [tries, setTries] = useState(0);
  const donation = useQuery({
    queryKey: key,
    queryFn: () => api.donation(id),
    refetchInterval: ({ state }) => (state.data?.status === "processing" ? ASK_EVERY_MS : false),
  });
  const { data: gift } = donation;
  if (donation.isPending) {
    return (
      <Page title={words.title}>
        <Loading />
      </Page>
    );
  }
  if (gift === undefined) {
    return (
      <Page title={words.title}>
        <Failure error={donation.error} onRetry={() => void donation.refetch()} />
      </Page>
    );
  }
  if (gift.receipt_number !== null) {
    return <Navigate replace to={`/thank-you/${id}`} state={{ emailed: from?.emailed === true }} />;
  }
  const again = `/give${from?.choices === undefined ? "" : `?${from.choices}`}`;
  const phone = gift.gateway === "daraja";
  const onSent = (after: Donation) => {
    queries.setQueryData(key, after);
    if (after.status === "requires_action") setTries((before) => before + 1);
  };
  const open = gift.status === "requires_action";
  const over = gift.status === "failed" || gift.status === "canceled";
  return (
    <Page title={over ? words.failed : words.title}>
      <Card title={words.summary}>
        <Facts
          rows={[
            [text.receipt.amount, format(toMoney(gift.amount))],
            [
              text.receipt.howOften,
              gift.schedule === "monthly" ? text.give.monthly : text.give.once,
            ],
            [text.receipt.where, whereOf(gift)],
          ]}
        />
        {open && (
          <Link to={again} className="inline-flex min-h-11 items-center font-semibold underline">
            {words.change}
          </Link>
        )}
      </Card>
      {open && gift.failure_code !== null && (
        <Notice tone="danger">{whyItFailed(gift.failure_code)}</Notice>
      )}
      {open &&
        (phone ? (
          <PhonePayment key={tries} gift={gift} onSent={onSent} />
        ) : (
          <CardPayment key={tries} gift={gift} onSent={onSent} />
        ))}
      {gift.status === "processing" && <Waiting phone={phone} />}
      {over && (
        <>
          <Notice tone="danger">{whyItFailed(gift.failure_code)}</Notice>
          <div>
            <Link to={again} className={buttonClass()}>
              {words.again}
            </Link>
          </div>
        </>
      )}
    </Page>
  );
}
