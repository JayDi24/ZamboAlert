// Offline walking router for the rescuer app. A compact street graph of the
// saved region (built by scripts/build-walk-graph.mjs from OpenStreetMap and
// bundled as assets/walk-graph.bin) plus an A* search that draws a route along
// real streets on the phone with no internet.
//
// Pure TypeScript: no React Native / Expo imports, so `node --test` and the
// build script load it directly. Only erasable TypeScript syntax (no enums,
// namespaces or parameter properties), so plain Node can run it too.
// Hot loops use typed arrays, a binary heap and no per-node objects (Hermes
// has no JIT).
//
// ---------------------------------------------------------------------------
// BINARY FORMAT v1 (all numbers little-endian)
//
// Header, 48 bytes:
//   off size  field
//     0    4  magic "ZAWG" (bytes 5A 41 57 47)
//     4    2  uint16 version = 1
//     6    2  uint16 header size in bytes = 48
//     8    4  uint32 N  node count (junctions and street ends)
//    12    4  uint32 E  edge count (undirected street pieces between nodes)
//    16    4  uint32 G  geometry point count (all edges' inner points)
//    20   16  int32 x4  bbox minLat, minLng, maxLat, maxLng (degrees x 1e6);
//                       every node and geometry point lies inside it
//    36    4  uint32 checksum: 32-bit FNV-1a over the payload read as uint32
//                       words (h ^= word; h = h * 16777619), seed 0x811C9DC5
//    40    4  uint32 flags, 0 in v1 (any other value is refused)
//    44    4  uint32 total file size in bytes
//
// Payload, sections in this order, each starting on a 4-byte boundary:
//   nodeLat    int32[N]    degrees x 1e6
//   nodeLng    int32[N]    degrees x 1e6
//   edgeFrom   uint32[E]   node index
//   edgeTo     uint32[E]   node index
//   edgeLen    float32[E]  real length in metres (from the unsimplified street)
//   geomStart  uint32[E+1] edge e's inner points are pool[geomStart[e] ..
//                          geomStart[e+1]); geomStart[0] = 0, never decreasing,
//                          geomStart[E] = G
//   geomLat    int32[G]    pool of inner points, degrees x 1e6, ordered from
//   geomLng    int32[G]    edgeFrom towards edgeTo
//   edgeClass  uint8[E]    road class code (ROAD_CLASS), then zero bytes up to
//                          a multiple of 4
//
// Edges are undirected (walking ignores one-way). Nodes sit only at junctions
// and street ends; a street's shape between them lives in the geometry pool,
// so edge e is the polyline node[from], pool..., node[to].
// ---------------------------------------------------------------------------

/** A position in degrees. */
export type LatLng = { lat: number; lng: number };

/** [lat, lng] in degrees: the shape `ParsedRoute.coords` uses in navigation.ts. */
export type WalkRoutePoint = [number, number];

/** A walking route, shaped like `ParsedRoute` (plus the weighted cost). */
export interface WalkRoute {
  /** From the start's snapped point on the street to the target's snapped point. */
  coords: WalkRoutePoint[];
  /** Real length along the streets, metres. */
  distanceM: number;
  /** distanceM / WALK_SPEED_MPS. */
  durationS: number;
  /** What the search minimised: metres x road class multiplier. */
  cost: number;
}

/** Nearest point on a street. */
export interface WalkSnap {
  lat: number;
  lng: number;
  /** Straight distance from the asked point to the street, metres. */
  distanceM: number;
}

export interface WalkGraphEdgeInput {
  from: number;
  to: number;
  /** Real length in metres; omitted = measured along from, points, to. */
  lengthM?: number;
  /** ROAD_CLASS code; omitted = 0 (other). */
  roadClass?: number;
  /** Inner points [lat, lng] in degrees, ordered from `from` to `to`. */
  points?: ReadonlyArray<readonly [number, number]>;
}

export interface WalkGraphInput {
  /** [lat, lng] in degrees. */
  nodes: ReadonlyArray<readonly [number, number]>;
  edges: ReadonlyArray<WalkGraphEdgeInput>;
}

export const WALK_GRAPH_VERSION = 1;
export const WALK_GRAPH_HEADER_BYTES = 48;
const MAGIC = [0x5a, 0x41, 0x57, 0x47]; // "ZAWG"
const FNV_SEED = 0x811c9dc5;
const FNV_PRIME = 0x01000193;

/** Walking speed for durationS (m/s). */
export const WALK_SPEED_MPS = 1.4;
/** A point farther than this from every street gets no route. */
export const SNAP_MAX_M = 200;

const EARTH_RADIUS_M = 6_371_008.8;
/** Metres per 1e-6 degree of latitude. */
const M_PER_E6 = (Math.PI * EARTH_RADIUS_M) / 180 / 1e6;
/** Spatial index cell, degrees x 1e6 (about 220 m). */
const GRID_CELL_E6 = 2000;
const MAX_GRID_CELLS = 1 << 22;
/** Keeps the A* heuristic below the true cost despite projection rounding. */
const HEURISTIC_SAFETY = 0.995;

/** Road class codes stored per edge. */
export const ROAD_CLASS = {
  other: 0,
  footway: 1,
  path: 2,
  pedestrian: 3,
  steps: 4,
  living_street: 5,
  residential: 6,
  service: 7,
  unclassified: 8,
  tertiary: 9,
  secondary: 10,
  primary: 11,
  trunk: 12,
  track: 13,
  cycleway: 14,
  road: 15,
} as const;
export const ROAD_CLASS_COUNT = 16;

/** Name per class code (index = code). */
export const ROAD_CLASS_NAMES: readonly string[] = [
  'other',
  'footway',
  'path',
  'pedestrian',
  'steps',
  'living_street',
  'residential',
  'service',
  'unclassified',
  'tertiary',
  'secondary',
  'primary',
  'trunk',
  'track',
  'cycleway',
  'road',
];

/**
 * Cost multiplier per class code (index = code): steps x2.0, track x1.3,
 * primary/secondary/trunk x1.2 (traffic), everything else x1.0. No value is
 * below 1, so straight-line distance stays an admissible A* heuristic.
 */
