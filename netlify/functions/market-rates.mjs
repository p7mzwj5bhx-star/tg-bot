const COIN_IDS = {
  BTC: "btc-bitcoin",
  LTC: "ltc-litecoin",
  USDT: "usdt-tether",
};

export default async function marketRatesHandler(request) {
  const url = new URL(request.url);
  const currency = url.searchParams.get("currency");
  const coinId = COIN_IDS[currency];
  if (!coinId) {
    return Response.json({ error: "Unsupported currency" }, { status: 400 });
  }

  try {
    const upstream = await fetch(`https://api.coinpaprika.com/v1/tickers/${coinId}?quotes=RUB`, {
      headers: { Accept: "application/json" },
      signal: AbortSignal.timeout(8000),
      cache: "no-store",
    });
    if (!upstream.ok) {
      return Response.json({ error: "Market rates are unavailable" }, { status: 502 });
    }
    const ticker = await upstream.json();
    const priceRub = Number(ticker?.quotes?.RUB?.price);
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
