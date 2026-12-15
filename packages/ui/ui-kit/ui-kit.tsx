// Every shared component in every state, on one page. The contrast test runs
// on this page, so a new component or state belongs here too.
import { money } from "@uplifta/money";
import { useState, type ReactNode } from "react";
import {
  Button,
  COLORS,
  Card,
  DataTable,
  EmptyState,
  Input,
  Logo,
  MoneyDisplay,
  Select,
  StatusBadge,
  ToastProvider,
  useToast,
  type Column,
  type Tone,
} from "../src/index.ts";

const SWATCHES = [
  ["forest", "bg-forest text-ivory", "Navigation, headers, dark panels"],
  ["lime", "bg-lime text-forest", "Primary buttons, highlights, progress"],
  ["ivory", "bg-ivory text-forest", "App backgrounds"],
  ["white", "bg-white text-forest", "Cards, inputs, tables"],
  ["sage", "bg-sage text-white", "Secondary actions, success, charts"],
  ["amber", "bg-amber text-forest", "Attention, selected impact highlights"],
  ["danger", "bg-danger text-white", "Errors, failed payments, destructive buttons"],
] as const;

interface Batch {
  id: string;
  programme: string;
  transfers: number;
  total: ReturnType<typeof money>;
  tone: Tone;
  status: string;
}

const BATCHES: Batch[] = [
  {
    id: "PB-0007",
    programme: "Kenya – Siaya pilot",
    transfers: 412,
    total: money(618_000_000n, "KES"),
    tone: "progress",
    status: "Dispatching",
  },
  {
    id: "PB-0006",
    programme: "Malawi – Emergency response",
    transfers: 88,
    total: money(1_111_111_100n, "MWK"),
    tone: "attention",
    status: "Awaiting approval",
  },
  {
    id: "PB-0005",
    programme: "Uganda – Arua",
    transfers: 1204,
    total: money(240_800_000n, "UGX"),
    tone: "success",
    status: "Completed",
  },
  {
    id: "PB-0004",
    programme: "Botswana – Maun",
    transfers: 37,
    total: money(5_550_000n, "BWP"),
    tone: "danger",
    status: "Failed",
  },
];

const COLUMNS: Column<Batch>[] = [
  { key: "id", header: "Batch", cell: (b) => b.id, rowHeader: true },
  { key: "programme", header: "Programme", cell: (b) => b.programme },
  {
    key: "transfers",
    header: "Transfers",
    cell: (b) => b.transfers.toLocaleString("en"),
    align: "end",
  },
  { key: "total", header: "Total", cell: (b) => <MoneyDisplay value={b.total} />, align: "end" },
  {
    key: "status",
    header: "Status",
    cell: (b) => <StatusBadge tone={b.tone}>{b.status}</StatusBadge>,
  },
];

function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="flex flex-col gap-4">
      <h2 className="text-2xl font-bold">{title}</h2>
      {children}
    </section>
  );
}

function Toasts() {
  const show = useToast();
  return (
    <div className="flex flex-wrap gap-3">
      <Button
        variant="secondary"
        onClick={() => {
          show({ tone: "success", title: "Batch approved", description: "PB-0006 is now funded." });
        }}
      >
        Show success toast
      </Button>
      <Button
        variant="outline"
        onClick={() => {
          show({
            tone: "danger",
            title: "Transfer failed",
            description: "The rail refused it. The reserve was released.",
          });
        }}
      >
        Show error toast
      </Button>
    </div>
  );
}

