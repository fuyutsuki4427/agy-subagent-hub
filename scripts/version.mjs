import { readFileSync } from "node:fs";

export const HUB_VERSION = JSON.parse(readFileSync(new URL("../plugin.json", import.meta.url), "utf8")).version;
