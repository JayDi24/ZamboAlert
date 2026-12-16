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
} from "lucide-react-native";

import { useAuth } from "../../context/AuthContext";
import { useToast } from "../context/ToastContext";
import { RescuerSettingsModal } from "../components/RescuerSettingsModal";
import { Mono, PulsingDot } from "../components/SharedUI";
import { useRescuerStyles } from "../theme/styles";
import { RadarView } from "../components/RadarView";
import { MapView } from "../components/MapView";
import { VictimStatusModal } from "../components/VictimStatusModal";
import { BackupCard } from "../components/BackupCard";
import { BackupListSheet } from "../components/BackupListSheet";
import { BackupSheet } from "../components/BackupSheet";
import { STATUS_REACH_M, distanceM, hasArrived, isNavigableVictim } from "../services/navigation";
import { liveVictims as podVictimsInRange } from "../services/podVictims";
import { SosRouteTarget, useSosRoute } from "../utils/useSosRoute";
import { preloadWalkGraph } from "../services/offlineRouter";
import { assignmentKey } from "../services/assignmentQueue";
import {
  ResolvedSos,
  SOS_RESOLVED_TTL_MS,
  SOS_STATUS_TTL_MS,
  SosStatusMark,
  UNCHECKED_SOS,
  addResolved,
  applySosAnswer,
  buildVictimStatusPayload,
  clearSosStatus,
  findSosStatus,
  isSosResolved,
  markKey,
  marksEndedByBeacon,
  type BeaconWatch,
  parseResolved,
  parseStatusMarks,
  pruneMarks,
  setSosStatus,
} from "../services/sosResolution";
import {
  fetchPodTelemetry,
  fetchCitizenSos,
  PodTelemetry,
  CitizenSosReport,
  TelemetryAuthError,
} from "../services/telemetry";
import { useRescuerBleOffline } from "../services/bleOffline";
import { useMyPod } from "../services/useMyPod";
import { useBackupCalls } from "../services/useBackupCalls";
import type { BackupCall } from "../services/backupCalls";
import {
  type CardButton,
  type JoinSituation,
  backupButtonState,
  backupPins,
  backupRouteTarget,
  chooseCard,
  goingCall,
  newestFirst,
  staleText,
} from "../services/backupRules";
import { uploadFixFrom } from "../services/rescuerLocation";
import { connectedPodId, hardwarePods, mergePodReports, myPodLink, podVictimAnchor } from "../services/podOwnership";
import { silentSosWarning, sosSignal } from "../services/sosSignal";
import { podStoppedHearing, recordPodHearing, type PodHearing } from "../services/podHearing";
import { useRescuerLogOutbox } from "../services/useRescuerLogOutbox";
import { sameSosCitizen } from "../../services/sosBeacon";
import { FIX_RANK, betterFix, fixFields, sameBeaconSession, toMs, validFix } from "../services/sosFix";
import { storeKeyFor } from "../services/logOutbox";
import { loadJson, saveJson } from "../../services/localStore";
import { onNotificationTap } from "../../services/notifications";
import { rankSosQueue } from "../services/sosPriority";
import {
  type SeenTimes,
  firstSeenTimes,
  isPinned,
  pinnedIdList,
  carryPinsToSameCitizen,
  carrySelectionToSameCitizen,
  type SelectedSosWho,
  prunePins,
  togglePin,
  trackFirstSeen,
} from "../services/sosQueueState";
import { needsLevel, needsToLabelsByUrgency } from "../../services/sosNeeds";
import { useSosPins } from "../utils/useSosPins";
import { LevelBadge, type SosQueueInfo, queueA11yText, reasonsLine } from "../components/SosQueueBadges";
import DeviceWarningBanner from "../../components/DeviceWarningBanner";
import {
  useRescuerAssignment,
  useRescuerGps,
  useRescuerLocationSync,
  useRescuerSessionGuard,
} from "../utils/hooks";

import { PodsView } from "../screens/PodsView";
import { LogView } from "../screens/LogView";


// ── Main Tab Navigator Component ──────────────────────────────────────────
// Most activity-log lines kept on the phone.
const ACTIVITY_LOG_MAX = 100;

/**
 * A list of SOS marks kept on the phone per rescuer (closed SOS, or statuses
 * set), so they work offline and survive the app being closed.
 */
function usePersistedMarks<T extends ResolvedSos>(
  key: string | null,
  parse: (raw: unknown) => T[],
  ttlMs: number,
) {
  const [list, setList] = useState<T[]>([]);
  const loadedRef = useRef<string | null>(null);
  useEffect(() => {
    loadedRef.current = null;
    setList([]);
    if (!key) return;
    let active = true;
    void loadJson<unknown>(key).then((raw) => {
      if (!active) return;
      const saved = parse(raw);
      // Marks made while loading stay.
      setList((prev) => pruneMarks([...saved, ...prev], Date.now(), ttlMs));
      loadedRef.current = key;
    });
    return () => {
      active = false;
    };
  }, [key]);
  useEffect(() => {
    if (!key || loadedRef.current !== key) return;
    void saveJson(key, list);
  }, [list, key]);
  return [list, setList] as const;
}

// Delay before the offline street graph starts loading (see the effect below).
const WALK_GRAPH_PRELOAD_DELAY_MS = 3_000;

