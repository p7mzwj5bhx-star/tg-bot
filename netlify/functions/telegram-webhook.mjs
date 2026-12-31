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

function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g, (char) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", "\"": "&quot;", "'": "&#39;",
  })[char]);
}

function finishKeyboard(orderId, userId, userMessageId, sourceMessageId) {
  return {
    inline_keyboard: [[{
      text: "✅ Завершить",
      callback_data: `z|${orderId}|${userId}|${userMessageId}|${sourceMessageId}`,
    }]],
  };
}

function cancelKeyboard(orderId, userId, userMessageId, sourceMessageId) {
  return {
    inline_keyboard: [[{
      text: "✖️ Отменить заявку",
      callback_data: `c|${orderId}|${userId}|${userMessageId}|${sourceMessageId}`,
    }]],
  };
}

function expandKeyboard(orderId, userId, userMessageId, sourceMessageId) {
  return {
    inline_keyboard: [[{
      text: "🔽 Развернуть заявку",
      callback_data: `e|${orderId}|${userId}|${userMessageId}|${sourceMessageId}`,
    }]],
  };
}

function collapseKeyboard(orderId, userId, userMessageId, sourceMessageId, compactMessageId) {
  return {
    inline_keyboard: [[{
      text: "🔼 Свернуть заявку",
      callback_data: `x|${orderId}|${userId}|${userMessageId}|${sourceMessageId}|${compactMessageId}`,
    }]],
  };
}

function completedPostText(text) {
  const lines = String(text || "").split(/\r?\n/);
  const user = lines.find((line) => line.startsWith("👤 Пользователь:"));
  const payment = lines.find((line) => line.startsWith("💳 Сумма оплаты:"));
  const crypto = lines.find((line) => line.startsWith("💰 Количество монеты:"));
  const wallet = lines.find((line) => line.startsWith("👛 Адрес кошелька:"));
  if (!user || !payment || !crypto || !wallet) return null;
  const value = (line, prefix) => escapeHtml(line.slice(prefix.length).trim());
  return [
    "🔴 <b>Завершено</b>",
    "",
    `👤 Пользователь: <code>${value(user, "👤 Пользователь:")}</code>`,
    `💳 Сумма оплаты: <code>${value(payment, "💳 Сумма оплаты:")}</code>`,
    `💰 Сумма крипты: <code>${value(crypto, "💰 Количество монеты:")}</code>`,
    `👛 Адрес кошелька: <code>${value(wallet, "👛 Адрес кошелька:")}</code>`,
  ].join("\n");
}

