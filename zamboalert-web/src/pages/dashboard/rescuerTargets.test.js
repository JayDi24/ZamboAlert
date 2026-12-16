// Run with `npm test` (node --test); no browser needed.
import { test } from "node:test";
import assert from "node:assert/strict";
import { hasDispatch, pickedSosTarget, pickedSosTargets, sosLabel } from "./rescuerTargets.js";

const alerts = [
  { id: "sos-1", name: "Maria Santos", lat: 6.91, lng: 122.07 },
  { id: 42, name: "", lat: "6.92", lng: "122.08" },
  { id: "sos-nofix", name: "No Fix", lat: null, lng: null },
  { id: "sos-legacy", name: "Old", latitude: 6.93, longitude: 122.09 },
];

test("a picked SOS that is shown gives its position and name", () => {
  assert.deepEqual(pickedSosTarget({ dbId: 7, targetSosId: "sos-1" }, alerts), {
    id: "sos-1", lat: 6.91, lng: 122.07, label: "Maria Santos",
  });
  assert.deepEqual(pickedSosTarget({ dbId: 7, targetSosId: "sos-legacy" }, alerts), {
    id: "sos-legacy", lat: 6.93, lng: 122.09, label: "Old",
  });
});

test("ids are compared as strings; a missing name falls back to the id", () => {
  assert.deepEqual(pickedSosTarget({ dbId: 7, targetSosId: "42" }, alerts), {
    id: "42", lat: 6.92, lng: 122.08, label: "42",
  });
});

test("no pick, an unknown SOS, or an SOS without a position draws nothing", () => {
  assert.equal(pickedSosTarget({ dbId: 7, targetSosId: null }, alerts), null);
  assert.equal(pickedSosTarget({ dbId: 7 }, alerts), null);
  assert.equal(pickedSosTarget({ dbId: 7, targetSosId: "" }, alerts), null);
  assert.equal(pickedSosTarget({ dbId: 7, targetSosId: "closed-sos" }, alerts), null);
  assert.equal(pickedSosTarget({ dbId: 7, targetSosId: "sos-nofix" }, alerts), null);
  assert.equal(pickedSosTarget({ dbId: 7, targetSosId: "sos-1" }, []), null);
  assert.equal(pickedSosTarget({ dbId: 7, targetSosId: "sos-1" }, undefined), null);
  assert.equal(pickedSosTarget(null, alerts), null);
});

test("a dashboard dispatch wins over the phone pick", () => {
  assert.equal(hasDispatch({ assignedAlert: "sos-9" }), true);
  assert.equal(hasDispatch({ assignedTargetType: "victim" }), true);
  assert.equal(hasDispatch({}), false);
  assert.equal(pickedSosTarget({ dbId: 7, targetSosId: "sos-1", assignedAlert: "sos-1" }, alerts), null);
  assert.equal(pickedSosTarget({ dbId: 7, targetSosId: "sos-1", assignedTargetType: "victim" }, alerts), null);
});

test("pickedSosTargets keys by rescuer id and skips rescuers without a pick or an id", () => {
  const map = pickedSosTargets(
    [
      { dbId: 1, targetSosId: "sos-1" },
      { dbId: 2, targetSosId: null },
      { dbId: null, targetSosId: "sos-1" },
      { dbId: 3, targetSosId: "sos-1", assignedAlert: "sos-x" },
      { dbId: 4, targetSosId: 42 },
    ],
    alerts,
  );
  assert.deepEqual([...map.keys()], ["1", "4"]);
  assert.equal(map.get("1").label, "Maria Santos");
  assert.equal(map.get("4").lat, 6.92);
  assert.equal(pickedSosTargets(undefined, alerts).size, 0);
});

test("sosLabel trims the name", () => {
  assert.equal(sosLabel({ id: "a", name: "  Juan  " }), "Juan");
  assert.equal(sosLabel({ id: "a", name: "   " }), "a");
});
