import { createHmac, timingSafeEqual } from "node:crypto";
import { getOrder, hasOrderStore, transitionOrder } from "../../lib/order-state.mjs";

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

function verifyCancelToken(token, botToken) {
  if (typeof token !== "string") return null;
  const [payload, receivedSignature] = token.split(".");
  if (!payload || !receivedSignature) return null;
  const expectedSignature = createHmac("sha256", botToken).update(payload).digest();
  let actualSignature;
  try {
    actualSignature = Buffer.from(receivedSignature, "hex");
  } catch {
    return null;
  }
  if (actualSignature.length !== expectedSignature.length || !timingSafeEqual(actualSignature, expectedSignature)) return null;
  try {
    const data = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
    const ageMs = Date.now() - Number(data.issuedAt);
    if (!Number.isFinite(ageMs) || ageMs < 0 || ageMs > 30 * 24 * 60 * 60 * 1000) return null;
    if (!/^ORD-[A-F0-9]{8}$/.test(data.orderId || "")) return null;
    if (!/^\d{1,20}$/.test(String(data.userId || ""))) return null;
    if (!Number.isSafeInteger(Number(data.channelMessageId)) || Number(data.channelMessageId) <= 0) return null;
    return data;
  } catch {
    return null;
  }
}

async function telegramCall(botToken, method, payload) {
  const response = await fetch(`https://api.telegram.org/bot${botToken}/${method}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(2200),
  });
  const result = await response.json();
  if (!response.ok || !result.ok) throw new Error(result.description || `Telegram returned HTTP ${response.status}`);
  return result.result;
}

export default async function cancelOrderHandler(request, env = process.env) {
  if (request.method !== "POST") return jsonError("Method not allowed", 405);
  const botToken = env.TELEGRAM_BOT_TOKEN?.trim();
  const channelId = env.TELEGRAM_ORDERS_CHAT_ID?.trim().replace(/^['"]|['"]$/g, "");
  if (!botToken || !channelId) return jsonError("Сервер не настроен для отмены заявок.", 503);
  if (!hasOrderStore(env)) return jsonError("Сервер не настроен: подключите Redis и переменные Upstash к Vercel.", 503);

  let body;
  try {
    body = await request.json();
  } catch {
    return jsonError("Некорректный запрос отмены.", 400);
  }
  const user = verifyTelegramInitData(body.initData, botToken);
  const cancel = verifyCancelToken(body.cancelToken, botToken);
  if (!user?.id || !cancel || String(user.id) !== String(cancel.userId)) {
    return jsonError("Не удалось подтвердить заявку. Откройте приложение в Telegram и попробуйте снова.", 401);
  }

  let order;
  try {
    order = await getOrder(env, cancel.orderId);
  } catch (error) {
    console.error("Redis cancellation lookup failed", error);
    return jsonError("Не удалось проверить статус заявки. Попробуйте ещё раз.", 503);
  }
  if (!order || String(order.userId) !== String(user.id)
    || Number(order.channelMessageId) !== Number(cancel.channelMessageId)) {
    return jsonError("Заявка не найдена или ссылка на неё недействительна.", 404);
  }
  if (order.status !== "waiting") {
    return jsonError(order.status === "review"
      ? "Оплата уже проверяется. Отменить заявку нельзя."
      : "Заявку уже нельзя отменить.", 409);
  }

  const previousOrder = order;
  const cancelledOrder = { ...order, status: "cancelled", updatedAt: new Date().toISOString() };
  try {
    const transitioned = await transitionOrder(env, order.orderId, "waiting", cancelledOrder, { latest: false });
    if (!transitioned) return jsonError("Заявка уже перешла в другой статус и не может быть отменена.", 409);
    await telegramCall(botToken, "editMessageReplyMarkup", {
      chat_id: channelId,
      message_id: Number(order.channelMessageId),
      reply_markup: { inline_keyboard: [] },
    });
  } catch (error) {
    console.error("Order cancellation failed", error);
    try {
      await transitionOrder(env, order.orderId, "cancelled", previousOrder, { latest: false });
    } catch (rollbackError) {
      console.error("Order cancellation rollback failed", rollbackError);
    }
    return jsonError("Не удалось отменить заявку. Попробуйте ещё раз.", 502);
  }

  try {
    await telegramCall(botToken, "sendMessage", {
      chat_id: channelId,
      text: `❌ Заявка №${cancel.orderId} отменена пользователем.`,
      disable_web_page_preview: true,
    });
  } catch (error) {
    console.error("Telegram cancellation notice failed", error);
  }
  return Response.json({ orderId: cancel.orderId, status: "cancelled" });
}

export const config = { path: "/api/cancel-order" };
