import { createHash, createHmac, timingSafeEqual, randomUUID } from "node:crypto";

const COIN_IDS = { BTC: "bitcoin", LTC: "litecoin", USDT: "tether" };
const MARKUP_RATE = 0.25;
const FIXED_FEE_RUB = 100;

function jsonError(message, status) {
  return Response.json({ error: message }, { status });
}

function verifyTelegramInitData(initData, botToken) {
  if (!initData || !botToken) return null;
  const params = new URLSearchParams(initData);
  const receivedHash = params.get("hash");
  const authDate = Number(params.get("auth_date"));
  if (!receivedHash || !Number.isFinite(authDate)) return null;
  if (Math.abs(Date.now() / 1000 - authDate) > 86400) return null;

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

function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g, (char) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", "\"": "&quot;", "'": "&#39;",
  })[char]);
}

function formatCrypto(value, currency) {
  const precision = currency === "USDT" ? 6 : 8;
  const formatted = Number(value).toFixed(precision);
  return formatted.includes(".") ? formatted.replace(/0+$/, "").replace(/\.$/, "") : formatted;
}

function formatRubles(value, fractionDigits = 0) {
  return Number(value).toFixed(fractionDigits);
}

function coinName(currency) {
  return { BTC: "Bitcoin", LTC: "Litecoin", USDT: "USDT (TRC20)" }[currency];
}

function telegramWebhookSecret(botToken) {
  return createHash("sha256").update(`tg-bot-webhook:${botToken}`).digest("hex");
}

