// OpenStreetMap ways -> walk graph input (nodes and edges for
// encodeWalkGraph). Used by build-walk-graph.mjs; kept apart from the download
// code so `node --test` can check it on synthetic data. Node built-ins only.
import { haversineM, ROAD_CLASS, walkableRoadClass } from '../src/rescuer/services/walkGraph.ts';

/** Douglas-Peucker over vertex indexes; keeps both ends. Returns kept indexes. */
export function simplify(verts, lat, lng, toleranceM) {
  const count = verts.length;
  if (count <= 2 || toleranceM <= 0) return verts.slice();
  const lat0 = lat[verts[0]];
  const kx = Math.cos((lat0 * Math.PI) / 180) * 111_194.93;
  const ky = 111_194.93;
  const x = new Float64Array(count);
  const y = new Float64Array(count);
  for (let i = 0; i < count; i++) {
    x[i] = (lng[verts[i]] - lng[verts[0]]) * kx;
    y[i] = (lat[verts[i]] - lat0) * ky;
  }
  const keep = new Uint8Array(count);
  keep[0] = 1;
  keep[count - 1] = 1;
  const stack = [0, count - 1];
  const tol2 = toleranceM * toleranceM;
  while (stack.length) {
    const b = stack.pop();
    const a = stack.pop();
    const dx = x[b] - x[a];
    const dy = y[b] - y[a];
    const len2 = dx * dx + dy * dy;
    let worst = -1;
    let worstD = tol2;
    for (let i = a + 1; i < b; i++) {
      let t = len2 > 0 ? ((x[i] - x[a]) * dx + (y[i] - y[a]) * dy) / len2 : 0;
      if (t < 0) t = 0;
      else if (t > 1) t = 1;
      const px = x[a] + t * dx - x[i];
      const py = y[a] + t * dy - y[i];
      const d = px * px + py * py;
      if (d > worstD) {
        worstD = d;
        worst = i;
      }
    }
    if (worst >= 0) {
      keep[worst] = 1;
      stack.push(a, worst, worst, b);
    }
  }
  const out = [];
  for (let i = 0; i < count; i++) if (keep[i]) out.push(verts[i]);
  return out;
}

export function polylineLength(verts, lat, lng) {
  let total = 0;
  for (let i = 1; i < verts.length; i++) total += haversineM(lat[verts[i - 1]], lng[verts[i - 1]], lat[verts[i]], lng[verts[i]]);
  return total;
}

/** 32-bit Morton code of a point inside the bbox (16 bits per axis). */
export function morton(latV, lngV, [south, west, north, east]) {
  const qx = Math.max(0, Math.min(65535, Math.floor(((lngV - west) / (east - west)) * 65535)));
  const qy = Math.max(0, Math.min(65535, Math.floor(((latV - south) / (north - south)) * 65535)));
  let code = 0;
  for (let bit = 15; bit >= 0; bit--) code = code * 4 + (((qy >> bit) & 1) << 1) + ((qx >> bit) & 1);
  return code;
}

/**
 * Builds the graph from Overpass elements (ways with tags and node refs,
 * nodes with lat/lon; duplicates from overlapping tiles are fine).
 * opts: { bbox: [south, west, north, east], simplifyM, minComponentNodes,
 * minComponentM, dropRemoteM }. Returns { input, stats }.
 */
