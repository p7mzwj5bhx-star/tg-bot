import handler from "../netlify/functions/telegram-webhook.mjs";
import { invokeFetchHandler } from "../lib/vercel-adapter.mjs";

export default function telegramWebhook(req, res) {
  return invokeFetchHandler(handler, req, res);
}
