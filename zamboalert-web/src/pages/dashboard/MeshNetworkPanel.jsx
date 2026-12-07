import { useEffect, useState } from "react";
import { fmtTime, formatPing, useNow } from "./dashboardData";
import { findRelayer, podLabel, relayHops } from "./meshRelay";

const VIEW_W = 800;
const VIEW_H = 360;
const GW_Y = 60;
const POD_Y = 240;
const POD_R = 22;
const STALE_MS = 30000;
const PACKET_ANIM_MS = 2500;

const COLOR_DIRECT = "#334155"; // slate-700
const COLOR_RELAY = "#d97706"; // amber-600
const COLOR_UNKNOWN = "#94a3b8"; // slate-400

function usePrefersReducedMotion() {
  const query = "(prefers-reduced-motion: reduce)";
  const [reduced, setReduced] = useState(
    () => typeof window !== "undefined" && !!window.matchMedia && window.matchMedia(query).matches,
  );
  useEffect(() => {
    if (typeof window === "undefined" || !window.matchMedia) return undefined;
    const mql = window.matchMedia(query);
    const onChange = () => setReduced(mql.matches);
    mql.addEventListener?.("change", onChange);
    return () => mql.removeEventListener?.("change", onChange);
  }, []);
  return reduced;
}

// Stable ref callback (module scope) so React calls it once per dot, on mount,
// not on every 1 s re-render.
const startMotion = (el) => el?.beginElement?.();

const letterOf = (meshState, nodeId) => meshState?.letters?.[nodeId] || "?";

const fmtNum = (v) => (typeof v === "number" && Number.isFinite(v) ? v : "--");

function fmtLogTime(iso) {
  const d = iso ? new Date(iso) : null;
  return d && !Number.isNaN(d.getTime()) ? fmtTime(d) : "--";
}

function hopsText(hops) {
  return `${hops} hop${hops === 1 ? "" : "s"}`;
}

/** Route summary for one pod/packet: kind drives colour + line style. */
function describeRoute(hops, relayer, meshState) {
  if (hops === null) return { kind: "unknown", text: "Unknown" };
  if (hops === 0) return { kind: "direct", text: "Direct" };
  if (relayer) {
    // With more than one hop the packet names only the LAST relaying pod.
    const via = hops > 1 ? ", last via" : " via";
    return {
      kind: "relayed",
      text: `Relayed · ${hopsText(hops)}${via} ${podLabel(meshState, relayer.nodeId)}${relayer.inferred ? " (inferred)" : ""}`,
    };
  }
  return { kind: "relayed", text: `Relayed · ${hopsText(hops)}` };
}

const BADGE_CLASS = {
  direct: "bg-emerald-50 text-emerald-800 border-emerald-200",
  relayed: "bg-amber-50 text-amber-800 border-amber-200",
  unknown: "bg-slate-100 text-slate-700 border-slate-200",
};

// Label with a white halo so it stays legible over lines.
function LineLabel({ x, y, children, color = "#334155" }) {
  return (
    <text
      x={x}
      y={y}
      textAnchor="middle"
      fontSize="12"
      fontWeight="600"
      fill={color}
      stroke="#ffffff"
      strokeWidth="4"
      paintOrder="stroke"
      strokeLinejoin="round"
    >
      {children}
    </text>
  );
}