export const ROAD_CLASS_COST: readonly number[] = [
  1.0, // other
  1.0, // footway
  1.0, // path
  1.0, // pedestrian
  2.0, // steps
  1.0, // living_street
  1.0, // residential
  1.0, // service
  1.0, // unclassified
  1.0, // tertiary
  1.2, // secondary
  1.2, // primary
  1.2, // trunk
  1.3, // track
  1.0, // cycleway
  1.0, // road
];

// OSM highway value -> class code. Anything not listed (motorway,
// motorway_link, construction, proposed, raceway, bus_guideway, ...) is not walkable.
const HIGHWAY_CLASS: Readonly<Record<string, number>> = {
  footway: ROAD_CLASS.footway,
  path: ROAD_CLASS.path,
  pedestrian: ROAD_CLASS.pedestrian,
  steps: ROAD_CLASS.steps,
  living_street: ROAD_CLASS.living_street,
  residential: ROAD_CLASS.residential,
  service: ROAD_CLASS.service,
  unclassified: ROAD_CLASS.unclassified,
  tertiary: ROAD_CLASS.tertiary,
  tertiary_link: ROAD_CLASS.tertiary,
  secondary: ROAD_CLASS.secondary,
  secondary_link: ROAD_CLASS.secondary,
  primary: ROAD_CLASS.primary,
  primary_link: ROAD_CLASS.primary,
  trunk: ROAD_CLASS.trunk,
  trunk_link: ROAD_CLASS.trunk,
  track: ROAD_CLASS.track,
  cycleway: ROAD_CLASS.cycleway,
  road: ROAD_CLASS.road,
};

/**
 * Road class code for an OSM way's tags, or null when it is not walkable:
 * highway not in the list, foot=no|private, or access=no|private without
 * foot=yes|designated|permissive.
 */
export function walkableRoadClass(tags: Readonly<Record<string, string | undefined>> | null | undefined): number | null {
  if (!tags) return null;
  const highway = tags.highway;
  if (typeof highway !== 'string' || !Object.prototype.hasOwnProperty.call(HIGHWAY_CLASS, highway)) return null;
  const foot = tags.foot;
  if (foot === 'no' || foot === 'private') return null;
  const footAllowed = foot === 'yes' || foot === 'designated' || foot === 'permissive';
  const access = tags.access;
  if ((access === 'no' || access === 'private') && !footAllowed) return null;
  return HIGHWAY_CLASS[highway];
}

/** Great-circle distance in metres. */
export function haversineM(lat1: number, lng1: number, lat2: number, lng2: number): number {
  const toRad = Math.PI / 180;
  const dLat = (lat2 - lat1) * toRad;
  const dLng = (lng2 - lng1) * toRad;
  const s =
    Math.sin(dLat / 2) ** 2 + Math.cos(lat1 * toRad) * Math.cos(lat2 * toRad) * Math.sin(dLng / 2) ** 2;
  return 2 * EARTH_RADIUS_M * Math.asin(Math.min(1, Math.sqrt(s)));
}

/** Thrown for a file that is not a valid v1 walk graph. */
export class WalkGraphError extends Error {
  constructor(message: string) {
    super(`walk graph: ${message}`);
    this.name = 'WalkGraphError';
  }
}

interface Layout {
  nodeLat: number;
  nodeLng: number;
  edgeFrom: number;
  edgeTo: number;
  edgeLen: number;
  geomStart: number;
  geomLat: number;
  geomLng: number;
  edgeClass: number;
  total: number;
}

/** Byte offset of every section for these counts. */
function layoutFor(n: number, e: number, g: number): Layout {
  let off = WALK_GRAPH_HEADER_BYTES;
  const nodeLat = off;
  off += 4 * n;
  const nodeLng = off;
  off += 4 * n;
  const edgeFrom = off;
  off += 4 * e;
  const edgeTo = off;
  off += 4 * e;
  const edgeLen = off;
  off += 4 * e;
  const geomStart = off;
  off += 4 * (e + 1);
  const geomLat = off;
  off += 4 * g;
  const geomLng = off;
  off += 4 * g;
  const edgeClass = off;
  off += e;
  const total = Math.ceil(off / 4) * 4;
  return { nodeLat, nodeLng, edgeFrom, edgeTo, edgeLen, geomStart, geomLat, geomLng, edgeClass, total };
}

const LITTLE_ENDIAN = new Uint8Array(new Uint16Array([1]).buffer)[0] === 1;

/** FNV-1a over `byteLength` bytes (a multiple of 4) read as LE uint32 words. */
function checksumWords(buffer: ArrayBufferLike, byteOffset: number, byteLength: number): number {
  let h = FNV_SEED;
  const count = byteLength >>> 2;
  if (LITTLE_ENDIAN && byteOffset % 4 === 0) {
    const words = new Uint32Array(buffer, byteOffset, count);
    for (let i = 0; i < count; i++) h = Math.imul(h ^ words[i], FNV_PRIME);
  } else {
    const dv = new DataView(buffer, byteOffset, byteLength);
    for (let i = 0; i < count; i++) h = Math.imul(h ^ dv.getUint32(i * 4, true), FNV_PRIME);
  }
  return h >>> 0;
}

function quantize(value: number, limit: number, what: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || Math.abs(value) > limit) {
    throw new WalkGraphError(`bad ${what}: ${value}`);
  }
  return Math.round(value * 1e6);
}

/**
 * Packs a graph into the v1 binary format. Coordinates are rounded to 1e-6
 * degree, lengths to float32. The same input always gives the same bytes.
 */
