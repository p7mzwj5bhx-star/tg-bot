import handler from "../netlify/functions/market-rates.mjs";
import { invokeFetchHandler } from "../lib/vercel-adapter.mjs";

export default function marketRates(req, res) {
  return invokeFetchHandler(handler, req, res);
}
