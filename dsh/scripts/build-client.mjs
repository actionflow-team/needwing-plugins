import { readFile, writeFile } from "node:fs/promises";

const root = new URL("../", import.meta.url);
const manifest = JSON.parse(await readFile(new URL("package.json", root), "utf8"));
const [source, styles] = await Promise.all(
  ["client/client.js", "client/styles.css"].map((path) => readFile(new URL(path, root), "utf8")),
);
await writeFile(new URL("lib/client.js", root), source
  .replaceAll("__PACKAGE_NAME__", JSON.stringify(manifest.name))
  .replace("__CSS__", JSON.stringify(styles)));