export function encodeWalkGraph(input: WalkGraphInput): Uint8Array {
  const nodes = input.nodes;
  const edges = input.edges;
  const n = nodes.length;
  const e = edges.length;
  let g = 0;
  for (let i = 0; i < e; i++) g += edges[i].points ? edges[i].points!.length : 0;
  if (n > 0xffffffff || e >= 0xffffffff || g > 0xffffffff) throw new WalkGraphError('graph too large');

  const lay = layoutFor(n, e, g);
  const buffer = new ArrayBuffer(lay.total);
  const dv = new DataView(buffer);
  let minLat = Infinity;
  let minLng = Infinity;
  let maxLat = -Infinity;
  let maxLng = -Infinity;
  const grow = (lat: number, lng: number) => {
    if (lat < minLat) minLat = lat;
    if (lat > maxLat) maxLat = lat;
    if (lng < minLng) minLng = lng;
    if (lng > maxLng) maxLng = lng;
  };

  for (let i = 0; i < n; i++) {
    const lat = quantize(nodes[i][0], 90, `node ${i} latitude`);
    const lng = quantize(nodes[i][1], 180, `node ${i} longitude`);
    dv.setInt32(lay.nodeLat + 4 * i, lat, true);
    dv.setInt32(lay.nodeLng + 4 * i, lng, true);
    grow(lat, lng);
  }

  let p = 0;
  for (let i = 0; i < e; i++) {
    const edge = edges[i];
    const { from, to } = edge;
    if (!Number.isInteger(from) || from < 0 || from >= n || !Number.isInteger(to) || to < 0 || to >= n) {
      throw new WalkGraphError(`edge ${i} joins missing nodes ${from}-${to}`);
    }
    const roadClass = edge.roadClass ?? 0;
    if (!Number.isInteger(roadClass) || roadClass < 0 || roadClass >= ROAD_CLASS_COUNT) {
      throw new WalkGraphError(`edge ${i} has bad road class ${roadClass}`);
    }
    const pts = edge.points ?? [];
    let measured = 0;
    let prevLat = nodes[from][0];
    let prevLng = nodes[from][1];
    dv.setUint32(lay.geomStart + 4 * i, p, true);
    for (let k = 0; k < pts.length; k++) {
      const lat = quantize(pts[k][0], 90, `edge ${i} point ${k} latitude`);
      const lng = quantize(pts[k][1], 180, `edge ${i} point ${k} longitude`);
      dv.setInt32(lay.geomLat + 4 * p, lat, true);
      dv.setInt32(lay.geomLng + 4 * p, lng, true);
      grow(lat, lng);
      p++;
      measured += haversineM(prevLat, prevLng, pts[k][0], pts[k][1]);
      prevLat = pts[k][0];
      prevLng = pts[k][1];
    }
    measured += haversineM(prevLat, prevLng, nodes[to][0], nodes[to][1]);
    const length = edge.lengthM ?? measured;
    if (typeof length !== 'number' || !Number.isFinite(length) || length < 0 || length > 1e7) {
      throw new WalkGraphError(`edge ${i} has bad length ${length}`);
    }
    dv.setUint32(lay.edgeFrom + 4 * i, from, true);
    dv.setUint32(lay.edgeTo + 4 * i, to, true);
    dv.setFloat32(lay.edgeLen + 4 * i, length, true);
    dv.setUint8(lay.edgeClass + i, roadClass);
  }
  dv.setUint32(lay.geomStart + 4 * e, p, true);

  if (minLat === Infinity) minLat = minLng = maxLat = maxLng = 0;
  const bytes = new Uint8Array(buffer);
  for (let i = 0; i < 4; i++) bytes[i] = MAGIC[i];
  dv.setUint16(4, WALK_GRAPH_VERSION, true);
  dv.setUint16(6, WALK_GRAPH_HEADER_BYTES, true);
  dv.setUint32(8, n, true);
  dv.setUint32(12, e, true);
  dv.setUint32(16, g, true);
  dv.setInt32(20, minLat, true);
  dv.setInt32(24, minLng, true);
  dv.setInt32(28, maxLat, true);
  dv.setInt32(32, maxLng, true);
  dv.setUint32(40, 0, true);
  dv.setUint32(44, lay.total, true);
  dv.setUint32(36, checksumWords(buffer, WALK_GRAPH_HEADER_BYTES, lay.total - WALK_GRAPH_HEADER_BYTES), true);
  return bytes;
}

// Typed array over [off, off + count * size) of `buffer`: a view when the
// platform is little-endian (Android, iOS, x86), else a converted copy.
function i32(buffer: ArrayBufferLike, off: number, count: number): Int32Array {
  if (LITTLE_ENDIAN) return new Int32Array(buffer, off, count);
  const dv = new DataView(buffer);
  const out = new Int32Array(count);
  for (let i = 0; i < count; i++) out[i] = dv.getInt32(off + 4 * i, true);
  return out;
}
function u32(buffer: ArrayBufferLike, off: number, count: number): Uint32Array {
  if (LITTLE_ENDIAN) return new Uint32Array(buffer, off, count);
  const dv = new DataView(buffer);
  const out = new Uint32Array(count);
  for (let i = 0; i < count; i++) out[i] = dv.getUint32(off + 4 * i, true);
  return out;
}
function f32(buffer: ArrayBufferLike, off: number, count: number): Float32Array {
  if (LITTLE_ENDIAN) return new Float32Array(buffer, off, count);
  const dv = new DataView(buffer);
  const out = new Float32Array(count);
  for (let i = 0; i < count; i++) out[i] = dv.getFloat32(off + 4 * i, true);
  return out;
}

/**
 * Reads a v1 walk graph. Checks the magic, version, sizes, checksum and that
 * every index and coordinate is in range; throws WalkGraphError otherwise.
 * The graph keeps views into `data` (no copy when it is 4-byte aligned), so do
 * not change those bytes afterwards.
 */
