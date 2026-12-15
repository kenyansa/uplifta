import { describe, expect, it, vi } from "vitest";
import { startDaily, untilHour } from "../src/index.ts";

describe("the daily schedule", () => {
  it("counts to the next time it is that hour in UTC", () => {
    const hours = (time: string) => untilHour(1, new Date(time)) / 3_600_000;
    expect(hours("2026-12-15T00:00:00Z")).toBe(1);
    expect(hours("2026-12-15T01:00:00Z")).toBe(24);
    expect(hours("2026-12-31T23:30:00Z")).toBe(1.5);
  });

  it("runs at once and then every day, until stopped", async () => {
    vi.useFakeTimers({ now: new Date("2026-12-15T13:00:00Z") });
    try {
      const task = vi.fn(() => Promise.resolve());
      const daily = startDaily(1, task);
      expect(task).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(12 * 3_600_000);
      expect(task).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(24 * 3_600_000);
      expect(task).toHaveBeenCalledTimes(3);
      await daily.stop();
      await vi.advanceTimersByTimeAsync(48 * 3_600_000);
      expect(task).toHaveBeenCalledTimes(3);
    } finally {
      vi.useRealTimers();
    }
  });
});
