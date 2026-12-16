// Run with `npm test` (node --test); no browser needed.
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  parseRouteResponse,
  fetchRoute,
  projectOntoPolyline,
  distanceToPolylineM,
  liveRouteLine,
  nextRouteMode,
  routeIsStale,
  RouteCache,
  ROUTE_MAX_AGE_MS,
  ROUTE_MIN_GAP_MS,
  ROUTE_FAIL_GAP_MS,
  ROUTES_PER_CYCLE,
} from "./routeService.js";
import { distanceM } from "./loraRange.js";

const LAT = 6.92;
const LNG = 122.08;
const DEG_PER_M = 1 / 111195; // latitude degrees per meter, near enough

const okJson = (coords, extra = {}) => ({
  code: "Ok",
  routes: [{ geometry: { coordinates: coords }, distance: 123, duration: 45, ...extra }],
});
const response = (status, body) => ({ ok: status >= 200 && status < 300, status, json: async () => body });

test("parseRouteResponse reads the first route and rejects bad answers", () => {
  const r = parseRouteResponse(okJson([[LNG, LAT], [LNG + 0.001, LAT]]));
  assert.deepEqual(r.coords, [[LNG, LAT], [LNG + 0.001, LAT]]);
  assert.equal(r.distanceM, 123);
  assert.equal(r.durationS, 45);
  assert.equal(parseRouteResponse({ code: "NoRoute", routes: [] }), null);
  assert.equal(parseRouteResponse(okJson([[LNG, LAT]])), null);
  assert.equal(parseRouteResponse(null), null);
  assert.equal(parseRouteResponse(okJson([[LNG, LAT], ["x", 1]])), null);
});

test("fetchRoute asks the foot server first with lng,lat order", async () => {
  const urls = [];
  const fetchImpl = async (url) => {
    urls.push(url);
    return response(200, okJson([[LNG, LAT], [LNG + 0.001, LAT]]));
  };
  const r = await fetchRoute({ lat: LAT, lng: LNG }, { lat: LAT + 0.001, lng: LNG + 0.002 }, { fetchImpl });
  assert.equal(r.profile, "foot");
  assert.equal(r.durationS, 45);
  assert.equal(urls.length, 1);
  assert.match(urls[0], /^https:\/\/routing\.openstreetmap\.de\/routed-foot\/route\/v1\/foot\/122\.080000,6\.920000;122\.082000,6\.921000\?overview=full&geometries=geojson$/);
});