function MeshDiagram({ pods, meshState, now, reducedMotion }) {
  const gatewayIds = [...new Set(pods.map((p) => p.gatewayId || "unknown"))].sort();
  const gwPos = {};
  gatewayIds.forEach((id, i) => {
    gwPos[id] = { x: (VIEW_W * (i + 1)) / (gatewayIds.length + 1), y: GW_Y };
  });

  const sortedPods = [...pods].sort((a, b) =>
    letterOf(meshState, a.nodeId).localeCompare(letterOf(meshState, b.nodeId), undefined, { numeric: true }) ||
    String(a.nodeId).localeCompare(String(b.nodeId)),
  );
  const podPos = {};
  sortedPods.forEach((p, i) => {
    podPos[p.nodeId] = { x: (VIEW_W * (i + 1)) / (sortedPods.length + 1), y: POD_Y };
  });

  const nowMs = now.getTime();
  const routes = sortedPods.map((pod) => {
    const hops = relayHops(pod);
    const relayer = findRelayer(pod, pods);
    const from = podPos[pod.nodeId];
    const gw = gwPos[pod.gatewayId || "unknown"];
    const relayerPos = relayer ? podPos[relayer.nodeId] : null;
    const receivedMs = Date.parse(pod.receivedAt);
    const stale = !Number.isFinite(receivedMs) || nowMs - receivedMs > STALE_MS;

    let lineD;
    let motionD;
    let labelX;
    let labelY;
    let label;
    let color;
    let dash;
    if (hops === null) {
      lineD = `M ${from.x} ${from.y - POD_R} L ${gw.x} ${gw.y + 18}`;
      motionD = lineD;
      color = COLOR_UNKNOWN;
      dash = "2 5";
      label = "hops unknown";
      labelX = (from.x + gw.x) / 2;
      labelY = (from.y + gw.y) / 2;
    } else if (hops === 0) {
      lineD = `M ${from.x} ${from.y - POD_R} L ${gw.x} ${gw.y + 18}`;
      motionD = lineD;
      color = COLOR_DIRECT;
      dash = undefined;
      label = `${fmtNum(pod.loraRssi)} dBm · SNR ${fmtNum(pod.loraSnr)}`;
      labelX = (from.x + gw.x) / 2;
      labelY = (from.y + gw.y) / 2;
    } else if (relayerPos) {
      // Arc above the pod row from the origin pod to its (last) relayer.
      const cx = (from.x + relayerPos.x) / 2;
      const cy = POD_Y - 80;
      lineD = `M ${from.x} ${from.y - POD_R} Q ${cx} ${cy} ${relayerPos.x} ${relayerPos.y - POD_R}`;
      motionD = `${lineD} L ${gw.x} ${gw.y + 18}`;
      color = COLOR_RELAY;
      dash = "6 5";
      label = relayer.inferred ? "relay · inferred" : hops > 1 ? `${hopsText(hops)} · last relay` : "relay";
      labelX = cx;
      labelY = (POD_Y - POD_R + cy) / 2 - 2;
    } else {
      lineD = `M ${from.x} ${from.y - POD_R} L ${gw.x} ${gw.y + 18}`;
      motionD = lineD;
      color = COLOR_RELAY;
      dash = "6 5";
      label = `${hopsText(hops)} via mesh`;
      labelX = (from.x + gw.x) / 2;
      labelY = (from.y + gw.y) / 2;
    }

    const latest = meshState.entries.find((e) => e.nodeId === pod.nodeId);
    const seenMs = latest ? latest.seenAt ?? Date.parse(latest.receivedAt) : NaN;
    const animate = !reducedMotion && latest && Number.isFinite(seenMs) && nowMs - seenMs < PACKET_ANIM_MS;

    return { pod, hops, relayer, stale, lineD, motionD, labelX, labelY, label, color, dash, latest, animate };
  });

  const ariaLabel = [
    `${gatewayIds.length === 1 ? "Gateway" : "Gateways"} ${gatewayIds.join(", ")}.`,
    ...routes.map((r) => {
      const name = podLabel(meshState, r.pod.nodeId);
      const route = describeRoute(r.hops, r.relayer, meshState).text;
      return `${name} (${r.pod.nodeId}): ${route}${r.stale ? ", last seen over 30 s ago" : ""}.`;
    }),
  ].join(" ");

  return (
    <svg viewBox={`0 0 ${VIEW_W} ${VIEW_H}`} width="100%" role="img" aria-label={ariaLabel} className="block">
      {/* Links */}
      {routes.map((r) => (
        <g key={`link-${r.pod.nodeId}`} opacity={r.stale ? 0.4 : 1}>
          <path d={r.lineD} fill="none" stroke={r.color} strokeWidth="2.5" strokeDasharray={r.dash} strokeLinecap="round" />
          <LineLabel x={r.labelX} y={r.labelY} color={r.hops === null ? "#475569" : r.hops === 0 ? "#334155" : "#b45309"}>
            {r.label}
          </LineLabel>
        </g>
      ))}

      {/* Packet dots */}
      {routes
        .filter((r) => r.animate)
        .map((r) => (
          <circle key={`pkt-${r.latest.key}`} r="6" fill={r.color} stroke="#ffffff" strokeWidth="2">
            {/* SMIL begin times count from when the <svg> loaded, so begin="0s" on a dot
                added later is already over. Start each dot explicitly when it mounts. */}
            <animateMotion
              ref={startMotion}
              begin="indefinite"
              dur="1.4s"
              fill="freeze"
              repeatCount="1"
              path={r.motionD}
            />
          </circle>
        ))}

      {/* Gateways */}
      {gatewayIds.map((id) => {
        const { x, y } = gwPos[id];
        return (
          <g key={`gw-${id}`}>
            <rect x={x - 70} y={y - 18} width="140" height="36" rx="10" fill="#0f172a" />
            <text x={x} y={y - 1} textAnchor="middle" fontSize="13" fontWeight="800" fill="#ffffff">
              GW
            </text>
            <text x={x} y={y + 12} textAnchor="middle" fontSize="10" fill="#e2e8f0">
              {id}
            </text>
          </g>
        );
      })}

      {/* Pods */}
      {routes.map((r) => {
        const { x, y } = podPos[r.pod.nodeId];
        return (
          <g key={`pod-${r.pod.nodeId}`} opacity={r.stale ? 0.4 : 1}>
            <circle cx={x} cy={y} r={POD_R} fill="#ffffff" stroke="#334155" strokeWidth="2.5" />
            <text x={x} y={y + 6} textAnchor="middle" fontSize="16" fontWeight="800" fill="#0f172a">
              {letterOf(meshState, r.pod.nodeId)}
            </text>
            <text x={x} y={y + POD_R + 18} textAnchor="middle" fontSize="12" fontWeight="700" fill="#334155">
              {r.pod.nodeId}
            </text>
            <text x={x} y={y + POD_R + 34} textAnchor="middle" fontSize="11" fill="#64748b">
              {formatPing(r.pod.receivedAt, now)}
              {!r.pod.fix ? " · no GPS" : ""}
            </text>
          </g>
        );
      })}
    </svg>
  );
}

