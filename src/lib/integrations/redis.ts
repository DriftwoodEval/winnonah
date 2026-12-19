import Redis from "ioredis";
import { env } from "~/env";

const globalForRedis = globalThis as unknown as {
	redis: Redis | undefined;
};

export const redis =
	globalForRedis.redis ??
	new Redis({
		host: env.REDIS_HOST,
		lazyConnect: true,
		// A command on a half-open connection (Redis restarted or the network
		// dropped without a reset) would otherwise wait with no limit. Failing
		// after 5 seconds lets the cache helpers fall back to the real fetch.
		commandTimeout: 5_000,
		// Probes idle sockets so a dead connection is noticed and replaced.
		keepAlive: 10_000,
	});

if (process.env.NODE_ENV !== "production") globalForRedis.redis = redis;
