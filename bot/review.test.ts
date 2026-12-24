import { test } from "node:test";
import assert from "node:assert/strict";

test("an empty model setting (what Docker Compose passes when it's unset) means the default model", async () => {
  process.env.HATCH_REVIEW_MODEL = "";
  assert.equal((await import("./review.ts")).REVIEW_MODEL, "claude-opus-5-6");
});
