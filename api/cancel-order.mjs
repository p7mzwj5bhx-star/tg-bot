import handler from "../netlify/functions/cancel-order.mjs";
import { invokeFetchHandler } from "../lib/vercel-adapter.mjs";

export default function cancelOrder(req, res) {
  return invokeFetchHandler(handler, req, res);
}
