const COIN_IDS = {
  BTC: "bitcoin",
  LTC: "litecoin",
  USDT: "tether",
};

export default async function marketRatesHandler(request) {
  const url = new URL(request.url);
  const currency = url.searchParams.get("currency");
  const coinId = COIN_IDS[currency];
  if (!coinId) {
    return Response.json({ error: "Unsupported currency" }, { status: 400 });
  }
  const apiKey = process.env.COINGECKO_API_KEY;
  if (!apiKey) {
    return Response.json({ error: "CoinGecko API key is not configured" }, { status: 503 });
  }

  try {
    const upstream = await fetch(`https://api.coingecko.com/api/v3/simple/price?ids=${coinId}&vs_currencies=rub`, {
      headers: { Accept: "application/json", "x-cg-demo-api-key": apiKey },
      signal: AbortSignal.timeout(8000),
      cache: "no-store",
    });
    if (!upstream.ok) {
      return Response.json({ error: "Market rates are unavailable" }, { status: 502 });
    }
    const ticker = await upstream.json();
    const priceRub = Number(ticker?.[coinId]?.rub);
    if (!Number.isFinite(priceRub) || priceRub <= 0) {
      return Response.json({ error: "Market rate is missing" }, { status: 502 });
    }
    return Response.json({ currency, priceRub }, {
      headers: { "Cache-Control": "public, max-age=30, stale-while-revalidate=30" },
    });
  } catch {
    return Response.json({ error: "Could not reach market rates" }, { status: 502 });
  }
}

export const config = { path: "/api/market-rates" };
