// Pieces several pages share.
import type { UseQueryResult } from "@tanstack/react-query";
import { Button, Input, MoneyDisplay, StatusBadge, type ButtonProps } from "@uplifta/ui";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { Link } from "react-router";
import { toMoney, type BatchStatus, type TransferStatus, type WireMoney } from "./api.ts";
import { shortId } from "./ids.ts";
import { useSession } from "./session.tsx";
import { BATCH_STATUS, TRANSFER_STATUS, messageFor, text } from "./text.ts";

export const LINK = "font-semibold underline underline-offset-2 hover:no-underline";

/** Not on the first page of a visit: there the browser starts at the top by itself. */
let visited = false;

/** Names the page, and moves focus to its title so a screen reader starts there. */
export function Page(props: {
  title: string;
  lead?: ReactNode;
  /** Next to the title: what can be done here. */
  action?: ReactNode;
  children?: ReactNode;
}) {
  const { title, lead, action, children } = props;
  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    document.title = `${title} · Uplifta Admin`;
    if (visited) heading.current?.focus();
    visited = true;
  }, [title]);
  return (
    <div className="flex flex-col gap-6">
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div>
          <h1
            ref={heading}
            tabIndex={-1}
            className="text-2xl font-extrabold text-balance focus:shadow-none focus:outline-none sm:text-3xl"
          >
            {title}
          </h1>
          {lead !== undefined && <div className="mt-2 max-w-prose text-forest/80">{lead}</div>}
        </div>
        {action}
      </div>
      {children}
    </div>
  );
}

/** Something to know now. `danger` interrupts a screen reader; the others wait. */
export function Notice({
  tone = "info",
  children,
}: {
  tone?: "info" | "attention" | "danger";
  children: ReactNode;
}) {
  const border = { info: "border-sage", attention: "border-amber", danger: "border-danger" }[tone];
  return (
    <div
      role={tone === "danger" ? "alert" : "status"}
      className={`rounded-xl border-l-4 bg-white p-4 ${border}`}
    >
      {children}
    </div>
  );
}

export const Loading = () => (
  <p role="status" className="text-forest/75">
    {text.loading}
  </p>
);

/**
 * What a query found. What was found before stays in sight when asking again
 * fails, but never without saying that it may be old.
 */
export function Show<T>({
  query,
  children,
}: {
  query: UseQueryResult<T>;
  children: (data: T) => ReactNode;
}) {
  const { data, error } = query;
  return (
    <>
      {error !== null && (
        <Notice tone="danger">
          <p>{messageFor(error)}</p>
          <div className="mt-3">
            <Button
              variant="outline"
              size="sm"
              pending={query.isFetching}
              onClick={() => void query.refetch()}
            >
              {text.tryAgain}
            </Button>
          </div>
        </Notice>
      )}
      {data !== undefined ? children(data) : error === null && <Loading />}
    </>
  );
}

export function Facts({ rows }: { rows: readonly (readonly [string, ReactNode] | null)[] }) {
  return (
    <dl className="divide-y divide-forest/15 font-data text-sm">
      {rows
        .filter((row) => row !== null)
        .map(([name, value]) => (
          <div key={name} className="flex flex-wrap justify-between gap-x-6 gap-y-1 py-2.5">
            <dt className="text-forest/75">{name}</dt>
            <dd className="text-right font-semibold break-words tabular-nums">{value}</dd>
          </div>
        ))}
    </dl>
  );
}

export const Amount = ({ value }: { value: WireMoney | null }) =>
  value === null ? text.none : <MoneyDisplay value={toMoney(value)} />;

/**
 * Who it was. Only an id: names stay with the identity provider (§5.4). The
 * whole id is there for pointers and for screen readers' users who copy it.
 */
export function Who({ id }: { id: string | null }) {
  const { staff } = useSession();
  if (id === null) return text.none;
  if (id === staff.id) return text.you;
  // Services and jobs have names, people have UUIDs.
  return <span title={id}>{id.length === 36 ? shortId(id) : id}</span>;
}

