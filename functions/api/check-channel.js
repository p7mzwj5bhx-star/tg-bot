import checkChannelHandler from "../../netlify/functions/check-channel.mjs";

export function onRequest({ request, env }) {
  return checkChannelHandler(request, env);
}
