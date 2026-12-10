import React, { useState, useEffect, useRef } from "react";
import {
  Alert,
  Text,
  View,
  TouchableOpacity,
  ScrollView,
  TextInput,
  Vibration,
} from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { StatusBar as ExpoStatusBar } from "expo-status-bar";
import {
  MapPin,
  Navigation,
  AlertTriangle,
  ChevronRight,
  Radio,
  Activity,
  Crosshair,
  Settings,
  X,
  LifeBuoy,
} from "lucide-react-native";

import { useAuth } from "../../context/AuthContext";
import { useToast } from "../context/ToastContext";
import { SessionSettingsSection } from "../components/SessionComponents";
import { Mono, PulsingDot } from "../components/SharedUI";
import { styles } from "../theme/styles";
import { RadarView } from "../components/RadarView";
import { MapView } from "../components/MapView";
import { isNavigableVictim } from "../services/navigation";
import { liveVictims as podVictimsInRange } from "../services/podVictims";
import { NavigationTarget, useRescuerNavigation } from "../utils/useRescuerNavigation";
import { assignmentKey } from "../services/assignmentQueue";
import {
  fetchPodTelemetry,
  fetchCitizenSos,
  PodTelemetry,
  CitizenSosReport,
  TelemetryAuthError,
} from "../services/telemetry";
import { useRescuerBleOffline } from "../services/bleOffline";
import { useRescuerLogOutbox } from "../services/useRescuerLogOutbox";
import { sameSosCitizen } from "../../services/sosBeacon";
import { storeKeyFor } from "../services/logOutbox";
import { loadJson, saveJson } from "../../services/localStore";
import {
  useRescuerAssignment,
  useRescuerGps,
  useRescuerLocationSync,
  useRescuerSessionGuard,
} from "../utils/hooks";

import {
  situationColors,
} from "../assets/displayConfig";

import { PodsView } from "../screens/PodsView";
import { LogView } from "../screens/LogView";


// ── Main Tab Navigator Component ──────────────────────────────────────────
// Most activity-log lines kept on the phone.
const ACTIVITY_LOG_MAX = 100;