async function telegramCall(botToken, method, payload) {
  const response = await fetch(`https://api.telegram.org/bot${botToken}/${method}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(2200),
  });
  const result = await response.json();
  if (!response.ok || !result.ok) {
    throw new Error(result.description || `Telegram returned HTTP ${response.status}`);
  }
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

function signCancelToken(orderId, userId, statusMessageId, channelMessageId, botToken) {
  const payload = Buffer.from(JSON.stringify({
    orderId,
    userId: String(userId),
    statusMessageId: Number(statusMessageId),
    channelMessageId: Number(channelMessageId),
    issuedAt: Date.now(),
  })).toString("base64url");
  const signature = createHmac("sha256", botToken).update(payload).digest("hex");
  return `${payload}.${signature}`;
}

function verifyQuote(quoteToken, currency, botToken) {
  if (typeof quoteToken !== "string") return null;
  const [payload, receivedSignature] = quoteToken.split(".");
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
    const quote = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
    const ageMs = Date.now() - Number(quote.issuedAt);
    if (quote.currency !== currency || !Number.isFinite(ageMs) || ageMs < 0 || ageMs > 24 * 60 * 60 * 1000) return null;
    if (!Number.isFinite(quote.rapiraRublesPerCoin) || quote.rapiraRublesPerCoin <= 0) return null;
    if (!Number.isFinite(quote.marketRublesPerCoin) || quote.marketRublesPerCoin <= 0) return null;
    return quote;
  } catch {
    return null;
  }
}

export default async function createOrderHandler(request, env = process.env) {
  if (request.method !== "POST") return jsonError("Method not allowed", 405);
  const botToken = env.TELEGRAM_BOT_TOKEN?.trim();
  const channelId = env.TELEGRAM_ORDERS_CHAT_ID?.trim().replace(/^['"]|['"]$/g, "");
  if (!botToken || !channelId) {
    return jsonError("Сервер не настроен для создания заявок.", 503);
  }

  let body;
  try {
    body = await request.json();
  } catch {
    return jsonError("Некорректные данные заявки.", 400);
  }
  const user = verifyTelegramInitData(body.initData, botToken);
  if (!user?.id) return jsonError("Откройте приложение через Telegram и попробуйте снова.", 401);

  let userChat;
  try {
    userChat = await telegramCall(botToken, "getChat", { chat_id: String(user.id) });
  } catch (error) {
    console.error("Telegram active order lookup failed", error);
    return jsonError("Не удалось проверить статус предыдущей заявки. Попробуйте ещё раз.", 503);
  }
  if (/Статус: Проверка оплаты/.test(userChat?.pinned_message?.text || "")) {
    return jsonError("У вас уже есть заявка на проверке оплаты. Новую можно создать после её завершения.", 409);
  }

  const { currency, wallet, amountMode, amount } = body;
  const amountValue = Number(amount);
  if (!COIN_IDS[currency] || !["crypto", "rubles"].includes(amountMode)) {
    return jsonError("Некорректные параметры заявки.", 400);
  }
  if (typeof wallet !== "string" || wallet.trim().length < 20 || wallet.trim().length > 120) {
    return jsonError("Проверьте адрес кошелька.", 400);
  }
  const address = wallet.trim();
  const validPrefix = currency === "BTC"
    ? /^(bc1|[13])/i.test(address)
    : currency === "LTC"
      ? /^(ltc1|[LM3])/i.test(address)
      : /^T/.test(address);
  if (!validPrefix) return jsonError("Адрес не соответствует выбранной валюте.", 400);
  if (!Number.isFinite(amountValue) || amountValue <= 0 || amountValue > 1e12) {
    return jsonError("Укажите корректную сумму больше нуля.", 400);
  }
  const quote = verifyQuote(body.quoteToken, currency, botToken);
  if (!quote) {
    return jsonError("Фиксированный курс заявки истёк или недействителен. Выберите валюту заново.", 409);
  }

  try {
    const { rapiraRublesPerCoin, marketRublesPerCoin } = quote;
    const precision = currency === "USDT" ? 6 : 8;
    let desiredRubles;
    let cryptoAmount;
    if (amountMode === "rubles") {
      desiredRubles = Math.round(amountValue);
      cryptoAmount = Number((desiredRubles / marketRublesPerCoin).toFixed(precision));
    } else {
      cryptoAmount = Number(amountValue.toFixed(precision));
      desiredRubles = Math.round(cryptoAmount * marketRublesPerCoin);
    }
    if (!Number.isFinite(cryptoAmount) || cryptoAmount <= 0) {
      return jsonError("Сумма слишком мала для расчёта.", 400);
    }
    const totalRubles = Math.round(cryptoAmount * rapiraRublesPerCoin * (1 + MARKUP_RATE) + FIXED_FEE_RUB);
    const orderId = `ORD-${randomUUID().slice(0, 8).toUpperCase()}`;
    const createdAt = new Date().toLocaleString("ru-RU", { timeZone: "Europe/Moscow" });
    const markupRubles = cryptoAmount * rapiraRublesPerCoin * MARKUP_RATE;
    const fullName = [user.first_name, user.last_name].filter(Boolean).join(" ") || "Пользователь Telegram";
    const username = user.username ? ` (@${escapeHtml(user.username)})` : "";
    const text = [
      `⌛ <b>Заявка №${escapeHtml(orderId)} создана</b>`,
      "",
      "📋 <b>Данные о заявке:</b>",
      "",
      `👤 Пользователь: <a href="tg://user?id=${Number(user.id)}">${escapeHtml(fullName)}</a>${username}; ID: <code>${Number(user.id)}</code>`,
      `🪙 Монета: <b>${coinName(currency)}</b>`,
      `👛 Адрес кошелька: <code>${escapeHtml(address)}</code>`,
      `💰 Количество монеты: <code>${formatCrypto(cryptoAmount, currency)}</code>`,
      `💳 Сумма оплаты: <code>${formatRubles(totalRubles)}</code>`,
      "",
      "💳 Ссылка на оплату: пока не настроена",
      "",
      `🧾 Комиссия N: <code>${formatRubles(FIXED_FEE_RUB)}</code>`,
      `💸 FEE: <code>25%</code> (<code>${formatRubles(markupRubles, 2)}</code>)`,
      `📊 Курс CoinGecko: <code>${formatRubles(marketRublesPerCoin, 2)}</code>`,
      `📈 Курс Rapira на момент сделки: <code>${formatRubles(rapiraRublesPerCoin, 2)}</code>`,
      `🔢 ID заявки: <code>${escapeHtml(orderId)}</code>`,
      "",
      `⌚ Время создания: <code>${escapeHtml(createdAt)}</code>`,
      "📌 После подтверждения заявка перейдёт в канал обработки.",
    ].join("\n");

    // Install the callback webhook automatically so the channel buttons work after deployment.
    const webhookUrl = new URL("/api/telegram-webhook", request.url).toString();
    const [webhookSetup, userStatus] = await Promise.allSettled([
      telegramCall(botToken, "setWebhook", {
        url: webhookUrl,
        secret_token: telegramWebhookSecret(botToken),
        allowed_updates: ["callback_query"],
      }),
      telegramCall(botToken, "sendMessage", {
        chat_id: String(user.id),
        text: statusCardText(orderId, "Ожидает оплаты"),
        disable_web_page_preview: true,
      }),
    ]);
    if (webhookSetup.status === "rejected") {
      const error = webhookSetup.reason;
      console.error("Telegram webhook setup failed", error);
      if (userStatus.status === "fulfilled") {
        try {
          await telegramCall(botToken, "deleteMessage", {
            chat_id: String(user.id),
            message_id: Number(userStatus.value.message_id),
          });
        } catch (cleanupError) {
          console.error("Telegram orphan status cleanup failed", cleanupError);
        }
      }
      return jsonError("Не удалось настроить обновление статуса заявки. Попробуйте ещё раз.", 502);
    }
    if (userStatus.status === "rejected") {
      const error = userStatus.reason;
      console.error("Telegram user status message failed", error);
      return jsonError("Не удалось отправить карточку статуса. Откройте чат с ботом, нажмите /start и повторите создание заявки.", 502);
    }
    const statusMessage = userStatus.value;

    const callbackBase = `${orderId}|${Number(user.id)}|${Number(statusMessage.message_id)}`;
    let channelPost;
    try {
      channelPost = await telegramCall(botToken, "sendMessage", {
        chat_id: channelId,
        text,
        parse_mode: "HTML",
        disable_web_page_preview: true,
        reply_markup: {
          inline_keyboard: [[{
            text: "✅ Подтвердить оплату",
            callback_data: `p|${callbackBase}`,
          }]],
        },
      });
      await telegramCall(botToken, "editMessageReplyMarkup", {
        chat_id: String(user.id),
        message_id: Number(statusMessage.message_id),
        reply_markup: {
          inline_keyboard: [[{
            text: "✖️ Отменить заявку",
            callback_data: `c|${orderId}|${Number(user.id)}|${Number(statusMessage.message_id)}|${Number(channelPost.message_id)}`,
          }]],
        },
      });
    } catch (error) {
      console.error("Telegram order post failed", error);
      if (channelPost?.message_id) {
        try {
          await telegramCall(botToken, "deleteMessage", {
            chat_id: channelId,
            message_id: Number(channelPost.message_id),
          });
        } catch (cleanupError) {
          console.error("Telegram order cleanup failed", cleanupError);
        }
      }
      try {
        await telegramCall(botToken, "deleteMessage", {
          chat_id: String(user.id),
          message_id: Number(statusMessage.message_id),
        });
      } catch (cleanupError) {
        console.error("Telegram orphan status cleanup failed", cleanupError);
      }
      return jsonError(`Telegram не принял заявку: ${error.message}`, 502);
    }
    return Response.json({
      orderId,
      cryptoAmount: formatCrypto(cryptoAmount, currency),
      desiredRubles,
      totalRubles,
      cancelToken: signCancelToken(orderId, user.id, statusMessage.message_id, channelPost.message_id, botToken),
    });
  } catch (error) {
    console.error("Order creation failed", error);
    return jsonError(error.message || "Не удалось создать заявку.", 502);
  }
}

export const config = { path: "/api/create-order" };
