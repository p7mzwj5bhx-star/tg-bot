import { createHash, timingSafeEqual } from "node:crypto";

function webhookSecret(botToken) {
  return createHash("sha256").update(`tg-bot-webhook:${botToken}`).digest("hex");
}

function jsonResponse(body, status = 200) {
  return Response.json(body, { status });
}

async function telegramCall(botToken, method, payload) {
  const response = await fetch(`https://api.telegram.org/bot${botToken}/${method}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(1800),
  });
  const result = await response.json();
  if (!response.ok || !result.ok) {
    throw new Error(result.description || `Telegram returned HTTP ${response.status}`);
  }
  return result.result;
}

function sameSecret(actual, expected) {
  if (typeof actual !== "string") return false;
  const left = Buffer.from(actual);
  const right = Buffer.from(expected);
  return left.length === right.length && timingSafeEqual(left, right);
}

function isOrdersChat(chat, configuredId) {
  if (!chat || !configuredId) return false;
  if (configuredId.startsWith("@")) {
    return String(chat.username || "").toLowerCase() === configuredId.slice(1).toLowerCase();
  }
  return String(chat.id) === configuredId;
}

function findButton(message, callbackData) {
  return (message.reply_markup?.inline_keyboard || []).some((row) =>
    row.some((button) => button.callback_data === callbackData));
}

function statusKeyboard(orderId, userId, userMessageId, status) {
  const base = `${orderId}|${userId}|${userMessageId}`;
  if (status === "review") {
    return {
      inline_keyboard: [
        [{ text: "🔎 Проверка оплаты", callback_data: `s|${base}|review` }],
        [{ text: "✅ Завершить заявку", callback_data: `f|${base}` }],
      ],
    };
  }
  return {
    inline_keyboard: [[{
      text: "✅ Заявка завершена",
      callback_data: `s|${base}|done`,
    }]],
  };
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

async function answerCallback(botToken, callbackId, text, showAlert = false) {
  try {
    await telegramCall(botToken, "answerCallbackQuery", {
      callback_query_id: callbackId,
      ...(text ? { text, show_alert: showAlert } : {}),
    });
  } catch (error) {
    console.error("Telegram callback answer failed", error);
  }
}

async function updateUserCard(botToken, userId, messageId, orderId, status) {
  try {
    await telegramCall(botToken, "editMessageText", {
      chat_id: userId,
      message_id: messageId,
      text: statusCardText(orderId, status),
      disable_web_page_preview: true,
    });
    return true;
  } catch (error) {
    if (/message is not modified/i.test(error.message)) return true;
    console.error("Telegram status card edit failed", error);
    try {
      await telegramCall(botToken, "sendMessage", {
        chat_id: userId,
        text: statusCardText(orderId, status),
        disable_web_page_preview: true,
      });
      return true;
    } catch (sendError) {
      console.error("Telegram status card delivery failed", sendError);
      return false;
    }
  }
}

export default async function telegramWebhookHandler(request, env = process.env) {
  if (request.method !== "POST") return jsonResponse({ error: "Method not allowed" }, 405);
  const botToken = env.TELEGRAM_BOT_TOKEN?.trim();
  const channelId = env.TELEGRAM_ORDERS_CHAT_ID?.trim().replace(/^['"]|['"]$/g, "");
  const confirmedChannelId = env.TELEGRAM_CONFIRMED_ORDERS_CHAT_ID?.trim().replace(/^['"]|['"]$/g, "") || "-1006047983533";
  if (!botToken || !channelId) return jsonResponse({ error: "Telegram is not configured" }, 503);

  if (!sameSecret(request.headers.get("x-telegram-bot-api-secret-token"), webhookSecret(botToken))) {
    return jsonResponse({ error: "Unauthorized" }, 401);
  }

  let update;
  try {
    update = await request.json();
  } catch {
    return jsonResponse({ ok: true });
  }
  const callback = update?.callback_query;
  if (!callback?.id || typeof callback.data !== "string") return jsonResponse({ ok: true });

  const parts = callback.data.split("|");
  const [action, orderId, userId, userMessageId, state] = parts;
  if (!/^ORD-[A-F0-9]{8}$/.test(orderId || "") || !/^\d{1,20}$/.test(userId || "")) {
    await answerCallback(botToken, callback.id, "Некорректная заявка.", true);
    return jsonResponse({ ok: true });
  }

  if (!callback.message || !isOrdersChat(callback.message.chat, channelId)) {
    await answerCallback(botToken, callback.id, "Эта кнопка не относится к каналу заявок.", true);
    return jsonResponse({ ok: true });
  }
  if (!String(callback.message.text || "").includes(orderId)) {
    await answerCallback(botToken, callback.id, "Не удалось найти заявку в сообщении.", true);
    return jsonResponse({ ok: true });
  }

  if (action === "s" && parts.length === 5 && /^\d{1,20}$/.test(userMessageId || "") && ["review", "done"].includes(state)) {
    if (!findButton(callback.message, callback.data)) {
      await answerCallback(botToken, callback.id, "Статус этой заявки уже изменился.", true);
      return jsonResponse({ ok: true });
    }
    const status = state === "review" ? "Проверка оплаты" : "Завершена";
    await answerCallback(botToken, callback.id, `Статус заявки: ${status}.`, true);
    return jsonResponse({ ok: true });
  }

  const isPay = action === "p" && parts.length === 4 && /^\d{1,20}$/.test(userMessageId || "");
  const isFinish = action === "f" && parts.length === 4 && /^\d{1,20}$/.test(userMessageId || "");
  if (!isPay && !isFinish) {
    await answerCallback(botToken, callback.id, "Неизвестное действие.", true);
    return jsonResponse({ ok: true });
  }
  if (!findButton(callback.message, callback.data)) {
    await answerCallback(botToken, callback.id, "Эта кнопка уже использована.", true);
    return jsonResponse({ ok: true });
  }

  let member;
  try {
    member = await telegramCall(botToken, "getChatMember", {
      chat_id: channelId,
      user_id: callback.from?.id,
    });
  } catch (error) {
    console.error("Telegram channel admin check failed", error);
    await answerCallback(botToken, callback.id, "Не удалось проверить права оператора. Попробуйте ещё раз.", true);
    return jsonResponse({ ok: true });
  }
  if (!member || !["administrator", "creator"].includes(member.status)) {
    await answerCallback(botToken, callback.id, "Подтверждать оплату могут только администраторы канала.", true);
    return jsonResponse({ ok: true });
  }

  const nextStatus = isPay ? "Проверка оплаты" : "Завершена";
  if (isPay) {
    const confirmedText = String(callback.message.text || "").replace(
      "📌 Текущий статус отображается на кнопке ниже.",
      "📌 Статус: Проверка оплаты",
    );
    try {
      await telegramCall(botToken, "sendMessage", {
        chat_id: confirmedChannelId,
        text: `✅ Оплата подтверждена\n\n${confirmedText}`,
        disable_web_page_preview: true,
      });
    } catch (error) {
      console.error("Confirmed order channel post failed", error);
      await answerCallback(
        botToken,
        callback.id,
        "Не удалось отправить заявку в новый канал. Проверьте, что бот добавлен туда администратором с правом публикации.",
        true,
      );
      return jsonResponse({ ok: true });
    }
  }

  const keyboard = statusKeyboard(orderId, userId, userMessageId, isPay ? "review" : "done");
  const channelUpdate = {
    chat_id: callback.message.chat.id,
    message_id: callback.message.message_id,
    reply_markup: keyboard,
  };
  try {
    await telegramCall(botToken, "editMessageReplyMarkup", channelUpdate);
    const delivered = await updateUserCard(botToken, userId, userMessageId, orderId, nextStatus);
    await answerCallback(
      botToken,
      callback.id,
      delivered ? `Пользователю отправлен статус: ${nextStatus}.` : `Статус обновлён, но сообщение пользователю не доставлено.`,
      !delivered,
    );
  } catch (error) {
    console.error("Telegram order status update failed", error);
    await answerCallback(botToken, callback.id, "Не удалось обновить заявку. Попробуйте ещё раз.", true);
  }
  return jsonResponse({ ok: true });
}

export const config = { path: "/api/telegram-webhook" };
