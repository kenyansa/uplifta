import { setTimeout as sleep } from "node:timers/promises";
import { describe, expect, it } from "vitest";
import { startRounds } from "../src/rounds.ts";

describe("rounds", () => {
  it("start at once, again when woken, also during work, and stop cleanly", async () => {
    let done = 0;
    let working = 0;
    const rounds = startRounds(60_000, async () => {
      expect(++working).toBe(1);
      await sleep(20);
      working--;
      done++;
    });
    await expect.poll(() => done).toBe(1);
    await sleep(30);
    expect(done).toBe(1);
    rounds.wake();
    await sleep(10);
    rounds.wake();
    await expect.poll(() => done).toBe(3);
    await rounds.stop();
    expect([done, working]).toEqual([3, 0]);
  });
});
