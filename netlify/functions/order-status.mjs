import { createHmac, timingSafeEqual } from "node:crypto";
import { getLatestOrder, hasOrderStore, publicOrderStatus } from "../../lib/order-state.mjs";

const STATUS_LABELS = {
  waiting: "Ожидает оплаты",
  review: "Проверка оплаты",
  completed: "Завершена",
  cancelled: "Отменена",
};

function jsonError(message, status) {
  return Response.json({ error: message }, { status });
}

function verifyTelegramInitData(initData, botToken) {
  if (!initData || !botToken) return null;
  const params = new URLSearchParams(initData);
  const receivedHash = params.get("hash");
  const authDate = Number(params.get("auth_date"));
  if (!receivedHash || !Number.isFinite(authDate) || Math.abs(Date.now() / 1000 - authDate) > 86400) return null;
  const checkString = [...params.entries()]
    .filter(([key]) => key !== "hash")
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([key, value]) => `${key}=${value}`)
    .join("\n");
  const secretKey = createHmac("sha256", "WebAppData").update(botToken).digest();
  const expectedHash = createHmac("sha256", secretKey).update(checkString).digest();
  let actualHash;
  try {
    actualHash = Buffer.from(receivedHash, "hex");
  } catch {
    return null;
  }
  if (actualHash.length !== expectedHash.length || !timingSafeEqual(actualHash, expectedHash)) return null;
  try {
    return JSON.parse(params.get("user") || "null");
  } catch {
    return null;
  }
}

function signCancelToken(order, botToken) {
  if (order.status !== "waiting") return "";
  const payload = Buffer.from(JSON.stringify({
    orderId: order.orderId,
    userId: String(order.userId),
    channelMessageId: Number(order.channelMessageId),
    issuedAt: Date.now(),
  })).toString("base64url");
  const signature = createHmac("sha256", botToken).update(payload).digest("hex");
  return `${payload}.${signature}`;
}

export default async function orderStatusHandler(request, env = process.env) {
  if (request.method !== "POST") return jsonError("Method not allowed", 405);
  const botToken = env.TELEGRAM_BOT_TOKEN?.trim();
  if (!botToken) return jsonError("Сервер не настроен для проверки заявок.", 503);
  if (!hasOrderStore(env)) return jsonError("Сервер не настроен: подключите Redis и переменные Upstash к Vercel.", 503);
  let body;
  try {
    body = await request.json();
  } catch {
    return jsonError("Некорректный запрос статуса.", 400);
  }
  const user = verifyTelegramInitData(body.initData, botToken);
  if (!user?.id) return jsonError("Откройте приложение через Telegram и попробуйте снова.", 401);
  try {
    const order = await getLatestOrder(env, String(user.id));
    if (!order) return Response.json({ order: null });
    const publicOrder = publicOrderStatus(order);
    return Response.json({
      order: {
        ...publicOrder,
        statusLabel: STATUS_LABELS[order.status] || "Неизвестный статус",
        canCancel: order.status === "waiting",
        cancelToken: signCancelToken(order, botToken),
      },
    });
  } catch (error) {
    console.error("Redis order status lookup failed", error);
    return jsonError("Не удалось загрузить статус заявки. Попробуйте ещё раз.", 503);
  }
}

export const config = { path: "/api/order-status" };