export function buildGraph(elements, opts) {
  // OSM nodes: id -> index into lat/lng arrays. Tiles overlap at their
  // borders; the same OSM id is the same point.
  const nodeIndex = new Map();
  let lat = new Float64Array(1 << 20);
  let lng = new Float64Array(1 << 20);
  let nodeTotal = 0;
  const ways = new Map();
  for (const el of elements) {
    if (el.type === 'node') {
      if (nodeIndex.has(el.id)) continue;
      if (nodeTotal === lat.length) {
        const nl = new Float64Array(lat.length * 2);
        nl.set(lat);
        lat = nl;
        const ng = new Float64Array(lng.length * 2);
        ng.set(lng);
        lng = ng;
      }
      lat[nodeTotal] = el.lat;
      lng[nodeTotal] = el.lon;
      nodeIndex.set(el.id, nodeTotal++);
    } else if (el.type === 'way' && !ways.has(el.id)) {
      ways.set(el.id, el);
    }
  }

  // Walkable ways, in id order (deterministic output).
  const wayIds = [...ways.keys()].sort((a, b) => a - b);
  const kept = [];
  let skippedWays = 0;
  const excludedByTag = new Map();
  for (const id of wayIds) {
    const way = ways.get(id);
    const cls = walkableRoadClass(way.tags);
    if (cls === null) {
      const hw = way.tags?.highway ?? '?';
      excludedByTag.set(hw, (excludedByTag.get(hw) ?? 0) + 1);
      continue;
    }
    const verts = [];
    for (const ref of way.nodes ?? []) {
      const idx = nodeIndex.get(ref);
      if (idx === undefined) continue;
      if (verts.length && verts[verts.length - 1] === idx) continue;
      verts.push(idx);
    }
    if (verts.length < 2) {
      skippedWays++;
      continue;
    }
    kept.push({ id, cls, verts });
  }

  // Graph nodes: way ends and OSM nodes used more than once (by 2+ ways or
  // twice by one way).
  const uses = new Uint8Array(nodeTotal);
  const isNode = new Uint8Array(nodeTotal);
  for (const way of kept) {
    for (const v of way.verts) if (uses[v] < 255) uses[v]++;
    isNode[way.verts[0]] = 1;
    isNode[way.verts[way.verts.length - 1]] = 1;
  }
  for (let i = 0; i < nodeTotal; i++) if (uses[i] >= 2) isNode[i] = 1;

  // Cut ways into edges at graph nodes.
  const edges = [];
  for (const way of kept) {
    let start = 0;
    for (let i = 1; i < way.verts.length; i++) {
      if (!isNode[way.verts[i]]) continue;
      const verts = way.verts.slice(start, i + 1);
      start = i;
      if (verts.length === 2 && verts[0] === verts[1]) continue;
      edges.push({ a: verts[0], b: verts[verts.length - 1], cls: way.cls, verts, alive: true });
    }
  }

  // Join chains: a node with exactly two edges of the same class is only a
  // break between two OSM ways, so merge the two edges into one.
  const nodeEdges = new Map();
  const attach = (node, e) => {
    let list = nodeEdges.get(node);
    if (!list) nodeEdges.set(node, (list = []));
    list.push(e);
  };
  edges.forEach((edge, e) => {
    attach(edge.a, e);
    attach(edge.b, e);
  });
  let merged = 0;
  const nodeOrder = [...nodeEdges.keys()].sort((x, y) => x - y);
  for (const x of nodeOrder) {
    const list = nodeEdges.get(x);
    if (!list || list.length !== 2 || list[0] === list[1]) continue;
    const e1 = edges[list[0]];
    const e2 = edges[list[1]];
    if (e1.cls !== e2.cls || e1.a === e1.b || e2.a === e2.b) continue;
    const v1 = e1.b === x ? e1.verts : e1.verts.slice().reverse();
    const v2 = e2.a === x ? e2.verts : e2.verts.slice().reverse();
    const verts = v1.concat(v2.slice(1));
    const id = edges.length;
    edges.push({ a: verts[0], b: verts[verts.length - 1], cls: e1.cls, verts, alive: true });
    e1.alive = false;
    e2.alive = false;
    nodeEdges.delete(x);
    for (const end of [verts[0], verts[verts.length - 1]]) {
      const ends = nodeEdges.get(end);
      for (let k = 0; k < ends.length; k++) if (ends[k] === list[0] || ends[k] === list[1]) ends[k] = id;
    }
    merged++;
  }
  let live = edges.filter((edge) => edge.alive);
  for (const edge of live) edge.lengthM = polylineLength(edge.verts, lat, lng);

  // Optional size step: drop track/path pieces far from built-up streets.
  let droppedRemote = 0;
  if (opts.dropRemoteM > 0) {
    const builtUp = new Set([
      ROAD_CLASS.residential,
      ROAD_CLASS.living_street,
      ROAD_CLASS.service,
      ROAD_CLASS.unclassified,
      ROAD_CLASS.tertiary,
      ROAD_CLASS.secondary,
      ROAD_CLASS.primary,
      ROAD_CLASS.trunk,
      ROAD_CLASS.pedestrian,
      ROAD_CLASS.footway,
      ROAD_CLASS.road,
    ]);
    const cellDeg = opts.dropRemoteM / 111_000;
    const near = new Set();
    for (const edge of live) {
      if (!builtUp.has(edge.cls)) continue;
      for (const v of edge.verts) near.add(`${Math.floor(lat[v] / cellDeg)},${Math.floor(lng[v] / cellDeg)}`);
    }
    const isNear = (v) => {
      const cy = Math.floor(lat[v] / cellDeg);
      const cx = Math.floor(lng[v] / cellDeg);
      for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) if (near.has(`${cy + dy},${cx + dx}`)) return true;
      return false;
    };
    live = live.filter((edge) => {
      if (edge.cls !== ROAD_CLASS.track && edge.cls !== ROAD_CLASS.path) return true;
      if (edge.verts.some(isNear)) return true;
      droppedRemote++;
      return false;
    });
  }

  // Connected pieces (union-find over edge ends).
  const parent = new Map();
  const find = (v) => {
    let root = v;
    while (parent.get(root) !== root) root = parent.get(root);
    while (parent.get(v) !== root) {
      const next = parent.get(v);
      parent.set(v, root);
      v = next;
    }
    return root;
  };
  for (const edge of live) {
    if (!parent.has(edge.a)) parent.set(edge.a, edge.a);
    if (!parent.has(edge.b)) parent.set(edge.b, edge.b);
  }
  for (const edge of live) {
    const ra = find(edge.a);
    const rb = find(edge.b);
    if (ra !== rb) parent.set(ra < rb ? rb : ra, ra < rb ? ra : rb);
  }
  const compNodes = new Map();
  const compLength = new Map();
  for (const v of parent.keys()) {
    const r = find(v);
    compNodes.set(r, (compNodes.get(r) ?? 0) + 1);
  }
  for (const edge of live) {
    const r = find(edge.a);
    compLength.set(r, (compLength.get(r) ?? 0) + edge.lengthM);
  }
  const keepComp = new Set();
  let droppedComps = 0;
  let droppedNodes = 0;
  let droppedLengthM = 0;
  let droppedLongComps = 0;
  for (const [r, count] of compNodes) {
    const length = compLength.get(r) ?? 0;
    if (count >= opts.minComponentNodes || (opts.minComponentM > 0 && length >= opts.minComponentM)) keepComp.add(r);
    else {
      droppedComps++;
      droppedNodes += count;
      droppedLengthM += length;
      if (length >= 1000) droppedLongComps++;
    }
  }
  live = live.filter((edge) => keepComp.has(find(edge.a)));

  // Number the kept nodes in Morton order (neighbours close in memory).
  const used = new Set();
  for (const edge of live) {
    used.add(edge.a);
    used.add(edge.b);
  }
  const bbox = opts.bbox;
  const nodeList = [...used];
  const codes = new Map(nodeList.map((v) => [v, morton(lat[v], lng[v], bbox)]));
  nodeList.sort((x, y) => codes.get(x) - codes.get(y) || x - y);
  const newId = new Map(nodeList.map((v, i) => [v, i]));

  const out = live.map((edge, order) => {
    const simple = simplify(edge.verts, lat, lng, opts.simplifyM);
    return {
      from: newId.get(edge.a),
      to: newId.get(edge.b),
      lengthM: edge.lengthM,
      roadClass: edge.cls,
      points: simple.slice(1, -1).map((v) => [lat[v], lng[v]]),
      order,
      rawPoints: edge.verts.length - 2,
    };
  });
  out.sort((x, y) => Math.min(x.from, x.to) - Math.min(y.from, y.to) || Math.max(x.from, x.to) - Math.max(y.from, y.to) || x.order - y.order);

  return {
    input: {
      nodes: nodeList.map((v) => [lat[v], lng[v]]),
      edges: out.map(({ from, to, lengthM, roadClass, points }) => ({ from, to, lengthM, roadClass, points })),
    },
    stats: {
      osmNodes: nodeTotal,
      osmWays: ways.size,
      walkableWays: kept.length,
      skippedWays,
      excludedByTag,
      merged,
      droppedRemote,
      componentsKept: keepComp.size,
      droppedComps,
      droppedNodes,
      droppedLengthM,
      droppedLongComps,
      rawInnerPoints: out.reduce((sum, edge) => sum + edge.rawPoints, 0),
    },
  };
}
