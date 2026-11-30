/** One side of the refresh race. Sends only the result and the nonsecret generation to its parent. */
import { access, writeFile } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import { Context } from "@deepseek-ai/cordis";
import { LocalCredentialProvider } from "@deepseek-ai/dsh-credentials-local";
import { refreshIfNeeded } from "../lib/refresh.js";
import { GRANT_KEY, asGrant } from "../lib/grant.js";

const [credentials, home, readyPath, goPath] = process.argv.slice(2);
const ctx = new Context();
await ctx.plugin(LocalCredentialProvider, { path: credentials, dshHome: home, watch: false });
const initial = asGrant(await ctx.credentials.readRecord(GRANT_KEY));
if (!initial) throw Error("The refresh proof has no input grant");
await writeFile(readyPath, "ready\n");
const expires = Date.now() + 10_000;
for (;;) {
  if (await access(goPath).then(() => true, () => false)) break;
  if (Date.now() >= expires) throw Error("The refresh race did not start");
  await delay(20);
}
const { payload } = await refreshIfNeeded(ctx.credentials, { force: true, rejectedAccess: initial.accessToken, dir: home });
process.send({
  generation: payload?.tokenGeneration,
  state: payload?.state,
  accessChanged: payload?.accessToken !== initial.accessToken,
});
process.disconnect();
