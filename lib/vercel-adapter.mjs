import { Buffer } from "node:buffer";

export async function invokeFetchHandler(handler, req, res) {
  try {
    const protocol = req.headers["x-forwarded-proto"] || "https";
    const host = req.headers.host || "localhost";
    const requestUrl = new URL(req.url || "/", `${protocol}://${host}`);
    const method = req.method || "GET";
    const headers = new Headers();

    for (const [name, value] of Object.entries(req.headers)) {
      if (value === undefined || ["connection", "content-length", "host", "transfer-encoding"].includes(name)) continue;
      headers.set(name, Array.isArray(value) ? value.join(", ") : String(value));
    }

    let body;
    if (method !== "GET" && method !== "HEAD" && req.body !== undefined) {
      if (Buffer.isBuffer(req.body) || req.body instanceof Uint8Array) {
        body = req.body;
      } else if (typeof req.body === "string") {
        body = req.body;
      } else {
        body = JSON.stringify(req.body);
        if (!headers.has("content-type")) headers.set("content-type", "application/json");
      }
    }

    const webRequest = new Request(requestUrl, {
      method,
      headers,
      ...(body === undefined ? {} : { body }),
    });
    const webResponse = await handler(webRequest, process.env);

    res.statusCode = webResponse.status;
    webResponse.headers.forEach((value, name) => res.setHeader(name, value));
    res.end(method === "HEAD" ? undefined : Buffer.from(await webResponse.arrayBuffer()));
  } catch (error) {
    console.error("Vercel API adapter error", error);
    res.statusCode = 500;
    res.setHeader("Content-Type", "application/json; charset=utf-8");
    res.end(JSON.stringify({ error: "Внутренняя ошибка сервера." }));
  }
}
