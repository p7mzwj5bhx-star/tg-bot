import { createHmac, timingSafeEqual, randomUUID } from "node:crypto";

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

function parseRapiraRate(rates, pair) {
  const row = rates.find((item) => String(item.symbol || "").toUpperCase() === pair);
  const rate = Number(row?.askPrice);
  return Number.isFinite(rate) && rate > 0 ? rate : null;
}

function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g, (char) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", "\"": "&quot;", "'": "&#39;",
  })[char]);
}

function formatCrypto(value, currency) {
  return new Intl.NumberFormat("ru-RU", {
    maximumFractionDigits: currency === "USDT" ? 6 : 8,
  }).format(value);
}

async function getRates(currency, coinGeckoKey) {
  const coinId = COIN_IDS[currency];
  let rapiraResponse;
  let marketResponse;
  try {
    [rapiraResponse, marketResponse] = await Promise.all([
      fetch("https://api.rapira.net/open/market/rates", {
        headers: { Accept: "application/json" },
        signal: AbortSignal.timeout(3500),
        cache: "no-store",
      }),
      fetch(`https://api.coingecko.com/api/v3/simple/price?ids=${coinId}&vs_currencies=rub`, {
        headers: { Accept: "application/json", "x-cg-demo-api-key": coinGeckoKey },
        signal: AbortSignal.timeout(3500),
        cache: "no-store",
      }),
    ]);
  } catch (error) {
    throw new Error(error?.name === "TimeoutError" || /timeout/i.test(error?.message || "")
      ? "Сервис курсов не ответил вовремя. Повторите попытку."
      : "Не удалось подключиться к сервису курсов.");
  }
  if (!rapiraResponse.ok || !marketResponse.ok) throw new Error("Не удалось обновить курсы для заявки.");
  const rapiraResult = await rapiraResponse.json();
  const marketResult = await marketResponse.json();
  const rates = Array.isArray(rapiraResult) ? rapiraResult : rapiraResult.data;
  if (!Array.isArray(rates)) throw new Error("Ответ Rapira не содержит курсы.");

  const usdtRub = parseRapiraRate(rates, "USDT/RUB");
  const directRub = parseRapiraRate(rates, `${currency}/RUB`);
  const coinUsdt = parseRapiraRate(rates, `${currency}/USDT`);
  const rapiraRublesPerCoin = currency === "USDT" ? usdtRub : (directRub || (coinUsdt && usdtRub ? coinUsdt * usdtRub : null));
  const marketRublesPerCoin = Number(marketResult?.[coinId]?.rub);
  if (!rapiraRublesPerCoin || !Number.isFinite(marketRublesPerCoin) || marketRublesPerCoin <= 0) {
    throw new Error("Не удалось получить оба курса для заявки.");
  }
  return { rapiraRublesPerCoin, marketRublesPerCoin };
}

export default async function createOrderHandler(request) {
  if (request.method !== "POST") return jsonError("Method not allowed", 405);
  const botToken = process.env.TELEGRAM_BOT_TOKEN?.trim();
  const channelId = process.env.TELEGRAM_ORDERS_CHAT_ID?.trim().replace(/^['"]|['"]$/g, "");
  const coinGeckoKey = process.env.COINGECKO_API_KEY?.trim();
  if (!botToken || !channelId || !coinGeckoKey) {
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

  try {
    const { rapiraRublesPerCoin, marketRublesPerCoin } = await getRates(currency, coinGeckoKey);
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
    const expectedTotalRubles = Number(body.expectedTotalRubles);
    if (!Number.isFinite(expectedTotalRubles) || expectedTotalRubles !== totalRubles) {
      return Response.json({
        error: "Курс изменился. Проверьте обновлённую сумму и подтвердите заявку повторно.",
        cryptoAmount: formatCrypto(cryptoAmount, currency),
        desiredRubles,
        totalRubles,
        rapiraRublesPerCoin,
        marketRublesPerCoin,
      }, { status: 409, headers: { "Cache-Control": "no-store" } });
    }
    const orderId = `ORD-${randomUUID().slice(0, 8).toUpperCase()}`;
    const fullName = [user.first_name, user.last_name].filter(Boolean).join(" ") || "Пользователь Telegram";
    const username = user.username ? ` (@${escapeHtml(user.username)})` : "";
    const text = [
      `<b>Новая заявка ${orderId}</b>`,
      `Пользователь: <a href="tg://user?id=${Number(user.id)}">${escapeHtml(fullName)}</a>${username}`,
      `Telegram ID: <code>${Number(user.id)}</code>`,
      `Валюта: <b>${currency}${currency === "USDT" ? " (TRC20)" : ""}</b>`,
      `Адрес кошелька: <code>${escapeHtml(address)}</code>`,
      `Сумма покупки: ${new Intl.NumberFormat("ru-RU").format(desiredRubles)} ₽`,
      `К выдаче: <b>${formatCrypto(cryptoAmount, currency)} ${currency}</b>`,
      `Курс CoinGecko: ${new Intl.NumberFormat("ru-RU", { maximumFractionDigits: 2 }).format(marketRublesPerCoin)} ₽`,
      `Курс Rapira: ${new Intl.NumberFormat("ru-RU", { maximumFractionDigits: 2 }).format(rapiraRublesPerCoin)} ₽`,
      `Надбавка: 25% · Комиссия: 100 ₽`,
      `К оплате: <b>${new Intl.NumberFormat("ru-RU").format(totalRubles)} ₽</b>`,
      `Статус: ожидает оплаты`,
    ].join("\n");
    let telegramResponse;
    try {
      telegramResponse = await fetch(`https://api.telegram.org/bot${botToken}/sendMessage`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ chat_id: channelId, text, parse_mode: "HTML", disable_web_page_preview: true }),
        signal: AbortSignal.timeout(4500),
      });
    } catch (error) {
      const timedOut = error?.name === "TimeoutError" || /timeout/i.test(error?.message || "");
      return jsonError(timedOut
        ? "Telegram не ответил вовремя. Заявка не подтверждена, попробуйте повторить отправку."
        : "Не удалось подключиться к Telegram. Заявка не подтверждена.", 502);
    }
    const telegramResult = await telegramResponse.json();
    if (!telegramResponse.ok || !telegramResult.ok) {
      console.error("Telegram order post failed", telegramResult.description || telegramResponse.status);
      const reason = telegramResult.description || `HTTP ${telegramResponse.status}`;
      return jsonError(`Telegram не принял заявку: ${reason}`, 502);
    }
    return Response.json({
      orderId,
      cryptoAmount: formatCrypto(cryptoAmount, currency),
      desiredRubles,
      totalRubles,
    });
  } catch (error) {
    console.error("Order creation failed", error);
    return jsonError(error.message || "Не удалось создать заявку.", 502);
  }
}

export const config = { path: "/api/create-order" };