export function decodeWalkGraph(data: Uint8Array | ArrayBuffer): WalkGraph {
  let bytes: Uint8Array;
  if (data instanceof ArrayBuffer) bytes = new Uint8Array(data);
  else if (data instanceof Uint8Array) bytes = data;
  else throw new WalkGraphError('expected a Uint8Array or ArrayBuffer');
  const size = bytes.byteLength;
  // Magic first, so any foreign file says so whatever its size.
  for (let i = 0; i < Math.min(4, size); i++) {
    if (bytes[i] !== MAGIC[i]) throw new WalkGraphError('not a walk graph file (bad magic)');
  }
  if (size < WALK_GRAPH_HEADER_BYTES) {
    throw new WalkGraphError(`file is ${size} bytes, shorter than the ${WALK_GRAPH_HEADER_BYTES}-byte header`);
  }
  if (bytes.byteOffset % 4 !== 0) {
    const copy = new Uint8Array(size);
    copy.set(bytes);
    bytes = copy;
  }
  const buffer = bytes.buffer;
  const base = bytes.byteOffset;
  const dv = new DataView(buffer, base, size);
  const version = dv.getUint16(4, true);
  if (version !== WALK_GRAPH_VERSION) throw new WalkGraphError(`unsupported version ${version} (expected ${WALK_GRAPH_VERSION})`);
  if (dv.getUint16(6, true) !== WALK_GRAPH_HEADER_BYTES) throw new WalkGraphError('bad header size');
  if (dv.getUint32(40, true) !== 0) throw new WalkGraphError('unknown flags');
  const n = dv.getUint32(8, true);
  const e = dv.getUint32(12, true);
  const g = dv.getUint32(16, true);
  const declared = dv.getUint32(44, true);
  if (declared !== size) {
    throw new WalkGraphError(`file is ${size} bytes but its header says ${declared} (truncated or padded)`);
  }
  const lay = layoutFor(n, e, g);
  if (lay.total !== size) throw new WalkGraphError(`counts (${n} nodes, ${e} edges, ${g} points) do not match the file size`);
  const stored = dv.getUint32(36, true);
  if (checksumWords(buffer, base + WALK_GRAPH_HEADER_BYTES, size - WALK_GRAPH_HEADER_BYTES) !== stored) {
    throw new WalkGraphError('checksum mismatch (corrupt file)');
  }

  const bbox = {
    minLatE6: dv.getInt32(20, true),
    minLngE6: dv.getInt32(24, true),
    maxLatE6: dv.getInt32(28, true),
    maxLngE6: dv.getInt32(32, true),
  };
  if (
    bbox.minLatE6 > bbox.maxLatE6 ||
    bbox.minLngE6 > bbox.maxLngE6 ||
    bbox.minLatE6 < -90e6 ||
    bbox.maxLatE6 > 90e6 ||
    bbox.minLngE6 < -180e6 ||
    bbox.maxLngE6 > 180e6
  ) {
    throw new WalkGraphError('bad bounding box');
  }

  const parts: WalkGraphParts = {
    bbox,
    nodeLatE6: i32(buffer, base + lay.nodeLat, n),
    nodeLngE6: i32(buffer, base + lay.nodeLng, n),
    edgeFrom: u32(buffer, base + lay.edgeFrom, e),
    edgeTo: u32(buffer, base + lay.edgeTo, e),
    edgeLengthM: f32(buffer, base + lay.edgeLen, e),
    geomStart: u32(buffer, base + lay.geomStart, e + 1),
    geomLatE6: i32(buffer, base + lay.geomLat, g),
    geomLngE6: i32(buffer, base + lay.geomLng, g),
    edgeClass: new Uint8Array(buffer, base + lay.edgeClass, e),
  };
  validateParts(parts);
  return new WalkGraph(parts);
}

interface WalkGraphParts {
  bbox: { minLatE6: number; minLngE6: number; maxLatE6: number; maxLngE6: number };
  nodeLatE6: Int32Array;
  nodeLngE6: Int32Array;
  edgeFrom: Uint32Array;
  edgeTo: Uint32Array;
  edgeLengthM: Float32Array;
  geomStart: Uint32Array;
  geomLatE6: Int32Array;
  geomLngE6: Int32Array;
  edgeClass: Uint8Array;
}

function validateParts(p: WalkGraphParts): void {
  const { minLatE6, minLngE6, maxLatE6, maxLngE6 } = p.bbox;
  const n = p.nodeLatE6.length;
  const e = p.edgeFrom.length;
  const g = p.geomLatE6.length;
  for (let i = 0; i < n; i++) {
    const lat = p.nodeLatE6[i];
    const lng = p.nodeLngE6[i];
    if (lat < minLatE6 || lat > maxLatE6 || lng < minLngE6 || lng > maxLngE6) {
      throw new WalkGraphError(`node ${i} lies outside the bounding box`);
    }
  }
  for (let i = 0; i < g; i++) {
    const lat = p.geomLatE6[i];
    const lng = p.geomLngE6[i];
    if (lat < minLatE6 || lat > maxLatE6 || lng < minLngE6 || lng > maxLngE6) {
      throw new WalkGraphError(`geometry point ${i} lies outside the bounding box`);
    }
  }
  if (p.geomStart[0] !== 0 || p.geomStart[e] !== g) throw new WalkGraphError('bad geometry index');
  for (let i = 0; i < e; i++) {
    if (p.edgeFrom[i] >= n || p.edgeTo[i] >= n) throw new WalkGraphError(`edge ${i} joins missing nodes`);
    const len = p.edgeLengthM[i];
    if (!(len >= 0 && len <= 1e7)) throw new WalkGraphError(`edge ${i} has bad length`);
    if (p.edgeClass[i] >= ROAD_CLASS_COUNT) throw new WalkGraphError(`edge ${i} has bad road class`);
    if (p.geomStart[i + 1] < p.geomStart[i]) throw new WalkGraphError('bad geometry index');
  }
}

/** Where a point lands on the street network (internal). */
interface Snap {
  edge: number;
  /** Segment j of the edge: between its points j and j + 1 (0 = from node). */
  seg: number;
  lat: number;
  lng: number;
  distanceM: number;
  /** Real metres from the edge's `from` node to the snapped point. */
  alongM: number;
}

/**
 * A decoded walk graph: snapping and A* routes. Build it with
 * decodeWalkGraph. The typed arrays below are the file's sections: read them,
 * never write them.
 */
export class WalkGraph {
  readonly nodeCount: number;
  readonly edgeCount: number;
  readonly geomCount: number;
  /** Connected pieces of the street network. */
  readonly componentCount: number;
  readonly bbox: { minLatE6: number; minLngE6: number; maxLatE6: number; maxLngE6: number };
  readonly nodeLatE6: Int32Array;
  readonly nodeLngE6: Int32Array;
  readonly edgeFrom: Uint32Array;
  readonly edgeTo: Uint32Array;
  readonly edgeLengthM: Float32Array;
  readonly geomStart: Uint32Array;
  readonly geomLatE6: Int32Array;
  readonly geomLngE6: Int32Array;
  readonly edgeClass: Uint8Array;

