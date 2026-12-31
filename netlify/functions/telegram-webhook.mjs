import { createHash, timingSafeEqual } from "node:crypto";
import {
  claimReview,
  getOrderExpiresAt,
  getOrder,
  hasOrderStore,
  releaseReview,
  transitionOrder,
} from "../../lib/order-state.mjs";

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
    signal: AbortSignal.timeout(2200),
  });
  const result = await response.json();
  if (!response.ok || !result.ok) throw new Error(result.description || `Telegram returned HTTP ${response.status}`);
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

function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g, (char) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", "\"": "&quot;", "'": "&#39;",
  })[char]);
}

function fieldValue(line, prefix) {
  const value = line.slice(prefix.length).trim();
  const code = value.match(/^<code>([\s\S]*?)<\/code>$/);
  return code ? code[1] : value.replace(/<[^>]*>/g, "");
}

function finishKeyboard(orderId, userId, legacyUserMessageId, sourceMessageId) {
  return {
    inline_keyboard: [[{
      text: "✅ Завершить",
      callback_data: `z|${orderId}|${userId}|${legacyUserMessageId}|${sourceMessageId}`,
    }]],
  };
}

function expandKeyboard(orderId, userId, legacyUserMessageId, sourceMessageId) {
  return {
    inline_keyboard: [[{
      text: "🔽 Развернуть заявку",
      callback_data: `e|${orderId}|${userId}|${legacyUserMessageId}|${sourceMessageId}`,
    }]],
  };
}

function collapseKeyboard(orderId, userId, legacyUserMessageId, sourceMessageId, compactMessageId) {
  return {
    inline_keyboard: [[{
      text: "🔼 Свернуть заявку",
      callback_data: `x|${orderId}|${userId}|${legacyUserMessageId}|${sourceMessageId}|${compactMessageId}`,
    }]],
  };
}

function addressExplorerUrl(order) {
  const explorerByCurrency = {
    BTC: "https://mempool.space/ru/address/",
    LTC: "https://litecoinspace.org/address/",
    USDT: "https://tronscan.org/#/address/",
  };
  const baseUrl = explorerByCurrency[order?.currency];
  const wallet = typeof order?.wallet === "string" ? order.wallet.trim() : "";
  return baseUrl && wallet ? `${baseUrl}${encodeURIComponent(wallet)}` : "";
}

