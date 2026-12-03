import { existsSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

// api-protocol owns the schema and migrations; this repo keeps byte-identical copies.
const sibling = new URL("../../api-protocol/src/", import.meta.url);
const present = existsSync(new URL("db/schema.ts", sibling));

describe.skipIf(!present)("shared files match api-protocol", () => {
  it.each([
    ["db/schema.ts", "../src/db/schema.ts"],
    ["lib/crypto.ts", "../src/lib/crypto.ts"],
  ])("%s", (theirs, ours) => {
    expect(
      readFileSync(new URL(ours, import.meta.url), "utf8") === readFileSync(new URL(theirs, sibling), "utf8"),
      "out of sync: run `npm run sync-shared` in be-protocol",
    ).toBe(true);
  });
});
