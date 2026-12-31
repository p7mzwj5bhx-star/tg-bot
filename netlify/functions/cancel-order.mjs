import { createHmac, timingSafeEqual } from "node:crypto";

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
    if (!Number.isSafeInteger(Number(data.statusMessageId)) || Number(data.statusMessageId) <= 0) return null;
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

function statusCardText(orderId, status) {
  return [
    `🧾 Заявка №${orderId}`,
    "",
    `📌 Статус: ${status}`,
    "",
    "После оплаты отправьте чек оператору.",
  ].join("\n");
}

export default async function cancelOrderHandler(request, env = process.env) {
  if (request.method !== "POST") return jsonError("Method not allowed", 405);
  const botToken = env.TELEGRAM_BOT_TOKEN?.trim();
  const channelId = env.TELEGRAM_ORDERS_CHAT_ID?.trim().replace(/^['"]|['"]$/g, "");
  if (!botToken || !channelId) return jsonError("Сервер не настроен для отмены заявок.", 503);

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

  let userChat;
  try {
    userChat = await telegramCall(botToken, "getChat", { chat_id: String(user.id) });
  } catch (error) {
    console.error("Telegram cancellation status lookup failed", error);
    return jsonError("Не удалось проверить статус заявки. Попробуйте ещё раз.", 503);
  }
  const pinnedText = userChat?.pinned_message?.text || "";
  if (pinnedText.includes(cancel.orderId)
    && /Статус: (Проверка оплаты|Завершена|Отменена)/.test(pinnedText)) {
    return jsonError("Заявка уже перешла в другой статус и не может быть отменена.", 409);
  }
  const anotherReviewIsActive = pinnedText.includes("Статус: Проверка оплаты")
    && !pinnedText.includes(cancel.orderId);

  try {
    await telegramCall(botToken, "editMessageReplyMarkup", {
      chat_id: channelId,
      message_id: Number(cancel.channelMessageId),
      reply_markup: { inline_keyboard: [] },
    });
  } catch (error) {
    if (/message is not modified/i.test(error.message)) {
      return jsonError("Эта заявка уже отменена или перешла в проверку оплаты.", 409);
    }
    console.error("Telegram order cancellation failed", error);
    return jsonError("Не удалось отменить заявку. Попробуйте ещё раз.", 502);
  }

  let statusMessageId = Number(cancel.statusMessageId);
  try {
    await telegramCall(botToken, "editMessageText", {
      chat_id: String(user.id),
      message_id: statusMessageId,
      text: statusCardText(cancel.orderId, "Отменена"),
      reply_markup: { inline_keyboard: [] },
      disable_web_page_preview: true,
    });
  } catch (error) {
    if (!/message is not modified/i.test(error.message)) {
      console.error("Telegram canceled status card edit failed", error);
      try {
        const sent = await telegramCall(botToken, "sendMessage", {
          chat_id: String(user.id),
          text: statusCardText(cancel.orderId, "Отменена"),
          disable_web_page_preview: true,
        });
        statusMessageId = Number(sent.message_id);
      } catch (sendError) {
        console.error("Telegram canceled status card delivery failed", sendError);
      }
    }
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
  if (!anotherReviewIsActive) {
    try {
      await telegramCall(botToken, "pinChatMessage", {
        chat_id: String(user.id),
        message_id: statusMessageId,
        disable_notification: true,
      });
    } catch (error) {
      console.error("Telegram canceled status pin failed", error);
    }
  }
  return Response.json({ orderId: cancel.orderId, status: "Отменена" });
}

export const config = { path: "/api/cancel-order" };