function completedPostText(text) {
  const lines = String(text || "").split(/\r?\n/);
  const user = lines.find((line) => line.startsWith("👤 Пользователь:"));
  const payment = lines.find((line) => line.startsWith("💳 Сумма оплаты:"));
  const crypto = lines.find((line) => line.startsWith("💰 Количество монеты:"));
  const wallet = lines.find((line) => line.startsWith("👛 Адрес кошелька:"));
  if (!user || !payment || !crypto || !wallet) return null;
  return [
    "🔴 <b>Завершено</b>",
    "",
    `👤 Пользователь: <code>${escapeHtml(fieldValue(user, "👤 Пользователь:"))}</code>`,
    `💳 Сумма оплаты: <code>${escapeHtml(fieldValue(payment, "💳 Сумма оплаты:"))}</code>`,
    `💰 Сумма крипты: <code>${escapeHtml(fieldValue(crypto, "💰 Количество монеты:"))}</code>`,
    `👛 Адрес кошелька: <code>${escapeHtml(fieldValue(wallet, "👛 Адрес кошелька:"))}</code>`,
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

async function getOperatorStatus(botToken, chatId, userId) {
  try {
    const member = await telegramCall(botToken, "getChatMember", { chat_id: chatId, user_id: userId });
    return Boolean(member && ["administrator", "creator"].includes(member.status));
  } catch (error) {
    console.error("Telegram channel admin check failed", error);
    return false;
  }
}

export default async function telegramWebhookHandler(request, env = process.env) {
  if (request.method !== "POST") return jsonResponse({ error: "Method not allowed" }, 405);
  const botToken = env.TELEGRAM_BOT_TOKEN?.trim();
  const channelId = env.TELEGRAM_ORDERS_CHAT_ID?.trim().replace(/^['"]|['"]$/g, "");
  const confirmedChannelId = env.TELEGRAM_CONFIRMED_ORDERS_CHAT_ID?.trim().replace(/^['"]|['"]$/g, "") || "-1006047983533";
  if (!botToken || !channelId) return jsonResponse({ error: "Telegram is not configured" }, 503);
  if (!hasOrderStore(env)) return jsonResponse({ error: "Redis is not configured" }, 503);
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
  const message = callback.message;
  const parts = callback.data.split("|");
  const [action, orderId, userId, legacyUserMessageId, sourceMessageId, compactMessageId] = parts;
  if (!/^ORD-[A-F0-9]{8}$/.test(orderId || "") || !/^\d{1,20}$/.test(userId || "")) {
    await answerCallback(botToken, callback.id, "Некорректная заявка.", true);
    return jsonResponse({ ok: true });
  }
  if (!message) return jsonResponse({ ok: true });

  const isOriginalChannel = isOrdersChat(message.chat, channelId);
  const isConfirmedChannel = isOrdersChat(message.chat, confirmedChannelId);
  const isPay = action === "p" && parts.length === 4 && /^\d{1,20}$/.test(legacyUserMessageId || "") && isOriginalChannel;
  const isFinish = action === "z" && parts.length === 5 && /^\d{1,20}$/.test(legacyUserMessageId || "")
    && /^\d{1,20}$/.test(sourceMessageId || "") && isConfirmedChannel;
  const isExpand = action === "e" && parts.length === 5 && /^\d{1,20}$/.test(legacyUserMessageId || "")
    && /^\d{1,20}$/.test(sourceMessageId || "") && isConfirmedChannel;
  const isCollapse = action === "x" && parts.length === 6 && /^\d{1,20}$/.test(legacyUserMessageId || "")
    && /^\d{1,20}$/.test(sourceMessageId || "") && /^\d{1,20}$/.test(compactMessageId || "") && isConfirmedChannel;
  if (!isPay && !isFinish && !isExpand && !isCollapse) {
    await answerCallback(botToken, callback.id, "Неизвестное действие.", true);
    return jsonResponse({ ok: true });
  }
  const compactCompletedPost = isExpand;
  if ((!compactCompletedPost && !String(message.text || "").includes(orderId)) || !findButton(message, callback.data)) {
    await answerCallback(botToken, callback.id, "Эта кнопка уже использована или не относится к заявке.", true);
    return jsonResponse({ ok: true });
  }

  const operatorChatId = isConfirmedChannel ? confirmedChannelId : channelId;
  const isOperator = await getOperatorStatus(botToken, operatorChatId, callback.from?.id);
  if (!isOperator) {
    await answerCallback(botToken, callback.id, "Менять статус могут только администраторы канала.", true);
    return jsonResponse({ ok: true });
  }

  let order;
  try {
    order = await getOrder(env, orderId);
  } catch (error) {
    console.error("Redis order lookup failed", error);
    await answerCallback(botToken, callback.id, "Не удалось прочитать статус заявки. Попробуйте ещё раз.", true);
    return jsonResponse({ ok: true });
  }
  if (!order || String(order.userId) !== userId) {
    await answerCallback(botToken, callback.id, "Заявка не найдена в хранилище. Создайте её заново из приложения.", true);
    return jsonResponse({ ok: true });
  }

  if (isPay) {
    if (Number(order.channelMessageId) !== Number(message.message_id)) {
      await answerCallback(botToken, callback.id, "Эта кнопка не относится к сохранённой заявке.", true);
      return jsonResponse({ ok: true });
    }
    if (order.status === "waiting" && getOrderExpiresAt(order) <= Date.now()) {
      const expiredOrder = {
        ...order,
        status: "expired",
        expiresAt: new Date(getOrderExpiresAt(order)).toISOString(),
        updatedAt: new Date().toISOString(),
      };
      try {
        const transitioned = await transitionOrder(env, orderId, "waiting", expiredOrder);
        if (transitioned) {
          try {
            await telegramCall(botToken, "editMessageReplyMarkup", {
              chat_id: message.chat.id,
              message_id: Number(message.message_id),
              reply_markup: { inline_keyboard: [] },
            });
          } catch (error) {
            console.error("Expired order keyboard cleanup failed", error);
          }
        }
      } catch (error) {
        console.error("Order expiration update failed", error);
      }
      await answerCallback(botToken, callback.id, "Время на оплату истекло. Заявка закрыта.", true);
      return jsonResponse({ ok: true });
    }
    if (order.status === "review") {
      await answerCallback(botToken, callback.id, "Эта заявка уже находится на проверке оплаты.", true);
      return jsonResponse({ ok: true });
    }
    if (order.status !== "waiting") {
      await answerCallback(botToken, callback.id, "Эта заявка уже закрыта.", true);
      return jsonResponse({ ok: true });
    }
    let claim;
    try {
      claim = await claimReview(env, userId, orderId);
    } catch (error) {
      console.error("Redis review lock failed", error);
      await answerCallback(botToken, callback.id, "Не удалось сохранить статус заявки. Попробуйте ещё раз.", true);
      return jsonResponse({ ok: true });
    }
    if (claim === "existing") {
      await answerCallback(botToken, callback.id, "Заявка уже переводится на проверку. Обновите приложение через несколько секунд.", true);
      return jsonResponse({ ok: true });
    }
    if (claim !== "claimed") {
      await answerCallback(botToken, callback.id, "У пользователя уже есть другая заявка на проверке.", true);
      return jsonResponse({ ok: true });
    }

    const confirmedText = String(message.text || "").replace(
      "📌 После подтверждения заявка перейдёт в канал обработки.",
      "📌 Статус: Проверка оплаты",
    );
    let confirmedPost;
    try {
      confirmedPost = await telegramCall(botToken, "sendMessage", {
        chat_id: confirmedChannelId,
        text: `✅ Оплата подтверждена\n\n${confirmedText}`,
        parse_mode: "HTML",
        disable_web_page_preview: true,
        reply_markup: finishKeyboard(orderId, userId, legacyUserMessageId, message.message_id),
      });
      order = {
        ...order,
        status: "review",
        confirmedMessageId: Number(confirmedPost.message_id),
        updatedAt: new Date().toISOString(),
      };
      const transitioned = await transitionOrder(env, orderId, "waiting", order);
      if (!transitioned) throw new Error("Order status changed before payment review could be saved");
    } catch (error) {
      console.error("Confirmed order creation or Redis save failed", error);
      if (confirmedPost?.message_id) {
        try {
          await telegramCall(botToken, "deleteMessage", {
            chat_id: confirmedChannelId,
            message_id: Number(confirmedPost.message_id),
          });
        } catch (cleanupError) {
          console.error("Confirmed order cleanup failed", cleanupError);
        }
      }
      try {
        await releaseReview(env, userId, orderId);
      } catch (cleanupError) {
        console.error("Redis review lock cleanup failed", cleanupError);
      }
      await answerCallback(botToken, callback.id, "Не удалось отправить заявку на проверку. Статус не изменён.", true);
      return jsonResponse({ ok: true });
    }
    try {
      await telegramCall(botToken, "editMessageReplyMarkup", {
        chat_id: message.chat.id,
        message_id: message.message_id,
        reply_markup: { inline_keyboard: [] },
      });
    } catch (error) {
      console.error("Original order keyboard cleanup failed", error);
    }
    await answerCallback(botToken, callback.id, "Заявка отправлена в канал обработки.");
    return jsonResponse({ ok: true });
  }

  if (isFinish) {
    if (order.status !== "review" || Number(order.confirmedMessageId) !== Number(message.message_id)
      || Number(order.channelMessageId) !== Number(sourceMessageId)) {
      await answerCallback(botToken, callback.id, "Эта заявка уже завершена или не находится на проверке.", true);
      return jsonResponse({ ok: true });
    }
    const compactText = completedPostText(message.text);
    if (!compactText) {
      await answerCallback(botToken, callback.id, "Не удалось собрать краткий пост заявки.", true);
      return jsonResponse({ ok: true });
    }
    const completedOrder = { ...order, status: "completed", updatedAt: new Date().toISOString() };
    try {
      const transitioned = await transitionOrder(env, orderId, "review", completedOrder);
      if (!transitioned) throw new Error("Order is no longer in payment review");
      await telegramCall(botToken, "editMessageText", {
        chat_id: message.chat.id,
        message_id: message.message_id,
        text: compactText,
        parse_mode: "HTML",
        reply_markup: expandKeyboard(orderId, userId, legacyUserMessageId, sourceMessageId),
        disable_web_page_preview: true,
      });
      await releaseReview(env, userId, orderId);
    } catch (error) {
      console.error("Completed order update failed", error);
      try {
        const reverted = await transitionOrder(env, orderId, "completed", order);
        if (reverted) await claimReview(env, userId, orderId);
        await telegramCall(botToken, "editMessageText", {
          chat_id: message.chat.id,
          message_id: message.message_id,
          text: message.text,
          parse_mode: "HTML",
          reply_markup: finishKeyboard(orderId, userId, legacyUserMessageId, sourceMessageId),
          disable_web_page_preview: true,
        });
      } catch (rollbackError) {
        console.error("Completion rollback failed", rollbackError);
      }
      await answerCallback(botToken, callback.id, "Не удалось завершить заявку. Попробуйте ещё раз.", true);
      return jsonResponse({ ok: true });
    }
    try {
      const explorerUrl = addressExplorerUrl(order);
      await telegramCall(botToken, "sendMessage", {
        chat_id: userId,
        text: [
          `✅ Заявка №${orderId} завершена.`,
          ...(explorerUrl ? ["", `🔎 <a href="${escapeHtml(explorerUrl)}">Проверить транзакции кошелька</a>`] : []),
        ].join("\n"),
        parse_mode: "HTML",
        disable_web_page_preview: true,
      });
    } catch (error) {
      console.error("Telegram completion notification failed", error);
    }
    await answerCallback(botToken, callback.id, "Заявка завершена.");
    return jsonResponse({ ok: true });
  }

  if (order.status !== "completed") {
    await answerCallback(botToken, callback.id, "Разворачивать можно только завершённую заявку.", true);
    return jsonResponse({ ok: true });
  }
  if (isExpand) {
    if (Number(order.channelMessageId) !== Number(sourceMessageId)) {
      await answerCallback(botToken, callback.id, "Исходная заявка не найдена.", true);
      return jsonResponse({ ok: true });
    }
    let expandedCopy;
    try {
      expandedCopy = await telegramCall(botToken, "copyMessage", {
        chat_id: confirmedChannelId,
        from_chat_id: channelId,
        message_id: Number(sourceMessageId),
        reply_markup: collapseKeyboard(orderId, userId, legacyUserMessageId, sourceMessageId, message.message_id),
      });
      await telegramCall(botToken, "editMessageReplyMarkup", {
        chat_id: message.chat.id,
        message_id: message.message_id,
        reply_markup: { inline_keyboard: [] },
      });
    } catch (error) {
      console.error("Expanded order copy failed", error);
      if (expandedCopy?.message_id) {
        try {
          await telegramCall(botToken, "deleteMessage", {
            chat_id: confirmedChannelId,
            message_id: expandedCopy.message_id,
          });
        } catch (cleanupError) {
          console.error("Expanded order cleanup failed", cleanupError);
        }
      }
      await answerCallback(botToken, callback.id, "Не удалось развернуть заявку.", true);
      return jsonResponse({ ok: true });
    }
    await answerCallback(botToken, callback.id);
    return jsonResponse({ ok: true });
  }

  try {
    await telegramCall(botToken, "deleteMessage", {
      chat_id: message.chat.id,
      message_id: message.message_id,
    });
    await telegramCall(botToken, "editMessageReplyMarkup", {
      chat_id: confirmedChannelId,
      message_id: Number(compactMessageId),
      reply_markup: expandKeyboard(orderId, userId, legacyUserMessageId, sourceMessageId),
    });
  } catch (error) {
    console.error("Expanded order collapse failed", error);
    await answerCallback(botToken, callback.id, "Не удалось свернуть заявку.", true);
    return jsonResponse({ ok: true });
  }
  await answerCallback(botToken, callback.id);
  return jsonResponse({ ok: true });
}

export const config = { path: "/api/telegram-webhook" };
