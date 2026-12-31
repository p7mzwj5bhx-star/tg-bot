import handler from "../netlify/functions/order-status.mjs";
import { invokeFetchHandler } from "../lib/vercel-adapter.mjs";

export default function orderStatus(req, res) {
  return invokeFetchHandler(handler, req, res);
}
