import { useEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  BarChart2,
  ClipboardList,
  Compass,
  LifeBuoy,
  Megaphone,
  Network,
  Settings,
  ShieldCheck,
  Users,
} from "lucide-react";
import { useNavigate } from "react-router-dom";
import { CITIZEN_APP_GATEWAY_ID, INITIAL_ALERTS, INITIAL_RESCUERS, useNow } from "./dashboardData";
import { SESSION_USER_EVENT, apiFetch, fetchCitizenSos, fetchTelemetry } from "./dashboardApi";
import { initialMeshState, updateMeshLog } from "./meshRelay";
import { backupErrorText, callsAfterAction, callsAfterPoll, openCalls } from "./backupCalls";

// A backend without backup calls answers 404: ask it again only this often.
const BACKUP_MISSING_RETRY_MS = 30000;

const formatLat = (value) =>
  typeof value === "number" && Number.isFinite(value) ? `${value.toFixed(4)}° N` : null;
const formatLng = (value) =>
  typeof value === "number" && Number.isFinite(value) ? `${value.toFixed(4)}° E` : null;

const toCoord = (v) => (v === null || v === undefined || v === "" || !Number.isFinite(Number(v)) ? null : Number(v));

// Rescuer position fields. latNum/lngNum keep full precision for the map;
// lat/lng are rounded "6.9214° N" strings for display text only.
function rescuerPositionFields(latitude, longitude) {
  const latNum = toCoord(latitude);
  const lngNum = toCoord(longitude);
  return { latNum, lngNum, lat: formatLat(latNum), lng: formatLng(lngNum) };
}

const LOCATION_KEYS = ["lat", "lng", "latNum", "lngNum", "locationUpdatedAt"];
// Only GET /api/rescuers/locations sends these; the 12 s full list keeps them.
// targetSosId: the SOS the rescuer picked on the phone (null unless online and fresh).
const LIVE_KEYS = ["accuracy", "heading", "speed", "online", "recordedAt", "targetSosId"];

/** True when ISO time `a` is strictly older than ISO time `b` (missing/invalid times never count as older). */
function isOlderIso(a, b) {
  const ta = a ? Date.parse(a) : NaN;
  const tb = b ? Date.parse(b) : NaN;
  return Number.isFinite(ta) && Number.isFinite(tb) && ta < tb;
}

function pickKeys(source, keys) {
  return Object.fromEntries(keys.map((k) => [k, source[k]]));
}

const formatClock = (iso) => {
  const date = iso ? new Date(iso) : null;
  if (!date || Number.isNaN(date.getTime())) return "--:--";
  return date.toLocaleTimeString("en-PH", { hour: "2-digit", minute: "2-digit", hour12: false });
};

/** Server SOS status -> dashboard alert status; the raw open sub-status is kept as dispatchStatus. */
function mapSosReport(report) {
  const received = report.receivedAt ? new Date(report.receivedAt) : new Date();
  const disaster = (report.disasterType || "emergency").toUpperCase();
  const hasLocation = toCoord(report.lat) !== null && toCoord(report.lng) !== null;
  const serverStatus = report.status;
  const isDispatched = serverStatus === "assigned" || serverStatus === "accepted" || serverStatus === "arrived";
  const status = isDispatched ? "assigned" : serverStatus === "resolved" ? "resolved" : "unassigned";
  const baseMessage = hasLocation ? `${disaster} distress — phone GPS` : `${disaster} distress — location unavailable`;
  return {
    id: report.id,
    name: report.name || "Citizen SOS",
    lat: hasLocation ? toCoord(report.lat) : null,
    lng: hasLocation ? toCoord(report.lng) : null,
    latitude: hasLocation ? toCoord(report.lat) : null,
    longitude: hasLocation ? toCoord(report.lng) : null,
    status,
    dispatchStatus: isDispatched ? serverStatus : null,
    assignedTo: report.assignedRescuerName || (report.assignedRescuerId != null ? String(report.assignedRescuerId) : undefined),
    stale: report.stale === true,
    time: received.toLocaleTimeString("en-PH", { hour12: false }),
    zone: disaster,
    // For matching a pod-relayed beacon position to this SOS (see podVictims.js).
    disasterType: report.disasterType || null,
    lastSeenAt: report.lastSeenAt || null,
    message: report.stale === true ? `${baseMessage} · signal lost, last seen ${formatClock(report.lastSeenAt)}` : baseMessage,
    hasPhoto: report.hasPhoto === true,
    photoAt: report.photoAt || null,
  };
}

