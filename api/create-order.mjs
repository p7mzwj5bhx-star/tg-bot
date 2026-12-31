import handler from "../netlify/functions/create-order.mjs";
import { invokeFetchHandler } from "../lib/vercel-adapter.mjs";

export default function createOrder(req, res) {
  return invokeFetchHandler(handler, req, res);
}
