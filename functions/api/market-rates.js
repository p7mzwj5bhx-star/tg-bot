import marketRatesHandler from "../../netlify/functions/market-rates.mjs";

export function onRequest({ request, env }) {
  return marketRatesHandler(request, env);
}