export function useDashboardData() {
  const navigate = useNavigate();
  const now = useNow();

  const [alerts, setAlerts] = useState(INITIAL_ALERTS);
  const [rescuers, setRescuers] = useState(INITIAL_RESCUERS);
  const [selectedAlert, setSelectedAlert] = useState(null);
  const [dispatchTarget, setDispatchTarget] = useState(null);
  const [showCallRescuerModal, setShowCallRescuerModal] = useState(false);
  const [activeTab, setActiveTab] = useState("map");
  const [isSidebarCollapsed, setIsSidebarCollapsed] = useState(false);
  const [isMobileSidebarOpen, setIsMobileSidebarOpen] = useState(false);

  const [casualtyLogs, setCasualtyLogs] = useState([]);
  const [rescuerReports, setRescuerReports] = useState([]);
  const [selectedCasualtyId, setSelectedCasualtyId] = useState(null);
  const [isFetchingCasualties, setIsFetchingCasualties] = useState(false);

  const [broadcasts, setBroadcasts] = useState([]);
  const [isFetchingBroadcasts, setIsFetchingBroadcasts] = useState(false);

  const [incidents, setIncidents] = useState([]);
  const [isFetchingIncidents, setIsFetchingIncidents] = useState(false);
  const [pods, setPods] = useState([]);
  const [backupCalls, setBackupCalls] = useState([]); // open calls, newest first
  // sent/applied number the polls: one answered after a newer one, or sent
  // before an action (send, close) was answered, is out of date and dropped.
  const backupPollRef = useRef({ sent: 0, applied: 0, retryAt: 0 });
  // Mesh packet log lives here (not in the panel) so it survives tab switches.
  const [meshState, setMeshState] = useState(initialMeshState);

  const [isFetchingRescuers, setIsFetchingRescuers] = useState(false);
  const [flashCount, setFlashCount] = useState(0);
  const [isAuthenticated, setIsAuthenticated] = useState(false);
  const [sessionUser, setSessionUser] = useState("");
  const [sessionRemaining, setSessionRemaining] = useState(0);

  useEffect(() => {
    const sessionData = localStorage.getItem("zamboalert_auth");
    if (!sessionData) {
      navigate("/login");
      return;
    }

    try {
      const { user, expiry } = JSON.parse(sessionData);
      if (Date.now() > expiry) {
        localStorage.removeItem("zamboalert_auth");
        navigate("/login");
        return;
      }

      setIsAuthenticated(true);
      setSessionUser(user || "Barangay Admin");
      setSessionRemaining(Math.round((expiry - Date.now()) / 1000));

      const timer = setInterval(() => {
        const remaining = Math.round((expiry - Date.now()) / 1000);
        if (remaining <= 0) {
          clearInterval(timer);
          localStorage.removeItem("zamboalert_auth");
          navigate("/login");
        } else {
          setSessionRemaining(remaining);
        }
      }, 1000);

      return () => clearInterval(timer);
    } catch (error) {
      localStorage.removeItem("zamboalert_auth");
      navigate("/login");
    }
  }, [navigate]);

  // Settings → Account can rename the signed-in official.
  useEffect(() => {
    const onRename = (e) => setSessionUser(e.detail || "Barangay Admin");
    window.addEventListener(SESSION_USER_EVENT, onRename);
    return () => window.removeEventListener(SESSION_USER_EVENT, onRename);
  }, []);

  useEffect(() => {
    const tick = setInterval(() => setFlashCount((count) => count + 1), 800);
    return () => clearInterval(tick);
  }, []);

  const fetchCasualtyLogs = async () => {
    setIsFetchingCasualties(true);
    try {
      const res = await apiFetch("/api/logs/casualties");
      if (res.ok) {
        const data = await res.json();
        setCasualtyLogs(data);
      }
    } catch (error) {
      console.error(error);
    } finally {
      setIsFetchingCasualties(false);
    }
  };

  const fetchRescuerReports = async () => {
    try {
      const res = await apiFetch("/api/logs/rescuer");
      if (res.ok) setRescuerReports(await res.json());
    } catch (error) {
      console.error(error);
    }
  };

  // Resolves to the list as the server has it now, or null when it could not be read.
  const fetchRescuers = async () => {
    setIsFetchingRescuers(true);
    try {
      const res = await apiFetch("/api/rescuers");
      if (res.ok) {
        const data = await res.json();
        const mapped = data.map((rescuer) => ({
          id: rescuer.id_number || `R-${rescuer.id}`,
          dbId: rescuer.id,
          name: `${rescuer.first_name} ${rescuer.last_name}`,
          firstName: rescuer.first_name,
          lastName: rescuer.last_name,
          email: rescuer.email,
          unit: rescuer.phone_number || "Barangay Volunteer",
          phone: rescuer.phone_number || "",
          idType: rescuer.id_type,
          idNumber: rescuer.id_number,
          idFrontUri: rescuer.id_front_uri || "",
          idBackUri: rescuer.id_back_uri || "",
          createdAt: rescuer.created_at || null,
          isVerified: rescuer.is_verified === 1,
          status: rescuer.is_verified === 1 ? rescuer.status : "offline",
          role: rescuer.role || (rescuer.id_type?.toLowerCase().includes("tanod") ? "Tanod" : "Rescuer"),
          assignedZone: rescuer.assigned_zone || "Unassigned",
          ...rescuerPositionFields(rescuer.latitude, rescuer.longitude),
          locationUpdatedAt: rescuer.location_updated_at || null,
          podId: rescuer.pod_id || null,
          assignedTargetType: rescuer.assigned_target_type || null,
          assignedTargetId: rescuer.assigned_target_id || null,
          assignedTargetName: rescuer.assigned_target_name || null,
          assignedAlert: rescuer.assigned_target_type === "alert" ? rescuer.assigned_target_id : null,
        }));
        // The 12 s full refresh must not undo the 3 s live poll: keep the live-only
        // fields (accuracy, online, ...), and keep the merged-in location when this
        // response has none or an older one (a slow response can land after a newer poll).
        setRescuers((previous) => {
          const prevById = new Map(previous.map((r) => [r.dbId, r]));
          return mapped.map((r) => {
            const prior = prevById.get(r.dbId);
            if (!prior) return r;
            const merged = { ...r, ...pickKeys(prior, LIVE_KEYS) };
            const priorHasLocation = prior.latNum != null && prior.lngNum != null;
            const hasLocation = r.latNum != null && r.lngNum != null;
            if (priorHasLocation && (!hasLocation || isOlderIso(r.locationUpdatedAt, prior.locationUpdatedAt))) {
              Object.assign(merged, pickKeys(prior, LOCATION_KEYS));
            }
            return merged;
          });
        });
        return mapped;
      }
      return null;
    } catch (error) {
      console.error(error);
      return null;
    } finally {
      setIsFetchingRescuers(false);
    }
  };

  const fetchRescuerLocations = async () => {
    try {
      const res = await apiFetch("/api/rescuers/locations");
      if (!res.ok) throw new Error(`Rescuer locations request failed: ${res.status}`);
      const data = await res.json();
      if (!Array.isArray(data)) return;
      const byId = new Map(data.map((loc) => [loc.id, loc]));
      setRescuers((previous) => {
        let changed = false;
        const next = previous.map((r) => {
          const loc = byId.get(r.dbId);
          if (!loc) return r;
          const locationUpdatedAt = loc.location_updated_at || null;
          // An overlapping slower request can return an older fix; never step back to it.
          const stale = isOlderIso(locationUpdatedAt, r.locationUpdatedAt);
          const update = {
            ...(stale ? {} : { ...rescuerPositionFields(loc.latitude, loc.longitude), locationUpdatedAt }),
            ...(stale
              ? {}
              : {
                  accuracy: toCoord(loc.accuracy),
                  heading: toCoord(loc.heading),
                  speed: toCoord(loc.speed),
                  recordedAt: loc.recorded_at || null,
                }),
            online: typeof loc.online === "boolean" ? loc.online : undefined,
            podId: loc.pod_id === undefined ? r.podId ?? null : loc.pod_id || null,
            targetSosId: loc.target_sos_id == null || loc.target_sos_id === "" ? null : String(loc.target_sos_id),
          };
          if (Object.keys(update).every((k) => r[k] === update[k])) return r;
          changed = true;
          return { ...r, ...update };
        });
        return changed ? next : previous;
      });
    } catch (error) {
      console.warn("Failed to fetch rescuer locations", error);
    }
  };

  const fetchBroadcasts = async () => {
    setIsFetchingBroadcasts(true);
    try {
      const res = await apiFetch("/api/broadcasts");
      if (res.ok) {
        const data = await res.json();
        if (Array.isArray(data.broadcasts)) setBroadcasts(data.broadcasts);
      }
    } catch (error) {
      console.error(error);
    } finally {
      setIsFetchingBroadcasts(false);
    }
  };

  const fetchIncidents = async () => {
    setIsFetchingIncidents(true);
    try {
      const res = await apiFetch("/api/incidents");
      if (res.ok) {
        const data = await res.json();
        setIncidents(data);
      }
    } catch (error) {
      console.error(error);
    } finally {
      setIsFetchingIncidents(false);
    }
  };

  const fetchPods = async () => {
    try {
      const response = await fetchTelemetry();
      if (!response.ok) throw new Error(`Pod telemetry request failed: ${response.status}`);
      const telemetry = await response.json();
      if (!Array.isArray(telemetry)) return;
      // Phone SOS also comes back here as virtual pods (gateway CITIZEN-APP-GATEWAY).
      // The dashboard already shows those from GET /api/sos, so keep only hardware
      // pods: otherwise each phone SOS gets a second marker, a LoRa range ring,
      // and counts as a "live pod".
      setPods(telemetry.filter((pod) => pod.gatewayId !== CITIZEN_APP_GATEWAY_ID));
    } catch (error) {
      console.error("Failed to fetch pod telemetry", error);
    }
  };

  const fetchLiveCitizenSos = async () => {
    try {
      const response = await fetchCitizenSos();
      if (!response.ok) throw new Error(`Citizen SOS request failed: ${response.status}`);
      const reports = await response.json();
      if (!Array.isArray(reports)) return;

      setAlerts(reports.map(mapSosReport));
    } catch (error) {
      console.error("Failed to fetch citizen SOS", error);
    }
  };

  // Quiet on failure: it runs every 3 s, and the last list stays on screen.
  // Resolves to the open calls as the server has them now, or null.
  const fetchBackupCalls = async () => {
    const poll = backupPollRef.current;
    if (Date.now() < poll.retryAt) return null;
    poll.sent += 1;
    const number = poll.sent;
    let result = null;
    try {
      const response = await apiFetch("/api/backup-calls");
      result = { status: response.status, body: response.ok ? await response.json() : null };
    } catch {
      // Unreachable, or not JSON: keep the last list.
    }
    const calls = result?.status === 200 && Array.isArray(result.body?.calls) ? openCalls(result.body.calls) : null;
    if (number <= poll.applied) return calls;
    poll.applied = number;
    if (result?.status === 404) poll.retryAt = Date.now() + BACKUP_MISSING_RETRY_MS;
    setBackupCalls((previous) => callsAfterPoll(previous, result));
    return calls;
  };

  /** POST /api/backup-calls/:id/<action>; throws an Error with the reason when it was not done. */
  const postBackupAction = async (callId, action, body, failure) => {
    let response;
    try {
      response = await apiFetch(`/api/backup-calls/${encodeURIComponent(callId)}/${action}`, {
        method: "POST",
        ...(body ? { body: JSON.stringify(body) } : {}),
      });
    } catch {
      throw new Error(`Cannot reach the server. ${failure}.`);
    }
    const data = await response.json().catch(() => ({}));
    const poll = backupPollRef.current;
    poll.applied = poll.sent;
    fetchBackupCalls();
    if (!response.ok) throw new Error(backupErrorText(response.status, data, failure));
    setBackupCalls((previous) => callsAfterAction(previous, data.call));
  };

  const handleSendBackup = async (callId, rescuerDbId) => {
    await postBackupAction(callId, "send", { rescuerId: rescuerDbId }, "The rescuer was not sent");
    // An assigned rescuer was released: their SOS is back in the queue.
    fetchLiveCitizenSos();
    fetchRescuers();
  };

  const handleCloseBackup = (callId) => postBackupAction(callId, "close", null, "The call was not closed");

  useEffect(() => {
    fetchCasualtyLogs();
    fetchRescuerReports();
    fetchRescuers();
    fetchBroadcasts();
    fetchIncidents();
    fetchPods();
    fetchLiveCitizenSos();
    fetchBackupCalls();

    const interval = setInterval(() => {
      fetchCasualtyLogs();
      fetchRescuerReports();
      fetchRescuers();
      fetchBroadcasts();
      fetchIncidents();
    }, 12000);

    return () => clearInterval(interval);
  }, []);

  useEffect(() => {
    fetchRescuerLocations();
    const interval = setInterval(fetchRescuerLocations, 3000);
    return () => clearInterval(interval);
  }, []);

  useEffect(() => {
    const interval = setInterval(() => {
      fetchPods();
      fetchLiveCitizenSos();
      fetchBackupCalls();
    }, 3000);
    return () => clearInterval(interval);
  }, []);

  useEffect(() => {
    setMeshState((prev) => updateMeshLog(prev, pods, Date.now()));
  }, [pods]);

  const handleLogout = () => {
    localStorage.removeItem("zamboalert_auth");
    navigate("/login");
  };

  const handleDispatch = async (rescuerId, targetType, targetId, targetName) => {
    try {
      const response = await apiFetch("/api/rescuers/dispatch", {
        method: "POST",
        body: JSON.stringify({ rescuerId, targetType, targetId, targetName }),
      });

      if (!response.ok) {
        const data = await response.json().catch(() => ({}));
        throw new Error(data.message || `Dispatch failed (${response.status}).`);
      }

      setDispatchTarget(null);
      fetchLiveCitizenSos();
      fetchRescuers();
    } catch (error) {
      console.error("Failed to dispatch rescuer", error);
      window.alert(error.message || "Failed to dispatch rescuer.");
    }
  };

  const handleResolve = async (alertId) => {
    try {
      const response = await apiFetch(`/api/sos/${encodeURIComponent(alertId)}/resolve`, { method: "POST" });
      if (!response.ok) {
        const data = await response.json().catch(() => ({}));
        throw new Error(data.message || `Resolve failed (${response.status}).`);
      }
      fetchLiveCitizenSos();
      fetchRescuers();
    } catch (error) {
      console.error("Failed to resolve SOS", error);
      window.alert(error.message || "Failed to resolve SOS.");
    }
  };

  const unassignedAlerts = alerts.filter((alert) => alert.status === "unassigned");
  const pendingApprovals = rescuers.filter((rescuer) => !rescuer.isVerified);
  const victimUpdateCount = rescuerReports.filter((log) => log.log_type === "victim_update").length;

  const navGroups = useMemo(
    () => [
      {
        title: "TACTICAL OPERATIONS",
        items: [
          { id: "map", label: "Tactical Map", icon: Compass },
          { id: "mesh", label: "Mesh Network", icon: Network },
          { id: "alerts", label: "SOS Stream", icon: AlertTriangle, badge: unassignedAlerts.length },
          { id: "backup", label: "Backup Calls", icon: LifeBuoy, badge: backupCalls.length, badgeTone: backupCalls.some((c) => c.kind === "sos") ? "red" : "green" },
          { id: "victims", label: "Victims DB", icon: ClipboardList, count: victimUpdateCount + casualtyLogs.length },
        ],
      },
      {
        title: "COMMUNITY & UNITS",
        items: [
          { id: "broadcasts", label: "Broadcast Log", icon: Megaphone, count: broadcasts.length },
          { id: "units", label: "Units & Tanods", icon: Users },
        ],
      },
      {
        title: "SYSTEM & INTELLIGENCE",
        items: [
          { id: "reports", label: "Reports & Analytics", icon: BarChart2 },
          { id: "approvals", label: "Approvals", icon: ShieldCheck, badge: pendingApprovals.length },
          { id: "settings", label: "Settings", icon: Settings },
        ],
      },
    ],
    [backupCalls.length, broadcasts.length, casualtyLogs.length, pendingApprovals.length, unassignedAlerts.length, victimUpdateCount],
  );

  return {
    now,
    alerts,
    setAlerts,
    rescuers,
    setRescuers,
    casualtyLogs,
    rescuerReports,
    fetchRescuerReports,
    setCasualtyLogs,
    broadcasts,
    incidents,
    setIncidents,
    pods,
    backupCalls,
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
    isAuthenticated,
    sessionUser,
    sessionRemaining,
    isFetchingCasualties,
    isFetchingBroadcasts,
    isFetchingIncidents,
    isFetchingRescuers,
    flashCount,
    handleLogout,
    handleDispatch,
    handleResolve,
    fetchCasualtyLogs,
    fetchBroadcasts,
    fetchRescuers,
    fetchIncidents,
    navGroups,
    pendingApprovals,
    unassignedAlerts,
  };
}
