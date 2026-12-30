async function telegramCall(token, method, body) {
  const response = await fetch(`https://api.telegram.org/bot${token}/${method}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(5000),
    cache: "no-store",
  });
  return response.json();
}

export default async function checkChannelHandler(request, env = process.env) {
  if (request.method !== "GET") {
    return Response.json({ ok: false, error: "Method not allowed" }, { status: 405 });
  }
  const token = env.TELEGRAM_BOT_TOKEN?.trim();
  const channelId = env.TELEGRAM_ORDERS_CHAT_ID?.trim().replace(/^['"]|['"]$/g, "");
  if (!token || !channelId) {
    return Response.json({ ok: false, error: "TELEGRAM_BOT_TOKEN или TELEGRAM_ORDERS_CHAT_ID не заданы" }, { status: 503 });
  }

  try {
    const me = await telegramCall(token, "getMe", {});
    if (!me.ok) {
      return Response.json({ ok: false, step: "getMe", error: me.description || "Telegram не подтвердил токен" }, { status: 502 });
    }
    const chat = await telegramCall(token, "getChat", { chat_id: channelId });
    if (!chat.ok) {
      return Response.json({ ok: false, step: "getChat", error: chat.description || "Бот не видит канал" }, { status: 200 });
    }
    const member = await telegramCall(token, "getChatMember", { chat_id: channelId, user_id: me.result.id });
    if (!member.ok) {
      return Response.json({ ok: false, step: "getChatMember", error: member.description || "Не удалось проверить права бота" }, { status: 200 });
    }
    const status = member.result.status;
    const canPost = status === "creator" || (status === "administrator" && member.result.can_post_messages === true);
    return Response.json({
      ok: canPost,
      channelFound: true,
      botStatus: status,
      canPost,
      error: canPost ? null : "Бот найден в канале, но у него нет права публиковать сообщения",
    }, { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    const timeout = error?.name === "TimeoutError" || /timeout/i.test(error?.message || "");
    return Response.json({
      ok: false,
      error: timeout ? "Telegram не ответил вовремя" : "Не удалось подключиться к Telegram",
    }, { status: 502, headers: { "Cache-Control": "no-store" } });
  }
}

export const config = { path: "/api/check-channel" };