function StatTile({ label, value }) {
  return (
    <div className="border border-slate-200 rounded-2xl p-3">
      <p className="text-[11px] font-bold uppercase tracking-wide text-slate-500">{label}</p>
      <p className="text-2xl font-extrabold text-slate-900 mt-1">{value}</p>
    </div>
  );
}

export default function MeshNetworkPanel({ pods = [], meshState }) {
  const now = useNow();
  const reducedMotion = usePrefersReducedMotion();
  const state = meshState || { entries: [], seenKeys: [], letters: {} };

  const hopsList = pods.map(relayHops);
  const directCount = hopsList.filter((h) => h === 0).length;
  const relayedCount = hopsList.filter((h) => h !== null && h > 0).length;

  return (
    <div className="flex-1 bg-white rounded-2xl border border-slate-200 shadow-sm p-6 overflow-y-auto custom-scrollbar">
      <div className="mb-6">
        <h2 className="text-base font-extrabold text-slate-900 tracking-tight">Mesh Network</h2>
        <p className="text-xs text-slate-500 mt-0.5">LoRa relay paths between the gateway and pods · updates every 3 s</p>
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-5 gap-4">
        <div className="lg:col-span-3 border border-slate-200 rounded-2xl p-4">
          {pods.length === 0 ? (
            <div className="h-full min-h-[240px] flex items-center justify-center text-center text-sm text-slate-500 px-6">
              Waiting for pod telemetry. Pods appear here once the gateway forwards a packet.
            </div>
          ) : (
            <MeshDiagram pods={pods} meshState={state} now={now} reducedMotion={reducedMotion} />
          )}
        </div>

        <div className="lg:col-span-2 space-y-4">
          <div className="grid grid-cols-3 gap-3">
            <StatTile label="Live pods" value={pods.length} />
            <StatTile label="Direct" value={directCount} />
            <StatTile label="Relayed" value={relayedCount} />
          </div>

          <div className="border border-slate-200 rounded-2xl p-4">
            <p className="text-[11px] font-bold uppercase tracking-wide text-slate-500 mb-3">Legend</p>
            <ul className="space-y-2 text-xs text-slate-700">
              <li className="flex items-center gap-3">
                <svg width="40" height="8" aria-hidden="true">
                  <line x1="2" y1="4" x2="38" y2="4" stroke={COLOR_DIRECT} strokeWidth="2.5" strokeLinecap="round" />
                </svg>
                Direct to gateway
              </li>
              <li className="flex items-center gap-3">
                <svg width="40" height="8" aria-hidden="true">
                  <line x1="2" y1="4" x2="38" y2="4" stroke={COLOR_RELAY} strokeWidth="2.5" strokeDasharray="6 5" strokeLinecap="round" />
                </svg>
                Relayed through the mesh
              </li>
              <li className="flex items-center gap-3">
                <svg width="40" height="8" aria-hidden="true">
                  <line x1="2" y1="4" x2="38" y2="4" stroke={COLOR_UNKNOWN} strokeWidth="2.5" strokeDasharray="2 5" strokeLinecap="round" />
                </svg>
                Hops unknown
              </li>
              <li className="flex items-start gap-3">
                <span className="shrink-0 w-10 text-center font-semibold text-amber-700">inferred</span>
                <span>Relaying pod guessed from the live pods: the relay ran older pod firmware that does not report itself</span>
              </li>
            </ul>
          </div>

          <p className="text-xs text-slate-500">
            Packets carry the origin pod, hops left (starts at 4) and the pod that last relayed them. If a relay runs older
            firmware that does not report itself, the relaying pod is inferred when exactly two pods are live. The gateway
            forwards only the first copy of each packet, so a pod within gateway range always shows Direct; to demo
            relaying, place Pod B out of gateway range but within Pod A&apos;s range.
          </p>
        </div>
      </div>

      <div className="mt-6">
        <h3 className="text-sm font-extrabold text-slate-900 tracking-tight mb-2">Packet log</h3>
        <div className="overflow-x-auto border border-slate-200 rounded-2xl">
          <table className="w-full text-xs text-left">
            <thead className="bg-slate-50 text-slate-600 uppercase tracking-wide text-[11px]">
              <tr>
                <th scope="col" className="px-3 py-2 font-bold">Time</th>
                <th scope="col" className="px-3 py-2 font-bold">Pod</th>
                <th scope="col" className="px-3 py-2 font-bold">Route</th>
                <th scope="col" className="px-3 py-2 font-bold">Hops left</th>
                <th scope="col" className="px-3 py-2 font-bold">Signal at gateway</th>
                <th scope="col" className="px-3 py-2 font-bold">Seq</th>
                <th scope="col" className="px-3 py-2 font-bold">Type</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100 text-slate-700">
              {state.entries.length === 0 ? (
                <tr>
                  <td colSpan={7} className="px-3 py-4 text-center text-slate-500">
                    No packets yet this session.
                  </td>
                </tr>
              ) : (
                state.entries.map((entry) => {
                  const route = describeRoute(entry.hops, entry.relayer, state);
                  return (
                    <tr key={entry.key}>
                      <td className="px-3 py-2 whitespace-nowrap font-mono">{fmtLogTime(entry.receivedAt)}</td>
                      <td className="px-3 py-2 whitespace-nowrap">
                        {podLabel(state, entry.nodeId)} · <span className="font-mono">{entry.nodeId}</span>
                      </td>
                      <td className="px-3 py-2">
                        <span className={`inline-block px-2 py-0.5 rounded-full border font-semibold ${BADGE_CLASS[route.kind]}`}>
                          {route.text}
                        </span>
                      </td>
                      <td className="px-3 py-2">{fmtNum(entry.hopCount)}</td>
                      <td className="px-3 py-2 whitespace-nowrap">
                        {fmtNum(entry.loraRssi)} dBm / {fmtNum(entry.loraSnr)} dB
                        {entry.hops !== null && entry.hops > 0 && <span className="text-slate-500"> (last hop)</span>}
                      </td>
                      <td className="px-3 py-2 font-mono">{fmtNum(entry.seq)}</td>
                      <td className="px-3 py-2">
                        {entry.msgType === 1 ? <span className="font-bold text-red-700">SOS</span> : "Telemetry"}
                      </td>
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
}
