# Offline walking routes (rescuer app)

The rescuer app can draw a walking route along real streets with no internet.
A street graph of the saved map region is bundled in the app
(`zamboalert-app/assets/walk-graph.bin`) and searched on the phone.

## Pieces

| File | What it does |
| --- | --- |
| `zamboalert-app/src/rescuer/services/walkGraph.ts` | Runtime engine: `decodeWalkGraph(bytes)` gives a `WalkGraph`; `graph.route(from, to)` returns `{ coords, distanceM, durationS, cost }` (same shape as `ParsedRoute` in `navigation.ts`) or `null`. Pure TypeScript, no React Native imports. Also `encodeWalkGraph(input)` and `walkableRoadClass(tags)`. |
| `zamboalert-app/scripts/build-walk-graph.mjs` | Downloads OpenStreetMap streets and writes `assets/walk-graph.bin`. |
| `zamboalert-app/scripts/walk-graph-osm.mjs` | OSM ways to graph (junction split, chain joining, simplification, small-piece removal); tested by `test/walkGraphBuild.test.mjs`. |
| `zamboalert-app/scripts/check-walk-graph.mjs` | Routes sample pairs in central Zamboanga City and compares with the public OSRM foot router. |
| `zamboalert-app/test/walkGraph.test.mjs` | Engine tests (A* against a plain Dijkstra, snapping, penalties, corrupt files, timing). |

## How routing works

- **Snapping**: each end goes to the nearest point on the nearest street
  segment (a uniform grid index over segments, built when the file is
  decoded). The route starts and ends at those snapped points; the caller
  draws the short link from the real position. Farther than 200 m from any
  street = no route.
- **Search**: A* over undirected edges (walking ignores one-way). Cost is
  length x class multiplier: steps x2.0, track x1.3, primary/secondary/trunk
  x1.2, everything else x1.0. `distanceM` is the real length; `durationS` =
  `distanceM / 1.4`.
- **Left out of the graph**: motorway, motorway_link, construction, proposed,
  raceway and any other highway value not in the list below; ways with
  `foot=no|private`; ways with `access=no|private` unless
  `foot=yes|designated|permissive`.
- **Kept**: footway, path, pedestrian, steps, living_street, residential,
  service, unclassified, tertiary, secondary, primary, trunk (and their
  `_link` roads), track, cycleway, road.
- Points on two unconnected pieces of the network (for example an island and
  the mainland) get `null` at once (components are labelled at decode time).
  Before giving up, the target (then the start) is snapped again to the other
  point's piece if one of its streets is within 200 m, so an unconnected OSM
  path next to a road does not block the route.

## The bundled graph

Built 2026-12-16 from OpenStreetMap data of 2026-12-15 for the whole saved
region: 19,429 nodes, 22,822 edges, 44,865 shape points, 0.86 MB (2
components: the mainland network and one island network). 36 unconnected
pieces under 30 nodes (146 nodes, 32 km, mostly isolated paths and
footways) were dropped. Routes in central Zamboanga City matched the public
OSRM foot router within 4.3% except one pair (-13%), where both routers have
both paths and OSRM's time model chose a longer one. A route takes a few
milliseconds in Node (76 km across the city: under 30 ms).

## File format (v1)

Little-endian. A 48-byte header (magic `ZAWG`, version, node / edge /
geometry-point counts, bounding box, FNV-1a checksum of the payload, flags,
total size), then typed-array sections: node lat/lng (int32, degrees x 1e6),
edge from/to (uint32), edge length (float32 metres), geometry index
(uint32, E+1 entries), geometry lat/lng pool (int32 x 1e6), edge road class
(uint8). Nodes are only junctions and street ends; a street's shape between
them is kept in the geometry pool. The exact layout is documented at the top
of `walkGraph.ts`. The decoder checks magic, version, sizes, checksum, every
index and every coordinate, and throws `WalkGraphError` on a bad file.

## Rebuilding the graph

Needs Node 22.18+ (runs the `.ts` engine directly) and internet:

```sh
cd zamboalert-app
node scripts/build-walk-graph.mjs --cache <a folder outside the repo>
node scripts/check-walk-graph.mjs     # compare with the OSRM foot router
npm test
```

- The area is `OFFLINE_REGION.bounds` in
  `src/rescuer/services/offlineMapRegion.ts` (all of Zamboanga City), or
  `--bbox south,west,north,east`.
- Overpass is queried in 0.1 degree tiles, one at a time, with a pause and
  backoff when a server is busy; it switches between public instances.
  Raw tiles are cached in `--cache` (default `<os temp>/zamboalert-walk-graph-cache`;
  a folder inside the repo is refused), so re-runs only fetch missing tiles.
  `--offline` builds from the cache only.
- Options: `--simplify M` (Douglas-Peucker tolerance, default 2 m),
  `--min-component N` (drop unconnected pieces under N nodes, default 30),
  `--min-component-m M` (but keep a piece at least M metres long),
  `--drop-remote-tracks M` (drop track/path more than M m from built-up streets).
- The size budget is 20 MB; the script stops without writing if the graph is larger.

## Data licence and attribution

The street data is from OpenStreetMap, (c) OpenStreetMap contributors,
licensed under the Open Database License (ODbL 1.0,
https://www.openstreetmap.org/copyright). The bundled `walk-graph.bin` is a
derived database, so it stays under ODbL, and the app must credit
"© OpenStreetMap contributors" where routes are shown.

Where the app credits OpenStreetMap today:
- Rescuer GPS map (`GpsMap.tsx`, MapLibre `attribution` control, bottom right):
  shows the style's credit "OpenFreeMap © OpenMapTiles Data from OpenStreetMap"
  when the street style is loaded (online or from the saved pack). With the
  blank fallback style (no internet and no saved pack) there is no credit.
- Citizen "help on the way" card (`HelpOnTheWayCard.tsx`, Leaflet): "© OpenStreetMap".

Neither says "© OpenStreetMap contributors" in those words, and nothing is
shown on the fallback style; the screen that draws offline routes should add it.

## Limits

- No live data: floods, landslides, closed roads, debris and checkpoints are
  not known. The route is the shortest walk on the map as it was when the
  graph was built (see "The bundled graph" above); rebuild to pick up new
  OSM edits.
- Coverage is the saved region only (Zamboanga City bounding box). Outside it,
  or more than 200 m from a mapped street, there is no route.
- Only what is mapped in OpenStreetMap: missing alleys and footpaths are not
  known; private (`access=private`) roads are avoided even in an emergency.
- Tiny unconnected street pieces (under 30 nodes) are dropped at build time.
- Walking only: one-way rules are ignored; no driving or boat routes.
