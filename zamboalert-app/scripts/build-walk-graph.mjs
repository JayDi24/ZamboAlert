// Builds assets/walk-graph.bin: the walking street graph the rescuer app routes
// on with no internet (src/rescuer/services/walkGraph.ts reads it).
//
//   node scripts/build-walk-graph.mjs [--cache DIR] [--bbox south,west,north,east]
//        [--out FILE] [--simplify M] [--min-component N] [--download-only] [--offline]
//
// Downloads OpenStreetMap highway ways for the saved map region
// (OFFLINE_REGION in src/rescuer/services/offlineMapRegion.ts, or --bbox) from
// the Overpass API in ~0.1 degree tiles, one at a time with a pause between
// them and backoff on busy servers. Raw tiles are cached in --cache (outside
// the repo; default: <os temp>/zamboalert-walk-graph-cache), so a re-run only
// downloads missing tiles. Then it keeps walkable ways, cuts them into edges at
// junctions, simplifies street shapes, drops tiny unconnected pieces and
// writes the binary graph. Node built-ins only.
//
// Map data (c) OpenStreetMap contributors, ODbL 1.0. See docs/offline-routing.md.
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve, isAbsolute } from 'node:path';
import { fileURLToPath } from 'node:url';

import { decodeWalkGraph, encodeWalkGraph, ROAD_CLASS_NAMES } from '../src/rescuer/services/walkGraph.ts';
import { buildGraph } from './walk-graph-osm.mjs';

const APP_DIR = fileURLToPath(new URL('..', import.meta.url));
const REPO_DIR = resolve(APP_DIR, '..');
const REGION_FILE = join(APP_DIR, 'src', 'rescuer', 'services', 'offlineMapRegion.ts');
const DEFAULT_OUT = join(APP_DIR, 'assets', 'walk-graph.bin');
const DEFAULT_CACHE = join(tmpdir(), 'zamboalert-walk-graph-cache');
// Public Overpass instances, tried in turn when one is busy or broken (the
// last one that answered is used first for the next tile).
const ENDPOINTS = [
  'https://overpass-api.de/api/interpreter',
  'https://overpass.kumi.systems/api/interpreter',
  'https://maps.mail.ru/osm/tools/overpass/api/interpreter',
];
const USER_AGENT = 'zamboalert-graph-builder';
const SIZE_BUDGET = 20 * 1024 * 1024;

// ---------------------------------------------------------------------------
// Arguments

function parseArgs(argv) {
  const opts = {
    cache: process.env.WALK_GRAPH_CACHE || DEFAULT_CACHE,
    bbox: null,
    out: DEFAULT_OUT,
    tile: 0.1,
    pauseMs: 3000,
    simplifyM: 2,
    minComponentNodes: 30,
    minComponentM: 0,
    dropRemoteM: 0,
    downloadOnly: false,
    offline: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const next = () => {
      const value = argv[++i];
      if (value === undefined) throw new Error(`${arg} needs a value`);
      return value;
    };
    if (arg === '--cache') opts.cache = next();
    else if (arg === '--bbox') opts.bbox = parseBbox(next());
    else if (arg === '--out') opts.out = next();
    else if (arg === '--tile') opts.tile = positive(next(), arg);
    else if (arg === '--pause') opts.pauseMs = positive(next(), arg) * 1000;
    else if (arg === '--simplify') opts.simplifyM = positive(next(), arg);
    else if (arg === '--min-component') opts.minComponentNodes = positive(next(), arg);
    else if (arg === '--min-component-m') opts.minComponentM = positive(next(), arg);
    else if (arg === '--drop-remote-tracks') opts.dropRemoteM = positive(next(), arg);
    else if (arg === '--download-only') opts.downloadOnly = true;
    else if (arg === '--offline') opts.offline = true;
    else if (arg === '--help' || arg === '-h') {
      console.log(readFileSync(fileURLToPath(import.meta.url), 'utf8').split('\n').slice(0, 16).join('\n'));
      process.exit(0);
    } else throw new Error(`unknown argument ${arg}`);
  }
  opts.cache = resolve(opts.cache);
  opts.out = resolve(opts.out);
  const rel = relative(REPO_DIR, opts.cache);
  if (!rel.startsWith('..') && !isAbsolute(rel)) {
    throw new Error(`--cache must be outside the repository (got ${opts.cache})`);
  }
  return opts;
}