  // Adjacency (CSR): node u's edges are adjEdge[adjStart[u] .. adjStart[u+1]).
  // Loop edges (from = to) are left out: they never shorten a route.
  private adjStart: Uint32Array;
  private adjEdge: Uint32Array;
  private component: Int32Array;
  private classCost: Float64Array;
  // Heuristic: equirectangular metres (kx at the bbox's largest |lat|) x hScale.
  private hKx: number;
  private hKy: number;
  private hScale: number;
  // Uniform grid over edge segments. Segment ids are global: segment j of
  // edge e is geomStart[e] + e + j.
  private gridCell: number;
  private gridW: number;
  private gridH: number;
  private cellStart: Uint32Array;
  private cellSeg: Uint32Array;
  // A* scratch, allocated on the first route and reused (generation counters).
  private gScore: Float64Array | null = null;
  private parentNode: Int32Array | null = null;
  private parentEdge: Int32Array | null = null;
  private seenGen: Uint32Array | null = null;
  private closedGen: Uint32Array | null = null;
  private generation = 0;
  private heapNode: Int32Array = new Int32Array(1024);
  private heapKey: Float64Array = new Float64Array(1024);
  private heapSize = 0;

  constructor(parts: WalkGraphParts) {
    this.bbox = parts.bbox;
    this.nodeLatE6 = parts.nodeLatE6;
    this.nodeLngE6 = parts.nodeLngE6;
    this.edgeFrom = parts.edgeFrom;
    this.edgeTo = parts.edgeTo;
    this.edgeLengthM = parts.edgeLengthM;
    this.geomStart = parts.geomStart;
    this.geomLatE6 = parts.geomLatE6;
    this.geomLngE6 = parts.geomLngE6;
    this.edgeClass = parts.edgeClass;
    this.nodeCount = parts.nodeLatE6.length;
    this.edgeCount = parts.edgeFrom.length;
    this.geomCount = parts.geomLatE6.length;
    this.classCost = new Float64Array(ROAD_CLASS_COST);

    const n = this.nodeCount;
    const e = this.edgeCount;
    const from = this.edgeFrom;
    const to = this.edgeTo;

    // Adjacency.
    const adjStart = new Uint32Array(n + 1);
    for (let i = 0; i < e; i++) {
      if (from[i] === to[i]) continue;
      adjStart[from[i] + 1]++;
      adjStart[to[i] + 1]++;
    }
    for (let i = 0; i < n; i++) adjStart[i + 1] += adjStart[i];
    const adjEdge = new Uint32Array(adjStart[n]);
    const cursor = adjStart.slice(0, n);
    for (let i = 0; i < e; i++) {
      if (from[i] === to[i]) continue;
      adjEdge[cursor[from[i]]++] = i;
      adjEdge[cursor[to[i]]++] = i;
    }
    this.adjStart = adjStart;
    this.adjEdge = adjEdge;

    // Connected components (breadth-first), so a route between two pieces
    // fails at once instead of searching a whole piece.
    const component = new Int32Array(n).fill(-1);
    const queue = new Int32Array(n);
    let pieces = 0;
    for (let s = 0; s < n; s++) {
      if (component[s] !== -1) continue;
      component[s] = pieces;
      let head = 0;
      let tail = 0;
      queue[tail++] = s;
      while (head < tail) {
        const u = queue[head++];
        for (let k = adjStart[u]; k < adjStart[u + 1]; k++) {
          const ed = adjEdge[k];
          const v = from[ed] === u ? to[ed] : from[ed];
          if (component[v] === -1) {
            component[v] = pieces;
            queue[tail++] = v;
          }
        }
      }
      pieces++;
    }
    this.component = component;
    this.componentCount = pieces;

    // Heuristic scale: the largest s with s x (street length in the
    // heuristic's metric) <= cost for every edge, capped at 1 (no multiplier
    // is below 1). Then s x straight distance never overestimates a route.
    const latRef = Math.max(Math.abs(this.bbox.minLatE6), Math.abs(this.bbox.maxLatE6)) / 1e6;
    this.hKx = Math.cos((latRef * Math.PI) / 180) * M_PER_E6;
    this.hKy = M_PER_E6;
    let minRatio = 1;
    for (let i = 0; i < e; i++) {
      const geomLen = this.edgeGeomLength(i, this.hKx, this.hKy);
      if (!(geomLen > 0)) continue;
      const ratio = (this.edgeLengthM[i] * this.classCost[this.edgeClass[i]]) / geomLen;
      if (ratio < minRatio) minRatio = ratio;
    }
    this.hScale = minRatio * HEURISTIC_SAFETY;

    // Spatial grid over segments.
    const spanX = this.bbox.maxLngE6 - this.bbox.minLngE6;
    const spanY = this.bbox.maxLatE6 - this.bbox.minLatE6;
    let cell = GRID_CELL_E6;
    while ((Math.floor(spanX / cell) + 1) * (Math.floor(spanY / cell) + 1) > MAX_GRID_CELLS) cell *= 2;
    this.gridCell = cell;
    this.gridW = Math.floor(spanX / cell) + 1;
    this.gridH = Math.floor(spanY / cell) + 1;
    const cells = this.gridW * this.gridH;
    const counts = new Uint32Array(cells + 1);
    this.gridPass(counts, null);
    for (let c = 0; c < cells; c++) counts[c + 1] += counts[c];
    const cellSeg = new Uint32Array(counts[cells]);
    this.gridPass(counts.slice(0, cells), cellSeg);
    this.cellStart = counts;
    this.cellSeg = cellSeg;
  }

