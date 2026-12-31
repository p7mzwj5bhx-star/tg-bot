import handler from "../netlify/functions/rates.mjs";
import { invokeFetchHandler } from "../lib/vercel-adapter.mjs";

export default function rates(req, res) {
  return invokeFetchHandler(handler, req, res);
}