export function MainTabNavigator() {
  const { user: currentUser, session: currentSession, logout } = useAuth();
  const toast = useToast();
  const insets = useSafeAreaInsets();
  const styles = useRescuerStyles();

  const [showSettings, setShowSettings] = useState(false);
  const [tab, setTab] = useState("radar");
  // A tapped backup notification opens the Map tab, also when the tap opened the app.
  useEffect(
    () =>
      onNotificationTap("backup", (push) => {
        setShowSettings(false);
        setTab("map");
        if (push.type === "backup") selectBackup(push.callId);
      }),
    [],
  );
  const [selectedFloor, setSelectedFloor] = useState("-1");
  const [userPos, setUserPos] = useState({ x: 47, y: 48 });
  const [isNavigating, setIsNavigating] = useState(false);
  // The selected pin; a live SOS with a GPS fix gets a route on the map.
  // Read through `selectedVictim` (below the SOS lists): it follows a merge.
  const [selectedVictimState, setSelectedVictim] = useState("");
  // Bumped on each selection, so the map fits rescuer + target once per selection.
  const [routeSession, setRouteSession] = useState(0);
  // Route to the current assignment when its target has no pin on the map.
  const [assignmentRouteKey, setAssignmentRouteKey] = useState<string | null>(null);
  // Route to the caller of this backup call, while this rescuer is going there.
  const [backupRouteId, setBackupRouteId] = useState<string | null>(null);
  // "Call for backup" (the form or the own call), or the list behind "+2 more".
  const [backupSheet, setBackupSheet] = useState<"own" | "list" | null>(null);

  const [victimsList, setVictimsList] = useState<any[]>([]);
  // Victim whose status modal is open.
  const [statusModalVictimId, setStatusModalVictimId] = useState<string | null>(null);
  const [logs, setLogs] = useState<any[]>([]);
  const [gatewayTelemetry, setGatewayTelemetry] = useState<PodTelemetry[]>([]);
  const [citizenSosList, setCitizenSosList] = useState<CitizenSosReport[]>([]);
  const [gatewayStatus, setGatewayStatus] = useState<"connecting" | "online" | "offline">("connecting");
  // When the server SOS list last arrived. With no signal the last lists stay
  // on the map, marked with their age, instead of vanishing.
  const [serverSyncedAt, setServerSyncedAt] = useState<number | null>(null);

  // Real rescuer GPS (for the Leaflet map + backend upload). The floor-plan
  // `userPos` above stays a percent position on the indoor schematic.
  const isRescuerSession = Boolean(currentUser && currentSession && currentUser.role === "rescuer");
  // True while an accepted assignment is not yet reached: GPS runs in navigation mode.
  const [assignmentEnRoute, setAssignmentEnRoute] = useState(false);
  // True while a route to an SOS is on the map (set below, once the route is known).
  const [routeNavigating, setRouteNavigating] = useState(false);
  const rescuerCoords = useRescuerGps(isRescuerSession, () => {
    toast.error("Location permission denied", {
      description: "Your position will not be shown on the map or shared.",
    });
  }, assignmentEnRoute || routeNavigating);
  // Load the offline street graph (offline road routes) once, a few seconds
  // after the rescuer screen and GPS have started: it is one block of work.
  // (InteractionManager is gone from react-native, so a plain delay.)
  useEffect(() => {
    if (!isRescuerSession) return;
    const timer = setTimeout(() => void preloadWalkGraph(), WALK_GRAPH_PRELOAD_DELAY_MS);
    return () => clearTimeout(timer);
  }, [isRescuerSession]);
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
  // useRescuerLocationSync is called below the route to the selected SOS (it sends that SOS id).
  const rescuerUserId = isRescuerSession ? currentUser?.id ?? null : null;
  // The pod this rescuer carries (registered on the Pods tab); cached on the phone.
  const myPod = useMyPod(sessionToken, rescuerUserId);
  const { pendingCount: unsentLogCount, submit: submitRescuerLog } = useRescuerLogOutbox(
    sessionToken,
    rescuerUserId,
    (count) =>
      toast.success(count === 1 ? "Offline log sent" : `${count} offline logs sent`, {
        description: "Saved field logs reached the dashboard.",
      }),
    // The server's answer to a Safe log: keep the SOS hidden only if it closed one.
    (entry, sosResolved) => {
      const ref = entry.sosMark;
      if (!ref) return;
      setResolvedSos((prev) => applySosAnswer(prev, ref, sosResolved));
      if (sosResolved && sosResolved.length === 0) {
        notClosedRef.current.add(`${ref.entryId}@${ref.at}`);
        toast.error(entry.payload.victim_label ? `SOS for ${entry.payload.victim_label} was not closed` : "SOS was not closed", {
          description:
            "The server found no single matching SOS, or it was already closed. If it still shows, close it from the dashboard.",
        });
      }
    },
  );
  // Safe logs the server answered without closing an SOS (no "closed" toast for them).
  const notClosedRef = useRef<Set<string>>(new Set());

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

  // SOS this rescuer marked safe (hidden from the map and radar) and statuses
  // they set on live SOS. Kept on the phone: offline and across restarts.
  const [resolvedSos, setResolvedSos] = usePersistedMarks<ResolvedSos>(
    rescuerUserId ? storeKeyFor("zamboalert_rescuer_sos_resolved", rescuerUserId) : null,
    parseResolved,
    SOS_RESOLVED_TTL_MS,
  );
  const [sosStatusMarks, setSosStatusMarks] = usePersistedMarks<SosStatusMark>(
    rescuerUserId ? storeKeyFor("zamboalert_rescuer_sos_status", rescuerUserId) : null,
    parseStatusMarks,
    SOS_STATUS_TTL_MS,
  );
  // SOS this rescuer pinned "Rescue first" (rescue queue), kept on the phone too.
  const [sosPins, setSosPins] = useSosPins(
    rescuerUserId ? storeKeyFor("zamboalert_rescuer_sos_pins", rescuerUserId) : null,
  );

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
  const enRoute = assignment?.status === "accepted";
  useEffect(() => {
    setAssignmentEnRoute(enRoute);
  }, [enRoute]);

  // Backup calls between rescuers. They are never part of the SOS lists below.
  const backup = useBackupCalls(sessionToken, rescuerUserId, rescuerCoords, assignment !== null, {
    onNotice: ({ tone, title, description }) => toast[tone](title, { description }),
    onUnauthorized: () => handleSessionRevoked(),
  });
  const selectBackup = backup.select;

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

  // Victims logged on this phone; once marked safe they leave the map and
  // radar (they stay in the Log tab).
  const liveVictims = victimsList.filter((v) => v.situation !== "safe");

  // Offline: the server data below is the last that arrived; say how old it is.
  const serverDataAge =
    gatewayStatus === "offline" && serverSyncedAt !== null
      ? ` · last online update ${Math.max(0, Math.round((Date.now() - serverSyncedAt) / 60000))} min ago`
      : "";

  // Merge gateway telemetry (the last list received, kept while offline) with
  // offline BLE pod/mesh telemetry; the newer report per pod wins (keeping the
  // pod's registered owner from the server).
  const effectiveTelemetry = mergePodReports(gatewayTelemetry, blePods);
  const podList = hardwarePods(effectiveTelemetry);
  const podOwnership = { myPodId: myPod.podId, ownPosition: rescuerCoords };

  // 1. Live SOS reports from hardware LoRa pods (online gateway or offline BLE pod bridge).
  // One entry per SOS phone the pod names (it takes turns, one per packet);
  // a pod on older firmware names only the nearest, so it gives one entry.
  const podNow = Date.now();
  const podSosVictims = effectiveTelemetry
    .filter((report) => (report.msgType === 1 || report.bleVictims > 0) && report.gatewayId !== "CITIZEN-APP-GATEWAY")
    .flatMap((report) => {
      // The pod's GPS fix; with none, a pod near a rescuer borrows that
      // rescuer's position, marked approximate: this phone's for its own pod
      // or the pod it is connected to over Bluetooth, the owner's for another
      // online rescuer's pod. Pods relayed over LoRa may be far away: no pin.
      const anchor = podVictimAnchor(report, podOwnership);
      const hasGpsFix = anchor !== null && anchor.hasGpsFix;
      const situationByStatus: Record<number, string> = {
        1: "safe",
        2: "injured",
        3: "trapped",
        4: "lost or unable to move",
      };
      const named = podVictimsInRange(report.victims, podNow);
      const callers: Array<{
        name: string;
        disasterType: string | null;
        rssi: number;
        lat?: number | null;
        lng?: number | null;
        accuracy?: number | null;
        locatedAt?: string | null;
      }> = named.length
        ? named
        : [{
            name: report.nearestVictimId,
            disasterType: report.disasterType ?? null,
            rssi: report.nearestRssi,
            lat: report.victimLat,
            lng: report.victimLng,
            accuracy: report.victimAccuracy,
            locatedAt: report.receivedAt,
          }];
      const podLabel = `via pod ${report.nodeId}`;
      return callers.map((caller, i) => {
        // The citizen phone's own GPS from its beacon, relayed by the pod.
        const own = caller.name ? validFix(caller.lat, caller.lng) : null;
        const position = own
          ? {
              lat: own.lat,
              lng: own.lng,
              hasLocation: true,
              hasGpsFix: true,
              fixRank: FIX_RANK.citizenGps,
              fixAt: toMs(caller.locatedAt) ?? toMs(report.receivedAt),
              accuracy: typeof caller.accuracy === "number" && caller.accuracy > 0 ? caller.accuracy : null,
              fixSource: podLabel,
            }
          : {
              lat: anchor ? anchor.lat : null,
              lng: anchor ? anchor.lng : null,
              hasLocation: anchor !== null,
              hasGpsFix,
              fixRank: anchor === null ? FIX_RANK.none : hasGpsFix ? FIX_RANK.podGps : FIX_RANK.approx,
              fixAt: toMs(report.receivedAt),
              accuracy: null,
              fixSource: null,
            };
        return {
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
          situation: situationByStatus[report.victimStatus] || UNCHECKED_SOS,
          lastPing: `via Pod ${report.nodeId}${
            report.gatewayId === "BLE-POD-LOCAL" || report.gatewayId === "BLE-POD-LORA" ? "" : serverDataAge
          }`,
          disasterType: caller.disasterType || "",
          ...position,
          isLive: true,
        };
      });
    });

  // Ages of last-heard times must keep counting while nothing else changes.
  const [, setAgeTick] = useState(0);
  useEffect(() => {
    const timer = setInterval(() => setAgeTick((n) => n + 1), 30_000);
    return () => clearInterval(timer);
  }, []);
  const signalFor = (sos: CitizenSosReport) =>
    sosSignal(sos.lastSeenAt, gatewayStatus === "offline", Date.now());

  // A server SOS whose phone has no internet ends when the pod that heard its
  // beacon still reports but no longer hears it: the citizen turned it off.
  // Works offline, over the pod's Bluetooth or LoRa link.
  const podHearingRef = useRef<PodHearing[]>([]);
  podHearingRef.current = recordPodHearing(podHearingRef.current, podList, podNow);
  const openCitizenSos = citizenSosList.filter(
    (sos) => signalFor(sos).live || !podStoppedHearing(sos, podHearingRef.current, podList, podNow),
  );

  // 2. Direct SOS reports from Citizen App
  const citizenSosVictims = openCitizenSos.map((sos) => {
    const hasCoords = typeof sos.lat === "number" && typeof sos.lng === "number";
    const signal = signalFor(sos);
    return {
      id: sos.id,
      // Not heard lately; cleared when a pod or this phone hears them.
      silent: !signal.live,
      // Silent while this rescuer is online: the citizen may have cancelled
      // with no internet. Cleared with `silent`.
      silentWarning: silentSosWarning(signal),
      // The server SOS id; kept when pod or Bluetooth reports merge into it.
      serverSosId: sos.id,
      createdAt: sos.createdAt,
      label: `${sos.name || 'Citizen'} (${sos.disasterType ? sos.disasterType.toUpperCase() : 'EMERGENCY'})`,
      matchName: sos.name,
      matchType: sos.disasterType,
      distance: null,
      bearing: null,
      floor: null,
      signalStrength: null,
      // Just an SOS until a rescuer checks the citizen.
      situation: UNCHECKED_SOS,
      lastPing: signal.text,
      disasterType: sos.disasterType || "Emergency",
      lat: hasCoords ? sos.lat : null,
      lng: hasCoords ? sos.lng : null,
      hasLocation: hasCoords,
      hasGpsFix: hasCoords,
      // The phone sends its position with every check-in (lastSeenAt).
      fixRank: hasCoords ? FIX_RANK.citizenGps : FIX_RANK.none,
      fixAt: hasCoords ? toMs(sos.lastSeenAt) : null,
      accuracy: null,
      fixSource: null,
      // What the citizen said they need (server only: the beacon does not
      // carry it). It raises the queue level and adds reasons; pod and
      // Bluetooth merges below never overwrite it.
      needs: sos.needs,
      needsLevel: needsLevel(sos.needs),
      needLabels: needsToLabelsByUrgency(sos.needs),
      description: sos.description,
      // Offline: these are the last needs received (" · last online update N min ago").
      needsAgeNote: serverDataAge,
      isLive: true,
    };
  });

  // 3. Direct Citizen SOS beacons heard over Bluetooth (works 100% offline).
  // A newer beacon carries the citizen phone's GPS: pinned there. Without
  // one, this phone can only hear it within Bluetooth range: pin it at the
  // rescuer's own position, marked approximate, so an offline SOS still shows
  // on the map (same rule as a nearby pod with no fix).
  const bleDirectSosVictims = directVictims.map((v) => {
    const own = validFix(v.lat, v.lng);
    const position = own
      ? {
          lat: own.lat,
          lng: own.lng,
          hasLocation: true,
          hasGpsFix: true,
          fixRank: FIX_RANK.citizenGps,
          fixAt: v.locatedAt,
          accuracy: typeof v.accuracy === "number" && v.accuracy > 0 ? v.accuracy : null,
          fixSource: "heard by your phone",
        }
      : {
          lat: rescuerCoords ? rescuerCoords.lat : null,
          lng: rescuerCoords ? rescuerCoords.lng : null,
          hasLocation: rescuerCoords !== null,
          hasGpsFix: false,
          fixRank: rescuerCoords ? FIX_RANK.approx : FIX_RANK.none,
          fixAt: v.lastSeenAt,
          accuracy: null,
          fixSource: null,
          approxNote: "heard over Bluetooth near you",
        };
    return {
      id: `BLE-${v.id}`,
      label: `${v.name || "Citizen"} (${v.disasterType ? v.disasterType.toUpperCase() : "EMERGENCY"})`,
      matchName: v.name,
      matchType: v.disasterType,
      // Which SOS press this is: tells a new SOS from one marked safe.
      beaconSession: v.session,
      distance: null,
      bearing: null,
      floor: null,
      signalStrength: v.rssi,
      // Heard by this phone: strength and trend guide the rescuer on foot.
      signalSource: "direct" as const,
      signalTrend: v.trend,
      situation: UNCHECKED_SOS,
      lastPing: "heard by your phone",
      disasterType: v.disasterType || "",
      ...position,
      isLive: true,
    };
  });

  // One entry per citizen, however many ways their SOS arrived: the server
  // entry first (phone GPS), then pod relays, then this phone's own Bluetooth
  // reading, which supplies the on-foot signal guide. The pin goes to the best
  // position among them (sosFix.ts): the citizen's own GPS (server, or beacon
  // direct / via a pod; the newest of these), else a pod's GPS, else near
  // the rescuer. Two beacons with different SOS sessions stay apart.
  const mergedSosVictims: any[] = citizenSosVictims.map((v) => ({ ...v }));
  const findSameCitizen = (v: { matchName?: string | null; matchType?: string | null; beaconSession?: number | null }) =>
    mergedSosVictims.find(
      (e) =>
        sameSosCitizen(e.matchName, e.matchType, v.matchName, v.matchType) &&
        sameBeaconSession(e.beaconSession, v.beaconSession),
    );
  for (const pod of podSosVictims) {
    const same = findSameCitizen(pod);
    if (!same) {
      mergedSosVictims.push({ ...pod });
      continue;
    }
    if (betterFix(same, pod)) Object.assign(same, fixFields(pod));
    // A pod hears them now: its word replaces "no signal".
    same.lastPing = same.silent ? pod.lastPing : `${same.lastPing} · ${pod.lastPing}`;
    same.silent = false;
    same.silentWarning = null;
  }
  for (const direct of bleDirectSosVictims) {
    const same = findSameCitizen(direct);
    if (!same) {
      mergedSosVictims.push({ ...direct });
      continue;
    }
    if (betterFix(same, direct)) Object.assign(same, fixFields(direct));
    Object.assign(same, {
      signalStrength: direct.signalStrength,
      signalSource: direct.signalSource,
      signalTrend: direct.signalTrend,
      beaconSession: direct.beaconSession,
      silent: false,
      silentWarning: null,
      lastPing: same.silent ? direct.lastPing : `${same.lastPing} · ${direct.lastPing}`,
    });
  }


  // SOS this rescuer closed are hidden (Map, Radar, banner, count, Pods); a
  // status they set replaces the default "SOS".
  const marksNow = Date.now();
  // A citizen marked safe who sends a new SOS with no internet is only a
  // Bluetooth beacon with the same name: a new beacon session (or, heard only
  // through a pod, a beacon that was gone and is back) ends the "safe" mark
  // and the new SOS shows.
  const beaconHeardRef = useRef(new Map<string, BeaconWatch>());
  const appRunStartRef = useRef(Date.now());
  const endedMarks = marksEndedByBeacon(
    resolvedSos, mergedSosVictims, beaconHeardRef.current, appRunStartRef.current, marksNow,
  );
  const endedMarkKeys = endedMarks.map(markKey).join("\n");
  const activeResolvedSos = endedMarks.length
    ? resolvedSos.filter((m) => !endedMarks.includes(m))
    : resolvedSos;
  useEffect(() => {
    if (!endedMarkKeys) return;
    const ended = new Set(endedMarkKeys.split("\n"));
    setResolvedSos((prev) => prev.filter((m) => !ended.has(markKey(m))));
  }, [endedMarkKeys, setResolvedSos]);
  const liveSosVictims: any[] = mergedSosVictims
    .filter((v) => !isSosResolved(v, activeResolvedSos, marksNow))
    .map((v) => {
      const status = findSosStatus(v, sosStatusMarks, marksNow);
      return status ? { ...v, situation: status, statusSetByRescuer: true } : v;
    });
  const visibleCitizenSosList = openCitizenSos.filter(
    (sos) =>
      !isSosResolved(
        { id: sos.id, serverSosId: sos.id, matchName: sos.name, matchType: sos.disasterType, createdAt: sos.createdAt },
        activeResolvedSos,
        marksNow,
      ),
  );

  const allMapVictims = [...liveVictims, ...liveSosVictims];

  // ── The selection follows a merge ──────────────────────────────────────
  // A selected Bluetooth or pod entry (BLE-/LIVE-) that merged into the same
  // citizen's server SOS (or a pod entry) takes that entry's id: the
  // selection moves with it, so the route and close-range ring stay. Only
  // with exactly one match (sosQueueState.ts); else it is left as before. It
  // only keeps the rescuer's own tap: nothing is ever selected by itself.
  const selectedWhoRef = useRef<SelectedSosWho | null>(null);
  const selectedFound = selectedVictimState
    ? allMapVictims.find((v) => v.id === selectedVictimState)
    : undefined;
  const carriedSelection =
    selectedVictimState && !selectedFound
      ? carrySelectionToSameCitizen(selectedWhoRef.current, liveSosVictims)
      : null;
  const selectedVictim = carriedSelection ?? selectedVictimState;
  // Who is selected, kept only while the entry is there (a selection gone for
  // a while is never revived). Left as it is while a carry waits to be saved.
  if (!carriedSelection) {
    selectedWhoRef.current =
      selectedFound && selectedFound.isLive
        ? {
            id: selectedFound.id,
            matchName: selectedFound.matchName ?? null,
            matchType: selectedFound.matchType ?? null,
            beaconSession: selectedFound.beaconSession ?? null,
          }
        : null;
  }
  useEffect(() => {
    if (carriedSelection) setSelectedVictim(carriedSelection);
  }, [carriedSelection]);

  // ── Rescue queue: who to reach first (sosPriority.ts) ──────────────────
  // It only orders the banner, Radar list and Pods SOS rows and adds badges;
  // it never selects an SOS or draws a route. Map pins keep their order.
  const firstSeenRef = useRef<Record<string, SeenTimes>>({});
  firstSeenRef.current = trackFirstSeen(firstSeenRef.current, liveSosVictims.map((v) => v.id), marksNow);
  // A pin goes at once when its SOS is resolved or safe, else after a long absence.
  const pinWho = (v: any) => ({
    matchName: v.matchName ?? null,
    matchType: v.matchType ?? null,
    beaconSession: v.beaconSession ?? null,
  });
  const pinEntries = [
    ...mergedSosVictims
      .filter((v) => isSosResolved(v, activeResolvedSos, marksNow))
      .map((v) => ({ id: v.id, serverSosId: v.serverSosId ?? null, closed: true, ...pinWho(v) })),
    ...liveSosVictims.map((v) => ({
      id: v.id,
      serverSosId: v.serverSosId ?? null,
      closed: String(v.situation || "").toLowerCase() === "safe",
      ...pinWho(v),
    })),
  ];
  // A pin whose entry id vanished in a merge (BLE-xxx -> server SOS) follows
  // the one entry that is now the same citizen, keeping its order and times.
  const activePins = prunePins(
    carryPinsToSameCitizen(sosPins, pinEntries),
    pinEntries,
    marksNow,
    appRunStartRef.current,
  );
  useEffect(() => {
    if (activePins !== sosPins) setSosPins(activePins);
  }, [activePins, sosPins, setSosPins]);
  const assignedSosId =
    assignment && assignment.targetType === "alert" && assignment.status !== "arrived"
      ? String(assignment.targetId)
      : null;
  const sosQueue = rankSosQueue(liveSosVictims, {
    now: marksNow,
    rescuer: rescuerCoords ? { lat: rescuerCoords.lat, lng: rescuerCoords.lng } : null,
    assignedId: assignedSosId,
    pinnedIds: pinnedIdList(activePins),
    firstSeenAt: firstSeenTimes(firstSeenRef.current),
  });
  const queueInfoById: Record<string, SosQueueInfo> = {};
  for (const r of sosQueue) {
    queueInfoById[r.entry.id] = { rank: r.rank, level: r.level, reasons: r.reasons, pinned: isPinned(activePins, r.entry) };
  }
  // Live SOS in queue order; any left out of the queue (safe) after them.
  const rankedSosVictims = [
    ...sosQueue.map((r) => r.entry),
    ...liveSosVictims.filter((v) => !queueInfoById[v.id]),
  ];
  const queueInfoForSos = (sosId: string): SosQueueInfo | null => {
    const r = sosQueue.find((q) => q.entry.id === sosId || q.entry.serverSosId === sosId);
    return r ? queueInfoById[r.entry.id] : null;
  };
  // "Rescue first" on the map card: pins or unpins; selection and route stay.
  const toggleSosPin = (id: string) => {
    const entry = liveSosVictims.find((v) => v.id === id);
    if (!entry) return;
    setSosPins((prev) => togglePin(prev, entry, Date.now()));
  };
  const nextSos = sosQueue.length > 0 ? sosQueue[0] : null;

  // A server SOS a pod or this phone hears now is live, whatever the server says.
  const mergedFor = (sosId: string) => mergedSosVictims.find((v) => v.serverSosId === sosId);
  const shownSignal = (sos: CitizenSosReport) => {
    const signal = signalFor(sos);
    const merged = mergedFor(sos.id);
    return !signal.live && merged && !merged.silent
      ? { live: true, text: merged.lastPing, mayHaveCancelled: false }
      : signal;
  };
  // The dispatched SOS has gone silent: it may have been cancelled offline.
  const assignmentWarning =
    assignment && assignment.targetType === "alert" && assignment.status !== "arrived"
      ? mergedFor(String(assignment.targetId))?.silentWarning ?? null
      : null;

  // Pods tab: re-read the registered pod each time the tab opens.
  const refreshMyPod = myPod.refresh;
  useEffect(() => {
    if (tab === "pods") void refreshMyPod();
  }, [tab, refreshMyPod]);
  const myPodHeard = myPodLink(myPod.podId, gatewayTelemetry, gatewayStatus === "online", blePods);
  const bleConnectedPodId = connectedPodId(blePods, bleStatus === "connected");

  const clearSelection = () => {
    setSelectedVictim("");
    setAssignmentRouteKey(null);
    setBackupRouteId(null);
  };

  /** Selects a pin; a live SOS with a GPS fix gets a route (fitted once). */
  const selectVictim = (id: string) => {
    setSelectedVictim(id);
    setAssignmentRouteKey(null);
    setBackupRouteId(null);
    setRouteSession((n) => n + 1);
  };

  // Tapping the LIVE SOS banner, a Radar entry or a Pods SOS row.
  const handleSelectVictim = (id: string) => {
    const victim = allMapVictims.find((v) => v.id === id || v.serverSosId === id);
    if (!victim) return;
    selectVictim(victim.id);
    if (!victim.isLive) {
      const flStr = victim.floor === 0 ? "G" : String(victim.floor);
      setSelectedFloor(flStr);
    } else {
      setSelectedFloor("G");
    }
    // A beacon heard only over Bluetooth with no GPS in it: its pin (if any)
    // is just the rescuer's own position, so the radar tab's signal guide is
    // more useful for finding it. With the citizen's GPS it opens the map.
    const onlyNearby = victim.signalSource === "direct" && !victim.hasGpsFix;
    // Tapped on the Map tab (banner): it stays on the map, which shows a
    // close-range ring around the rescuer and an "Open radar" button.
    if (victim.isLive && onlyNearby && tab === "map") return;
    setTab(victim.isLive && (!victim.hasLocation || onlyNearby) ? "radar" : "map");
  };

  // "Open radar" on the map card of a close-range SOS: the same SOS stays selected.
  const handleOpenRadar = (id: string) => {
    if (id !== selectedVictim) selectVictim(id);
    setTab("radar");
  };

  // Tapping a pin on the map: a pin already selected, or one the rescuer has
  // reached (30 m, or the GPS accuracy), opens its status; otherwise it is
  // selected and its route shown.
  const handleMapPinTap = (id: string) => {
    const victim = allMapVictims.find((v) => v.id === id);
    if (!victim) return;
    if (id === selectedVictim) {
      setStatusModalVictimId(id);
      return;
    }
    const reached =
      rescuerCoords !== null &&
      Number.isFinite(victim.lat) &&
      Number.isFinite(victim.lng) &&
      hasArrived(
        distanceM(rescuerCoords, { lat: victim.lat, lng: victim.lng }),
        // A poor fix widens the reach, but never past 50 m: a rescuer that far
        // away tapping a pin wants its route, not the status sheet.
        rescuerCoords.accuracy !== null ? Math.min(rescuerCoords.accuracy, 50) : null,
        STATUS_REACH_M,
      );
    selectVictim(id);
    if (reached) setStatusModalVictimId(id);
  };

  // "Show route" on the assignment card: its SOS pin when it has one, else
  // the assignment's own coordinates.
  const handleShowAssignmentRoute = () => {
    if (!assignment) return;
    const pinId = assignment.targetType === "alert" ? assignment.targetId : null;
    const pin = pinId ? allMapVictims.find((v) => v.id === pinId || v.serverSosId === pinId) : null;
    if (pin) {
      handleSelectVictim(pin.id);
      return;
    }
    const t = assignment.target as { lat?: unknown; lng?: unknown } | null;
    if (!t || typeof t.lat !== "number" || !Number.isFinite(t.lat) || typeof t.lng !== "number" || !Number.isFinite(t.lng)) {
      return;
    }
    setSelectedVictim("");
    setBackupRouteId(null);
    setAssignmentRouteKey(assignmentKey(assignment));
    setRouteSession((n) => n + 1);
    setTab("map");
  };

  // ── Backup calls ───────────────────────────────────────────────────────
  const goingBackup = goingCall(backup.state.calls);
  const goingBackupId = goingBackup?.id ?? null;
  const backupCard = chooseCard(backup.state.calls, backup.state.hidden, backup.selectedId);
  const backupStale = staleText(backup.state.online, backup.state.syncedAt, marksNow);
  const backupSituation: JoinSituation = {
    assigned: assignment !== null,
    ownOpen: Boolean(backup.state.own?.call),
    goingId: goingBackupId,
  };
  // The route ends when the call closes or this rescuer no longer goes there.
  useEffect(() => {
    setBackupRouteId((id) => (id === goingBackupId ? id : null));
  }, [goingBackupId]);

  // The list behind "+2 more" closes with the last of those calls.
  const hasMoreBackups = backupCard !== null && backupCard.others.length > 0;
  useEffect(() => {
    if (!hasMoreBackups) setBackupSheet((sheet) => (sheet === "list" ? null : sheet));
  }, [hasMoreBackups]);

  const showBackupRoute = (callId: string) => {
    clearSelection();
    setBackupRouteId(callId);
    setRouteSession((n) => n + 1);
    setTab("map");
  };

  const handleBackupButton = async (button: CardButton, call: BackupCall) => {
    if (button === "join") {
      if (await backup.join(call.id)) showBackupRoute(call.id);
    } else if (button === "route") showBackupRoute(call.id);
    else if (button === "arrived") backup.arrived(call.id);
    else if (button === "leave") backup.leave(call.id);
    else backup.notNow(call.id);
  };

  // ── Route to the selected SOS ──────────────────────────────────────────
  // It follows the pin when the SOS moves (GPS fixes only, never a spot
  // pinned at this phone).
  const selectedEntry = selectedVictim ? allMapVictims.find((v) => v.id === selectedVictim) : undefined;
  const assignmentRouteTarget = (() => {
    if (!assignmentRouteKey || !assignment || assignmentKey(assignment) !== assignmentRouteKey) return null;
    const t = assignment.target as { lat?: unknown; lng?: unknown; disasterType?: unknown } | null;
    if (!t || typeof t.lat !== "number" || !Number.isFinite(t.lat) || typeof t.lng !== "number" || !Number.isFinite(t.lng)) {
      return null;
    }
    return {
      lat: t.lat,
      lng: t.lng,
      name: assignment.targetName || "Assignment",
      disasterType: typeof t.disasterType === "string" ? t.disasterType : null,
    };
  })();
  // It follows the caller as their position comes in.
  const backupTarget = goingBackupId === backupRouteId ? backupRouteTarget(goingBackup) : null;
  const routeTarget: SosRouteTarget | null =
    selectedEntry && selectedEntry.isLive && isNavigableVictim(selectedEntry)
      ? {
          session: routeSession,
          lat: selectedEntry.lat as number,
          lng: selectedEntry.lng as number,
          fixAt: typeof selectedEntry.fixAt === "number" ? selectedEntry.fixAt : null,
        }
      : !selectedEntry && backupTarget
      ? { session: routeSession, lat: backupTarget.lat, lng: backupTarget.lng, fixAt: backupTarget.fixAt }
      : !selectedEntry && assignmentRouteTarget
      ? { session: routeSession, lat: assignmentRouteTarget.lat, lng: assignmentRouteTarget.lng }
      : null;
  const sosRoute = useSosRoute(rescuerCoords, routeTarget);
  // The dashboard draws the route to the server SOS this rescuer picked and is
  // shown a route to; Bluetooth/pod-only entries (no server id) send null.
  useRescuerLocationSync(
    sessionToken,
    rescuerCoords,
    () => handleSessionRevoked(),
    selectedEntry && sosRoute !== null ? selectedEntry.serverSosId ?? null : null,
  );
  // GPS in navigation mode (1 s fixes) while a route to an SOS is shown.
  const routeShown = sosRoute !== null;
  useEffect(() => {
    setRouteNavigating(routeShown);
  }, [routeShown]);

  // ── Victim status (status modal and Log tab) ───────────────────────────
  /**
   * Records how a victim is: one victim_update log (sent now or once online),
   * an activity line, and the change on this phone. For a live SOS, Safe
   * closes it (hidden here at once; the server closes it when the log
   * arrives); Injured / Trapped replace its "SOS" status.
   */
  const recordVictimStatus = async (
    victim: any,
    status: string,
    extra: { notes?: string; disasterType?: string } = {},
  ) => {
    const name = victim.matchName || victim.label;
    const now = Date.now();
    const payload = buildVictimStatusPayload(victim, status, rescuerCoords, extra);

    // A Safe log about a live SOS carries its mark, so the server's answer can
    // confirm the close or take the mark back.
    const sosMark = victim.isLive && status === "safe" ? { entryId: victim.id, at: now } : undefined;
    if (victim.isLive) {
      if (status === "safe") {
        setResolvedSos((prev) => addResolved(prev, victim, now));
        setSosStatusMarks((prev) => clearSosStatus(prev, victim));
      } else {
        setSosStatusMarks((prev) => setSosStatus(prev, victim, status, now));
      }
    } else {
      updateVictimSituation(victim.id, status, extra.disasterType);
    }
    if (status === "safe" && selectedVictim === victim.id) clearSelection();

    // Reaching the assignment's SOS also counts as arriving there. It runs
    // after the log is saved on the phone (a slow link cannot lose the log)
    // and before the log is sent: a Safe log would close the SOS and free
    // this rescuer first.
    const arrives =
      victim.isLive &&
      assignment &&
      assignment.status !== "arrived" &&
      assignment.targetType === "alert" &&
      (assignment.targetId === victim.serverSosId || assignment.targetId === victim.id);

    addLog("victim", payload.message || `Victim status update for ${name}`, false);
    const result = await submitRescuerLog(payload, {
      sosMark,
      before: arrives ? () => runAssignmentAction("arrived") : undefined,
    });
    const queued =
      result === "queued" ? { description: "Will reach the dashboard when the phone reconnects." } : undefined;
    if (sosMark) {
      const key = `${sosMark.entryId}@${sosMark.at}`;
      if (notClosedRef.current.delete(key)) return; // the server said no; already told
      if (result === "queued") {
        toast.success(`${name} marked safe`, {
          description: "The SOS closes when the log reaches the dashboard.",
        });
      } else {
        toast.success(`${name} marked safe — SOS closed`);
      }
    } else {
      toast.success(`Status set: ${status.toUpperCase()}`, queued);
    }
  };

  const tabs = [
    { id: "radar", icon: Crosshair, label: "Radar" },
    { id: "map", icon: MapPin, label: "Map" },
    { id: "pods", icon: Radio, label: "Pods" },
    { id: "log", icon: Activity, label: "Log" },
  ];

  // Only a rescuer-set Trapped raises this banner, never an unchecked SOS.
  const criticalVictim = [...liveVictims, ...liveSosVictims.filter((v) => v.statusSetByRescuer)].find(
    (v) => v.situation === "trapped",
  );
  const showCriticalAlert = Boolean(criticalVictim);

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
            <Text style={styles.headerTitle} numberOfLines={1}>ZamboAlert</Text>
            <View style={styles.headerBadge}>
              <Text style={styles.headerBadgeText}>rescuers</Text>
            </View>
          </View>
          <View style={[styles.row, { marginTop: 4 }]}>
            <PulsingDot color={liveSosVictims.length > 0 ? "#ef4444" : "#22c55e"} />
            <Mono style={styles.headerSubtitle}>
              {liveSosVictims.length} live SOS · {podList.length} pods ·{" "}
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

      <DeviceWarningBanner style={{ paddingHorizontal: 16, paddingTop: 8 }} />

      {/* The #1 of the rescue queue; tapping it only selects it, as before. */}
      {nextSos && (() => {
        const next = nextSos.entry;
        const stateText = next.silentWarning
          ? "SOS (NO SIGNAL · MAY BE CANCELLED)"
          : next.silent
          ? "SOS (NO SIGNAL)"
          : "LIVE SOS";
        const queuedText = sosQueue.length > 1 ? ` · ${sosQueue.length} queued` : "";
        const locationText = next.hasGpsFix
          ? ""
          : next.hasLocation
          ? " · APPROXIMATE LOCATION"
          : " · LOCATION UNAVAILABLE";
        const why = reasonsLine(nextSos.reasons);
        return (
          <TouchableOpacity
            onPress={() => handleSelectVictim(next.id)}
            style={styles.criticalAlertBanner}
            accessibilityRole="button"
            accessibilityLabel={`${stateText}${queuedText}. Next: ${next.label}${locationText}. ${queueA11yText(
              queueInfoById[next.id],
            )}`}
          >
            <View style={[styles.row, { flexShrink: 1, alignItems: "flex-start" }]}>
              <AlertTriangle size={14} color="#ffffff" style={{ marginRight: 6, marginTop: 1 }} />
              <View style={{ flexShrink: 1, gap: 4 }}>
                <Mono style={styles.criticalAlertText}>
                  {stateText}
                  {queuedText}
                </Mono>
                <View style={[styles.row, { flexWrap: "wrap", gap: 6 }]}>
                  <View style={[styles.miniBadge, { backgroundColor: "#ffffff" }]}>
                    <Text style={[styles.miniBadgeText, { color: "#dc2626" }]}>#{nextSos.rank} NEXT</Text>
                  </View>
                  <LevelBadge level={nextSos.level} onRed />
                  <Mono style={[styles.criticalAlertText, { fontWeight: "700" }]}>
                    {next.label}
                    {locationText}
                  </Mono>
                </View>
                {why ? (
                  <Mono style={[styles.criticalAlertText, { fontWeight: "400" }]} numberOfLines={2}>
                    {why}
                  </Mono>
                ) : null}
              </View>
            </View>
            <ChevronRight size={14} color="rgba(255,255,255,0.6)" />
          </TouchableOpacity>
        );
      })()}

      {showCriticalAlert && criticalVictim && (
        <TouchableOpacity
          onPress={() => handleSelectVictim(criticalVictim.id)}
          style={styles.criticalAlertBanner}
        >
          <View style={[styles.row, { flexShrink: 1 }]}>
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

      {backupCard && (
        <BackupCard
          call={backupCard.call}
          moreCount={backupCard.others.length}
          me={rescuerCoords}
          situation={backupSituation}
          busy={backup.state.busy}
          stale={backupStale}
          onButton={handleBackupButton}
          onShowMore={() => setBackupSheet("list")}
        />
      )}

      {tab === "map" ? (
        <View style={{ flex: 1 }}>
          <MapView
            victims={allMapVictims}
            selectedVictim={selectedVictim}
            onSelectVictim={handleMapPinTap}
            selectedFloor={selectedFloor}
            setSelectedFloor={setSelectedFloor}
            userPos={userPos}
            setUserPos={setUserPos}
            rescuerCoords={rescuerCoords}
            pods={podList}
            myPodId={myPod.podId}
            isNavigating={isNavigating}
            setIsNavigating={setIsNavigating}
            toast={toast}
            onUpdateSituation={setStatusModalVictimId}
            backupState={backupButtonState(backup.state)}
            onOpenBackup={() => setBackupSheet("own")}
            backupPins={backupPins(backup.state.calls, backup.selectedId)}
            onSelectBackup={backup.select}
            route={sosRoute}
            routeTargetCard={
              backupTarget
                ? { name: `Backup: ${backupTarget.name}`, disasterType: null, isBackup: true }
                : assignmentRouteTarget
                ? { name: assignmentRouteTarget.name, disasterType: assignmentRouteTarget.disasterType }
                : null
            }
            onClearSelection={clearSelection}
            queueInfo={queueInfoById}
            onTogglePin={toggleSosPin}
            onOpenRadar={handleOpenRadar}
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
            victims={[
              ...liveVictims,
              // Live SOS in rescue-queue order, with their place in it.
              ...rankedSosVictims.map((v) => (queueInfoById[v.id] ? { ...v, queue: queueInfoById[v.id] } : v)),
            ]}
            selected={selectedVictim}
            onSelect={handleSelectVictim}
          />
        )}
        {tab === "pods" && (
          <PodsView
            nodes={podList.map((report) => ({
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
              isMine: myPod.podId !== null && report.nodeId === myPod.podId,
              ownerName: report.owner ? report.owner.name || "Rescuer" : null,
            }))}
            myPod={{ podId: myPod.podId, loaded: myPod.loaded, link: myPodHeard }}
            connectedPodId={bleConnectedPodId}
            onRegisterPod={myPod.register}
            onRemovePod={myPod.remove}
            citizenSosList={visibleCitizenSosList.map((sos) => {
              // The pin sits at a beacon GPS fix (heard here or via a pod): show that one.
              const merged = mergedFor(sos.id);
              const beaconFix =
                merged && merged.fixSource && merged.hasGpsFix && Number.isFinite(merged.lat) && Number.isFinite(merged.lng)
                  ? { lat: merged.lat as number, lng: merged.lng as number, source: merged.fixSource as string }
                  : null;
              return {
                ...sos,
                signal: shownSignal(sos),
                beaconFix,
                queue: queueInfoForSos(sos.id),
                // Offline: the needs shown are the last received.
                needsAgeNote: serverDataAge,
              };
            })
              // Rescue-queue order; rows not in the queue keep their order after them.
              .sort((a, b) => (a.queue ? a.queue.rank : Infinity) - (b.queue ? b.queue.rank : Infinity) || 0)}
            onSelectSos={handleSelectVictim}
            assignment={assignment}
            assignmentWarning={assignmentWarning}
            assignmentPendingAction={assignmentPendingAction}
            assignmentQueuedAction={assignmentQueuedAction}
            onAssignmentAction={runAssignmentAction}
            onShowAssignmentRoute={handleShowAssignmentRoute}
          />
        )}
        {tab === "log" && (
          <LogView
            log={logs}
            onAddLog={addLog}
            victims={victimsList}
            sosVictims={liveSosVictims.map((v) => ({
              id: v.id,
              label: v.label,
              name: v.matchName || v.label,
              matchName: v.matchName ?? null,
              matchType: v.matchType ?? null,
              situation: v.situation,
              disasterType: v.disasterType || "",
            }))}
            onRecordSosStatus={(id, status, extra) => {
              const victim = liveSosVictims.find((v) => v.id === id);
              if (victim) void recordVictimStatus(victim, status, extra);
            }}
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

      {statusModalVictimId && (() => {
        const victim = allMapVictims.find((v) => v.id === statusModalVictimId);
        if (!victim) return null;
        return (
          <VictimStatusModal
            key={victim.id}
            name={victim.matchName || victim.label}
            situation={victim.situation}
            isSos={Boolean(victim.isLive)}
            onClose={() => setStatusModalVictimId(null)}
            onPick={(status) => {
              setStatusModalVictimId(null);
              void recordVictimStatus(victim, status);
            }}
          />
        );
      })()}

      {backupSheet === "own" && (
        <BackupSheet
          view={backup.state}
          me={uploadFixFrom(rescuerCoords)}
          stale={backupStale}
          onSend={(draft) =>
            backup.call({
              ...draft,
              // The SOS it is about: the assigned one, else the one selected.
              sosId:
                assignment && assignment.targetType === "alert"
                  ? String(assignment.targetId)
                  : selectedEntry?.serverSosId ?? null,
            })
          }
          onEnd={() => {
            setBackupSheet(null);
            backup.cancelOwn();
          }}
          onClose={() => setBackupSheet(null)}
        />
      )}
      {backupSheet === "list" && backupCard && (
        <BackupListSheet
          calls={newestFirst([backupCard.call, ...backupCard.others])}
          me={rescuerCoords}
          onPick={(id) => {
            backup.select(id);
            setBackupSheet(null);
          }}
          onClose={() => setBackupSheet(null)}
        />
      )}

      <RescuerSettingsModal
        visible={showSettings}
        onClose={() => setShowSettings(false)}
        onLogout={() => logout()}
      />
    </View>
  );
}
