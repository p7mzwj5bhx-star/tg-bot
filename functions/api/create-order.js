import createOrderHandler from "../../netlify/functions/create-order.mjs";

export function onRequest({ request, env }) {
  return createOrderHandler(request, env);
}