function positive(text, name) {
  const value = Number(text);
  if (!Number.isFinite(value) || value < 0) throw new Error(`${name} must be a number >= 0`);
  return value;
}

/** "south,west,north,east" -> [south, west, north, east] */
function parseBbox(text) {
  const parts = String(text).split(',').map((p) => Number(p.trim()));
  if (parts.length !== 4 || parts.some((p) => !Number.isFinite(p))) {
    throw new Error(`--bbox wants south,west,north,east (got ${text})`);
  }
  return checkBbox(parts);
}

function checkBbox([south, west, north, east]) {
  if (!(south < north && west < east && south >= -90 && north <= 90 && west >= -180 && east <= 180)) {
    throw new Error(`bad bounding box ${[south, west, north, east].join(',')}`);
  }
  return [south, west, north, east];
}

/** The saved map region, as [south, west, north, east]. */
async function regionBbox() {
  try {
    // Node runs the .ts file directly (type stripping); it has no imports.
    const mod = await import(new URL('../src/rescuer/services/offlineMapRegion.ts', import.meta.url).href);
    const [west, south, east, north] = mod.OFFLINE_REGION.bounds;
    return checkBbox([south, west, north, east].map(Number));
  } catch {
    // Fallback: read the numbers out of `bounds: [west, south, east, north]`.
    const text = readFileSync(REGION_FILE, 'utf8');
    const num = '\\s*(-?\\d+(?:\\.\\d+)?)\\s*';
    const match = new RegExp(`bounds:\\s*\\[${num},${num},${num},${num}\\]`).exec(text);
    if (!match) throw new Error(`no bounds found in ${REGION_FILE}; pass --bbox`);
    const [west, south, east, north] = match.slice(1, 5).map(Number);
    return checkBbox([south, west, north, east]);
  }
}

// ---------------------------------------------------------------------------
// Download

const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
const fmt = (x) => Number(x.toFixed(4));

function tilesFor([south, west, north, east], step) {
  const tiles = [];
  const rows = Math.ceil((north - south) / step - 1e-9);
  const cols = Math.ceil((east - west) / step - 1e-9);
  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      tiles.push([
        fmt(south + r * step),
        fmt(west + c * step),
        fmt(Math.min(north, south + (r + 1) * step)),
        fmt(Math.min(east, west + (c + 1) * step)),
      ]);
    }
  }
  return tiles;
}

function tileFile(cacheDir, tile) {
  return join(cacheDir, `tile_${tile.join('_')}.json`);
}

let preferredEndpoint = 0;
// Endpoint index -> time (ms) until which it is skipped (it answered with a
// server fault, not a busy signal).
const brokenUntil = new Map();

class RetryableError extends Error {
  constructor(message, { tooBig = false, broken = false } = {}) {
    super(message);
    this.tooBig = tooBig;
    this.broken = broken;
  }
}

