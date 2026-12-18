// Run with `npm test` (node --test); no browser needed.
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  backupCandidates,
  backupErrorText,
  backupPopupLines,
  backupTargets,
  callerName,
  callerUnitAtSpot,
  callsAfterAction,
  callsAfterPoll,
  comingLabel,
  isRescuerSos,
  openForLabel,
  picksWithoutBackup,
  positionOf,
  reasonLabel,
  sendConfirmText,
} from "./backupCalls.js";

const NOW = Date.parse("2026-12-16T08:00:00Z");

const call = (over = {}) => ({
  id: "call-0001",
  reason: "equipment",
  peopleNeeded: 2,
  note: "Need rope",
  status: "open",
  createdAt: "2026-12-16T07:54:00Z",
  caller: { rescuerId: 1, name: "Juan Cruz", lat: 6.92, lng: 122.08, locatedAt: "2026-12-16T07:59:00Z", online: true },
  responders: [],
  ...over,
});
const responder = (rescuerId, over = {}) => ({ rescuerId, name: `R${rescuerId}`, state: "coming", online: true, ...over });
const rescuer = (dbId, over = {}) => ({
  dbId, name: `Rescuer ${dbId}`, isVerified: true, online: true, latNum: 6.92, lngNum: 122.08, ...over,
});

test("a poll replaces the list: open calls only, newest first", () => {
  const older = call({ id: "old", createdAt: "2026-12-16T06:00:00Z" });
  const newer = call({ id: "new" });
  const closed = call({ id: "gone", status: "closed" });
  const next = callsAfterPoll([], { status: 200, body: { calls: [older, closed, newer, null, { id: "broken" }] } });
  assert.deepEqual(next.map((c) => c.id), ["new", "old"]);
});

test("a call without a responders list gets an empty one", () => {
  const [only] = callsAfterPoll([], { status: 200, body: { calls: [call({ responders: undefined })] } });
  assert.deepEqual(only.responders, []);
});

test("404 means no calls known; any other failure keeps the last list", () => {
  const last = [call()];
  assert.deepEqual(callsAfterPoll(last, { status: 404, body: null }), []);
  assert.equal(callsAfterPoll(last, null), last);
  assert.equal(callsAfterPoll(last, { status: 500, body: {} }), last);
  assert.equal(callsAfterPoll(last, { status: 200, body: "<html>" }), last);
});

test("an unchanged poll returns the same array", () => {
  const last = callsAfterPoll([], { status: 200, body: { calls: [call()] } });
  assert.equal(callsAfterPoll(last, { status: 200, body: { calls: [call()] } }), last);
  const none = [];
  assert.equal(callsAfterPoll(none, { status: 404 }), none);
  assert.equal(callsAfterPoll(none, { status: 200, body: { calls: [] } }), none);
});

test("an action's answer updates its call, and a closed one leaves the list", () => {
  const list = [call({ id: "b" }), call({ id: "a", createdAt: "2026-12-16T06:00:00Z" })];
  const sent = callsAfterAction(list, call({ id: "a", createdAt: "2026-12-16T06:00:00Z", responders: [responder(5)] }));
  assert.deepEqual(sent.map((c) => [c.id, c.responders.length]), [["b", 0], ["a", 1]]);
  assert.deepEqual(callsAfterAction(list, call({ id: "b", status: "closed" })).map((c) => c.id), ["a"]);
  assert.equal(callsAfterAction(list, undefined), list);
});

test("a refusal shows the server's words, else the reason for its code", () => {
  assert.equal(backupErrorText(409, { code: "closed", message: "Call closed." }, "Failed"), "Call closed.");
  assert.match(backupErrorText(409, { code: "has_open_call" }, "Failed"), /open backup call/);
  assert.equal(backupErrorText(500, {}, "Could not send"), "Could not send (500).");
});

test("labels", () => {
  assert.equal(reasonLabel("medical"), "Medical help");
  assert.equal(reasonLabel("boat"), "boat");
  assert.equal(callerName(call({ caller: { rescuerId: 9, name: " " } })), "Rescuer 9");
  assert.equal(comingLabel(call({ responders: [responder(2)] })), "1 of 2 coming");
  assert.equal(comingLabel(call({ responders: [responder(2, { state: "arrived" }), responder(3), responder(4)] })), "3 of 2 coming");
});

