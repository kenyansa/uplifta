// Pieces several pages share.
import { format } from "@uplifta/money";
import { Button, StatusBadge } from "@uplifta/ui";
import { useEffect, useId, useRef, type ReactNode } from "react";
import { ApiError, toMoney, type Donation } from "./api.ts";
import { COUNTRY_NAMES, STATUS, day, text } from "./text.ts";

/** Names the page, and moves focus to its title so a screen reader starts there. */
export function Page(props: {
  title: string;
  lead?: ReactNode;
  wide?: boolean;
  children: ReactNode;
}) {
  const { title, lead, wide = false, children } = props;
  return (
    <div className={`mx-auto w-full px-5 py-10 sm:py-14 ${wide ? "max-w-4xl" : "max-w-xl"}`}>
      <PageTitle title={title} className="text-3xl font-extrabold text-balance sm:text-4xl" />
      {lead !== undefined && <div className="mt-3 text-lg text-forest/80">{lead}</div>}
      <div className="mt-8 flex flex-col gap-8">{children}</div>
    </div>
  );
}

/** Not on the first page of a visit: there the browser starts at the top by itself. */
let visited = false;

export function PageTitle({ title, className }: { title: string; className: string }) {
  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    document.title = `${title} · Uplifta`;
    if (visited) heading.current?.focus();
    visited = true;
  }, [title]);
  return (
    <h1 ref={heading} tabIndex={-1} className={`focus:outline-none focus:shadow-none ${className}`}>
      {title}
    </h1>
  );
}

export function messageFor(error: unknown): string {
  const { errors } = text;
  if (!(error instanceof ApiError)) return errors.other;
  if (error.status === 0) return errors.offline;
  if (error.status === 429) return errors.busy;
  if (error.status === 401) return errors.signedOut;
  if (error.status === 404) return errors.notFound;
  if (error.code === "payment_provider_unavailable") return errors.provider;
  if (error.code === "email_unavailable") return errors.email;
  if (error.code === "try_again_later") return errors.later;
  return errors.other;
}

/** Something to know now. `danger` interrupts a screen reader; the others wait. */
export function Notice({
  tone = "info",
  children,
}: {
  tone?: "info" | "danger";
  children: ReactNode;
}) {
  return (
    <div
      role={tone === "danger" ? "alert" : "status"}
      className={`rounded-xl border-l-4 bg-white p-4 ${tone === "danger" ? "border-danger" : "border-sage"}`}
    >
      {children}
    </div>
  );
}

export function Failure({ error, onRetry }: { error: unknown; onRetry?: () => void }) {
  return (
    <Notice tone="danger">
      <p>{messageFor(error)}</p>
      {onRetry !== undefined && (
        <div className="mt-3">
          <Button variant="outline" onClick={onRetry}>
            {text.tryAgain}
          </Button>
        </div>
      )}
    </Notice>
  );
}

export const Loading = () => (
  <p role="status" className="text-forest/75">
    {text.loading}
  </p>
);

export interface Choice<T extends string> {
  value: T;
  label: ReactNode;
}

/** A few options of which one holds, as native radio buttons: keyboards and readers know them. */
export function Choices<T extends string>(props: {
  legend: string;
  options: readonly Choice<T>[];
  value: T;
  onChange: (value: T) => void;
  columns?: string;
}) {
  const { legend, options, value, onChange, columns = "grid-cols-2" } = props;
  const name = useId();
  return (
    <fieldset>
      <legend className="mb-1.5 text-sm font-semibold">{legend}</legend>
      <div className={`grid gap-2 ${columns}`}>
        {options.map((option) => (
          <label
            key={option.value}
            className="flex min-h-12 cursor-pointer items-center justify-center rounded-lg border border-forest/60 bg-white px-3 text-center font-semibold tabular-nums hover:border-forest has-checked:border-2 has-checked:border-forest has-checked:bg-lime has-focus-visible:outline-2 has-focus-visible:outline-offset-2 has-focus-visible:outline-forest"
          >
            <input
              type="radio"
              name={name}
              value={option.value}
              checked={value === option.value}
              onChange={() => {
                onChange(option.value);
              }}
              className="sr-only"
            />
            {option.label}
          </label>
        ))}
      </div>
    </fieldset>
  );
}

export const DonationStatus = ({ status }: { status: Donation["status"] }) => (
  <StatusBadge tone={STATUS[status].tone}>{STATUS[status].label}</StatusBadge>
);

export const whereOf = ({ restriction }: Pick<Donation, "restriction">) =>
  restriction.kind === "country" ? COUNTRY_NAMES[restriction.country] : text.give.anywhere;

const BRANDS: Record<string, string> = { VISA: "Visa", MASTERCARD: "Mastercard", AMEX: "Amex" };
export const cardName = ({ brand, last4 }: { brand: string; last4: string }) =>
  `${BRANDS[brand] ?? "Card"} ending in ${last4}`;

export function Facts({ rows }: { rows: readonly (readonly [string, ReactNode])[] }) {
  return (
    <dl className="divide-y divide-forest/15">
      {rows.map(([name, value]) => (
        <div key={name} className="flex flex-wrap justify-between gap-x-6 gap-y-1 py-3">
          <dt className="text-forest/75">{name}</dt>
          <dd className="text-right font-semibold tabular-nums">{value}</dd>
        </div>
      ))}
    </dl>
  );
}

export function Receipt({ gift }: { gift: Donation }) {
  const names = text.receipt;
  return (
    <Facts
      rows={[
        [names.amount, format(toMoney(gift.amount))],
        ...(gift.receipt_number === null ? [] : [[names.number, gift.receipt_number] as const]),
        [names.date, day(gift.succeeded_at ?? gift.created_at)],
        [names.where, whereOf(gift)],
        [names.howOften, gift.schedule === "monthly" ? text.give.monthly : text.give.once],
        ...(gift.card === null ? [] : [[names.paidWith, cardName(gift.card)] as const]),
        ...(gift.mpesa_receipt === null ? [] : [[names.mpesaNumber, gift.mpesa_receipt] as const]),
        [names.state, <DonationStatus key="status" status={gift.status} />],
      ]}
    />
  );
}