export function MainTabNavigator() {
  const { user: currentUser, session: currentSession, logout } = useAuth();
  const toast = useToast();
  const insets = useSafeAreaInsets();

  const [showSettings, setShowSettings] = useState(false);
  const [tab, setTab] = useState("radar");
  const [selectedFloor, setSelectedFloor] = useState("-1");
  const [userPos, setUserPos] = useState({ x: 47, y: 48 });
  const [isNavigating, setIsNavigating] = useState(false);
  const [selectedVictim, setSelectedVictim] = useState("");

  const [victimsList, setVictimsList] = useState<any[]>([]);
  const [updateModalVictimId, setUpdateModalVictimId] = useState<string | null>(null);
  const [logs, setLogs] = useState<any[]>([]);
  const [rescuerEmergency, setRescuerEmergency] = useState<"trapped" | "injured" | null>(null);
  const [gatewayTelemetry, setGatewayTelemetry] = useState<PodTelemetry[]>([]);
  const [citizenSosList, setCitizenSosList] = useState<CitizenSosReport[]>([]);
  const [gatewayStatus, setGatewayStatus] = useState<"connecting" | "online" | "offline">("connecting");
  // When the server SOS list last arrived. With no signal the last lists stay
  // on the map, marked with their age, instead of vanishing.
  const [serverSyncedAt, setServerSyncedAt] = useState<number | null>(null);

  // GPS-map navigation target (Navigate on a pin or on the assignment card).
  const [navTarget, setNavTarget] = useState<NavigationTarget | null>(null);
  const navSessionRef = useRef(0);

  // Real rescuer GPS (for the Leaflet map + backend upload). The floor-plan
  // `userPos` above stays a percent position on the indoor schematic.
  // Navigating asks for faster, more precise fixes and the compass.
  const isRescuerSession = Boolean(currentUser && currentSession && currentUser.role === "rescuer");
  const rescuerCoords = useRescuerGps(isRescuerSession, () => {
    toast.error("Location permission denied", {
      description: "Your position will not be shown on the map or shared.",
    });
  }, navTarget !== null);
  // Sign out automatically when the backend says this account was deleted or
  // is no longer approved (session check every 30 s, or a rejected location upload).
  const signedOutRef = useRef(false);
  const handleSessionRevoked = (message?: string) => {
    if (signedOutRef.current) return;
    signedOutRef.current = true;
    logout({ forgetOffline: true });
    Alert.alert(
      "Signed out",
      message || "This rescuer account was removed or is no longer approved. Please sign in again.",
    );
  };
  const sessionToken = isRescuerSession ? currentSession?.token : null;
  const { bleStatus, bleError, bleDetail, connectedPodName, blePods, directVictims } = useRescuerBleOffline(isRescuerSession);
  // A failed Bluetooth scan hides every offline SOS and pod: say why.
  useEffect(() => {
    if (bleError) toast.error("Bluetooth scan failed", { description: bleError });
  }, [bleError]);
  useRescuerSessionGuard(sessionToken, handleSessionRevoked);
  useRescuerLocationSync(sessionToken, rescuerCoords, () => handleSessionRevoked());
  const rescuerUserId = isRescuerSession ? currentUser?.id ?? null : null;
  const { pendingCount: unsentLogCount, submit: submitRescuerLog } = useRescuerLogOutbox(
    sessionToken,
    rescuerUserId,
    (count) =>
      toast.success(count === 1 ? "Offline log sent" : `${count} offline logs sent`, {
        description: "Saved field logs reached the dashboard.",
      }),
  );

  // Keep the activity log on the phone, so closing the app does not wipe it.
  const activityKey = rescuerUserId ? storeKeyFor("zamboalert_rescuer_activity", rescuerUserId) : null;
  const activityLoadedRef = useRef<string | null>(null);
  useEffect(() => {
    activityLoadedRef.current = null;
    if (!activityKey) return;
    let active = true;
    void loadJson<unknown>(activityKey).then((raw) => {
      if (!active) return;
      const saved = Array.isArray(raw)
        ? raw.filter((l: any) => l && typeof l.id === "string" && typeof l.message === "string")
        : [];
      // Entries added while loading stay on top.
      setLogs((prev) => [...prev, ...saved.filter((l: any) => !prev.some((p) => p.id === l.id))].slice(0, ACTIVITY_LOG_MAX));
      activityLoadedRef.current = activityKey;
    });
    return () => {
      active = false;
    };
  }, [activityKey]);
  useEffect(() => {
    if (!activityKey || activityLoadedRef.current !== activityKey) return;
    void saveJson(activityKey, logs.slice(0, ACTIVITY_LOG_MAX));
  }, [logs, activityKey]);

  const handleSessionRevokedRef = useRef(handleSessionRevoked);
  handleSessionRevokedRef.current = handleSessionRevoked;

  const {
    assignment,
    pendingAction: assignmentPendingAction,
    queuedAction: assignmentQueuedAction,
    runAction: runAssignmentAction,
  } = useRescuerAssignment(sessionToken, {
    onNew: (next) => {
      toast.info(`New assignment: ${next.targetName}`);
      Vibration.vibrate(500);
    },
    onClosed: () => toast.info("Assignment closed"),
    onUnauthorized: () => handleSessionRevoked(),
    onActionError: (message) => toast.error("Assignment update failed", { description: message }),
    onActionQueued: (action) =>
      toast.info(action === "accept" ? "Accept saved offline" : "Arrival saved offline", {
        description: "It will be sent when the phone reconnects.",
      }),
    onActionSynced: (action) =>
      toast.success(action === "accept" ? "Accept sent" : "Arrival sent", {
        description: "Your offline update reached the barangay.",
      }),
  }, isRescuerSession ? currentUser?.id ?? null : null);

  useEffect(() => {
    // Telemetry and SOS reads need the rescuer token; offline sessions can never read them.
    if (!sessionToken || sessionToken.startsWith("offline-")) {
      setGatewayStatus("offline");
      return;
    }

    let active = true;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const pollTelemetry = async () => {
      let authRejected: TelemetryAuthError | null = null;
      try {
        const [podResult, citizenResult] = await Promise.allSettled([
          fetchPodTelemetry(sessionToken),
          fetchCitizenSos(sessionToken),
        ]);

        if (!active) return;

        if (podResult.status === "fulfilled") {
          setGatewayTelemetry(podResult.value);
          setGatewayStatus("online");
        } else {
          if (podResult.reason instanceof TelemetryAuthError) authRejected = podResult.reason;
          else console.error("Failed to fetch gateway telemetry", podResult.reason);
          setGatewayStatus("offline");
        }

        if (citizenResult.status === "fulfilled") {
          // The list also carries SOS resolved in the last hour; only open ones are live.
          setCitizenSosList(
            citizenResult.value.filter((sos) => sos.status !== "resolved" && sos.status !== "cancelled"),
          );
          setServerSyncedAt(Date.now());
        } else if (citizenResult.reason instanceof TelemetryAuthError) {
          authRejected = authRejected ?? citizenResult.reason;
        } else {
          console.warn("Failed to fetch citizen SOS; keeping the last list", citizenResult.reason);
        }
      } catch (error) {
        console.error("Error in telemetry polling cycle", error);
      }

      if (!active) return;
      if (authRejected) {
        // Same as the location upload: log once, stop polling with this token.
        console.warn(`Telemetry read rejected (${authRejected.status}); not retrying for this session.`);
        setGatewayTelemetry([]);
        setCitizenSosList([]);
        if (authRejected.status === 401) handleSessionRevokedRef.current();
        return;
      }
      timer = setTimeout(pollTelemetry, 4000);
    };

    void pollTelemetry();
    return () => {
      active = false;
      if (timer) clearTimeout(timer);
    };
  }, [sessionToken]);

  const addLog = (
    type: string,
    message: string,
    showToast = true,
    toastTitle = "Log Added",
    toastDesc = "Casualty log recorded successfully."
  ) => {
    const now = new Date();
    const timeStr = `${now.getHours().toString().padStart(2, "0")}:${now.getMinutes().toString().padStart(2, "0")}:${now.getSeconds().toString().padStart(2, "0")}`;
    const newLog = {
      id: `l${Date.now()}`,
      time: timeStr,
      type,
      message,
    };
    setLogs((prev) => [newLog, ...prev]);
    if (showToast) {
      toast.success(toastTitle, { description: toastDesc });
    }
  };

  const handleUpdateRescuerEmergency = (status: "trapped" | "injured" | null) => {
    setRescuerEmergency(status);
    const rescuerName = currentUser ? currentUser.name : "Rescuer";
    if (status) {
      addLog("alert", `RESCUER EMERGENCY: ${rescuerName} is ${status} on Floor ${selectedFloor}`, false);
      toast.error("Status set", {
        description: "Shown on this phone only — not sent to command.",
      });
    } else {
      addLog("system", `RESCUER SOS RESOLVED: ${rescuerName} is safe`, false);
      toast.info("SOS Resolved", {
        description: "Your emergency alert has been resolved.",
      });
    }
  };

  const updateVictimSituation = (
    id: string,
    newSituation: string,
    newDisaster?: string,
    coords?: { lat: number; lng: number } | null,
  ) => {
    setVictimsList((prev) =>
      prev.map((v) =>
        v.id === id
          ? {
              ...v,
              situation: newSituation,
              ...(newDisaster ? { disasterType: newDisaster } : {}),
              // Re-logging a victim refreshes their pin to where the rescuer is now.
              ...(coords ? { lat: coords.lat, lng: coords.lng, hasLocation: true, hasGpsFix: true } : {}),
            }
          : v
      )
    );
  };

  const liveVictims = victimsList;

  // Offline: the server data below is the last that arrived; say how old it is.
  const serverDataAge =
    gatewayStatus === "offline" && serverSyncedAt !== null
      ? ` · last online update ${Math.max(0, Math.round((Date.now() - serverSyncedAt) / 60000))} min ago`
      : "";

  // Merge gateway telemetry (the last list received, kept while offline) with
  // offline BLE pod/mesh telemetry; the newer report per pod wins.
  const effectiveTelemetry = (() => {
    const byNode = new Map<string, PodTelemetry>();
    for (const report of gatewayTelemetry) {
      byNode.set(report.nodeId, report);
    }
    for (const bleReport of blePods) {
      const existing = byNode.get(bleReport.nodeId);
      if (!existing || new Date(bleReport.receivedAt).getTime() >= new Date(existing.receivedAt).getTime()) {
        byNode.set(bleReport.nodeId, bleReport);
      }
    }
    return Array.from(byNode.values());
  })();

  // 1. Live SOS reports from hardware LoRa pods (online gateway or offline BLE pod bridge).
  // One entry per SOS phone the pod names (it takes turns, one per packet);
  // a pod on older firmware names only the nearest, so it gives one entry.
  const podNow = Date.now();
  const podSosVictims = effectiveTelemetry
    .filter((report) => (report.msgType === 1 || report.bleVictims > 0) && report.gatewayId !== "CITIZEN-APP-GATEWAY")
    .flatMap((report) => {
      const hasGpsFix = report.fix && report.sats > 0 && report.lat !== null && report.lng !== null;
      // A pod with no GPS fix that this phone is connected to over Bluetooth
      // is within Bluetooth range of the rescuer, and the citizen is within
      // Bluetooth range of the pod: pin it at the rescuer's own position,
      // marked approximate. Pods relayed over LoRa may be far away: no pin.
      const nearRescuer =
        !hasGpsFix && report.gatewayId === "BLE-POD-LOCAL" && rescuerCoords ? rescuerCoords : null;
      const situationByStatus: Record<number, string> = {
        1: "safe",
        2: "injured",
        3: "trapped",
        4: "lost or unable to move",
      };
      const named = podVictimsInRange(report.victims, podNow);
      const callers: Array<{ name: string; disasterType: string | null; rssi: number }> = named.length
        ? named
        : [{ name: report.nearestVictimId, disasterType: report.disasterType ?? null, rssi: report.nearestRssi }];
      return callers.map((caller, i) => ({
        // One pin per phone; the name keeps the id steady while the pod takes turns.
        id: caller.name ? `LIVE-${report.nodeId}-${caller.name}` : `LIVE-${report.nodeId}${i ? `-${i}` : ""}`,
        // Shown as the citizen's SOS; the pod is only how it got here.
        label: `${caller.name || "Citizen"} (${
          caller.disasterType ? caller.disasterType.toUpperCase() : "EMERGENCY"
        })`,
        matchName: caller.name,
        matchType: caller.disasterType,
        distance: null,
        bearing: null,
        floor: null,
        // Bluetooth signal between the pod and this SOS phone. The pod
        // sends -127 when its latest scan found none.
        signalStrength: report.bleVictims > 0 && caller.rssi > -127 ? caller.rssi : null,
        // Pod-to-citizen signal: it does not change as the rescuer walks.
        signalSource: "pod" as const,
        situation: situationByStatus[report.victimStatus] || "SOS",
        lastPing: `via Pod ${report.nodeId}${
          report.gatewayId === "BLE-POD-LOCAL" || report.gatewayId === "BLE-POD-LORA" ? "" : serverDataAge
        }`,
        disasterType: caller.disasterType || "",
        lat: hasGpsFix ? report.lat : nearRescuer?.lat ?? null,
        lng: hasGpsFix ? report.lng : nearRescuer?.lng ?? null,
        hasLocation: hasGpsFix || nearRescuer !== null,
        hasGpsFix,
        isLive: true,
      }));
    });

  // 2. Direct SOS reports from Citizen App
  const citizenSosVictims = citizenSosList.map((sos) => {
    const hasCoords = typeof sos.lat === "number" && typeof sos.lng === "number";
    return {
      id: sos.id,
      label: `${sos.name || 'Citizen'} (${sos.disasterType ? sos.disasterType.toUpperCase() : 'EMERGENCY'})`,
      matchName: sos.name,
      matchType: sos.disasterType,
      distance: null,
      bearing: null,
      floor: null,
      signalStrength: null,
      situation: "trapped",
      lastPing: `live beacon${serverDataAge}`,
      disasterType: sos.disasterType || "Emergency",
      lat: hasCoords ? sos.lat : null,
      lng: hasCoords ? sos.lng : null,
      hasLocation: hasCoords,
      hasGpsFix: hasCoords,
      isLive: true,
    };
  });

  // 3. Direct Citizen SOS beacons heard over Bluetooth (works 100% offline).
  // The beacon carries no GPS, but this phone can only hear it within Bluetooth
  // range: pin it at the rescuer's own position, marked approximate, so an
  // offline SOS still shows on the map (same rule as a nearby pod with no fix).
  const bleDirectSosVictims = directVictims.map((v) => ({
    id: `BLE-${v.id}`,
    label: `${v.name || "Citizen"} (${v.disasterType ? v.disasterType.toUpperCase() : "EMERGENCY"})`,
    matchName: v.name,
    matchType: v.disasterType,
    distance: null,
    bearing: null,
    floor: null,
    signalStrength: v.rssi,
    // Heard by this phone: strength and trend guide the rescuer on foot.
    signalSource: "direct" as const,
    signalTrend: v.trend,
    situation: "trapped",
    lastPing: "heard by your phone",
    disasterType: v.disasterType || "",
    lat: rescuerCoords ? rescuerCoords.lat : null,
    lng: rescuerCoords ? rescuerCoords.lng : null,
    hasLocation: rescuerCoords !== null,
    hasGpsFix: false,
    approxNote: "heard over Bluetooth near you",
    isLive: true,
  }));

  // One entry per citizen, however many ways their SOS arrived: the server
  // entry first (phone GPS), then a pod relay (pod GPS), then this phone's own
  // Bluetooth reading, which supplies the on-foot signal guide.
  const liveSosVictims: any[] = citizenSosVictims.map((v) => ({ ...v }));
  const findSameCitizen = (v: { matchName?: string | null; matchType?: string | null }) =>
    liveSosVictims.find((e) => sameSosCitizen(e.matchName, e.matchType, v.matchName, v.matchType));
  for (const pod of podSosVictims) {
    const same = findSameCitizen(pod);
    if (!same) {
      liveSosVictims.push({ ...pod });
      continue;
    }
    if (!same.hasLocation && pod.hasLocation) {
      Object.assign(same, { lat: pod.lat, lng: pod.lng, hasLocation: true, hasGpsFix: pod.hasGpsFix });
    }
    same.lastPing = `${same.lastPing} · ${pod.lastPing}`;
  }
  for (const direct of bleDirectSosVictims) {
    const same = findSameCitizen(direct);
    if (!same) {
      liveSosVictims.push({ ...direct });
      continue;
    }
    if (!same.hasLocation && direct.hasLocation) {
      Object.assign(same, {
        lat: direct.lat, lng: direct.lng, hasLocation: true, hasGpsFix: false, approxNote: direct.approxNote,
      });
    }
    Object.assign(same, {
      signalStrength: direct.signalStrength,
      signalSource: direct.signalSource,
      signalTrend: direct.signalTrend,
      lastPing: `${same.lastPing} · ${direct.lastPing}`,
    });
  }

  useEffect(() => {
    if (!selectedVictim || ![...liveVictims, ...liveSosVictims].some((victim) => victim.id === selectedVictim)) {
      setSelectedVictim(liveSosVictims[0]?.id || liveVictims[0]?.id || "");
    }
  }, [selectedVictim, liveSosVictims, liveVictims]);

  const handleSelectVictim = (id: string) => {
    setSelectedVictim(id);
    const victim = [...liveVictims, ...liveSosVictims].find((v) => v.id === id);
    if (victim) {
      if (!victim.isLive) {
        const flStr = victim.floor === 0 ? "G" : String(victim.floor);
        setSelectedFloor(flStr);
      } else {
        setSelectedFloor("G");
      }
      // A beacon heard only over Bluetooth has no GPS: its pin (if any) is just
      // the rescuer's own position, so the radar tab's signal guide is more
      // useful for finding it.
      const onlyNearby = victim.signalSource === "direct" && !victim.hasGpsFix;
      setTab(victim.isLive && (!victim.hasLocation || onlyNearby) ? "radar" : "map");
    }
  };

  // ── Navigation ──────────────────────────────────────────────────────────
  const allMapVictims = [...liveVictims, ...liveSosVictims];

  // The target follows its pin when the SOS moves (GPS fixes only, never a
  // spot pinned at this phone), else the assignment's latest coordinates.
  const navLive = (() => {
    if (!navTarget) return null;
    const pin = navTarget.victimId ? allMapVictims.find((v) => v.id === navTarget.victimId) : null;
    if (pin && isNavigableVictim(pin)) {
      return { session: navTarget.session, lat: pin.lat as number, lng: pin.lng as number };
    }
    if (navTarget.assignmentKey && assignment && assignmentKey(assignment) === navTarget.assignmentKey) {
      const t = assignment.target as { lat?: unknown; lng?: unknown } | null;
      if (t && typeof t.lat === "number" && Number.isFinite(t.lat) && typeof t.lng === "number" && Number.isFinite(t.lng)) {
        return { session: navTarget.session, lat: t.lat, lng: t.lng };
      }
    }
    return null;
  })();
  useEffect(() => {
    if (!navLive) return;
    setNavTarget((prev) =>
      prev && prev.session === navLive.session && (prev.lat !== navLive.lat || prev.lng !== navLive.lng)
        ? { ...prev, lat: navLive.lat, lng: navLive.lng }
        : prev,
    );
  }, [navLive?.session, navLive?.lat, navLive?.lng]);

  const { view: navigationView, setFollow: setNavigationFollow } = useRescuerNavigation(rescuerCoords, navTarget);

  const startNavigation = (target: Omit<NavigationTarget, "session">) => {
    navSessionRef.current += 1;
    setNavTarget({ ...target, session: navSessionRef.current });
    setTab("map");
  };

  const stopNavigation = () => setNavTarget(null);

  const handleNavigateToVictim = (id: string) => {
    const victim = allMapVictims.find((v) => v.id === id);
    if (!victim || !isNavigableVictim(victim)) return;
    setSelectedVictim(victim.id);
    startNavigation({
      victimId: victim.id,
      assignmentKey:
        assignment && assignment.targetType === "alert" && assignment.targetId === victim.id
          ? assignmentKey(assignment)
          : null,
      lat: victim.lat as number,
      lng: victim.lng as number,
      label: victim.matchName || victim.label,
      situation: victim.situation ?? null,
    });
  };

  const handleNavigateToAssignment = () => {
    if (!assignment) return;
    const t = assignment.target as { lat?: unknown; lng?: unknown } | null;
    if (!t || typeof t.lat !== "number" || !Number.isFinite(t.lat) || typeof t.lng !== "number" || !Number.isFinite(t.lng)) {
      return;
    }
    const pinId = assignment.targetType === "alert" ? assignment.targetId : null;
    const pin = pinId ? allMapVictims.find((v) => v.id === pinId) : null;
    if (pin) setSelectedVictim(pin.id);
    startNavigation({
      victimId: pinId,
      assignmentKey: assignmentKey(assignment),
      lat: t.lat,
      lng: t.lng,
      label: assignment.targetName || pin?.matchName || pin?.label || "Assignment",
      situation: pin?.situation ?? null,
    });
  };

  // Arrived on the navigation card: for the current assignment this is the
  // same Arrived as on its card; otherwise it is only noted on this phone.
  const handleNavigationArrived = () => {
    const target = navTarget;
    const isAssignmentTarget = Boolean(
      target &&
        assignment &&
        ((target.assignmentKey !== null && target.assignmentKey === assignmentKey(assignment)) ||
          (assignment.targetType === "alert" && target.victimId !== null && target.victimId === assignment.targetId)),
    );
    if (isAssignmentTarget) {
      if (assignment && assignment.status !== "arrived") void runAssignmentAction("arrived");
    } else {
      toast.info("Marked arrived on this phone");
    }
    stopNavigation();
  };

  const tabs = [
    { id: "radar", icon: Crosshair, label: "Radar" },
    { id: "map", icon: MapPin, label: "Map" },
    { id: "pods", icon: Radio, label: "Pods" },
    { id: "log", icon: Activity, label: "Log" },
  ];

  const showCriticalAlert = liveVictims.some((v) => v.situation === "trapped");
  const criticalVictim = liveVictims.find((v) => v.situation === "trapped");

  if (!currentUser || !currentSession) return null;

  return (
    <View style={styles.container}>
      <ExpoStatusBar style="dark" />

      <View style={[styles.header, { paddingTop: insets.top > 0 ? insets.top + 8 : 12 }]}>
        <View style={styles.headerLeft}>
          <View style={styles.row}>
            <View style={styles.headerLogoBox}>
              <Navigation size={11} color="#ffffff" style={{ transform: [{ rotate: "45deg" }] }} />
            </View>
            <Text style={styles.headerTitle}>ZamboAlert</Text>
            <View style={styles.headerBadge}>
              <Text style={styles.headerBadgeText}>rescuers</Text>
            </View>
          </View>
          <View style={[styles.row, { marginTop: 4 }]}>
            <PulsingDot color={liveSosVictims.length > 0 ? "#ef4444" : "#22c55e"} />
            <Mono style={styles.headerSubtitle}>
              {liveSosVictims.length} live SOS · {effectiveTelemetry.length} pods ·{" "}
              {bleStatus === "error"
                ? "BLE scan failed"
                : bleStatus === "off"
                ? "Bluetooth off"
                : bleStatus === "denied"
                ? "BLE permission denied"
                : gatewayStatus !== "offline"
                ? `gateway ${gatewayStatus}`
                : bleStatus === "connected"
                ? `BLE ${connectedPodName || "Pod"}`
                : bleStatus === "scanning"
                ? `BLE scan: ${bleDetail}`
                : `gateway ${gatewayStatus}`}
            </Mono>
          </View>
        </View>
        <View style={[styles.row, { gap: 8 }]}>
          <TouchableOpacity
            onPress={() => setShowSettings(true)}
            style={styles.headerSettingsBtn}
          >
            <Settings size={16} color="#000000" />
          </TouchableOpacity>
        </View>
      </View>

      {rescuerEmergency && (
        <View style={styles.emergencyBanner}>
          <AlertTriangle size={16} color="#ffffff" />
          <Text style={styles.emergencyBannerText}>
            RESCUER EMERGENCY: {rescuerEmergency.toUpperCase()} ON FLOOR {selectedFloor}
          </Text>
        </View>
      )}

      {liveSosVictims.length > 0 && (
        <TouchableOpacity
          onPress={() => handleSelectVictim(liveSosVictims[0].id)}
          style={styles.criticalAlertBanner}
        >
          <View style={styles.row}>
            <AlertTriangle size={14} color="#ffffff" style={{ marginRight: 6 }} />
            <Mono style={styles.criticalAlertText}>
              LIVE SOS — {liveSosVictims[0].label}
              {liveSosVictims[0].hasGpsFix
                ? ""
                : liveSosVictims[0].hasLocation
                ? " · APPROXIMATE LOCATION"
                : " · LOCATION UNAVAILABLE"}
            </Mono>
          </View>
          <ChevronRight size={14} color="rgba(255,255,255,0.6)" />
        </TouchableOpacity>
      )}

      {showCriticalAlert && criticalVictim && (
        <TouchableOpacity
          onPress={() => handleSelectVictim(criticalVictim.id)}
          style={styles.criticalAlertBanner}
        >
          <View style={styles.row}>
            <AlertTriangle size={14} color="#ffffff" style={{ marginRight: 6 }} />
            <Mono style={styles.criticalAlertText}>
              {criticalVictim.label} TRAPPED
              {Number.isFinite(criticalVictim.distance) && Number.isFinite(criticalVictim.bearing)
                ? ` — ${(criticalVictim.distance as number).toFixed(1)} m at ${criticalVictim.bearing}°`
                : ""}
            </Mono>
          </View>
          <ChevronRight size={14} color="rgba(255,255,255,0.6)" />
        </TouchableOpacity>
      )}

      {tab === "map" ? (
        <View style={{ flex: 1 }}>
          <MapView
            victims={[...liveVictims, ...liveSosVictims]}
            selectedVictim={selectedVictim}
            onSelectVictim={handleSelectVictim}
            selectedFloor={selectedFloor}
            setSelectedFloor={setSelectedFloor}
            userPos={userPos}
            setUserPos={setUserPos}
            rescuerCoords={rescuerCoords}
            pods={effectiveTelemetry.filter((report) => report.gatewayId !== "CITIZEN-APP-GATEWAY")}
            isNavigating={isNavigating}
            setIsNavigating={setIsNavigating}
            toast={toast}
            onUpdateSituation={setUpdateModalVictimId}
            rescuerEmergency={rescuerEmergency}
            onUpdateRescuerEmergency={handleUpdateRescuerEmergency}
            navigation={navigationView}
            onStartNavigation={handleNavigateToVictim}
            onStopNavigation={stopNavigation}
            onNavigationArrived={handleNavigationArrived}
            onNavigationFollowChange={setNavigationFollow}
          />
        </View>
      ) : (
      <ScrollView
        style={styles.scrollContent}
        contentContainerStyle={styles.scrollContentContainer}
        showsVerticalScrollIndicator={false}
      >
        {tab === "radar" && (
          <RadarView
            victims={[...liveVictims, ...liveSosVictims]}
            selected={selectedVictim}
            onSelect={handleSelectVictim}
          />
        )}
        {tab === "pods" && (
          <PodsView
            nodes={effectiveTelemetry.map((report) => ({
              id: report.nodeId,
              rssi: report.loraRssi,
              snr: report.loraSnr,
              hops: report.hopCount,
              receivedAt: report.receivedAt,
              hasGpsFix: report.fix && report.sats > 0,
              isSos: report.msgType === 1 || report.bleVictims > 0,
              bleVictims: report.bleVictims,
              nearestVictimId: report.nearestVictimId,
              disasterType: report.disasterType ?? null,
              callers: podVictimsInRange(report.victims, podNow).map((v) => ({
                name: v.name,
                disasterType: v.disasterType,
              })),
              gatewayId: report.gatewayId,
            }))}
            citizenSosList={citizenSosList}
            onSelectSos={handleSelectVictim}
            assignment={assignment}
            assignmentPendingAction={assignmentPendingAction}
            assignmentQueuedAction={assignmentQueuedAction}
            onAssignmentAction={runAssignmentAction}
            onNavigateAssignment={handleNavigateToAssignment}
          />
        )}
        {tab === "log" && (
          <LogView
            log={logs}
            onAddLog={addLog}
            victims={liveVictims}
            onUpdateVictimSituation={updateVictimSituation}
            rescuerCoords={rescuerCoords}
            onSubmitLog={submitRescuerLog}
            unsentLogCount={unsentLogCount}
            onAddNewVictim={(label, situation, disaster, coords) => {
              const newId = `V-${(victimsList.length + 1).toString().padStart(3, "0")}`;
              const newVictim = {
                id: newId,
                label: label.toUpperCase(),
                distance: null,
                bearing: null,
                floor: null,
                signalStrength: null,
                situation: (situation || "safe") as any,
                lastPing: "just now",
                disasterType: disaster || "",
                lat: coords ? coords.lat : null,
                lng: coords ? coords.lng : null,
                hasLocation: Boolean(coords),
                hasGpsFix: Boolean(coords),
              };
              setVictimsList((prev) => [...prev, newVictim]);
              return newId;
            }}
          />
        )}
      </ScrollView>
      )}

      <View style={[styles.bottomNav, { paddingBottom: insets.bottom > 0 ? insets.bottom + 8 : 12 }]}>
        {tabs.map(({ id, icon: Icon, label }) => {
          const active = tab === id;
          return (
            <TouchableOpacity
              key={id}
              onPress={() => setTab(id)}
              style={[
                styles.bottomNavTab,
                active ? styles.bottomNavTabActive : null,
              ]}
            >
              <Icon
                size={20}
                color={active ? "#dc2626" : "#9ca3af"}
                strokeWidth={active ? 2.5 : 1.5}
              />
              <Mono style={[styles.bottomNavText, active ? styles.textRedBold : styles.textMuted]}>
                {label}
              </Mono>
            </TouchableOpacity>
          );
        })}
      </View>

      {updateModalVictimId && (() => {
        const victim = liveVictims.find((v) => v.id === updateModalVictimId);
        if (!victim) return null;
        return (
          <View style={styles.modalOverlay}>
            <View style={styles.modalContent}>
              <Text style={styles.modalTitle}>Update Situation</Text>
              <Mono style={styles.modalSubtitle}>{victim.label} — Floor {victim.floor === 0 ? "G" : victim.floor}</Mono>
              
              <Text style={{ fontSize: 13, color: "#374151", marginBottom: 12, fontWeight: "500" }}>
                Select current condition:
              </Text>

              {Object.keys(situationColors).map((sit) => {
                const colors = situationColors[sit as keyof typeof situationColors];
                const isCurrent = victim.situation === sit;
                return (
                  <TouchableOpacity
                    key={sit}
                    onPress={() => {
                      updateVictimSituation(victim.id, sit);
                      setUpdateModalVictimId(null);
                      toast.success(`Updated ${victim.label} situation to ${sit.toUpperCase()}`);
                    }}
                    style={[
                      styles.modalOptionRow,
                      {
                        backgroundColor: isCurrent ? colors.bg : "#ffffff",
                        borderColor: isCurrent ? colors.bg : "#e5e7eb",
                      }
                    ]}
                  >
                    <View style={[styles.modalOptionDot, { backgroundColor: isCurrent ? "#ffffff" : colors.dot }]} />
                    <Text
                      style={[
                        styles.modalOptionText,
                        { color: isCurrent ? "#ffffff" : "#1f2937" }
                      ]}
                    >
                      {sit.toUpperCase()}
                    </Text>
                  </TouchableOpacity>
                );
              })}

              <TouchableOpacity
                onPress={() => setUpdateModalVictimId(null)}
                style={styles.modalCancelBtn}
              >
                <Text style={styles.modalCancelBtnText}>Cancel</Text>
              </TouchableOpacity>
            </View>
          </View>
        );
      })()}

      {showSettings && (
        <View style={styles.modalOverlay}>
          <View style={[styles.modalContent, { maxHeight: "80%" }]}>
            <View style={{ flexDirection: "row", justifyContent: "space-between", alignItems: "center", marginBottom: 16 }}>
              <Text style={styles.modalTitle}>Security & Profile</Text>
              <TouchableOpacity onPress={() => setShowSettings(false)}>
                <X size={20} color="#6b7280" />
              </TouchableOpacity>
            </View>
            <ScrollView showsVerticalScrollIndicator={false}>
              <SessionSettingsSection
                currentUser={currentUser as any}
                session={currentSession}
                onLogout={logout}
              />
            </ScrollView>
          </View>
        </View>
      )}
    </View>
  );
}
