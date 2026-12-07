// Pure helpers for the Mesh Network tab: relay hops, relayer inference and the
// session packet log. No React here so the logic can be checked in plain Node.

// Mirrors MESH_TTL in firmware/zamboalert-pod/src/main.cpp. The pod sends
// hopCount = MESH_TTL and each relaying pod decrements it, so the two must stay in sync.
export const MESH_TTL = 4;

const MAX_ENTRIES = 30;
const MAX_SEEN_KEYS = 200;

/** Relay hops a packet took (0 = direct), or null when hopCount is missing/out of range. */
export function relayHops(pod) {
  const hopCount = pod?.hopCount;
  if (!Number.isInteger(hopCount) || hopCount < 0 || hopCount > MESH_TTL) return null;
  return MESH_TTL - hopCount;
}

/**
 * The pod that last re-broadcast the packet. Pods on current firmware stamp
 * their ID into the packet when relaying (pod.relayerId from the gateway), so
 * that is reported fact. Packets relayed by older firmware carry no relayer;
 * then, for a single-hop relay with exactly one other live pod on the same
 * gateway, that pod must have been the relayer (inferred: true).
 */
export function findRelayer(pod, livePods) {
  const hops = relayHops(pod);
  if (!hops) return null;
  if (typeof pod.relayerId === "string" && pod.relayerId) {
    return { nodeId: pod.relayerId, inferred: false };
  }
  if (hops !== 1) return null;
  const others = (livePods || []).filter(
    (other) => other && other.nodeId !== pod.nodeId && other.gatewayId === pod.gatewayId,
  );
  if (others.length !== 1) return null;
  return { nodeId: others[0].nodeId, inferred: true };
}

export const initialMeshState = Object.freeze({ entries: [], seenKeys: [], letters: {} });

function letterFor(index) {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ";
  let n = index;
  let out = "";
  do {
    out = alphabet[n % 26] + out;
    n = Math.floor(n / 26) - 1;
  } while (n >= 0);
  return out;
}

const packetKey = (pod) => `${pod.nodeId}:${pod.seq}:${pod.receivedAt}`;

/**
 * Reducer: fold the latest telemetry poll into the session log. Returns the
 * same state object when nothing changed so React can skip the re-render.
 * `nowMs` (client clock) is stored as entry.seenAt: receivedAt is server time and
 * can already be up to one poll old, so the packet animation keys off seenAt.
 */
export function updateMeshLog(prevState, pods, nowMs) {
  const state = prevState || initialMeshState;
  const list = Array.isArray(pods) ? pods.filter((pod) => pod && pod.nodeId) : [];

  // Letters: new nodeIds in ascending order, never reassigned.
  const newIds = [...new Set(list.map((pod) => pod.nodeId))]
    .filter((id) => !(id in state.letters))
    .sort();
  let letters = state.letters;
  if (newIds.length > 0) {
    letters = { ...state.letters };
    let next = Object.keys(state.letters).length;
    for (const id of newIds) letters[id] = letterFor(next++);
  }

  const seen = new Set(state.seenKeys);
  const fresh = list
    .filter((pod) => !seen.has(packetKey(pod)))
    .sort((a, b) => (Date.parse(b.receivedAt) || 0) - (Date.parse(a.receivedAt) || 0));

  if (fresh.length === 0 && letters === state.letters) return state;
  if (fresh.length === 0) return { ...state, letters };

  const newEntries = fresh.map((pod) => ({
    key: packetKey(pod),
    nodeId: pod.nodeId,
    gatewayId: pod.gatewayId,
    seq: pod.seq,
    msgType: pod.msgType,
    hops: relayHops(pod),
    hopCount: pod.hopCount,
    relayer: findRelayer(pod, list),
    loraRssi: pod.loraRssi,
    loraSnr: pod.loraSnr,
    receivedAt: pod.receivedAt,
    seenAt: Number.isFinite(nowMs) ? nowMs : undefined,
  }));

  return {
    entries: [...newEntries, ...state.entries].slice(0, MAX_ENTRIES),
    seenKeys: [...state.seenKeys, ...fresh.map(packetKey)].slice(-MAX_SEEN_KEYS),
    letters,
  };
}

/** "Pod A" for a nodeId; the raw nodeId (or "Pod ?") when it has no letter yet. */
export function podLabel(state, nodeId) {
  const letter = state?.letters?.[nodeId];
  if (letter) return `Pod ${letter}`;
  return nodeId ? `Pod ${nodeId}` : "Pod ?";
}
