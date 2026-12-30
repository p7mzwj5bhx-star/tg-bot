import { createHmac } from "node:crypto";

const COIN_IDS = {
  BTC: "bitcoin",
  LTC: "litecoin",
  USDT: "tether",
};

export default async function marketRatesHandler(request, env = process.env) {
  const url = new URL(request.url);
  const currency = url.searchParams.get("currency");
  const coinId = COIN_IDS[currency];
  if (!coinId) {
    return Response.json({ error: "Unsupported currency" }, { status: 400 });
  }
  const apiKey = env.COINGECKO_API_KEY?.trim();
  const botToken = env.TELEGRAM_BOT_TOKEN?.trim();
  if (!apiKey || !botToken) {
    return Response.json({ error: "Ключ CoinGecko или токен бота не настроен." }, { status: 503 });
  }

  try {
    const [marketResponse, rapiraResponse] = await Promise.all([
      fetch(`https://api.coingecko.com/api/v3/simple/price?ids=${coinId}&vs_currencies=rub`, {
        headers: { Accept: "application/json", "x-cg-demo-api-key": apiKey },
        signal: AbortSignal.timeout(6000),
        cache: "no-store",
      }),
      fetch("https://api.rapira.net/open/market/rates", {
        headers: { Accept: "application/json" },
        signal: AbortSignal.timeout(6000),
        cache: "no-store",
      }),
    ]);
    if (!marketResponse.ok || !rapiraResponse.ok) {
      return Response.json({ error: "Не удалось загрузить оба курса." }, { status: 502 });
    }
    const [marketResult, rapiraResult] = await Promise.all([marketResponse.json(), rapiraResponse.json()]);
    const rates = Array.isArray(rapiraResult) ? rapiraResult : rapiraResult.data;
    if (!Array.isArray(rates)) throw new Error("Rapira response has no rates");
    const parseRate = (pair) => {
      const row = rates.find((item) => String(item.symbol || "").toUpperCase() === pair);
      const value = Number(row?.askPrice);
      return Number.isFinite(value) && value > 0 ? value : null;
    };
    const usdtRub = parseRate("USDT/RUB");
    const directRub = parseRate(`${currency}/RUB`);
    const coinUsdt = parseRate(`${currency}/USDT`);
    const rapiraRublesPerCoin = currency === "USDT" ? usdtRub : (directRub || (coinUsdt && usdtRub ? coinUsdt * usdtRub : null));
    const marketRublesPerCoin = Number(marketResult?.[coinId]?.rub);
    if (!rapiraRublesPerCoin || !Number.isFinite(marketRublesPerCoin) || marketRublesPerCoin <= 0) {
      throw new Error("One of the requested currency rates is missing");
    }

    const issuedAt = Date.now();
    const quotePayload = Buffer.from(JSON.stringify({ currency, marketRublesPerCoin, rapiraRublesPerCoin, issuedAt })).toString("base64url");
    const signature = createHmac("sha256", botToken).update(quotePayload).digest("hex");
    return Response.json({
      currency,
      marketRublesPerCoin,
      rapiraRublesPerCoin,
      quoteToken: `${quotePayload}.${signature}`,
    }, { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    console.error("Could not load and lock rates", error);
    return Response.json({ error: "Не удалось загрузить курсы. Попробуйте ещё раз." }, { status: 502 });
  }
}

export const config = { path: "/api/market-rates" };
