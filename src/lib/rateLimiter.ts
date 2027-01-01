import { randomUUID } from 'node:crypto';
import { Redis } from 'ioredis';
import { env } from '../env.js';

export const TEAM_INVITE_LIMITER = Symbol('TEAM_INVITE_LIMITER');

export interface RateLimitWindow {
  key: string;
  limit: number;
  windowMs: number;
}

export interface RateLimitResult {
  allowed: boolean;
  retryAfterSeconds: number;
}

export interface ActionRateLimiter {
  consume(windows: readonly RateLimitWindow[]): Promise<RateLimitResult>;
  onModuleDestroy?: () => void;
}

const SLIDING_WINDOW_LUA = `
local count = #KEYS
local attemptId = ARGV[1]
local time = redis.call('TIME')
local now = tonumber(time[1]) * 1000 + math.floor(tonumber(time[2]) / 1000)

local maxRetryMs = 0
for i = 1, count do
  local limit = tonumber(ARGV[1 + (i - 1) * 2 + 1])
  local windowMs = tonumber(ARGV[1 + (i - 1) * 2 + 2])
  local cutoff = now - windowMs
  redis.call('ZREMRANGEBYSCORE', KEYS[i], '-inf', cutoff)
  if redis.call('ZCARD', KEYS[i]) >= limit then
    local oldest = redis.call('ZRANGE', KEYS[i], 0, 0, 'WITHSCORES')
    local retryMs = windowMs
    if oldest[2] then
      retryMs = math.max(1, tonumber(oldest[2]) + windowMs - now)
    end
    if retryMs > maxRetryMs then
      maxRetryMs = retryMs
    end
  end
end

if maxRetryMs > 0 then
  return {0, maxRetryMs}
end

for i = 1, count do
  local windowMs = tonumber(ARGV[1 + (i - 1) * 2 + 2])
  redis.call('ZADD', KEYS[i], now, attemptId)
  redis.call('PEXPIRE', KEYS[i], windowMs)
end

return {1, 0}
`;

export class MemoryActionRateLimiter implements ActionRateLimiter {
  private readonly buckets = new Map<string, number[]>();
  private readonly now: () => number;

  constructor(now: () => number = Date.now) {
    this.now = now;
  }

  consume(windows: readonly RateLimitWindow[]): Promise<RateLimitResult> {
    if (windows.length === 0) {
      return Promise.resolve({ allowed: true, retryAfterSeconds: 0 });
    }
    const currentTime = this.now();
    const prunedByKey = new Map<string, number[]>();
    let maxRetryMs = 0;

    for (const window of windows) {
      const cutoff = currentTime - window.windowMs;
      const existing = this.buckets.get(window.key) ?? [];
      const active = existing.filter((timestamp) => timestamp > cutoff);
      prunedByKey.set(window.key, active);
      if (active.length >= window.limit) {
        const oldest = active[0];
        const retryMs =
          oldest !== undefined
            ? Math.max(1, oldest + window.windowMs - currentTime)
            : window.windowMs;
        if (retryMs > maxRetryMs) {
          maxRetryMs = retryMs;
        }
      }
    }

    for (const [key, active] of prunedByKey) {
      if (active.length === 0) {
        this.buckets.delete(key);
      } else {
        this.buckets.set(key, active);
      }
    }

    if (maxRetryMs > 0) {
      return Promise.resolve({
        allowed: false,
        retryAfterSeconds: Math.ceil(maxRetryMs / 1000),
      });
    }

    for (const window of windows) {
      const active = this.buckets.get(window.key) ?? [];
      active.push(currentTime);
      this.buckets.set(window.key, active);
    }

    return Promise.resolve({ allowed: true, retryAfterSeconds: 0 });
  }
}

export interface RedisEvalClient {
  eval(
    script: string,
    numKeys: number,
    ...args: Array<string | number>
  ): Promise<unknown>;
}

export class RedisActionRateLimiter implements ActionRateLimiter {
  private readonly redis: RedisEvalClient;
  private readonly keyPrefix: string;

  constructor(redis: RedisEvalClient, namespace: string) {
    this.redis = redis;
    this.keyPrefix = `neuton:rl:{${namespace}}`;
  }

  async consume(windows: readonly RateLimitWindow[]): Promise<RateLimitResult> {
    if (windows.length === 0) {
      return { allowed: true, retryAfterSeconds: 0 };
    }
    const keys = windows.map((window) => `${this.keyPrefix}:${window.key}`);
    const args: Array<string | number> = [randomUUID()];
    for (const window of windows) {
      args.push(window.limit, window.windowMs);
    }

    const raw = await this.redis.eval(
      SLIDING_WINDOW_LUA,
      keys.length,
      ...keys,
      ...args,
    );
    if (!Array.isArray(raw) || raw.length !== 2) {
      throw new Error('Unexpected action rate limiter result');
    }
    const allowedFlag = Number(raw[0]);
    const retryMs = Number(raw[1]);
    if (
      (allowedFlag !== 0 && allowedFlag !== 1) ||
      !Number.isFinite(retryMs) ||
      retryMs < 0
    ) {
      throw new Error('Unexpected action rate limiter result');
    }
    return {
      allowed: allowedFlag === 1,
      retryAfterSeconds:
        allowedFlag === 1 ? 0 : Math.max(1, Math.ceil(retryMs / 1000)),
    };
  }
}

export function createActionRateLimiter(options: {
  namespace: string;
  redisUrl?: string;
  nodeEnv?: string;
}): ActionRateLimiter {
  const mode = options.nodeEnv ?? env.NODE_ENV;
  if (mode === 'test') {
    return new MemoryActionRateLimiter();
  }
  const redis = new Redis(options.redisUrl ?? env.UPSTASH_REDIS_URL, {
    lazyConnect: true,
    enableOfflineQueue: false,
    enableReadyCheck: false,
    autoResendUnfulfilledCommands: false,
    maxRetriesPerRequest: 0,
    connectTimeout: 1000,
    commandTimeout: 1000,
  });
  redis.on('error', () => undefined);
  const limiter = new RedisActionRateLimiter(redis, options.namespace);
  return {
    consume: limiter.consume.bind(limiter),
    onModuleDestroy: () => {
      redis.disconnect();
    },
  };
}
