import { useState } from "react";
import {
  AlertTriangle,
  ChevronRight,
  Compass,
  Download,
  Eye,
  Home,
  Megaphone,
  MessageSquare,
  Printer,
  RefreshCw,
  ShieldAlert,
  ShieldCheck,
  Trash2,
} from "lucide-react";
import RescuerReviewModal from "../../components/RescuerReviewModal";
import ConfirmDeleteRescuerModal from "../../components/ConfirmDeleteRescuerModal";
import ConfirmClearVictimsModal from "../../components/ConfirmClearVictimsModal";
import SettingsPage from "../settings/SettingsPage";
import { fmtTime, formatAlertLocation, formatPing } from "./dashboardData";
import { TacticalMap, PingDot, StatusBadge, RescuerBadge, FieldVictimStatusChip } from "./DashboardMap";
import {
  BROADCAST_AUDIENCES,
  BroadcastModal,
  MessageRescuerModal,
  DispatchModal,
} from "./DashboardModals";
import { apiFetch, downloadFile } from "./dashboardApi";
import MeshNetworkPanel from "./MeshNetworkPanel";
import { hazardLabel } from "./broadcastHazards";
import { positionOf } from "./backupCalls";
import { BackupCallsTab, BackupMapPanel, CloseBackupCallModal, SendRescuerModal } from "./BackupCallsView";

// Phones list a broadcast for 24 hours (GET /api/broadcasts/inbox).
const BROADCAST_INBOX_MS = 24 * 60 * 60 * 1000;

const PRIORITY_BADGE = {
  emergency: "bg-red-50 text-red-700 border-red-200",
  advisory: "bg-amber-50 text-amber-700 border-amber-200",
  info: "bg-sky-50 text-sky-700 border-sky-200",
};

// SQLite CURRENT_TIMESTAMP is UTC "YYYY-MM-DD HH:MM:SS" with no zone marker.
function parseServerTime(value) {
  if (!value) return null;
  const date = new Date(`${String(value).replace(" ", "T")}Z`);
  return Number.isNaN(date.getTime()) ? null : date;
}