export const BatchBadge = ({ status }: { status: BatchStatus }) => (
  <StatusBadge tone={BATCH_STATUS[status].tone}>{BATCH_STATUS[status].label}</StatusBadge>
);
export const TransferBadge = ({ status }: { status: TransferStatus }) => (
  <StatusBadge tone={TRANSFER_STATUS[status].tone}>{TRANSFER_STATUS[status].label}</StatusBadge>
);

export const BatchLink = ({ id }: { id: string }) => (
  <Link to={`/pay/batches/${id}`} className={LINK}>
    {text.batches.name(shortId(id))}
  </Link>
);
export const TransferLink = ({ id }: { id: string }) => (
  <Link to={`/pay/payments/${id}`} className={LINK}>
    {text.transfer.name(shortId(id))}
  </Link>
);

/** Our lists say where the next page starts. The way back is remembered here. */
export function usePages() {
  const [starts, setStarts] = useState<readonly string[]>([]);
  return {
    /** Null on the first page. */
    at: starts.at(-1) ?? null,
    number: starts.length + 1,
    forth: (next: string) => {
      setStarts((before) => [...before, next]);
    },
    back: () => {
      setStarts((before) => before.slice(0, -1));
    },
  };
}

export function Pager({
  pages,
  next,
}: {
  pages: ReturnType<typeof usePages>;
  next: string | null;
}) {
  if (pages.at === null && next === null) return null;
  return (
    <nav aria-label={text.pager.label} className="flex items-center justify-end gap-3 text-sm">
      <Button size="sm" variant="outline" disabled={pages.at === null} onClick={pages.back}>
        {text.pager.previous}
      </Button>
      <span className="tabular-nums">{text.pager.page(pages.number)}</span>
      <Button
        size="sm"
        variant="outline"
        disabled={next === null}
        onClick={() => {
          if (next !== null) pages.forth(next);
        }}
      >
        {text.pager.next}
      </Button>
    </nav>
  );
}

const REASON = { minLength: 5, maxLength: 500 };
export const ReasonInput = (props: {
  label: string;
  value: string;
  onChange: (value: string) => void;
}) => (
  <Input
    label={props.label}
    value={props.value}
    required
    autoComplete="off"
    {...REASON}
    onChange={(event) => {
      props.onChange(event.target.value);
    }}
  />
);

/** A button that asks why before it does anything: the reason goes into the audit trail. */
export function AskWhy(props: {
  label: string;
  /** What it is about, for a screen reader, where the label alone does not say: in a list of them. */
  about?: string;
  question: string;
  variant?: ButtonProps["variant"];
  size?: ButtonProps["size"];
  pending: boolean;
  onAnswer: (reason: string) => void;
}) {
  const { label, about, question, variant = "outline", size = "md", pending, onAnswer } = props;
  const [open, setOpen] = useState(false);
  const [reason, setReason] = useState("");
  if (!open) {
    return (
      <Button
        variant={variant}
        size={size}
        {...(about === undefined ? {} : { "aria-label": `${label}: ${about}` })}
        onClick={() => {
          setOpen(true);
        }}
      >
        {label}
      </Button>
    );
  }
  return (
    <form
      className="flex w-full max-w-md min-w-64 flex-col gap-3 text-left whitespace-normal"
      onSubmit={(event) => {
        event.preventDefault();
        onAnswer(reason.trim());
      }}
    >
      <ReasonInput label={question} value={reason} onChange={setReason} />
      <div className="flex flex-wrap gap-2">
        <Button type="submit" variant={variant} size={size} pending={pending}>
          {label}
        </Button>
        <Button
          variant="outline"
          size={size}
          disabled={pending}
          onClick={() => {
            setOpen(false);
          }}
        >
          {text.back}
        </Button>
      </div>
    </form>
  );
}