test("rescuer SOS: listed first, no people count, red popup", () => {
  const sos = call({ id: "sos", kind: "sos", reason: "sos", peopleNeeded: null, note: "", createdAt: "2026-12-16T06:00:00Z" });
  const next = callsAfterPoll([], { status: 200, body: { calls: [call({ id: "new" }), sos] } });
  assert.deepEqual(next.map((c) => c.id), ["sos", "new"]);
  assert.equal(isRescuerSos(sos), true);
  assert.equal(isRescuerSos(call()), false);
  assert.equal(reasonLabel("sos"), "Rescuer SOS: trapped or hurt");
  assert.equal(comingLabel(sos), "Nobody coming yet");
  assert.equal(comingLabel({ ...sos, responders: [responder(2), responder(3)] }), "2 coming");
  const lines = backupPopupLines(sos);
  assert.deepEqual(lines.map((l) => l.text), ["Rescuer SOS: Juan Cruz", "Rescuer SOS: trapped or hurt", "Nobody coming yet"]);
  assert.match(lines[0].style, /#b91c1c/);
  assert.match(backupPopupLines(call())[0].style, /#166534/);
});

test("time open, from ISO and from SQLite's UTC text", () => {
  assert.equal(openForLabel("2026-12-16T07:54:00Z", NOW), "open 6 min");
  assert.equal(openForLabel("2026-12-16 07:54:00", NOW), "open 6 min");
  assert.equal(openForLabel("2026-12-16T07:59:40Z", NOW), "open less than 1 min");
  assert.equal(openForLabel("2026-12-16T06:55:00Z", NOW), "open 1 h 5 min");
  assert.equal(openForLabel("2026-12-16T06:00:00Z", NOW), "open 2 h");
  assert.equal(openForLabel("2026-12-16T08:00:30Z", NOW), "open less than 1 min"); // clocks differ
  assert.equal(openForLabel(null, NOW), "open, time unknown");
});

test("the popup names the position's time only when the caller is offline", () => {
  const online = backupPopupLines(call()).map((l) => l.text);
  assert.deepEqual(online, ["Backup: Juan Cruz", "Equipment", "“Need rope”", "0 of 2 coming"]);
  const offline = backupPopupLines(call({ note: null, caller: { ...call().caller, online: false } })).map((l) => l.text);
  assert.equal(offline.length, 4);
  assert.match(offline[3], /^Caller offline · position from \d\d:\d\d$/);
});

test("a missing coordinate is not 0", () => {
  assert.equal(positionOf({ lat: null, lng: null }), null);
  assert.equal(positionOf({ lat: 6.9, lng: null }), null);
  assert.equal(positionOf(undefined), null);
  assert.deepEqual(positionOf({ lat: "6.9", lng: 122 }), { lat: 6.9, lng: 122 });
});

test("picker: online and unassigned first, nearest first, no position last", () => {
  const list = backupCandidates(call(), [
    rescuer(10, { latNum: null, lngNum: null }),                          // free, no position
    rescuer(11, { assignedTargetType: "alert", assignedAlert: "s1", assignedTargetName: "Maria" }), // nearest, assigned
    rescuer(12, { latNum: 6.94 }),                                         // free, far
    rescuer(13, { latNum: 6.925 }),                                        // free, near
    rescuer(14, { online: false, latNum: 6.93 }),                          // offline
  ]);
  assert.deepEqual(list.map((c) => c.rescuer.dbId), [13, 12, 11, 14, 10]);
  assert.equal(list[0].distanceLabel, "556 m away");
  assert.equal(list[1].distanceLabel, "2.2 km away");
  assert.equal(list[2].task, "Assigned to Maria");
  assert.equal(list[0].task, null);
  assert.equal(list[4].distanceLabel, "position unknown");
});

test("picker leaves out the caller, who is on the call already, and the not approved", () => {
  const list = backupCandidates(call({ responders: [responder(2), responder("3", { state: "arrived" })] }), [
    rescuer(1), rescuer(2), rescuer(3), rescuer(4, { isVerified: false }), rescuer(5), rescuer(null),
  ]);
  assert.deepEqual(list.map((c) => c.rescuer.dbId), [5]);
});

test("picker without a caller position gives no distance", () => {
  const [only] = backupCandidates(call({ caller: { rescuerId: 1, lat: null, lng: null } }), [rescuer(5)]);
  assert.equal(only.distanceM, null);
  assert.equal(only.distanceLabel, "distance unknown");
});

test("picker leaves out a rescuer with an open call of their own", () => {
  const here = call();
  const theirs = call({ id: "call-0002", caller: { rescuerId: "6", name: "Carla Lim" } });
  const list = backupCandidates(here, [rescuer(5), rescuer(6)], [here, theirs]);
  assert.deepEqual(list.map((c) => c.rescuer.dbId), [5]);
});

test("a rescuer on another open call: shown with it, after the free ones, and asked about", () => {
  const here = call({ responders: [responder(9)] });
  const other = call({
    id: "call-0002",
    caller: { rescuerId: 8, name: "Carla Lim" },
    responders: [responder("5"), responder(6, { state: "arrived" })],
  });
  const calls = [here, other];
  const list = backupCandidates(here, [rescuer(5), rescuer(6), rescuer(7, { latNum: 6.99 })], calls);
  assert.deepEqual(list.map((c) => [c.rescuer.dbId, c.task]), [
    [7, null],
    [5, "Going to back up Carla Lim"],
    [6, "Backing up Carla Lim"],
  ]);
  assert.equal(
    sendConfirmText(rescuer(5), here, calls),
    "Rescuer 5 is going to back up Carla Lim. Sending them here takes them off that call.",
  );
  assert.equal(
    sendConfirmText(rescuer(6), here, calls),
    "Rescuer 6 is backing up Carla Lim. Sending them here takes them off that call.",
  );
  assert.equal(sendConfirmText(rescuer(7), here, calls), null);
  assert.equal(sendConfirmText(rescuer(9), here, calls), null); // on this call, not another
});

test("an assignment wins over another call", () => {
  const here = call();
  const other = call({ id: "call-0002", caller: { rescuerId: 8, name: "Carla Lim" }, responders: [responder(5)] });
  const both = rescuer(5, { assignedTargetType: "alert", assignedAlert: "s1", assignedTargetName: "Maria" });
  assert.equal(backupCandidates(here, [both], [here, other])[0].task, "Assigned to Maria");
  assert.match(sendConfirmText(both, here, [here, other]), /^Rescuer 5 is assigned to Maria\. /);
});

test("a free rescuer needs no confirming, an assigned one does", () => {
  assert.equal(sendConfirmText(rescuer(5), call(), [call()]), null);
  assert.equal(
    sendConfirmText(rescuer(5, { name: "Ana", assignedTargetType: "alert", assignedAlert: "s1", assignedTargetName: "Maria" }), call(), []),
    "Ana is assigned to Maria. Sending them as backup puts that SOS back in the queue.",
  );
  assert.equal(
    sendConfirmText(rescuer(5, { name: "Ana", assignedTargetType: "victim", assignedTargetId: "12" }), call(), []),
    "Ana is assigned to 12. Sending them as backup releases them from that victim.",
  );
});

test("route targets: online and coming only; a dispatch wins", () => {
  const calls = [
    call({
      responders: [
        responder(2),
        responder(3, { state: "arrived" }),
        responder(4, { online: false }),
        responder(5),
      ],
    }),
    call({ id: "nofix", caller: { rescuerId: 8, lat: null, lng: null }, responders: [responder(6), responder(2)] }),
  ];
  const targets = backupTargets(calls, [rescuer(2), rescuer(5, { assignedTargetType: "victim" })]);
  assert.deepEqual([...targets.keys()], ["2", "6"]);
  assert.deepEqual(targets.get("2"), { callId: "call-0001", lat: 6.92, lng: 122.08 });
  assert.equal(targets.get("6").lat, null);
  assert.equal(backupTargets(undefined, undefined).size, 0);
});

test("going to a backup call wins over the SOS picked on the phone", () => {
  const picked = new Map([["2", { id: "s1" }], ["7", { id: "s2" }]]);
  const targets = new Map([["2", { callId: "c", lat: null, lng: null }]]);
  assert.deepEqual([...picksWithoutBackup(picked, targets).keys()], ["7"]);
  assert.equal(picksWithoutBackup(picked, new Map()), picked);
});

test("the caller's own marker counts as the same spot only when it is there", () => {
  const at = { key: "1", lat: 6.9201, lng: 122.08 };
  assert.equal(callerUnitAtSpot(call(), [{ key: "2", lat: 6.92, lng: 122.08 }, at]), at);
  assert.equal(callerUnitAtSpot(call(), [{ ...at, lat: 6.93 }]), null);
  assert.equal(callerUnitAtSpot(call(), []), null);
  assert.equal(callerUnitAtSpot(call({ caller: { rescuerId: 1, lat: null, lng: null } }), [at]), null);
});
