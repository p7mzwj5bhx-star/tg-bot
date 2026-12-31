import handler from "../netlify/functions/check-channel.mjs";
import { invokeFetchHandler } from "../lib/vercel-adapter.mjs";

export default function checkChannel(req, res) {
  return invokeFetchHandler(handler, req, res);
}
