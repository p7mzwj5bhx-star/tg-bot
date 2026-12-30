const RAPIRA_RATES_URL = "https://api.rapira.net/open/market/rates";

export async function GET(request) {
  try {
    const upstream = await fetch(RAPIRA_RATES_URL, {
      headers: { Accept: "application/json" },
      signal: request.signal,
      cache: "no-store",
    });

    if (!upstream.ok) {
      return Response.json({ error: "Rapira rates are unavailable" }, { status: 502 });
    }

    const rates = await upstream.json();
    return Response.json(rates, {
      headers: { "Cache-Control": "s-maxage=10, stale-while-revalidate=20" },
    });
  } catch {
    return Response.json({ error: "Could not reach Rapira" }, { status: 502 });
  }
}