function statusCardText(orderId, status) {
  const reminder = {
    "Проверка оплаты": "Не открепляйте эту карточку до завершения заявки.",
    "Завершена": "Заявка завершена.",
    "Отменена": "Заявка отменена.",
  }[status] || "После оплаты отправьте чек оператору.";
  return [
    `🧾 Заявка №${orderId}`,
    "",
    `📌 Статус: ${status}`,
    "",
    reminder,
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

async function updateUserCard(botToken, userId, messageId, orderId, status, replyMarkup = { inline_keyboard: [] }) {
  try {
    await telegramCall(botToken, "editMessageText", {
      chat_id: userId,
      message_id: messageId,
      text: statusCardText(orderId, status),
      reply_markup: replyMarkup,
      disable_web_page_preview: true,
    });
    return { delivered: true, messageId: Number(messageId) };
  } catch (error) {
    if (/message is not modified/i.test(error.message)) return { delivered: true, messageId: Number(messageId) };
    console.error("Telegram status card edit failed", error);
    try {
      const sent = await telegramCall(botToken, "sendMessage", {
        chat_id: userId,
        text: statusCardText(orderId, status),
        reply_markup: replyMarkup,
        disable_web_page_preview: true,
      });
      return { delivered: true, messageId: Number(sent.message_id) };
    } catch (sendError) {
      console.error("Telegram status card delivery failed", sendError);
      return { delivered: false, messageId: Number(messageId) };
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
  const [action, orderId, userId, userMessageId, extraId, compactMessageId] = parts;
  if (!/^ORD-[A-F0-9]{8}$/.test(orderId || "") || !/^\d{1,20}$/.test(userId || "")) {
    await answerCallback(botToken, callback.id, "Некорректная заявка.", true);
    return jsonResponse({ ok: true });
  }

  const message = callback.message;
  if (action === "c" && parts.length === 5 && /^\d{1,20}$/.test(userMessageId || "")
    && /^\d{1,20}$/.test(extraId || "")) {
    if (!message || message.chat.type !== "private" || String(message.chat.id) !== userId
      || String(callback.from?.id) !== userId || !findButton(message, callback.data)) {
      await answerCallback(botToken, callback.id, "Не удалось отменить эту заявку.", true);
      return jsonResponse({ ok: true });
    }
    if (!String(message.text || "").includes(orderId) || !message.text.includes("Статус: Ожидает оплаты")) {
      await answerCallback(botToken, callback.id, "Эту заявку уже нельзя отменить.", true);
      return jsonResponse({ ok: true });
    }
    let anotherReviewIsActive = false;
    try {
      const userChat = await telegramCall(botToken, "getChat", { chat_id: userId });
      const pinnedText = userChat?.pinned_message?.text || "";
      if (pinnedText.includes(orderId) && pinnedText.includes("Статус: Проверка оплаты")) {
        await answerCallback(botToken, callback.id, "Оплата уже проверяется. Отменить заявку нельзя.", true);
        return jsonResponse({ ok: true });
      }
      anotherReviewIsActive = pinnedText.includes("Статус: Проверка оплаты") && !pinnedText.includes(orderId);
    } catch (error) {
      console.error("Telegram cancellation status check failed", error);
      await answerCallback(botToken, callback.id, "Не удалось проверить статус заявки. Попробуйте ещё раз.", true);
      return jsonResponse({ ok: true });
    }
    try {
      await telegramCall(botToken, "editMessageReplyMarkup", {
        chat_id: channelId,
        message_id: Number(extraId),
        reply_markup: { inline_keyboard: [] },
      });
    } catch (error) {
      console.error("Telegram canceled order button cleanup failed", error);
      await answerCallback(botToken, callback.id, "Не удалось отменить заявку. Попробуйте ещё раз.", true);
      return jsonResponse({ ok: true });
    }
    const updatedCard = await updateUserCard(botToken, userId, userMessageId, orderId, "Отменена");
    if (updatedCard.delivered && !anotherReviewIsActive) {
      try {
        await telegramCall(botToken, "pinChatMessage", {
          chat_id: userId,
          message_id: updatedCard.messageId,
          disable_notification: true,
        });
      } catch (error) {
        console.error("Telegram canceled status pin failed", error);
      }
    }
    try {
      await telegramCall(botToken, "sendMessage", {
        chat_id: channelId,
        text: `❌ Заявка №${orderId} отменена пользователем.`,
        disable_web_page_preview: true,
      });
    } catch (error) {
      console.error("Telegram cancellation notice failed", error);
    }
    await answerCallback(
      botToken,
      callback.id,
      updatedCard.delivered ? "Заявка отменена." : "Кнопка заявки удалена, но статус обновить не удалось.",
      !updatedCard.delivered,
    );
    return jsonResponse({ ok: true });
  }

  const isOriginalChannel = Boolean(message && isOrdersChat(message.chat, channelId));
  const isConfirmedChannel = Boolean(message && isOrdersChat(message.chat, confirmedChannelId));
  if (!message || (!isOriginalChannel && !isConfirmedChannel)) {
    await answerCallback(botToken, callback.id, "Эта кнопка не относится к каналам заявок.", true);
    return jsonResponse({ ok: true });
  }
  if (action !== "e" && !String(message.text || "").includes(orderId)) {
    await answerCallback(botToken, callback.id, "Не удалось найти заявку в сообщении.", true);
    return jsonResponse({ ok: true });
  }

  const isStatus = action === "s" && parts.length === 5 && isOriginalChannel
    && /^\d{1,20}$/.test(userMessageId || "") && ["review", "done"].includes(extraId);
  if (isStatus) {
    if (!findButton(message, callback.data)) {
      await answerCallback(botToken, callback.id, "Статус этой заявки уже изменился.", true);
      return jsonResponse({ ok: true });
    }
    const status = extraId === "review" ? "Проверка оплаты" : "Завершена";
    await answerCallback(botToken, callback.id, `Статус заявки: ${status}.`, true);
    return jsonResponse({ ok: true });
  }

  const validUserMessageId = /^\d{1,20}$/.test(userMessageId || "");
  const isPay = action === "p" && parts.length === 4 && validUserMessageId && isOriginalChannel;
  const isFinish = action === "z" && parts.length === 5 && validUserMessageId
    && /^\d{1,20}$/.test(extraId || "") && isConfirmedChannel;
  const isExpand = action === "e" && parts.length === 5 && validUserMessageId
    && /^\d{1,20}$/.test(extraId || "") && isConfirmedChannel;
  const isCollapse = action === "x" && parts.length === 6 && validUserMessageId
    && /^\d{1,20}$/.test(extraId || "") && /^\d{1,20}$/.test(compactMessageId || "") && isConfirmedChannel;
  const isLegacyFinish = action === "f" && parts.length === 4 && validUserMessageId && isOriginalChannel;
  if (!isPay && !isFinish && !isExpand && !isCollapse && !isLegacyFinish) {
    await answerCallback(botToken, callback.id, "Неизвестное действие.", true);
    return jsonResponse({ ok: true });
  }
  if (!findButton(message, callback.data)) {
    await answerCallback(botToken, callback.id, "Эта кнопка уже использована.", true);
    return jsonResponse({ ok: true });
  }

  let member;
  try {
    member = await telegramCall(botToken, "getChatMember", {
      chat_id: isConfirmedChannel ? confirmedChannelId : channelId,
      user_id: callback.from?.id,
    });
  } catch (error) {
    console.error("Telegram channel admin check failed", error);
    await answerCallback(botToken, callback.id, "Не удалось проверить права оператора. Попробуйте ещё раз.", true);
    return jsonResponse({ ok: true });
  }
  if (!member || !["administrator", "creator"].includes(member.status)) {
    await answerCallback(botToken, callback.id, "Менять статус могут только администраторы канала.", true);
    return jsonResponse({ ok: true });
  }

  if (isPay) {
    let activeChat;
    try {
      activeChat = await telegramCall(botToken, "getChat", { chat_id: userId });
    } catch (error) {
      console.error("Telegram active order lookup failed during payment confirmation", error);
      await answerCallback(botToken, callback.id, "Не удалось проверить активную заявку пользователя.", true);
      return jsonResponse({ ok: true });
    }
    const pinnedText = activeChat?.pinned_message?.text || "";
    if (pinnedText.includes("Статус: Проверка оплаты")) {
      const messageText = pinnedText.includes(orderId)
        ? "Эта заявка уже находится на проверке оплаты."
        : "У пользователя уже есть заявка на проверке. Завершите её перед подтверждением этой.";
      await answerCallback(botToken, callback.id, messageText, true);
      return jsonResponse({ ok: true });
    }
    if (pinnedText.includes(orderId) && /Статус: (Отменена|Завершена)/.test(pinnedText)) {
      await answerCallback(botToken, callback.id, "Эта заявка уже закрыта.", true);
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
        disable_web_page_preview: true,
        reply_markup: finishKeyboard(orderId, userId, userMessageId, message.message_id),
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

    const updatedCard = await updateUserCard(botToken, userId, userMessageId, orderId, "Проверка оплаты");
    if (!updatedCard.delivered) {
      try {
        await telegramCall(botToken, "deleteMessage", {
          chat_id: confirmedChannelId,
          message_id: Number(confirmedPost.message_id),
        });
      } catch (cleanupError) {
        console.error("Confirmed order cleanup failed", cleanupError);
      }
      await answerCallback(botToken, callback.id, "Не удалось обновить статус пользователя. Заявка не переведена на проверку.", true);
      return jsonResponse({ ok: true });
    }
    try {
      await telegramCall(botToken, "pinChatMessage", {
        chat_id: userId,
        message_id: updatedCard.messageId,
        disable_notification: true,
      });
    } catch (error) {
      console.error("Telegram active order pin failed", error);
      try {
        await telegramCall(botToken, "deleteMessage", {
          chat_id: confirmedChannelId,
          message_id: Number(confirmedPost.message_id),
        });
      } catch (cleanupError) {
        console.error("Confirmed order cleanup failed", cleanupError);
      }
      const restoredCard = await updateUserCard(
        botToken,
        userId,
        updatedCard.messageId,
        orderId,
        "Ожидает оплаты",
        cancelKeyboard(orderId, userId, updatedCard.messageId, message.message_id),
      );
      if (restoredCard.delivered) {
        try {
          await telegramCall(botToken, "editMessageReplyMarkup", {
            chat_id: userId,
            message_id: restoredCard.messageId,
            reply_markup: cancelKeyboard(orderId, userId, restoredCard.messageId, message.message_id),
          });
          if (restoredCard.messageId !== Number(userMessageId)) {
            await telegramCall(botToken, "editMessageReplyMarkup", {
              chat_id: message.chat.id,
              message_id: message.message_id,
              reply_markup: { inline_keyboard: [[{
                text: "✅ Подтвердить оплату",
                callback_data: `p|${orderId}|${userId}|${restoredCard.messageId}`,
              }]] },
            });
          }
        } catch (restoreError) {
          console.error("Telegram cancel action restore failed", restoreError);
        }
      }
      await answerCallback(botToken, callback.id, "Не удалось сохранить статус проверки. Заявка осталась ожидающей оплаты.", true);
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
    await answerCallback(
      botToken,
      callback.id,
      "Заявка отправлена во второй канал. Статус пользователя: Проверка оплаты.",
    );
    return jsonResponse({ ok: true });
  }

  if (isFinish) {
    const compactText = completedPostText(message.text);
    if (!compactText) {
      await answerCallback(botToken, callback.id, "Не удалось собрать краткий пост заявки.", true);
      return jsonResponse({ ok: true });
    }
    try {
      await telegramCall(botToken, "editMessageText", {
        chat_id: message.chat.id,
        message_id: message.message_id,
        text: compactText,
        parse_mode: "HTML",
        reply_markup: expandKeyboard(orderId, userId, userMessageId, extraId),
        disable_web_page_preview: true,
      });
    } catch (error) {
      console.error("Completed order post update failed", error);
      await answerCallback(botToken, callback.id, "Не удалось завершить заявку в канале.", true);
      return jsonResponse({ ok: true });
    }
    const updatedCard = await updateUserCard(botToken, userId, userMessageId, orderId, "Завершена");
    if (updatedCard.delivered && updatedCard.messageId !== Number(userMessageId)) {
      try {
        const userChat = await telegramCall(botToken, "getChat", { chat_id: userId });
        const pinnedText = userChat?.pinned_message?.text || "";
        if (!pinnedText.includes("Статус: Проверка оплаты") || pinnedText.includes(orderId)) {
          await telegramCall(botToken, "pinChatMessage", {
            chat_id: userId,
            message_id: updatedCard.messageId,
            disable_notification: true,
          });
        }
      } catch (error) {
        console.error("Telegram completed status pin failed", error);
      }
    }
    await answerCallback(
      botToken,
      callback.id,
      updatedCard.delivered ? "Заявка завершена." : "Пост сокращён, но статус пользователю доставить не удалось.",
      !updatedCard.delivered,
    );
    return jsonResponse({ ok: true });
  }

  if (isExpand) {
    let expandedCopy;
    try {
      expandedCopy = await telegramCall(botToken, "copyMessage", {
        chat_id: confirmedChannelId,
        from_chat_id: channelId,
        message_id: Number(extraId),
        reply_markup: collapseKeyboard(orderId, userId, userMessageId, extraId, message.message_id),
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

  if (isCollapse) {
    try {
      await telegramCall(botToken, "deleteMessage", {
        chat_id: message.chat.id,
        message_id: message.message_id,
      });
      await telegramCall(botToken, "editMessageReplyMarkup", {
        chat_id: confirmedChannelId,
        message_id: Number(compactMessageId),
        reply_markup: expandKeyboard(orderId, userId, userMessageId, extraId),
      });
    } catch (error) {
      console.error("Expanded order collapse failed", error);
      await answerCallback(botToken, callback.id, "Не удалось свернуть заявку.", true);
      return jsonResponse({ ok: true });
    }
    await answerCallback(botToken, callback.id);
    return jsonResponse({ ok: true });
  }

  try {
    await telegramCall(botToken, "editMessageReplyMarkup", {
      chat_id: message.chat.id,
      message_id: message.message_id,
      reply_markup: { inline_keyboard: [] },
    });
  } catch (error) {
    console.error("Legacy order keyboard cleanup failed", error);
  }
  const updatedCard = await updateUserCard(botToken, userId, userMessageId, orderId, "Завершена");
  if (updatedCard.delivered && updatedCard.messageId !== Number(userMessageId)) {
    try {
      const userChat = await telegramCall(botToken, "getChat", { chat_id: userId });
      const pinnedText = userChat?.pinned_message?.text || "";
      if (!pinnedText.includes("Статус: Проверка оплаты") || pinnedText.includes(orderId)) {
        await telegramCall(botToken, "pinChatMessage", {
          chat_id: userId,
          message_id: updatedCard.messageId,
          disable_notification: true,
        });
      }
    } catch (error) {
      console.error("Telegram completed status pin failed", error);
    }
  }
  await answerCallback(botToken, callback.id, updatedCard.delivered ? "Заявка завершена." : "Статус пользователю доставить не удалось.", !updatedCard.delivered);
  return jsonResponse({ ok: true });
}

export const config = { path: "/api/telegram-webhook" };
