import { money } from "@uplifta/money";
import { describe, expect, it, vi } from "vitest";
import { userEvent } from "vitest/browser";
import { render } from "vitest-browser-react";
import {
  Button,
  DataTable,
  Input,
  MoneyDisplay,
  Select,
  StatusBadge,
  ToastProvider,
  useToast,
  type Column,
  type ToastMessage,
} from "../src/index.ts";
import "../styles.css";

describe("Button", () => {
  it("does not submit a form unless asked to", async () => {
    const submit = vi.fn((event: { preventDefault(): void }) => {
      event.preventDefault();
    });
    const screen = await render(
      <form onSubmit={submit}>
        <Button>Plain</Button>
        <Button type="submit">Send</Button>
      </form>,
    );
    await screen.getByRole("button", { name: "Plain" }).click();
    expect(submit).not.toHaveBeenCalled();
    await screen.getByRole("button", { name: "Send" }).click();
    expect(submit).toHaveBeenCalledTimes(1);
  });

  it("while pending cannot be clicked again, and says it is busy", async () => {
    const click = vi.fn();
    const screen = await render(
      <Button pending onClick={click}>
        Approve
      </Button>,
    );
    const button = screen.getByRole("button", { name: "Approve" });
    (button.element() as HTMLButtonElement).click();
    expect(click).not.toHaveBeenCalled();
    await expect.element(button).toBeDisabled();
    await expect.element(button).toHaveAttribute("aria-busy", "true");
  });
});

describe("Input and Select", () => {
  it("tie the label, hint and error to the control", async () => {
    const screen = await render(
      <Input label="Amount" hint="Whole yen" error="Yen has no decimals." defaultValue="1.5" />,
    );
    const input = screen.getByLabelText("Amount");
    await expect.element(input).toHaveAccessibleDescription("Whole yen Yen has no decimals.");
    await expect.element(input).toHaveAttribute("aria-invalid", "true");
  });

  it("are not marked invalid without an error, and pass native props on", async () => {
    const change = vi.fn();
    const screen = await render(
      <Select label="Country" name="country" onChange={change}>
        <option value="KE">Kenya</option>
        <option value="MW">Malawi</option>
      </Select>,
    );
    const select = screen.getByLabelText("Country");
    await expect.element(select).not.toHaveAttribute("aria-invalid");
    await userEvent.selectOptions(select, "MW");
    expect(change).toHaveBeenCalledTimes(1);
    await expect.element(select).toHaveValue("MW");
  });
});

describe("MoneyDisplay", () => {
  it.each([
    [money(5000n, "GBP"), "GBP 50.00"],
    [money(1_000_000n, "UGX"), "UGX 1,000,000"],
    [money(-1050n, "USD"), "-USD 10.50"],
    [money(9_007_199_254_740_993n, "KES"), "KES 90,071,992,547,409.93"], // past float precision
  ])("shows the code and the currency's own decimals", async (value, text) => {
    const screen = await render(<MoneyDisplay value={value} />);
    expect(screen.container.textContent.replaceAll(" ", " ")).toBe(text);
  });
});

describe("StatusBadge", () => {
  it("never relies on colour alone: each tone has text and its own icon", async () => {
    const tones = ["neutral", "progress", "success", "attention", "danger"] as const;
    const screen = await render(
      <>
        {tones.map((tone) => (
          <StatusBadge key={tone} tone={tone}>
            {tone}
          </StatusBadge>
        ))}
      </>,
    );
    const shapes = [...screen.container.querySelectorAll("path")].map((p) => p.getAttribute("d"));
    expect(new Set(shapes).size).toBe(tones.length);
    for (const tone of tones) await expect.element(screen.getByText(tone)).toBeVisible();
  });
});

describe("DataTable", () => {
  const columns: Column<{ id: string; n: number }>[] = [
    { key: "id", header: "Batch", cell: (r) => r.id, rowHeader: true },
    { key: "n", header: "Transfers", cell: (r) => r.n, align: "end" },
  ];
  const table = (rows: { id: string; n: number }[]) => (
    <DataTable
      caption="Batches"
      columns={columns}
      rows={rows}
      rowKey={(r) => r.id}
      empty={<p>None yet</p>}
    />
  );

  it("is a real table: named, with column and row headers, numbers to the right", async () => {
    const screen = await render(table([{ id: "PB-1", n: 12 }]));
    await expect.element(screen.getByRole("table", { name: "Batches" })).toBeVisible();
    await expect.element(screen.getByRole("rowheader", { name: "PB-1" })).toBeVisible();
    await expect.element(screen.getByRole("columnheader", { name: "Transfers" })).toBeVisible();
    expect(getComputedStyle(screen.getByRole("cell", { name: "12" }).element()).textAlign).toBe(
      "right",
    );
  });

  it("shows the empty state instead of an empty table", async () => {
    const screen = await render(table([]));
    await expect.element(screen.getByText("None yet")).toBeVisible();
    expect(screen.container.querySelector("table")).toBeNull();
  });
});

describe("Toast", () => {
  function Trigger({ message }: { message: ToastMessage }) {
    const show = useToast();
    return (
      <button
        onClick={() => {
          show(message);
        }}
      >
        show
      </button>
    );
  }
  const app = (message: ToastMessage) => (
    <ToastProvider dismissLabel="Funga">
      <Trigger message={message} />
    </ToastProvider>
  );

  it("announces an error at once and keeps it until dismissed", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const screen = await render(app({ tone: "danger", title: "Transfer failed" }));
      const alert = screen.getByRole("alert");
      expect(alert.element().textContent).toBe(""); // there before the message is
      (screen.getByText("show").element() as HTMLElement).click();
      await vi.advanceTimersByTimeAsync(60_000);
      expect(alert.element().textContent).toContain("Transfer failed");
      (screen.getByRole("button", { name: "Funga" }).element() as HTMLElement).click();
      await vi.advanceTimersByTimeAsync(0);
      expect(alert.element().textContent).toBe("");
    } finally {
      vi.useRealTimers();
    }
  });

  it("lets good news go after a while, but not while it is being read", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const screen = await render(app({ tone: "success", title: "Batch approved" }));
      const status = screen.getByRole("status").element();
      (screen.getByText("show").element() as HTMLElement).click();
      await vi.advanceTimersByTimeAsync(100);
      const close = screen.getByRole("button", { name: "Funga" }).element() as HTMLElement;
      close.focus();
      await vi.advanceTimersByTimeAsync(60_000);
      expect(status.textContent).toContain("Batch approved");
      close.blur();
      await vi.advanceTimersByTimeAsync(5_000);
      expect(status.textContent).toContain("Batch approved");
      await vi.advanceTimersByTimeAsync(2_000);
      await expect.poll(() => status.textContent).toBe(""); // React draws it a moment later
    } finally {
      vi.useRealTimers();
    }
  });
});
