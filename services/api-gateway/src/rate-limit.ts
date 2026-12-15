// Token buckets in Redis, shared by every gateway process (spec §5.4).
import { isIPv6 } from "node:net";
import type { Logger } from "@uplifta/logger";
import { createClient, defineScript, type CommandParser } from "redis";

export interface Limit {
  /** Requests that may come at once. */
  burst: number;
  /** Requests a second after that. */
  perSecond: number;
}

/** Redis's own clock, so gateways whose clocks differ still agree. */
const takeToken = defineScript({
  NUMBER_OF_KEYS: 1,
  SCRIPT: `
    local burst, rate = tonumber(ARGV[1]), tonumber(ARGV[2])
    local t = redis.call('TIME')
    local now = tonumber(t[1]) * 1000 + math.floor(tonumber(t[2]) / 1000)
    local saved = redis.call('HMGET', KEYS[1], 'tokens', 'at')
    local tokens, at = tonumber(saved[1]) or burst, tonumber(saved[2]) or now
    tokens = math.min(burst, tokens + math.max(0, now - at) * rate / 1000)
    local wait = 0
    if tokens >= 1 then tokens = tokens - 1 else wait = math.ceil((1 - tokens) * 1000 / rate) end
    redis.call('HSET', KEYS[1], 'tokens', tostring(tokens), 'at', now)
    redis.call('PEXPIRE', KEYS[1], math.ceil(burst * 1000 / rate) + 1000)
    return wait`,
  parseCommand(parser: CommandParser, key: string, limit: Limit) {
    parser.pushKey(key);
    parser.push(String(limit.burst), String(limit.perSecond));
  },
  transformReply: (wait: unknown) => Number(wait),
});

export interface RateLimiter {
  /** Takes one request from `name`'s bucket: 0, or how many ms until there is one. */
  take(name: string, limit: Limit): Promise<number>;
  ping(): Promise<unknown>;
  close(): void;
}

const REPLY_WITHIN_MS = 250;

/**
 * Lets everyone through while Redis is down, and logs it: losing the limits
 * for a while is better than turning every donor away.
 */
export async function createRateLimiter(url: string, logger: Logger): Promise<RateLimiter> {
  const client = createClient({
    url,
    scripts: { takeToken },
    // Fail at once while disconnected, instead of queueing.
    disableOfflineQueue: true,
    socket: { connectTimeout: 2000, reconnectStrategy: (tries) => Math.min(tries * 100, 2000) },
  });
  client.on("error", (error: unknown) => {
    logger.warn({ err: error }, "redis connection failed");
  });
  // Keeps trying in the background: a gateway without limits is still up.
  void client.connect().catch(() => undefined);
  await new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, 2000);
    client.once("ready", () => {
      clearTimeout(timer);
      resolve();
    });
  });

  return {
    async take(name, limit) {
      let timer: NodeJS.Timeout | undefined;
      const late = new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          reject(new Error("redis did not answer in time"));
        }, REPLY_WITHIN_MS);
      });
      try {
        return await Promise.race([client.takeToken(`rate:${name}`, limit), late]);
      } catch (error) {
        logger.error({ err: error }, "rate limits are off: redis is not answering");
        return 0;
      } finally {
        clearTimeout(timer);
      }
    },
    ping: () => client.ping(),
    close: () => {
      client.destroy();
    },
  };
}

/**
 * The address a limit counts for. An IPv6 customer usually has a whole /64,
 * so counting single addresses would limit nobody.
 */
export function networkOf(ip: string): string {
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(ip)?.[1];
  if (mapped !== undefined) return mapped;
  if (!isIPv6(ip)) return ip;
  const [head = "", tail] = (ip.split("%")[0] ?? "").split("::");
  const left = head === "" ? [] : head.split(":");
  const right = tail === undefined || tail === "" ? [] : tail.split(":");
  const zeros = tail === undefined ? 0 : 8 - left.length - right.length;
  const groups = [...left, ...Array.from({ length: zeros }, () => "0"), ...right];
  return `${groups
    .slice(0, 4)
    .map((group) => parseInt(group, 16).toString(16))
    .join(":")}::/64`;
}