export default function DashboardContent({
  now,
  alerts,
  rescuers,
  casualtyLogs,
  rescuerReports = [],
  fetchRescuerReports,
  broadcasts = [],
  incidents,
  pods = [],
  backupCalls = [],
  fetchBackupCalls,
  handleSendBackup,
  handleCloseBackup,
  meshState,
  selectedAlert,
  setSelectedAlert,
  selectedCasualtyId,
  setSelectedCasualtyId,
  dispatchTarget,
  setDispatchTarget,
  showCallRescuerModal,
  setShowCallRescuerModal,
  activeTab,
  setActiveTab,
  isSidebarCollapsed,
  setIsSidebarCollapsed,
  isMobileSidebarOpen,
  setIsMobileSidebarOpen,
  isFetchingCasualties,
  isFetchingBroadcasts,
  isFetchingIncidents,
  isFetchingRescuers,
  handleDispatch,
  handleResolve,
  fetchCasualtyLogs,
  fetchBroadcasts,
  fetchRescuers,
  fetchIncidents,
  navGroups,
  pendingApprovals,
  unassignedAlerts,
}) {
  const currentTitle = {
    map: "Tactical Command Map",
    mesh: "Mesh Network",
    alerts: "SOS Emergency Stream",
    backup: "Backup Calls",
    broadcasts: "Broadcast Log",
    units: "Units & Barangay Tanods",
    reports: "BDRRMO Incident Reports & Analytics",
    victims: "Victims Database & Casualty Logs",
    approvals: "Rescuer Verification Approvals",
    settings: "System Settings & Configuration",
  }[activeTab] || "Operations Dashboard";

  const activeTabMeta = navGroups.flatMap((group) => group.items).find((tab) => tab.id === activeTab);
  const ActiveTabIcon = activeTabMeta?.icon;
  const [reviewRescuer, setReviewRescuer] = useState(null);
  const [showBroadcast, setShowBroadcast] = useState(false);

  // Backup calls: where the map should fly to, and the call being sent to or closed.
  const [backupFocus, setBackupFocus] = useState(null);
  const [sendBackupCall, setSendBackupCall] = useState(null);
  const [closeBackupCall, setCloseBackupCall] = useState(null);

  const showBackupOnMap = (call) => {
    const at = positionOf(call.caller);
    if (!at) return;
    setSelectedAlert(null);
    setSelectedCasualtyId(null);
    setBackupFocus(at);
    setActiveTab("map");
  };

  const openSendBackup = (call) => {
    fetchRescuers(); // assignments and positions as they are now
    setSendBackupCall(call);
  };

  const handleApproveRescuer = async (dbId) => {
    await apiFetch(`/api/rescuers/verify/${dbId}`, { method: "POST" });
    setReviewRescuer(null);
    fetchRescuers();
  };

  const [deleteTarget, setDeleteTarget] = useState(null);

  const handleRejectRescuer = (dbId) => {
    const match =
      (reviewRescuer && reviewRescuer.dbId === dbId ? reviewRescuer : null) ||
      (pendingApprovals || []).find((r) => r.dbId === dbId) ||
      (rescuers || []).find((r) => r.dbId === dbId);
    setDeleteTarget({ dbId, name: match?.name || "", email: match?.email || "" });
  };

  const confirmDeleteRescuer = async () => {
    if (!deleteTarget) return;
    let response;
    try {
      response = await apiFetch(`/api/rescuers/${deleteTarget.dbId}`, { method: "DELETE" });
    } catch {
      throw new Error("Failed to connect to backend server.");
    }
    if (!response.ok) {
      const data = await response.json().catch(() => ({}));
      throw new Error(data.message || "Failed to delete rescuer account.");
    }
    setDeleteTarget(null);
    setReviewRescuer(null);
    fetchRescuers();
  };

  const renderMapStatus = () => {
    const activeSos = alerts.filter((alert) => alert.status !== "resolved");
    // SOS without a GPS fix has no marker, so the chip is its only trace on this tab.
    const withoutLocation = activeSos.filter((alert) => alert.lat == null || alert.lng == null).length;

    return (
      <>
        {activeSos.length > 0 && (
          <button
            type="button"
            onClick={() => setActiveTab("alerts")}
            title="Open SOS Stream"
            className="pointer-events-auto min-h-[48px] px-4 bg-red-700 hover:bg-red-800 text-white text-xs font-bold font-mono rounded-xl shadow-md flex items-center gap-2 cursor-pointer"
          >
            <AlertTriangle size={16} />
            <span>
              {activeSos.length} SOS{withoutLocation > 0 ? ` · ${withoutLocation} no location` : ""}
            </span>
            <ChevronRight size={14} />
          </button>
        )}
        <div className="pointer-events-auto min-h-[34px] px-3 bg-white/95 backdrop-blur-md rounded-xl border border-slate-200/80 shadow-md text-[11px] font-mono text-slate-600 flex items-center gap-2">
          <PingDot active={pods.length > 0} />
          <span>
            {pods.length > 0 ? `${pods.length} live pod${pods.length === 1 ? "" : "s"}` : "Waiting for live telemetry"}
          </span>
        </div>
      </>
    );
  };

  const renderQuickOperations = () => (
    <div role="group" aria-label="Quick Operations" className="pointer-events-auto flex items-center gap-2 p-1.5 bg-white/95 backdrop-blur-md rounded-2xl border border-slate-200/80 shadow-lg">
      <MapAction icon={MessageSquare} label="Message Rescuer" onClick={() => setShowCallRescuerModal(true)} className="bg-slate-800 hover:bg-slate-900 text-white" />
      <MapAction icon={Megaphone} label="Broadcast Log" title="Open the Broadcast Log" onClick={() => setActiveTab("broadcasts")} className="bg-slate-50 hover:bg-slate-100 border border-slate-200 text-slate-700" />
    </div>
  );

  const renderMapTab = () => (
    <main className="flex-1 min-w-0 relative bg-white rounded-2xl border border-slate-200 shadow-sm overflow-hidden">
      <div className="absolute inset-0">
        {/* Map rendering is kept in the extracted map module. */}
        <TacticalMap
          alerts={alerts}
          rescuers={rescuers}
          casualties={casualtyLogs}
          fieldReports={rescuerReports}
          pods={pods}
          selected={selectedAlert}
          onSelect={(id) => {
            setSelectedAlert((previous) => (previous === id ? null : id));
            setSelectedCasualtyId(null);
          }}
          selectedCasualtyId={selectedCasualtyId}
          onSelectCasualty={(id) => {
            setSelectedCasualtyId((previous) => (previous === id ? null : id));
            setSelectedAlert(null);
          }}
          onDispatchToTarget={handleDispatch}
          onRequestDispatch={setDispatchTarget}
          onResolve={handleResolve}
          backupCalls={backupCalls}
          backupFocus={backupFocus}
          onBackupFocused={() => setBackupFocus(null)}
          statusSlot={renderMapStatus()}
          actionSlot={renderQuickOperations()}
          backupSlot={
            backupCalls.length > 0 && (
              <BackupMapPanel calls={backupCalls} onShowOnMap={showBackupOnMap} onOpenTab={() => setActiveTab("backup")} />
            )
          }
        />
      </div>
    </main>
  );

  const renderAlertsTab = () => (
    <div className="flex-1 bg-white rounded-2xl border border-slate-200 shadow-sm p-6 overflow-y-auto custom-scrollbar">
      <div className="flex items-center justify-between mb-6">
        <div>
          <h2 className="text-base font-extrabold text-slate-900 tracking-tight">SOS Emergency Stream</h2>
          <p className="text-xs text-slate-500 mt-0.5">Real-time distress signals from mobile apps & emergency radio beacons</p>
        </div>
        <button onClick={() => setActiveTab("map")} className="px-4 py-2 bg-red-700 hover:bg-red-800 text-white text-xs font-bold rounded-xl transition-all cursor-pointer flex items-center gap-2">
          <Compass size={14} />
          <span>View on Map</span>
        </button>
      </div>

      <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4">
        {alerts.map((alert) => (
          <div key={alert.id} className="bg-white border border-slate-200 rounded-2xl p-5 shadow-xs flex flex-col justify-between space-y-4 hover:shadow-md transition-shadow">
            <div className="space-y-2">
              <div className="flex items-center justify-between">
                <span className={`font-mono font-bold text-sm ${alert.status === "resolved" ? "text-emerald-700" : "text-red-700"}`}>{alert.id}</span>
                <StatusBadge status={alert.status} dispatchStatus={alert.dispatchStatus} assignedTo={alert.assignedTo} />
              </div>
              <div className="text-base font-bold text-slate-900">{alert.name}</div>
              <div className="text-xs text-slate-500">{alert.zone} · {formatAlertLocation(alert)}</div>
              {alert.message && (
                <div className="text-xs text-slate-700 bg-slate-50 p-3 rounded-xl border border-slate-100 italic">“{alert.message}”</div>
              )}
            </div>
            <div className="pt-3 border-t border-slate-100 flex items-center justify-end">
              {alert.status === "unassigned" ? (
                <button onClick={() => setDispatchTarget(alert)} className="px-4 py-2 bg-red-700 hover:bg-red-800 text-white font-bold text-xs rounded-xl transition-colors cursor-pointer">Dispatch</button>
              ) : alert.status === "resolved" ? (
                <span className="px-4 py-2 text-emerald-700 font-bold text-xs">Resolved</span>
              ) : (
                <button onClick={() => handleResolve(alert.id)} className="px-4 py-2 bg-emerald-600 hover:bg-emerald-700 text-white font-bold text-xs rounded-xl transition-colors cursor-pointer">Resolve</button>
              )}
            </div>
          </div>
        ))}
      </div>
    </div>
  );

  const renderBroadcastsTab = () => {
    const dayAgo = now.getTime() - BROADCAST_INBOX_MS;
    const inInbox = (b) => (parseServerTime(b.created_at)?.getTime() ?? 0) >= dayAgo;
    return (
      <div className="flex-1 bg-white rounded-2xl border border-slate-200 shadow-sm p-6 overflow-y-auto custom-scrollbar">
        <div className="flex flex-wrap items-center justify-between gap-3 mb-6">
          <div>
            <h2 className="text-base font-extrabold text-slate-900 tracking-tight">Broadcast Log</h2>
            <p className="text-xs text-slate-500 mt-0.5">Every broadcast sent to rescuer and citizen phones. Phones show a broadcast for 24 hours.</p>
          </div>
          <div className="flex gap-2">
            <button onClick={() => setShowBroadcast(true)} className="px-4 py-2 bg-red-700 hover:bg-red-800 text-white text-xs font-bold rounded-xl transition-all cursor-pointer flex items-center gap-2">
              <Megaphone size={13} />
              <span>New Broadcast</span>
            </button>
            <button onClick={fetchBroadcasts} disabled={isFetchingBroadcasts} className="px-4 py-2 bg-slate-100 hover:bg-slate-200 text-slate-700 text-xs font-bold rounded-xl transition-all cursor-pointer flex items-center gap-2">
              <RefreshCw size={13} className={isFetchingBroadcasts ? "animate-spin" : ""} />
              <span>Refresh</span>
            </button>
          </div>
        </div>

        <div className="grid grid-cols-2 lg:grid-cols-4 gap-4 mb-6">
          <StatCard label="Total Sent" value={broadcasts.length} tone="slate" />
          <StatCard label="Emergency" value={broadcasts.filter((b) => b.priority === "emergency").length} tone="amber" />
          <StatCard label="Advisory / Info" value={broadcasts.filter((b) => b.priority !== "emergency").length} tone="sky" />
          <StatCard label="On Phones Now" value={broadcasts.filter(inInbox).length} tone="emerald" />
        </div>

        <div className="border border-slate-200 rounded-xl overflow-x-auto">
          <table className="w-full text-left text-xs border-collapse">
            <thead className="bg-slate-50 border-b border-slate-200 text-slate-600 uppercase font-mono font-bold text-[10px]">
              <tr>
                <th className="p-3.5 pl-4">Sent</th>
                <th className="p-3.5">Type</th>
                <th className="p-3.5">Priority</th>
                <th className="p-3.5">Audience</th>
                <th className="p-3.5">Message</th>
                <th className="p-3.5">Sent By</th>
                <th className="p-3.5">Phone Inbox</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {broadcasts.length === 0 ? (
                <tr><td colSpan="7" className="p-8 text-center text-slate-400 italic">No broadcasts sent yet. Use New Broadcast to send one.</td></tr>
              ) : (
                broadcasts.map((b) => {
                  const sentAt = parseServerTime(b.created_at);
                  const live = inInbox(b);
                  return (
                    <tr key={b.id} className="hover:bg-slate-50/80 transition-colors align-top">
                      <td className="p-3.5 pl-4 font-mono text-slate-700 whitespace-nowrap">
                        {sentAt ? sentAt.toLocaleString("en-PH", { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit", hour12: false }) : "--"}
                      </td>
                      <td className="p-3.5 font-semibold text-slate-700 whitespace-nowrap">{hazardLabel(b.hazard)}</td>
                      <td className="p-3.5">
                        <span className={`px-2.5 py-0.5 rounded-full text-[10px] font-bold uppercase border ${PRIORITY_BADGE[b.priority] || PRIORITY_BADGE.info}`}>{b.priority}</span>
                      </td>
                      <td className="p-3.5 font-semibold text-slate-600 whitespace-nowrap">
                        {BROADCAST_AUDIENCES.find((a) => a.value === b.audience)?.label || b.audience}
                      </td>
                      <td className="p-3.5 text-slate-900 max-w-md break-words">{b.message}</td>
                      <td className="p-3.5 font-mono text-slate-500 whitespace-nowrap">{b.created_by || "--"}</td>
                      <td className="p-3.5 whitespace-nowrap">
                        {live ? (
                          <span className="px-2.5 py-0.5 rounded-full text-[10px] font-bold uppercase bg-emerald-50 text-emerald-700 border border-emerald-200">Showing</span>
                        ) : (
                          <span className="px-2.5 py-0.5 rounded-full text-[10px] font-bold uppercase bg-slate-50 text-slate-500 border border-slate-200">Expired</span>
                        )}
                      </td>
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>
        </div>
      </div>
    );
  };

  const renderUnitsTab = () => (
    <div className="flex-1 bg-white rounded-2xl border border-slate-200 shadow-sm p-6 overflow-y-auto custom-scrollbar">
      <div className="flex items-center justify-between mb-6">
        <div>
          <h2 className="text-base font-extrabold text-slate-900 tracking-tight">Units & Barangay Tanods Management</h2>
          <p className="text-xs text-slate-500 mt-0.5">Field volunteer units, zone assignments, and real-time statuses</p>
        </div>
        <button onClick={fetchRescuers} disabled={isFetchingRescuers} className="px-4 py-2 bg-slate-100 hover:bg-slate-200 text-slate-700 text-xs font-bold rounded-xl transition-all cursor-pointer flex items-center gap-2">
          <RefreshCw size={13} className={isFetchingRescuers ? "animate-spin" : ""} />
          <span>Sync Units</span>
        </button>
      </div>

      <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4">
        {rescuers.map((rescuer) => (
          <div key={rescuer.id} className="bg-white border border-slate-200 rounded-2xl p-5 shadow-xs flex flex-col justify-between space-y-3">
            <div>
              <div className="flex items-center justify-between">
                <span className="font-mono font-bold text-xs text-red-700">{rescuer.id}</span>
                <RescuerBadge status={rescuer.status} />
              </div>
              <div className="text-base font-bold text-slate-900 mt-1">{rescuer.name}</div>
              <div className="text-xs text-slate-500 font-mono mt-0.5">{rescuer.unit}</div>
              <div className="text-xs text-slate-600 mt-2"><strong>Assigned Zone:</strong> {rescuer.assignedZone}</div>
              <div className="text-xs text-slate-600 font-mono mt-1">📍 {rescuer.lat && rescuer.lng ? `${rescuer.lat}, ${rescuer.lng}` : "No location yet"}</div>
            </div>
            <div className="pt-3 border-t border-slate-100 flex items-center justify-between text-xs font-mono text-slate-500">
              <span>Ping: {formatPing(rescuer.locationUpdatedAt, now)}</span>
            </div>
          </div>
        ))}
      </div>
    </div>
  );

  const renderReportsTab = () => (
    <div className="flex-1 bg-white rounded-2xl border border-slate-200 shadow-sm p-6 overflow-y-auto custom-scrollbar">
      <div className="flex flex-wrap items-center justify-between gap-3 mb-5">
        <p className="text-xs text-slate-500">Historical disaster events, response times, and evacuation records</p>
        <div className="flex gap-2">
          <button onClick={() => downloadFile("/api/incidents/export", "incident-reports.csv").catch((e) => console.error(e))} className="px-4 py-2 bg-emerald-700 hover:bg-emerald-800 text-white text-xs font-bold rounded-xl transition-all cursor-pointer flex items-center gap-2">
            <Download size={13} />
            <span>Export CSV</span>
          </button>
          <button onClick={() => window.print()} className="px-4 py-2 bg-slate-100 hover:bg-slate-200 text-slate-700 text-xs font-bold rounded-xl transition-all cursor-pointer flex items-center gap-2">
            <Printer size={13} />
            <span>Print Report</span>
          </button>
        </div>
      </div>

      <div className="grid grid-cols-2 lg:grid-cols-5 gap-4 mb-6">
        <StatCard label="Recorded Events" value={incidents.length} tone="slate" />
        <StatCard
          label="Avg Response"
          value={
            incidents.length
              ? `${(
                  incidents.reduce((total, item) => total + (Number(item.avg_response_time_mins) || 0), 0) /
                  incidents.length
                ).toFixed(1)}m`
              : "--"
          }
          tone="emerald"
        />
        <StatCard label="Total Rescued" value={incidents.reduce((sum, item) => sum + (item.total_rescued || 0), 0)} tone="sky" />
        <StatCard label="Casualties" value={incidents.reduce((sum, item) => sum + (item.casualties_count || 0), 0)} tone="purple" />
        <StatCard label="Rescuer Logs" value={rescuerReports.length} tone="amber" />
      </div>

      <div className="border border-slate-200 rounded-xl overflow-hidden">
        <table className="w-full text-left text-xs border-collapse">
          <thead className="bg-slate-50 border-b border-slate-200 text-slate-600 uppercase font-mono font-bold text-[10px]">
            <tr>
              <th className="p-3.5 pl-4">Event Title</th>
              <th className="p-3.5">Disaster Type</th>
              <th className="p-3.5">Date Occurred</th>
              <th className="p-3.5">Water Level</th>
              <th className="p-3.5">Rescued</th>
              <th className="p-3.5">Response Time</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-slate-100">
            {incidents.length === 0 ? (
              <tr><td colSpan="6" className="p-8 text-center text-slate-400 italic">No disaster records logged yet.</td></tr>
            ) : (
              incidents.map((incident) => (
                <tr key={incident.id} className="hover:bg-slate-50/80 transition-colors">
                  <td className="p-3.5 pl-4 font-bold text-slate-900">{incident.title}</td>
                  <td className="p-3.5 font-semibold text-red-700">{incident.disaster_type}</td>
                  <td className="p-3.5 font-mono text-slate-500">{incident.date_occurred}</td>
                  <td className="p-3.5 font-mono">{incident.water_level_m}m</td>
                  <td className="p-3.5 font-mono text-emerald-700 font-bold">{incident.total_rescued}</td>
                  <td className="p-3.5 font-mono">{incident.avg_response_time_mins} mins</td>
                </tr>
              ))
            )}
          </tbody>
        </table>
      </div>

      <div className="flex items-center justify-between mt-6 mb-3">
        <div>
          <h3 className="text-sm font-extrabold text-slate-900 tracking-tight">Rescuer Field Logs</h3>
          <p className="text-xs text-slate-500 mt-0.5">
            Logs sent live from rescuer phones · {rescuerReports.length} total · {rescuerReports
              .filter((l) => l.log_type === "casualty_count")
              .reduce((sum, l) => sum + (l.casualty_count || 0), 0)} casualties reported
          </p>
        </div>
        <button onClick={fetchRescuerReports} className="px-3 py-1.5 bg-slate-100 hover:bg-slate-200 text-slate-700 text-xs font-bold rounded-xl transition-all cursor-pointer flex items-center gap-2">
          <RefreshCw size={13} />
          <span>Refresh</span>
        </button>
      </div>
      <div className="border border-slate-200 rounded-xl overflow-hidden">
        <table className="w-full text-left text-xs border-collapse">
          <thead className="bg-slate-50 border-b border-slate-200 text-slate-600 uppercase font-mono font-bold text-[10px]">
            <tr>
              <th className="p-3.5 pl-4">Time</th>
              <th className="p-3.5">Rescuer</th>
              <th className="p-3.5">Type</th>
              <th className="p-3.5">Disaster</th>
              <th className="p-3.5">Details</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-slate-100">
            {rescuerReports.length === 0 ? (
              <tr><td colSpan="5" className="p-8 text-center text-slate-400 italic">No rescuer logs received yet.</td></tr>
            ) : (
              rescuerReports.map((log) => (
                <tr key={log.id} className="hover:bg-slate-50/80 transition-colors">
                  <td className="p-3.5 pl-4 font-mono text-slate-500 whitespace-nowrap">
                    {log.created_at ? new Date(`${log.created_at.replace(" ", "T")}Z`).toLocaleString() : "--"}
                  </td>
                  <td className="p-3.5 font-bold text-slate-900">{log.rescuer_name || log.rescuer_email || "Unknown"}</td>
                  <td className="p-3.5 font-semibold text-slate-700">
                    {log.log_type === "casualty_count" ? "Casualty count" : "Victim update"}
                  </td>
                  <td className="p-3.5 text-slate-700">{log.disaster_type || "--"}</td>
                  <td className="p-3.5 text-slate-600">
                    {log.log_type === "casualty_count"
                      ? `${log.casualty_count} casualties`
                      : (
                        <span className="inline-flex flex-wrap items-center gap-x-2 gap-y-1">
                          <span className="font-bold text-slate-900">{log.victim_label}</span>
                          <FieldVictimStatusChip status={log.victim_status} />
                          {log.notes && <span>{log.notes}</span>}
                          <span className="font-mono text-slate-400">
                            {log.latitude != null && log.longitude != null
                              ? `${Number(log.latitude).toFixed(5)}, ${Number(log.longitude).toFixed(5)}`
                              : "No GPS"}
                          </span>
                        </span>
                      )}
                  </td>
                </tr>
              ))
            )}
          </tbody>
        </table>
      </div>
    </div>
  );

  // Victim updates logged in the rescuer app (POST /api/logs/rescuer), newest first.
  const victimUpdates = rescuerReports.filter((log) => log.log_type === "victim_update");

  // "Clear" on the Victims tab, after an "Are you sure?" popup.
  const [showClearVictims, setShowClearVictims] = useState(false);
  const hasVictimLogs = victimUpdates.length > 0 || casualtyLogs.length > 0;

  const confirmClearVictims = async () => {
    let response;
    try {
      response = await apiFetch("/api/logs/victims/clear", { method: "POST" });
    } catch {
      throw new Error("Failed to connect to backend server.");
    }
    if (!response.ok) {
      const data = await response.json().catch(() => ({}));
      throw new Error(data.message || "Failed to clear victim logs.");
    }
    setShowClearVictims(false);
    fetchRescuerReports();
    fetchCasualtyLogs();
  };

  const renderVictimsTab = () => (
    <div className="flex-1 bg-white rounded-2xl border border-slate-200 shadow-sm p-6 overflow-y-auto custom-scrollbar">
      <div className="flex items-center justify-between mb-6">
        <div>
          <h2 className="text-base font-extrabold text-slate-900 tracking-tight">Victims Database & Casualties Log</h2>
          <p className="text-xs text-slate-500 mt-0.5">
            Victim updates sent live from rescuer phones · {victimUpdates.length} total
          </p>
        </div>
        <div className="flex items-center gap-2">
        <button
          onClick={() => {
            fetchRescuerReports();
            fetchCasualtyLogs();
          }}
          disabled={isFetchingCasualties}
          className="px-4 py-2 bg-slate-100 hover:bg-slate-200 text-slate-700 text-xs font-bold rounded-xl transition-all cursor-pointer flex items-center gap-2"
        >
          <RefreshCw size={13} className={isFetchingCasualties ? "animate-spin" : ""} />
          <span>Sync Victims</span>
        </button>
        <button
          onClick={() => setShowClearVictims(true)}
          disabled={!hasVictimLogs}
          title={hasVictimLogs ? "Clear victim logs once rescue is done" : "No victim logs to clear"}
          className="px-4 py-2 bg-red-50 hover:bg-red-100 border border-red-200 text-red-700 text-xs font-bold rounded-xl transition-all cursor-pointer flex items-center gap-2 disabled:opacity-40 disabled:cursor-not-allowed"
        >
          <Trash2 size={13} />
          <span>Clear</span>
        </button>
        </div>
      </div>

      <div className="border border-slate-200 rounded-xl overflow-hidden">
        <table className="w-full text-left text-xs border-collapse">
          <thead className="bg-slate-50 border-b border-slate-200 text-slate-600 uppercase font-mono font-bold text-[10px]">
            <tr>
              <th className="p-3.5 pl-4">Time</th>
              <th className="p-3.5">Victim</th>
              <th className="p-3.5">Status</th>
              <th className="p-3.5">Disaster Type</th>
              <th className="p-3.5">Logged By</th>
              <th className="p-3.5">Location</th>
              <th className="p-3.5">Notes</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-slate-100">
            {victimUpdates.length === 0 ? (
              <tr><td colSpan="7" className="p-8 text-center text-slate-400 italic">No victim updates logged yet. Rescuers add them from the app's Log screen.</td></tr>
            ) : (
              victimUpdates.map((log) => (
                <tr key={log.id} className="hover:bg-slate-50/80 transition-colors">
                  <td className="p-3.5 pl-4 font-mono text-slate-500 whitespace-nowrap">
                    {log.created_at ? new Date(`${log.created_at.replace(" ", "T")}Z`).toLocaleString() : "--"}
                  </td>
                  <td className="p-3.5 font-bold text-slate-900">{log.victim_label}</td>
                  <td className="p-3.5"><FieldVictimStatusChip status={log.victim_status} /></td>
                  <td className="p-3.5 font-semibold text-slate-700">{log.disaster_type || "--"}</td>
                  <td className="p-3.5 text-slate-700">{log.rescuer_name || log.rescuer_email || "Unknown"}</td>
                  <td className="p-3.5 font-mono whitespace-nowrap">
                    {log.latitude != null && log.longitude != null
                      ? `${Number(log.latitude).toFixed(5)}, ${Number(log.longitude).toFixed(5)}`
                      : "No GPS"}
                  </td>
                  <td className="p-3.5 text-slate-600 italic">{log.notes || "No comments"}</td>
                </tr>
              ))
            )}
          </tbody>
        </table>
      </div>

      {casualtyLogs.length > 0 && (
      <>
      <h3 className="text-sm font-extrabold text-slate-900 tracking-tight mt-6 mb-3">Casualty Records</h3>
      <div className="border border-slate-200 rounded-xl overflow-hidden">
        <table className="w-full text-left text-xs border-collapse">
          <thead className="bg-slate-50 border-b border-slate-200 text-slate-600 uppercase font-mono font-bold text-[10px]">
            <tr>
              <th className="p-3.5 pl-4">Victim Name</th>
              <th className="p-3.5">Status</th>
              <th className="p-3.5">Disaster Type</th>
              <th className="p-3.5">Age / Gender</th>
              <th className="p-3.5">Location</th>
              <th className="p-3.5">Injuries / Notes</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-slate-100">
            {casualtyLogs.map((casualty) => (
                <tr key={casualty.id} className="hover:bg-slate-50/80 transition-colors">
                  <td className="p-3.5 pl-4 font-bold text-slate-900">{casualty.victim_name}</td>
                  <td className="p-3.5">
                    <span className={`px-2.5 py-0.5 rounded-full text-[10px] font-bold uppercase border ${
                      casualty.status === "Injured"
                        ? "bg-amber-50 text-amber-700 border-amber-200"
                        : casualty.status === "Rescued"
                        ? "bg-emerald-50 text-emerald-700 border-emerald-200"
                        : "bg-red-50 text-red-700 border-red-200"
                    }`}>
                      {casualty.status}
                    </span>
                  </td>
                  <td className="p-3.5 font-semibold text-slate-700">{casualty.disaster_type}</td>
                  <td className="p-3.5 font-mono">{casualty.age || "--"} / {casualty.gender || "--"}</td>
                  <td className="p-3.5 font-mono">{casualty.location}</td>
                  <td className="p-3.5 text-slate-600 italic">{casualty.injury_details || "No comments"}</td>
                </tr>
              ))}
          </tbody>
        </table>
      </div>
      </>
      )}
    </div>
  );

  const renderApprovalsTab = () => (
    <div className="flex-1 bg-white rounded-2xl border border-slate-200 shadow-sm p-6 overflow-y-auto custom-scrollbar">
      <div className="flex items-center justify-between mb-6">
        <div>
          <h2 className="text-base font-extrabold text-slate-900 tracking-tight">Official Rescuer Verification</h2>
          <p className="text-xs text-slate-500 mt-0.5">Review credentials submitted via mobile registration</p>
        </div>
        <span className="px-3 py-1 bg-amber-50 text-amber-700 border border-amber-200 text-xs font-mono font-bold rounded-full">{pendingApprovals.length} Pending</span>
      </div>

      {pendingApprovals.length === 0 ? (
        <div className="flex flex-col items-center justify-center py-20 text-center text-slate-400 gap-3">
          <ShieldCheck size={40} className="text-emerald-500" />
          <span className="text-sm font-bold text-slate-800">All Rescuers Verified</span>
          <p className="text-xs text-slate-400 max-w-sm">No unverified rescuer accounts waiting for administrator review.</p>
        </div>
      ) : (
        <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
          {pendingApprovals.map((rescuer) => (
            <div key={rescuer.id} className="border border-slate-200 rounded-2xl p-5 bg-slate-50/40 space-y-4">
              <div className="flex items-center justify-between">
                <span className="text-xs font-mono font-bold text-slate-500">{rescuer.idType} ({rescuer.idNumber})</span>
                <span className="px-2.5 py-0.5 rounded-full text-[10px] font-bold uppercase bg-amber-50 text-amber-700 border border-amber-200">Pending</span>
              </div>
              <div>
                <div className="text-base font-bold text-slate-900">{rescuer.name}</div>
                <div className="text-xs text-slate-500 font-mono">{rescuer.email}</div>
                <div className="text-xs text-slate-600 mt-1">Phone: {rescuer.unit}</div>
              </div>
              <div className="flex gap-2 pt-2">
                <button
                  type="button"
                  onClick={() => setReviewRescuer(rescuer)}
                  className="flex-1 py-2.5 bg-slate-900 hover:bg-slate-800 text-white font-bold text-xs rounded-xl transition-colors cursor-pointer flex items-center justify-center gap-1.5"
                >
                  <Eye size={13} />
                  Review ID & Details
                </button>
                <button
                  type="button"
                  onClick={() => handleRejectRescuer(rescuer.dbId)}
                  className="py-2.5 px-4 border border-slate-200 hover:bg-red-50 hover:text-red-700 text-slate-600 font-bold text-xs rounded-xl transition-colors cursor-pointer"
                >
                  Reject
                </button>
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  );

  const renderContent = () => {
    if (activeTab === "map") return renderMapTab();
    if (activeTab === "mesh") return <MeshNetworkPanel pods={pods} meshState={meshState} />;
    if (activeTab === "alerts") return renderAlertsTab();
    if (activeTab === "backup") {
      return (
        <BackupCallsTab
          calls={backupCalls}
          now={now}
          onShowOnMap={showBackupOnMap}
          onSend={openSendBackup}
          onClose={setCloseBackupCall}
          onOpenMap={() => setActiveTab("map")}
        />
      );
    }
    if (activeTab === "broadcasts") return renderBroadcastsTab();
    if (activeTab === "units") return renderUnitsTab();
    if (activeTab === "reports") return renderReportsTab();
    if (activeTab === "victims") return renderVictimsTab();
    if (activeTab === "approvals") return renderApprovalsTab();
    if (activeTab === "settings") return <div className="flex-1 bg-white rounded-2xl border border-slate-200 shadow-sm overflow-y-auto custom-scrollbar flex flex-col"><SettingsPage /></div>;
    return renderMapTab();
  };

  return (
    <div className="flex-1 flex flex-col min-w-0 overflow-hidden bg-slate-100">
      {reviewRescuer && (
        <RescuerReviewModal
          rescuer={reviewRescuer}
          onClose={() => setReviewRescuer(null)}
          onApprove={handleApproveRescuer}
          onReject={handleRejectRescuer}
        />
      )}
      {deleteTarget && (
        <ConfirmDeleteRescuerModal
          rescuer={deleteTarget}
          onCancel={() => setDeleteTarget(null)}
          onConfirm={confirmDeleteRescuer}
        />
      )}
      {showClearVictims && (
        <ConfirmClearVictimsModal
          victimUpdateCount={victimUpdates.length}
          casualtyCount={casualtyLogs.length}
          onCancel={() => setShowClearVictims(false)}
          onConfirm={confirmClearVictims}
        />
      )}
      <header className="h-16 px-4 md:px-6 bg-white border-b border-slate-200 flex items-center justify-between flex-shrink-0 z-40 shadow-xs">
        <div className="flex items-center gap-3 md:gap-4">
          <button onClick={() => setIsMobileSidebarOpen(true)} className="p-2 -ml-2 text-slate-600 hover:text-slate-900 hover:bg-slate-100 rounded-lg md:hidden transition-colors cursor-pointer" title="Open Navigation Menu">
            <Home size={22} />
          </button>

          <div>
            <h1 className="text-base font-extrabold text-slate-900 tracking-tight flex items-center gap-2">
              {ActiveTabIcon ? <ActiveTabIcon size={18} className={activeTabMeta.badgeTone === "amber" ? "text-amber-600" : "text-red-600"} /> : null}
              <span>{currentTitle}</span>
            </h1>
            <p className="text-[11px] text-slate-500 font-medium">Barangay Tumaga Operations Portal · Zamboanga City</p>
          </div>

          <div className="hidden lg:flex items-center gap-2 px-3 py-1 bg-emerald-50 border border-emerald-200/80 rounded-full text-[11px] font-mono font-bold text-emerald-800">
            <span>COMMAND ONLINE</span>
          </div>
        </div>

        <div className="flex items-center gap-3">
          {/* Quick send on the map only; other tabs send from Broadcast Log's New Broadcast. */}
          {activeTab === "map" && (
            <button
              onClick={() => setShowBroadcast(true)}
              className="flex items-center gap-2 px-3 py-2 bg-red-700 hover:bg-red-800 text-white text-xs font-bold uppercase tracking-wider rounded-xl shadow-sm transition-colors cursor-pointer"
              title="Send a broadcast to rescuers and/or citizens"
            >
              <Megaphone size={14} />
              <span className="hidden sm:inline">Broadcast</span>
            </button>
          )}

          <div className="text-right hidden sm:block">
            <div className="text-xs font-mono font-bold text-slate-900">{fmtTime(now)}</div>
            <div className="text-[10px] text-slate-400 font-medium">{now.toLocaleDateString("en-PH", { month: "short", day: "numeric", year: "numeric" })}</div>
          </div>
        </div>
      </header>

      <div className={`flex-1 flex overflow-hidden gap-4 ${activeTab === "map" ? "p-2 md:p-3" : "p-4"}`}>
        {renderContent()}
      </div>

      {showBroadcast && <BroadcastModal onClose={() => setShowBroadcast(false)} onSent={fetchBroadcasts} />}
      {dispatchTarget && (
        <DispatchModal
          alert={dispatchTarget}
          rescuers={rescuers}
          onDispatch={handleDispatch}
          onClose={() => setDispatchTarget(null)}
        />
      )}
      {sendBackupCall && (
        <SendRescuerModal
          call={backupCalls.find((c) => c.id === sendBackupCall.id) || null}
          calls={backupCalls}
          rescuers={rescuers}
          onRefresh={async () => {
            const [freshRescuers, freshCalls] = await Promise.all([fetchRescuers(), fetchBackupCalls()]);
            return freshRescuers && freshCalls ? { rescuers: freshRescuers, calls: freshCalls } : null;
          }}
          onSend={async (rescuer) => {
            await handleSendBackup(sendBackupCall.id, rescuer.dbId);
            setSendBackupCall(null);
          }}
          onClose={() => setSendBackupCall(null)}
        />
      )}
      {closeBackupCall && (
        <CloseBackupCallModal
          call={closeBackupCall}
          onCancel={() => setCloseBackupCall(null)}
          onConfirm={async () => {
            await handleCloseBackup(closeBackupCall.id);
            setCloseBackupCall(null);
          }}
        />
      )}
      {showCallRescuerModal && (
        <MessageRescuerModal
          rescuers={rescuers}
          casualties={casualtyLogs}
          alerts={alerts}
          onClose={() => setShowCallRescuerModal(false)}
          onDispatch={(rescuerId, targetType, targetId, targetName) => {
            handleDispatch(rescuerId, targetType, targetId, targetName);
          }}
        />
      )}
    </div>
  );
}

function StatCard({ label, value, tone = "slate" }) {
  const colors = {
    slate: "bg-slate-50 border-slate-200 text-slate-900",
    emerald: "bg-emerald-50 border-emerald-200 text-emerald-800",
    sky: "bg-sky-50 border-sky-200 text-sky-800",
    amber: "bg-amber-50 border-amber-200 text-amber-800",
    purple: "bg-purple-50 border-purple-200 text-purple-800",
  };

  return (
    <div className={`border p-4 rounded-xl ${colors[tone]}`}>
      <span className="text-xs font-bold uppercase block opacity-80">{label}</span>
      <span className="text-2xl font-black font-mono mt-1 block">{value}</span>
    </div>
  );
}

// Quick operation over the map: icon only on a narrow map, icon + label from 900px.
function MapAction({ icon: Icon, label, title, onClick, className }) {
  return (
    <button
      type="button"
      onClick={onClick}
      aria-label={title || label}
      title={title || label}
      className={`min-h-[48px] min-w-[48px] px-3 font-bold text-xs rounded-xl transition-colors cursor-pointer flex items-center justify-center gap-2 ${className}`}
    >
      <Icon size={18} />
      <span className="hidden @min-[900px]:inline whitespace-nowrap">{label}</span>
    </button>
  );
}