export function UiKit() {
  const [pending, setPending] = useState(false);
  return (
    <ToastProvider dismissLabel="Dismiss">
      <header className="border-b border-forest/15 bg-white px-6 py-3">
        <Logo variant="full" height={72} />
      </header>
      <main className="mx-auto flex max-w-5xl flex-col gap-14 px-6 py-10">
        <div>
          <h1 className="text-4xl font-extrabold">UI kit</h1>
          <p className="mt-2 max-w-prose text-forest/75">
            The shared components behind Connect, Admin and Field, in every state.
          </p>
        </div>

        <Section title="Logo">
          <div className="flex flex-wrap items-center gap-6 rounded-2xl border border-forest/15 bg-white p-6">
            <Logo variant="full" height={130} />
            <Logo variant="symbol" height={96} />
            <Logo variant="symbol" height={32} />
            <Logo variant="symbol" height={16} />
          </div>
        </Section>

        <Section title="Colours">
          <ul className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
            {SWATCHES.map(([name, className, use]) => (
              <li key={name} className={`rounded-xl border border-forest/15 p-4 ${className}`}>
                <p className="font-bold">{name}</p>
                <p className="text-sm">{COLORS[name]}</p>
                <p className="mt-3 text-sm">{use}</p>
              </li>
            ))}
            <li className="rounded-xl bg-forest p-4 text-lime">
              <p className="font-bold">lime on forest</p>
              <p className="mt-3 text-sm">Highlights in dark panels</p>
            </li>
          </ul>
        </Section>

        <Section title="Type">
          <p className="text-3xl font-extrabold">Cash in hand within five days</p>
          <p className="max-w-prose">
            Plus Jakarta Sans for everything branded. Families decide for themselves how to use what
            they receive.
          </p>
          <p className="max-w-prose font-data text-sm">Inter for dense data screens in Admin.</p>
        </Section>

        <Section title="Button">
          <div className="flex flex-wrap items-center gap-3">
            <Button>Give now</Button>
            <Button variant="secondary">Approve batch</Button>
            <Button variant="outline">View details</Button>
            <Button variant="danger">Reject batch</Button>
          </div>
          <div className="flex flex-wrap items-center gap-3">
            <Button size="sm">Small</Button>
            <Button size="sm" variant="outline">
              Small outline
            </Button>
            <Button disabled>Disabled</Button>
            <Button
              pending={pending}
              onClick={() => {
                setPending(true);
                setTimeout(() => {
                  setPending(false);
                }, 2000);
              }}
            >
              Click to see pending
            </Button>
          </div>
        </Section>

        <Section title="Input and Select">
          <div className="grid gap-6 sm:grid-cols-2">
            <Input label="Email" type="email" placeholder="you@example.org" />
            <Input
              label="Amount"
              inputMode="decimal"
              hint="In whole pounds or with pence."
              defaultValue="50.00"
            />
            <Input
              label="Yen amount"
              inputMode="decimal"
              defaultValue="10.50"
              error="Yen has no decimals. Enter a whole number."
            />
            <Select label="Where should it go?" hint="You can let us choose.">
              <option>Where it is needed most</option>
              <option>Kenya – Siaya pilot</option>
              <option>Malawi – Emergency response</option>
            </Select>
            <Input label="Receipt number" defaultValue="UPL-2026-000123" disabled />
            <Select label="Reason" error="Choose a reason to continue.">
              <option>Choose…</option>
            </Select>
          </div>
        </Section>

        <Section title="Card">
          <div className="grid gap-6 sm:grid-cols-2">
            <Card title="Delivered this month" headingLevel={3}>
              <p className="text-3xl font-extrabold">
                <MoneyDisplay value={money(48_210_050n, "USD")} />
              </p>
            </Card>
            <Card title="Dark panel" headingLevel={3} surface="forest">
              <p>For highlights on Connect.</p>
              <p className="mt-2 text-2xl font-extrabold text-lime">
                <MoneyDisplay value={money(1_000_000n, "UGX")} />
              </p>
            </Card>
          </div>
        </Section>

        <Section title="Money">
          <ul className="flex flex-col items-end gap-1 self-start font-medium">
            <li>
              <MoneyDisplay value={money(5000n, "GBP")} />
            </li>
            <li>
              <MoneyDisplay value={money(111_111n, "GBP")} />
            </li>
            <li>
              <MoneyDisplay value={money(-888_888n, "GBP")} />
            </li>
            <li>
              <MoneyDisplay value={money(10_000n, "JPY")} />
            </li>
          </ul>
        </Section>

        <Section title="Status badge">
          <div className="flex flex-wrap gap-3">
            <StatusBadge tone="neutral">Draft</StatusBadge>
            <StatusBadge tone="progress">Dispatching</StatusBadge>
            <StatusBadge tone="success">Paid</StatusBadge>
            <StatusBadge tone="attention">Needs review</StatusBadge>
            <StatusBadge tone="danger">Failed</StatusBadge>
          </div>
        </Section>

        <Section title="Data table">
          <DataTable
            caption="Payout batches"
            columns={COLUMNS}
            rows={BATCHES}
            rowKey={(b) => b.id}
            empty={null}
          />
        </Section>

        <Section title="Empty state">
          <Card>
            <DataTable
              caption="Open cases"
              columns={COLUMNS}
              rows={[]}
              rowKey={(b) => b.id}
              empty={
                <EmptyState
                  title="No open cases"
                  description="Every transfer matched the rail statement this morning."
                  action={<Button variant="outline">View closed cases</Button>}
                />
              }
            />
          </Card>
        </Section>

        <Section title="Toast">
          <Toasts />
        </Section>
      </main>
    </ToastProvider>
  );
}
