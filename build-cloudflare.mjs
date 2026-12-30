import { cp, mkdir, rm } from "node:fs/promises";
import { fileURLToPath } from "node:url";

const root = new URL(".", import.meta.url);
const output = new URL("./cloudflare-dist/", root);

await rm(output, { recursive: true, force: true });
await mkdir(output, { recursive: true });
for (const file of ["index.html", "app.js", "styles.css"]) {
  await cp(new URL(`./${file}`, root), new URL(`./${file}`, output));
}
console.log(`Cloudflare Pages assets prepared in ${fileURLToPath(output)}`);