  // Point idx of edge e: 0 = from node, 1..k = inner points, k + 1 = to node.
  private pointLatE6(e: number, idx: number): number {
    if (idx === 0) return this.nodeLatE6[this.edgeFrom[e]];
    const gs = this.geomStart[e];
    const inner = this.geomStart[e + 1] - gs;
    return idx <= inner ? this.geomLatE6[gs + idx - 1] : this.nodeLatE6[this.edgeTo[e]];
  }
  private pointLngE6(e: number, idx: number): number {
    if (idx === 0) return this.nodeLngE6[this.edgeFrom[e]];
    const gs = this.geomStart[e];
    const inner = this.geomStart[e + 1] - gs;
    return idx <= inner ? this.geomLngE6[gs + idx - 1] : this.nodeLngE6[this.edgeTo[e]];
  }

  /** Length of edge e's stored polyline in a planar metric (kx, ky metres per 1e-6 degree). */
  private edgeGeomLength(e: number, kx: number, ky: number): number {
    const latN = this.nodeLatE6;
    const lngN = this.nodeLngE6;
    const gLat = this.geomLatE6;
    const gLng = this.geomLngE6;
    const gs = this.geomStart[e];
    const ge = this.geomStart[e + 1];
    const last = this.edgeTo[e];
    let ax = lngN[this.edgeFrom[e]];
    let ay = latN[this.edgeFrom[e]];
    let total = 0;
    for (let p = gs; p <= ge; p++) {
      const bx = p < ge ? gLng[p] : lngN[last];
      const by = p < ge ? gLat[p] : latN[last];
      const dx = (bx - ax) * kx;
      const dy = (by - ay) * ky;
      total += Math.sqrt(dx * dx + dy * dy);
      ax = bx;
      ay = by;
    }
    return total;
  }

  /**
   * One pass over every segment and every grid cell its bbox touches. With
   * `cellSeg` null it counts into counts[cell + 1]; otherwise `counts` holds
   * each cell's next free slot and the segment id is written there.
   * (Plain loops, no callbacks: this runs once per decode on Hermes.)
   */
  private gridPass(counts: Uint32Array, cellSeg: Uint32Array | null): void {
    const { minLatE6, minLngE6 } = this.bbox;
    const cell = this.gridCell;
    const w = this.gridW;
    const latN = this.nodeLatE6;
    const lngN = this.nodeLngE6;
    const gLat = this.geomLatE6;
    const gLng = this.geomLngE6;
    const gStart = this.geomStart;
    for (let e = 0; e < this.edgeCount; e++) {
      const gs = gStart[e];
      const ge = gStart[e + 1];
      const last = this.edgeTo[e];
      let seg = gs + e;
      let ax = lngN[this.edgeFrom[e]];
      let ay = latN[this.edgeFrom[e]];
      for (let p = gs; p <= ge; p++, seg++) {
        const bx = p < ge ? gLng[p] : lngN[last];
        const by = p < ge ? gLat[p] : latN[last];
        const x0 = Math.floor(((ax < bx ? ax : bx) - minLngE6) / cell);
        const x1 = Math.floor(((ax < bx ? bx : ax) - minLngE6) / cell);
        const y0 = Math.floor(((ay < by ? ay : by) - minLatE6) / cell);
        const y1 = Math.floor(((ay < by ? by : ay) - minLatE6) / cell);
        for (let y = y0; y <= y1; y++) {
          for (let x = x0; x <= x1; x++) {
            if (cellSeg) cellSeg[counts[y * w + x]++] = seg;
            else counts[y * w + x + 1]++;
          }
        }
        ax = bx;
        ay = by;
      }
    }
  }

