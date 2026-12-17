// How fast each rail may be used (spec §5.3, §8.4): shared through Redis by
// every copy of this service.
import type { Rail } from "@uplifta/contracts";
import type { Logger } from "@uplifta/logger";
import { createClient, defineScript, type CommandParser } from "redis";

/**
 * Gives each caller the next free moment, and says how long to wait for it.
 * Redis's own clock, in microseconds. A quarter of a second's worth may go at once.
 */
const nextSlot = defineScript({
  NUMBER_OF_KEYS: 1,
  SCRIPT: `
    local every = math.ceil(1000000 / tonumber(ARGV[1]))
    local t = redis.call('TIME')
    local now = tonumber(t[1]) * 1000000 + tonumber(t[2])
    local slot = math.max(tonumber(redis.call('GET', KEYS[1]) or 0), now - 250000)
    redis.call('SET', KEYS[1], string.format('%.0f', slot + every), 'PX', 60000)
    return math.max(0, math.ceil((slot - now) / 1000))`,
  parseCommand(parser: CommandParser, key: string, perSecond: number) {
    parser.pushKey(key);
    parser.push(String(perSecond));
  },
  transformReply: (wait: unknown) => Number(wait),
});

export interface Pace {
  /**
   * How many ms to wait before using the rail. Throws while Redis does not
   * answer: then nothing is sent, because a rail that is overrun blocks us.
   */
  next(rail: Rail, perSecond: number): Promise<number>;
  ping(): Promise<unknown>;
  close(): void;
}

const ANSWER_WITHIN_MS = 1000;

export function createPace(url: string, logger: Logger): Pace {
  const client = createClient({
    url,
    scripts: { nextSlot },
    disableOfflineQueue: true,
    socket: { connectTimeout: 2000, reconnectStrategy: (tries) => Math.min(tries * 100, 2000) },
  });
  client.on("error", (error: unknown) => {
    logger.warn({ err: error }, "redis connection failed");
  });
  void client.connect().catch(() => undefined);
  const inTime = async <T>(work: Promise<T>): Promise<T> => {
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        reject(new Error("redis did not answer in time"));
      }, ANSWER_WITHIN_MS);
    });
    try {
      return await Promise.race([work, late]);
    } finally {
      clearTimeout(timer);
    }
  };
  return {
    next: (rail, perSecond) => inTime(client.nextSlot(`payout:pace:${rail}`, perSecond)),
    ping: () => inTime(client.ping()),
    close: () => {
      client.destroy();
    },
  };
}
