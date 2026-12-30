import ratesHandler from "../../netlify/functions/rates.mjs";

export function onRequest({ request, env }) {
  return ratesHandler(request, env);
}