  /** Edge owning global segment id `seg` (largest e with geomStart[e] + e <= seg). */
  private edgeOfSegment(seg: number): number {
    let lo = 0;
    let hi = this.edgeCount - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >>> 1;
      if (this.geomStart[mid] + mid <= seg) lo = mid;
      else hi = mid - 1;
    }
    return lo;
  }

  /**
   * Nearest point on any street segment within SNAP_MAX_M, or null. With
   * `onlyComponent` >= 0, only streets of that connected piece count.
   */
  private snapInternal(lat: number, lng: number, onlyComponent = -1): Snap | null {
    if (typeof lat !== 'number' || typeof lng !== 'number' || !Number.isFinite(lat) || !Number.isFinite(lng)) return null;
    if (this.edgeCount === 0 || Math.abs(lat) >= 90) return null;
    const qLat = lat * 1e6;
    const qLng = lng * 1e6;
    const ky = M_PER_E6;
    const kx = Math.cos((lat * Math.PI) / 180) * M_PER_E6;
    const { minLatE6, minLngE6 } = this.bbox;
    const cell = this.gridCell;
    const rLat = SNAP_MAX_M / ky;
    const rLng = SNAP_MAX_M / kx;
    const x0 = Math.max(0, Math.floor((qLng - rLng - minLngE6) / cell));
    const x1 = Math.min(this.gridW - 1, Math.floor((qLng + rLng - minLngE6) / cell));
    const y0 = Math.max(0, Math.floor((qLat - rLat - minLatE6) / cell));
    const y1 = Math.min(this.gridH - 1, Math.floor((qLat + rLat - minLatE6) / cell));
    if (x0 > x1 || y0 > y1) return null;

    let best = SNAP_MAX_M * SNAP_MAX_M;
    let bestSeg = -1;
    let bestEdge = -1;
    let bestJ = 0;
    let bestT = 0;
    for (let y = y0; y <= y1; y++) {
      for (let x = x0; x <= x1; x++) {
        const c = y * this.gridW + x;
        for (let k = this.cellStart[c]; k < this.cellStart[c + 1]; k++) {
          const seg = this.cellSeg[k];
          const e = this.edgeOfSegment(seg);
          if (onlyComponent >= 0 && this.component[this.edgeFrom[e]] !== onlyComponent) continue;
          const j = seg - (this.geomStart[e] + e);
          const ax = (this.pointLngE6(e, j) - qLng) * kx;
          const ay = (this.pointLatE6(e, j) - qLat) * ky;
          const dx = (this.pointLngE6(e, j + 1) - qLng) * kx - ax;
          const dy = (this.pointLatE6(e, j + 1) - qLat) * ky - ay;
          const len2 = dx * dx + dy * dy;
          let t = len2 > 0 ? -(ax * dx + ay * dy) / len2 : 0;
          if (t < 0) t = 0;
          else if (t > 1) t = 1;
          const px = ax + t * dx;
          const py = ay + t * dy;
          const d2 = px * px + py * py;
          // Ties go to the lowest segment id, so the answer never depends on
          // the order cells are visited.
          if (d2 < best || (d2 === best && (bestSeg < 0 || seg < bestSeg))) {
            best = d2;
            bestSeg = seg;
            bestEdge = e;
            bestJ = j;
            bestT = t;
          }
        }
      }
    }
    if (bestSeg < 0) return null;

    // Where along the edge: planar polyline metres, scaled to the real length.
    const e = bestEdge;
    const count = this.geomStart[e + 1] - this.geomStart[e] + 2;
    let total = 0;
    let before = 0;
    let ax = this.pointLngE6(e, 0);
    let ay = this.pointLatE6(e, 0);
    for (let idx = 1; idx < count; idx++) {
      const bx = this.pointLngE6(e, idx);
      const by = this.pointLatE6(e, idx);
      const dx = (bx - ax) * kx;
      const dy = (by - ay) * ky;
      const segLen = Math.sqrt(dx * dx + dy * dy);
      if (idx - 1 < bestJ) before += segLen;
      else if (idx - 1 === bestJ) before += segLen * bestT;
      total += segLen;
      ax = bx;
      ay = by;
    }
    const fraction = total > 0 ? Math.min(1, before / total) : 0;
    const latE6 = this.pointLatE6(e, bestJ) + bestT * (this.pointLatE6(e, bestJ + 1) - this.pointLatE6(e, bestJ));
    const lngE6 = this.pointLngE6(e, bestJ) + bestT * (this.pointLngE6(e, bestJ + 1) - this.pointLngE6(e, bestJ));
    return {
      edge: e,
      seg: bestJ,
      lat: latE6 / 1e6,
      lng: lngE6 / 1e6,
      distanceM: Math.sqrt(best),
      alongM: this.edgeLengthM[e] * fraction,
    };
  }

  /** Nearest point on a street within SNAP_MAX_M (200 m), or null. */
  snap(point: LatLng): WalkSnap | null {
    const s = this.snapInternal(point.lat, point.lng);
    return s ? { lat: s.lat, lng: s.lng, distanceM: s.distanceM } : null;
  }

  /**
   * Shortest walking route from `from` to `to` along the streets (A*, cost =
   * length x road class multiplier). Starts at `from`'s snapped point on the
   * nearest street and ends at `to`'s; the caller draws the short links from
   * the real positions. Null when either point is more than 200 m from every
   * street or the two lie on unconnected pieces of the network.
   *
   * When the nearest streets of the two points are on different pieces (an
   * OSM gap, e.g. an unconnected compound path next to a road), the target,
   * then the start, is snapped again to the other's piece if a street of it
   * is within 200 m; only then is the answer null.
   */
  route(from: LatLng, to: LatLng): WalkRoute | null {
    if (!from || !to) return null;
    let a = this.snapInternal(from.lat, from.lng);
    if (!a) return null;
    let b = this.snapInternal(to.lat, to.lng);
    if (!b) return null;
    const pieceA = this.component[this.edgeFrom[a.edge]];
    const pieceB = this.component[this.edgeFrom[b.edge]];
    if (pieceA !== pieceB) {
      const bInA = this.snapInternal(to.lat, to.lng, pieceA);
      if (bInA) b = bInA;
      else {
        const aInB = this.snapInternal(from.lat, from.lng, pieceB);
        if (!aInB) return null;
        a = aInB;
      }
    }
    return this.search(a, b);
  }

  private ensureScratch(): void {
    if (this.gScore) return;
    const size = this.nodeCount + 2;
    this.gScore = new Float64Array(size);
    this.parentNode = new Int32Array(size);
    this.parentEdge = new Int32Array(size);
    this.seenGen = new Uint32Array(size);
    this.closedGen = new Uint32Array(size);
  }

  private nextGeneration(): number {
    if (this.generation >= 0xfffffffe) {
      this.seenGen!.fill(0);
      this.closedGen!.fill(0);
      this.generation = 0;
    }
    this.generation++;
    return this.generation;
  }

  private heapPush(node: number, key: number): void {
    if (this.heapSize === this.heapNode.length) {
      const nodes = new Int32Array(this.heapNode.length * 2);
      nodes.set(this.heapNode);
      const keys = new Float64Array(this.heapKey.length * 2);
      keys.set(this.heapKey);
      this.heapNode = nodes;
      this.heapKey = keys;
    }
    const hn = this.heapNode;
    const hk = this.heapKey;
    let i = this.heapSize++;
    while (i > 0) {
      const parent = (i - 1) >> 1;
      if (hk[parent] <= key) break;
      hn[i] = hn[parent];
      hk[i] = hk[parent];
      i = parent;
    }
    hn[i] = node;
    hk[i] = key;
  }

  private heapPop(): number {
    const hn = this.heapNode;
    const hk = this.heapKey;
    const top = hn[0];
    const size = --this.heapSize;
    if (size > 0) {
      const node = hn[size];
      const key = hk[size];
      let i = 0;
      for (;;) {
        let child = 2 * i + 1;
        if (child >= size) break;
        if (child + 1 < size && hk[child + 1] < hk[child]) child++;
        if (hk[child] >= key) break;
        hn[i] = hn[child];
        hk[i] = hk[child];
        i = child;
      }
      hn[i] = node;
      hk[i] = key;
    }
    return top;
  }

  /** Relaxes v (a real node or the target) to cost `g` via `parent`. */
  private relax(v: number, g: number, parent: number, edge: number, gen: number, h: number): void {
    const gScore = this.gScore!;
    if (this.closedGen![v] === gen) return;
    if (this.seenGen![v] === gen && gScore[v] <= g) return;
    this.seenGen![v] = gen;
    gScore[v] = g;
    this.parentNode![v] = parent;
    this.parentEdge![v] = edge;
    this.heapPush(v, g + h);
  }

  private search(a: Snap, b: Snap): WalkRoute | null {
    const n = this.nodeCount;
    const S = n;
    const T = n + 1;
    const from = this.edgeFrom;
    const to = this.edgeTo;
    const len = this.edgeLengthM;
    const cls = this.edgeClass;
    const classCost = this.classCost;
    const lat = this.nodeLatE6;
    const lng = this.nodeLngE6;
    const adjStart = this.adjStart;
    const adjEdge = this.adjEdge;
    const ea = a.edge;
    const eb = b.edge;
    const aFrom = from[ea];
    const aTo = to[ea];
    const bFrom = from[eb];
    const bTo = to[eb];
    if (ea !== eb && this.component[aFrom] !== this.component[bFrom]) return null;

    this.ensureScratch();
    const gen = this.nextGeneration();
    const gScore = this.gScore!;
    const parentNode = this.parentNode!;
    const parentEdge = this.parentEdge!;
    const seen = this.seenGen!;
    const closed = this.closedGen!;
    const multA = classCost[cls[ea]];
    const multB = classCost[cls[eb]];
    const lenA = len[ea];
    const lenB = len[eb];
    const tLat = b.lat * 1e6;
    const tLng = b.lng * 1e6;
    const kx = this.hKx;
    const ky = this.hKy;
    const hs = this.hScale;
    const heur = (v: number) => {
      const dx = (lng[v] - tLng) * kx;
      const dy = (lat[v] - tLat) * ky;
      return Math.sqrt(dx * dx + dy * dy) * hs;
    };

    this.heapSize = 0;
    seen[S] = gen;
    gScore[S] = 0;
    parentNode[S] = -1;
    parentEdge[S] = -1;
    this.heapPush(S, 0);
    while (this.heapSize > 0) {
      const u = this.heapPop();
      if (closed[u] === gen) continue;
      closed[u] = gen;
      if (u === T) break;
      const gu = gScore[u];
      if (u === S) {
        // Leave the start's edge towards either end, or straight along it to
        // the target when both points are on the same edge.
        this.relax(aFrom, a.alongM * multA, S, ea, gen, heur(aFrom));
        this.relax(aTo, (lenA - a.alongM) * multA, S, ea, gen, heur(aTo));
        if (ea === eb) this.relax(T, Math.abs(a.alongM - b.alongM) * multA, S, ea, gen, 0);
        continue;
      }
      for (let k = adjStart[u], end = adjStart[u + 1]; k < end; k++) {
        const ed = adjEdge[k];
        const v = from[ed] === u ? to[ed] : from[ed];
        if (closed[v] === gen) continue;
        const g = gu + len[ed] * classCost[cls[ed]];
        if (seen[v] === gen && gScore[v] <= g) continue;
        seen[v] = gen;
        gScore[v] = g;
        parentNode[v] = u;
        parentEdge[v] = ed;
        const dx = (lng[v] - tLng) * kx;
        const dy = (lat[v] - tLat) * ky;
        this.heapPush(v, g + Math.sqrt(dx * dx + dy * dy) * hs);
      }
      // Enter the target's edge from either end.
      if (u === bFrom) this.relax(T, gu + b.alongM * multB, u, eb, gen, 0);
      if (u === bTo) this.relax(T, gu + (lenB - b.alongM) * multB, u, eb, gen, 0);
    }
    if (closed[T] !== gen) return null;

    // Nodes from S to T.
    const path: number[] = [];
    for (let v = T, guard = 0; v !== S; v = parentNode[v]) {
      if (v < 0 || ++guard > n + 2) return null;
      path.push(v);
    }
    path.push(S);
    path.reverse();

    const coords: WalkRoutePoint[] = [];
    const add = (latDeg: number, lngDeg: number) => {
      const last = coords[coords.length - 1];
      if (last && last[0] === latDeg && last[1] === lngDeg) return;
      coords.push([latDeg, lngDeg]);
    };
    const addPoint = (e: number, idx: number) => add(this.pointLatE6(e, idx) / 1e6, this.pointLngE6(e, idx) / 1e6);
    let distance = 0;

    add(a.lat, a.lng);
    if (path.length === 2) {
      // Straight along the shared edge.
      if (a.alongM <= b.alongM) for (let idx = a.seg + 1; idx <= b.seg; idx++) addPoint(ea, idx);
      else for (let idx = a.seg; idx > b.seg; idx--) addPoint(ea, idx);
      distance = Math.abs(a.alongM - b.alongM);
    } else {
      const lastA = this.geomStart[ea + 1] - this.geomStart[ea] + 1;
      const first = path[1];
      const towardFrom = aFrom === aTo ? a.alongM <= lenA - a.alongM : first === aFrom;
      if (towardFrom) {
        for (let idx = a.seg; idx >= 0; idx--) addPoint(ea, idx);
        distance += a.alongM;
      } else {
        for (let idx = a.seg + 1; idx <= lastA; idx++) addPoint(ea, idx);
        distance += lenA - a.alongM;
      }
      for (let i = 1; i < path.length - 2; i++) {
        const u = path[i];
        const v = path[i + 1];
        const e = parentEdge[v];
        const lastIdx = this.geomStart[e + 1] - this.geomStart[e] + 1;
        if (from[e] === u) for (let idx = 1; idx <= lastIdx; idx++) addPoint(e, idx);
        else for (let idx = lastIdx - 1; idx >= 0; idx--) addPoint(e, idx);
        distance += len[e];
      }
      const lastB = this.geomStart[eb + 1] - this.geomStart[eb] + 1;
      const entry = path[path.length - 2];
      const fromSide = bFrom === bTo ? b.alongM <= lenB - b.alongM : entry === bFrom;
      if (fromSide) {
        for (let idx = 1; idx <= b.seg; idx++) addPoint(eb, idx);
        distance += b.alongM;
      } else {
        for (let idx = lastB - 1; idx > b.seg; idx--) addPoint(eb, idx);
        distance += lenB - b.alongM;
      }
    }
    add(b.lat, b.lng);
    if (coords.length === 1) coords.push([coords[0][0], coords[0][1]]);

    return { coords, distanceM: distance, durationS: distance / WALK_SPEED_MPS, cost: gScore[T] };
  }
}
