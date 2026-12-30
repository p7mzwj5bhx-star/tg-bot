const RAPIRA_RATES_URL = "https://api.rapira.net/open/market/rates";

export default async function ratesHandler(request) {
  try {
    const upstream = await fetch(RAPIRA_RATES_URL, {
      headers: { Accept: "application/json" },
      signal: AbortSignal.timeout(8000),
      cache: "no-store",
    });

    if (!upstream.ok) {
      return Response.json({ error: "Rapira rates are unavailable" }, { status: 502 });
    }

    return Response.json(await upstream.json(), {
      headers: { "Cache-Control": "public, max-age=10, stale-while-revalidate=20" },
    });
  } catch {
    return Response.json({ error: "Could not reach Rapira" }, { status: 502 });
  }
}

export const config = { path: "/api/rates" };
