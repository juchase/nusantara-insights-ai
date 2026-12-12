import { readFileSync } from "node:fs";
import { isIP } from "node:net";

const target = JSON.parse(readFileSync(new URL("../mf02-integration-target.json", import.meta.url), "utf8"));
const serverAddressOverride = process.env.MF02_POSTGRES_SERVER_ADDRESS;
if (serverAddressOverride !== undefined) {
  if (process.env.GITHUB_ACTIONS !== "true" || isIP(serverAddressOverride) !== 4) {
    throw new Error("MF-02 disposable PostgreSQL server address is invalid");
  }
  target.serverAddress = serverAddressOverride;
}
if (typeof target.serverAddress !== "string" || isIP(target.serverAddress) !== 4) {
  throw new Error("MF-02 authorized PostgreSQL server address is invalid");
}
Object.freeze(target.allowedDatabaseOwners);
Object.freeze(target.allowedObjectOwners);
export const MF02_INTEGRATION_TARGET = Object.freeze(target);
