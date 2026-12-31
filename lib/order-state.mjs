const ORDER_TTL_SECONDS = 30 * 24 * 60 * 60;
export const ORDER_PAYMENT_TTL_MS = 20 * 60 * 1000;

export function getOrderExpiresAt(order) {
  const explicitDeadline = Date.parse(order?.expiresAt || "");
  if (Number.isFinite(explicitDeadline)) return explicitDeadline;
  const createdAt = Date.parse(order?.createdAt || "");
  return (Number.isFinite(createdAt) ? createdAt : Date.now()) + ORDER_PAYMENT_TTL_MS;
}

function redisCredentials(env = process.env) {
  const url = env.KV_REST_API_URL
    || env.UPSTASH_REDIS_REST_URL
    || env.UPSTASH_REDIS_REST_URL_READ_WRITE;
  const token = env.KV_REST_API_TOKEN
    || env.UPSTASH_REDIS_REST_TOKEN
    || env.UPSTASH_REDIS_REST_TOKEN_READ_WRITE;
  return url && token ? { url: url.replace(/\/$/, ""), token } : null;
}

export function hasOrderStore(env = process.env) {
  return Boolean(redisCredentials(env));
}

async function redisCommand(env, ...command) {
  const credentials = redisCredentials(env);
  if (!credentials) throw new Error("Redis is not configured");
  const response = await fetch(credentials.url, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${credentials.token}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(command),
    signal: AbortSignal.timeout(2500),
  });
  const result = await response.json();
  if (!response.ok || result?.error) {
    throw new Error(result?.error || `Redis returned HTTP ${response.status}`);
  }
  return result?.result;
}

const orderKey = (orderId) => `tg-bot:order:${orderId}`;
const latestKey = (userId) => `tg-bot:latest:${userId}`;
const reviewKey = (userId) => `tg-bot:review:${userId}`;

export async function getOrder(env, orderId) {
  const value = await redisCommand(env, "GET", orderKey(orderId));
  if (!value) return null;
  try {
    return JSON.parse(value);
  } catch {
    throw new Error(`Invalid stored order ${orderId}`);
  }
}

export async function getLatestOrder(env, userId) {
  const orderId = await redisCommand(env, "GET", latestKey(userId));
  return orderId ? getOrder(env, orderId) : null;
}

export async function saveOrder(env, order, { latest = true } = {}) {
  await redisCommand(
    env,
    "SET",
    orderKey(order.orderId),
    JSON.stringify(order),
    "EX",
    String(ORDER_TTL_SECONDS),
  );
  if (latest) {
    await redisCommand(env, "SET", latestKey(order.userId), order.orderId, "EX", String(ORDER_TTL_SECONDS));
  }
}

export async function transitionOrder(env, orderId, expectedStatus, nextOrder, { latest = true } = {}) {
  const script = [
    "local value = redis.call('GET', KEYS[1])",
    "if not value then return 'missing' end",
    "local current = cjson.decode(value)",
    "if current.status ~= ARGV[1] then return 'mismatch' end",
    "redis.call('SET', KEYS[1], ARGV[2], 'EX', ARGV[3])",
    "return 'ok'",
  ].join("\n");
  const result = await redisCommand(
    env,
    "EVAL",
    script,
    "1",
    orderKey(orderId),
    expectedStatus,
    JSON.stringify(nextOrder),
    String(ORDER_TTL_SECONDS),
  );
  if (result === "ok" && latest) {
    await redisCommand(env, "SET", latestKey(nextOrder.userId), nextOrder.orderId, "EX", String(ORDER_TTL_SECONDS));
  }
  return result === "ok";
}

export async function deleteOrder(env, orderId) {
  await redisCommand(env, "DEL", orderKey(orderId));
}

export async function claimReview(env, userId, orderId) {
  const result = await redisCommand(
    env,
    "SET",
    reviewKey(userId),
    orderId,
    "NX",
    "EX",
    String(ORDER_TTL_SECONDS),
  );
  if (result === "OK") return "claimed";
  if ((await redisCommand(env, "GET", reviewKey(userId))) === orderId) return "existing";
  return null;
}

export async function releaseReview(env, userId, orderId) {
  const current = await redisCommand(env, "GET", reviewKey(userId));
  if (current === orderId) await redisCommand(env, "DEL", reviewKey(userId));
}

export async function getReviewOrder(env, userId) {
  const orderId = await redisCommand(env, "GET", reviewKey(userId));
  return orderId ? getOrder(env, orderId) : null;
}

export function publicOrderStatus(order) {
  if (!order) return null;
  return {
    orderId: order.orderId,
    status: order.status,
    currency: order.currency,
    cryptoAmount: order.cryptoAmount,
    totalRubles: order.totalRubles,
    expiresAt: new Date(getOrderExpiresAt(order)).toISOString(),
    updatedAt: order.updatedAt,
  };
}