test("fetchRoute falls back to the car router, with no ETA", async () => {
  const urls = [];
  const fetchImpl = async (url) => {
    urls.push(url);
    if (url.includes("routed-foot")) return response(502, {});
    return response(200, okJson([[LNG, LAT], [LNG + 0.001, LAT]]));
  };
  const r = await fetchRoute({ lat: LAT, lng: LNG }, { lat: LAT, lng: LNG + 0.001 }, { fetchImpl });
  assert.equal(r.profile, "driving");
  assert.equal(r.durationS, null);
  assert.equal(urls.length, 2);
  assert.match(urls[1], /^https:\/\/router\.project-osrm\.org\/route\/v1\/driving\//);
});

test("fetchRoute gives null when both fail or throw", async () => {
  const r1 = await fetchRoute({ lat: LAT, lng: LNG }, { lat: LAT, lng: LNG + 0.001 }, {
    fetchImpl: async () => {
      throw new Error("network");
    },
  });
  assert.equal(r1, null);
  const r2 = await fetchRoute({ lat: LAT, lng: LNG }, { lat: LAT, lng: LNG + 0.001 }, {
    fetchImpl: async () => response(200, { code: "NoRoute" }),
  });
  assert.equal(r2, null);
  assert.equal(await fetchRoute({ lat: NaN, lng: LNG }, { lat: LAT, lng: LNG }, { fetchImpl: async () => response(200, {}) }), null);
});

test("fetchRoute aborts a request that takes too long", async () => {
  let calls = 0;
  const fetchImpl = (url, { signal }) =>
    new Promise((resolve, reject) => {
      calls += 1;
      signal.addEventListener("abort", () => reject(new Error("aborted")));
    });
  const started = Date.now();
  const r = await fetchRoute({ lat: LAT, lng: LNG }, { lat: LAT, lng: LNG + 0.001 }, { fetchImpl, timeoutMs: 30 });
  assert.equal(r, null);
  assert.equal(calls, 2);
  assert.ok(Date.now() - started < 2000);
});

test("projectOntoPolyline finds the nearest segment and the distance to it", () => {
  const line = [[LNG, LAT], [LNG + 0.002, LAT], [LNG + 0.002, LAT + 0.002]];
  const p = projectOntoPolyline({ lat: LAT + 10 * DEG_PER_M, lng: LNG + 0.001 }, line);
  assert.equal(p.index, 0);
  assert.ok(Math.abs(p.distanceM - 10) < 0.2, `distance ${p.distanceM}`);
  assert.ok(Math.abs(p.lat - LAT) < 1e-7);
  assert.ok(Math.abs(p.lng - (LNG + 0.001)) < 1e-7);
  const q = projectOntoPolyline({ lat: LAT + 0.001, lng: LNG + 0.0021 }, line);
  assert.equal(q.index, 1);
  assert.equal(distanceToPolylineM({ lat: LAT, lng: LNG }, []), Infinity);
});

test("projectOntoPolyline keeps the earliest pass of an out-and-back street", () => {
  // East 200 m, then back west along the same street, then north.
  const line = [[LNG, LAT], [LNG + 0.002, LAT], [LNG + 0.0005, LAT + 0.000001], [LNG + 0.0005, LAT + 0.002]];
  const p = projectOntoPolyline({ lat: LAT, lng: LNG + 0.001 }, line);
  assert.equal(p.index, 0);
});

test("liveRouteLine starts at the marker and drops the part already passed", () => {
  const route = [[LNG, LAT], [LNG + 0.002, LAT], [LNG + 0.002, LAT + 0.002]];
  const pos = { lat: LAT + 3 * DEG_PER_M, lng: LNG + 0.0015 }; // 3 m off the first leg
  const target = { lat: LAT + 0.002, lng: LNG + 0.002 };
  const line = liveRouteLine(pos, route, target);
  assert.deepEqual(line[0], [pos.lng, pos.lat]);
  // Projected point on the first leg, then the corner and the end; the start vertex is gone.
  assert.equal(line.length, 4);
  assert.ok(Math.abs(line[1][1] - LAT) < 1e-7);
  assert.ok(Math.abs(line[1][0] - (LNG + 0.0015)) < 1e-7);
  assert.deepEqual(line[2], [LNG + 0.002, LAT]);
  assert.deepEqual(line[3], [LNG + 0.002, LAT + 0.002]);
});

test("liveRouteLine adds the target only when the route ends short of it", () => {
  const route = [[LNG, LAT], [LNG + 0.002, LAT]];
  const pos = { lat: LAT, lng: LNG };
  const near = { lat: LAT + 1 * DEG_PER_M, lng: LNG + 0.002 };
  const far = { lat: LAT + 20 * DEG_PER_M, lng: LNG + 0.002 };
  const a = liveRouteLine(pos, route, near);
  assert.deepEqual(a[a.length - 1], [LNG + 0.002, LAT]);
  const b = liveRouteLine(pos, route, far);
  assert.deepEqual(b[b.length - 1], [far.lng, far.lat]);
  assert.equal(b.length, 3);
});

test("liveRouteLine always gives at least two points", () => {
  const route = [[LNG, LAT], [LNG + 0.002, LAT]];
  const end = { lat: LAT, lng: LNG + 0.002 };
  const line = liveRouteLine(end, route, end);
  assert.ok(line.length >= 2);
});

test("nextRouteMode switches to direct within 60 m and back to road only above 90 m", () => {
  assert.equal(nextRouteMode(undefined, 500), "road");
  assert.equal(nextRouteMode("road", 75), "road");
  assert.equal(nextRouteMode("road", 60), "direct");
  assert.equal(nextRouteMode("direct", 75), "direct");
  assert.equal(nextRouteMode("direct", 90), "direct");
  assert.equal(nextRouteMode("direct", 91), "road");
  assert.equal(nextRouteMode(undefined, 75), "direct");
});

test("routeIsStale: age, target move and rescuer off the line", () => {
  const coords = [[LNG, LAT], [LNG + 0.005, LAT]];
  const to = { lat: LAT, lng: LNG + 0.005 };
  const cached = { coords, to, fetchedAt: 1000 };
  const onLine = { from: { lat: LAT, lng: LNG + 0.001 }, to };
  assert.equal(routeIsStale(null, onLine, 1000), true);
  assert.equal(routeIsStale(cached, onLine, 1000 + ROUTE_MAX_AGE_MS), false);
  assert.equal(routeIsStale(cached, onLine, 1001 + ROUTE_MAX_AGE_MS), true);
  assert.equal(routeIsStale(cached, { from: { lat: LAT + 25 * DEG_PER_M, lng: LNG + 0.001 }, to }, 2000), false);
  assert.equal(routeIsStale(cached, { from: { lat: LAT + 35 * DEG_PER_M, lng: LNG + 0.001 }, to }, 2000), true);
  assert.equal(routeIsStale(cached, { from: onLine.from, to: { lat: LAT + 35 * DEG_PER_M, lng: to.lng } }, 2000), false);
  assert.equal(routeIsStale(cached, { from: onLine.from, to: { lat: LAT + 45 * DEG_PER_M, lng: to.lng } }, 2000), true);
});

// ---- RouteCache ------------------------------------------------------------

function fakeRouter() {
  const calls = [];
  let active = 0;
  let maxActive = 0;
  const fetchFn = (from, to) => {
    active += 1;
    maxActive = Math.max(maxActive, active);
    return new Promise((resolve) => {
      calls.push({ from, to, resolve: (v) => { active -= 1; resolve(v); } });
    });
  };
  return { calls, fetchFn, maxActive: () => maxActive };
}
const routeOf = (from, to) => ({ coords: [[from.lng, from.lat], [to.lng, to.lat]], profile: "foot", distanceM: 1, durationS: 1 });
const req = (key, i, extra = {}) => ({
  key,
  from: { lat: LAT, lng: LNG + i * 0.01 },
  to: { lat: LAT + 0.005, lng: LNG + i * 0.01 },
  fetch: true,
  ...extra,
});
const flush = () => new Promise((r) => setTimeout(r, 0));

test("RouteCache fetches one route at a time and caches it", async () => {
  let now = 0;
  const changed = [];
  const router = fakeRouter();
  const cache = new RouteCache({ fetchRoute: router.fetchFn, now: () => now, onChange: (k) => changed.push(k) });
  cache.update([req("a", 0), req("b", 1)]);
  await flush();
  assert.equal(router.calls.length, 1);
  router.calls[0].resolve(routeOf(router.calls[0].from, router.calls[0].to));
  await flush();
  assert.equal(router.calls.length, 2);
  assert.ok(cache.get("a"));
  router.calls[1].resolve(routeOf(router.calls[1].from, router.calls[1].to));
  await cache.settled();
  assert.ok(cache.get("b"));
  assert.deepEqual(changed, ["a", "b"]);
  assert.equal(router.maxActive(), 1);

  // Fresh routes are not asked again.
  now = 5000;
  cache.update([req("a", 0), req("b", 1)]);
  await flush();
  assert.equal(router.calls.length, 2);

  // Older than 30 s: asked again.
  now = ROUTE_MAX_AGE_MS + 1;
  cache.update([req("a", 0), req("b", 1)]);
  await flush();
  assert.equal(router.calls.length, 3);
  cache.destroy();
});

test("RouteCache never asks for an offline or close-range rescuer, but keeps its route", async () => {
  const router = fakeRouter();
  const cache = new RouteCache({ fetchRoute: router.fetchFn, now: () => 0 });
  cache.update([req("a", 0, { fetch: false })]);
  await flush();
  assert.equal(router.calls.length, 0);

  cache.update([req("a", 0)]);
  await flush();
  router.calls[0].resolve(routeOf(router.calls[0].from, router.calls[0].to));
  await cache.settled();
  cache.update([req("a", 0, { fetch: false })]);
  assert.ok(cache.get("a"));
  // Dropped from the dispatch list: forgotten.
  cache.update([]);
  assert.equal(cache.get("a"), null);
  cache.destroy();
});

test("RouteCache queues at most ROUTES_PER_CYCLE rescuers per update", async () => {
  const router = fakeRouter();
  const cache = new RouteCache({ fetchRoute: router.fetchFn, now: () => 0 });
  const many = Array.from({ length: ROUTES_PER_CYCLE + 5 }, (_, i) => req(`r${i}`, i));
  cache.update(many);
  // One in flight plus the rest of this cycle's batch waiting.
  assert.equal(cache.pending.size + (cache.inFlight ? 1 : 0), ROUTES_PER_CYCLE);
  cache.update(many);
  assert.equal(cache.pending.size + (cache.inFlight ? 1 : 0), ROUTES_PER_CYCLE + 5);
  cache.destroy();
});

test("RouteCache waits between requests for one rescuer, longer after a failure", async () => {
  let now = 0;
  const router = fakeRouter();
  const cache = new RouteCache({ fetchRoute: router.fetchFn, now: () => now });
  cache.update([req("a", 0)]);
  await flush();
  router.calls[0].resolve(null); // failed
  await cache.settled();
  assert.equal(cache.get("a"), null);

  now = ROUTE_FAIL_GAP_MS - 1;
  cache.update([req("a", 0)]);
  await flush();
  assert.equal(router.calls.length, 1);

  now = ROUTE_FAIL_GAP_MS;
  cache.update([req("a", 0)]);
  await flush();
  assert.equal(router.calls.length, 2);
  router.calls[1].resolve(routeOf(router.calls[1].from, router.calls[1].to));
  await cache.settled();

  // Rescuer walked 100 m off the line right away: still waits the minimum gap.
  const off = req("a", 0, { from: { lat: LAT - 100 * DEG_PER_M, lng: LNG } });
  now = ROUTE_FAIL_GAP_MS + ROUTE_MIN_GAP_MS - 1;
  cache.update([off]);
  await flush();
  assert.equal(router.calls.length, 2);
  now = ROUTE_FAIL_GAP_MS + ROUTE_MIN_GAP_MS;
  cache.update([off]);
  await flush();
  assert.equal(router.calls.length, 3);
  cache.destroy();
});

test("RouteCache drops an old route when a failed refresh was for a moved target", async () => {
  let now = 0;
  const router = fakeRouter();
  const changed = [];
  const cache = new RouteCache({ fetchRoute: router.fetchFn, now: () => now, onChange: (k) => changed.push(k) });
  cache.update([req("a", 0)]);
  await flush();
  router.calls[0].resolve(routeOf(router.calls[0].from, router.calls[0].to));
  await cache.settled();

  now = ROUTE_MIN_GAP_MS;
  const moved = req("a", 0, { to: { lat: LAT + 0.005 + 100 * DEG_PER_M, lng: LNG } });
  assert.ok(distanceM(LAT + 0.005, LNG, moved.to.lat, moved.to.lng) > 40);
  cache.update([moved]);
  await flush();
  router.calls[1].resolve(null);
  await cache.settled();
  assert.equal(cache.get("a"), null);
  assert.deepEqual(changed, ["a", "a"]);
  cache.destroy();
});

test("RouteCache ignores an answer for a rescuer no longer dispatched", async () => {
  const router = fakeRouter();
  const cache = new RouteCache({ fetchRoute: router.fetchFn, now: () => 0 });
  cache.update([req("a", 0)]);
  await flush();
  cache.update([]);
  router.calls[0].resolve(routeOf(router.calls[0].from, router.calls[0].to));
  await cache.settled();
  assert.equal(cache.get("a"), null);
  cache.destroy();
});