async function overpass(endpoint, query) {
  let response;
  try {
    response = await fetch(endpoint, {
      method: 'POST',
      headers: {
        'User-Agent': USER_AGENT,
        Accept: 'application/json',
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      body: `data=${encodeURIComponent(query)}`,
      signal: AbortSignal.timeout(240_000),
    });
  } catch (error) {
    throw new RetryableError(`${error?.name ?? 'error'} ${error?.message ?? error}`);
  }
  if (response.status !== 200) {
    const body = await response.text().catch(() => '');
    if ([429, 500, 502, 503, 504].includes(response.status)) throw new RetryableError(`HTTP ${response.status}`);
    throw new Error(`${endpoint}: HTTP ${response.status} ${body.slice(0, 300)}`);
  }
  const text = await response.text();
  let json;
  try {
    json = JSON.parse(text);
  } catch {
    // Overpass reports some errors as an HTML page with status 200. A busy
    // or timed-out query is worth retrying; anything else (e.g. a missing
    // database) means that server is broken for now.
    const plain = text.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ');
    const reason = (/Error\s*:.*/.exec(plain)?.[0] ?? plain.slice(0, 160)).slice(0, 160).trim();
    const busy = /rate_limited|timeout|timed out|too busy|memory/i.test(reason);
    throw new RetryableError(`answer is not JSON (${reason})`, { tooBig: /timed out|memory/i.test(reason), broken: !busy });
  }
  if (typeof json.remark === 'string' && /error|timed out|memory/i.test(json.remark)) {
    throw new RetryableError(json.remark.slice(0, 200), { tooBig: true });
  }
  if (!Array.isArray(json.elements)) throw new RetryableError('no elements in the answer');
  return json;
}

/** Endpoints to try this round: the last one that worked first, broken ones skipped. */
function endpointOrder() {
  const now = Date.now();
  const order = [];
  for (let k = 0; k < ENDPOINTS.length; k++) {
    const i = (preferredEndpoint + k) % ENDPOINTS.length;
    if ((brokenUntil.get(i) ?? 0) <= now) order.push(i);
  }
  return order.length ? order : [preferredEndpoint];
}

/** Elements of one tile, from the cache or Overpass (split in 4 if it keeps failing). */
async function loadTile(tile, opts, label) {
  const file = tileFile(opts.cache, tile);
  if (existsSync(file)) return { elements: JSON.parse(readFileSync(file, 'utf8')).elements, downloaded: 0 };
  if (opts.offline) throw new Error(`tile ${tile.join(',')} is not cached (${file}) and --offline is set`);
  const [s, w, n, e] = tile;
  const query = `[out:json][timeout:180];way["highway"](${s},${w},${n},${e});out body qt;>;out skel qt;`;
  let tooBigCount = 0;
  // Each round asks every working server once (a short pause between them),
  // then backs off longer before the next round.
  for (let round = 0; round < 10; round++) {
    for (const i of endpointOrder()) {
      const endpoint = ENDPOINTS[i];
      const host = new URL(endpoint).host;
      const started = Date.now();
      try {
        const json = await overpass(endpoint, query);
        const tmp = `${file}.tmp`;
        writeFileSync(tmp, JSON.stringify({ tile, endpoint, elements: json.elements }));
        renameSync(tmp, file);
        preferredEndpoint = i;
        console.log(`  ${label} ${tile.join(',')}: ${json.elements.length} elements from ${host} in ${((Date.now() - started) / 1000).toFixed(1)} s`);
        return { elements: json.elements, downloaded: 1 };
      } catch (error) {
        if (!(error instanceof RetryableError)) throw error;
        if (error.tooBig) tooBigCount++;
        if (error.broken) brokenUntil.set(i, Date.now() + 30 * 60_000);
        console.log(`  ${label} ${tile.join(',')}: ${host}: ${error.message}${error.broken ? ' (skipping this server for 30 min)' : ''}`);
        await sleep(5000);
      }
    }
    if (tooBigCount >= 2 && n - s > 0.02) break;
    const wait = Math.min(300, 20 * 2 ** Math.min(round, 4)) * (0.8 + Math.random() * 0.4);
    console.log(`  ${label} ${tile.join(',')}: all servers busy, next round in ${Math.round(wait)} s`);
    await sleep(wait * 1000);
  }
  if (n - s <= 0.02) throw new Error(`tile ${tile.join(',')} failed after many retries`);
  // Split into quarters (each cached on its own).
  console.log(`  ${label} ${tile.join(',')}: too big or failing, splitting in 4`);
  const midLat = fmt((s + n) / 2);
  const midLng = fmt((w + e) / 2);
  const quarters = [
    [s, w, midLat, midLng],
    [s, midLng, midLat, e],
    [midLat, w, n, midLng],
    [midLat, midLng, n, e],
  ];
  const elements = [];
  let downloaded = 0;
  for (let i = 0; i < quarters.length; i++) {
    const part = await loadTile(quarters[i], opts, `${label}.${i + 1}`);
    for (const el of part.elements) elements.push(el);
    downloaded += part.downloaded;
    if (part.downloaded) await sleep(opts.pauseMs);
  }
  // Cache the merged tile too, so a re-run reads one file.
  writeFileSync(file, JSON.stringify({ tile, endpoint: 'split', elements }));
  return { elements, downloaded };
}

// ---------------------------------------------------------------------------

async function main() {
  const started = Date.now();
  const opts = parseArgs(process.argv.slice(2));
  opts.bbox = opts.bbox ?? (await regionBbox());
  mkdirSync(opts.cache, { recursive: true });
  const tiles = tilesFor(opts.bbox, opts.tile);
  console.log(`Region south,west,north,east = ${opts.bbox.join(',')}; ${tiles.length} tiles; cache ${opts.cache}`);

  const elements = [];
  let downloaded = 0;
  for (let i = 0; i < tiles.length; i++) {
    const part = await loadTile(tiles[i], opts, `[${i + 1}/${tiles.length}]`);
    for (const el of part.elements) elements.push(el);
    downloaded += part.downloaded;
    if (part.downloaded && i < tiles.length - 1) await sleep(opts.pauseMs);
  }
  console.log(`Tiles ready (${downloaded} downloaded, ${tiles.length - Math.min(downloaded, tiles.length)} from cache); ${elements.length} elements`);
  if (opts.downloadOnly) return;

  const { input, stats } = buildGraph(elements, opts);
  const bytes = encodeWalkGraph(input);
  const graph = decodeWalkGraph(bytes); // self-check

  const perClass = new Map();
  let innerPoints = 0;
  for (const edge of input.edges) {
    const entry = perClass.get(edge.roadClass) ?? { edges: 0, km: 0 };
    entry.edges++;
    entry.km += edge.lengthM / 1000;
    perClass.set(edge.roadClass, entry);
    innerPoints += edge.points.length;
  }
  console.log('');
  console.log(`OSM: ${stats.osmWays} highway ways, ${stats.osmNodes} nodes; ${stats.walkableWays} walkable ways`);
  const excluded = [...stats.excludedByTag].sort((a, b) => b[1] - a[1]).map(([hw, n]) => `${hw} ${n}`);
  console.log(`Excluded ways by highway value (incl. foot/access): ${excluded.join(', ') || 'none'}`);
  console.log(`Chains joined at 2-edge nodes: ${stats.merged}`);
  if (opts.dropRemoteM > 0) console.log(`Remote track/path edges dropped (> ${opts.dropRemoteM} m from built-up streets): ${stats.droppedRemote}`);
  console.log(
    `Components kept: ${stats.componentsKept}; dropped: ${stats.droppedComps} (${stats.droppedNodes} nodes, ${(stats.droppedLengthM / 1000).toFixed(1)} km, ${stats.droppedLongComps} of them >= 1 km long)`,
  );
  console.log(`Simplified inner points: ${stats.rawInnerPoints} -> ${innerPoints} (tolerance ${opts.simplifyM} m)`);
  console.log(`Graph: ${graph.nodeCount} nodes, ${graph.edgeCount} edges, ${graph.geomCount} geometry points, ${graph.componentCount} components`);
  console.log('Per class (edges, km):');
  for (const [cls, entry] of [...perClass].sort((a, b) => a[0] - b[0])) {
    console.log(`  ${ROAD_CLASS_NAMES[cls].padEnd(14)} ${String(entry.edges).padStart(7)}  ${entry.km.toFixed(1).padStart(8)}`);
  }
  console.log(`Size: ${bytes.length} bytes (${(bytes.length / 1024 / 1024).toFixed(2)} MB; budget ${SIZE_BUDGET / 1024 / 1024} MB)`);
  if (bytes.length > SIZE_BUDGET) {
    console.error('Over the size budget: re-run with --drop-remote-tracks 300, then --simplify 5, then a smaller --bbox.');
    process.exitCode = 1;
    return;
  }
  mkdirSync(dirname(opts.out), { recursive: true });
  writeFileSync(opts.out, bytes);
  console.log(`Wrote ${opts.out} in ${((Date.now() - started) / 1000).toFixed(1)} s`);
}

main().catch((error) => {
  console.error(error?.stack ?? error);
  process.exit(1);
});

