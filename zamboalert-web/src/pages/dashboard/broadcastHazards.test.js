// Run with `npm test` (node --test); no browser needed.
import { test } from "node:test";
import assert from "node:assert/strict";
import { BROADCAST_HAZARDS, hazardLabel } from "./broadcastHazards.js";

test("the choices are the contract's values, None (null) first", () => {
  assert.deepEqual(
    BROADCAST_HAZARDS.map((h) => h.value),
    [null, "earthquake", "flood", "landslide", "typhoon", "tsunami", "fire"],
  );
});

test("the log shows the label, a dash for a general message or an old row", () => {
  assert.equal(hazardLabel("tsunami"), "Tsunami");
  assert.equal(hazardLabel(null), "--");
  assert.equal(hazardLabel(undefined), "--");
  assert.equal(hazardLabel(""), "--");
  assert.equal(hazardLabel("volcano"), "volcano");
});
