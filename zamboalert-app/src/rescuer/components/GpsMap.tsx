// Rescuer GPS map: MapLibre Native with the Zamboanga City street map saved on
// the phone (offlineMapPack), so streets, pins and routes all draw offline.
import React, { useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import {
  AccessibilityInfo,
  Animated,
  Image,
  StyleSheet,
  Text,
  TouchableOpacity,
  View,
  type NativeSyntheticEvent,
} from 'react-native';
import Svg, { Defs, LinearGradient, Polygon, Stop } from 'react-native-svg';
import { Crosshair, LifeBuoy, Minus, Navigation2, Plus, Siren, X } from 'lucide-react-native';
import {
  Camera,
  GeoJSONSource,
  Layer,
  Map as MapLibreMap,
  Marker,
  type CameraRef,
  type CircleLayerSpecification,
  type MapRef,
  type StyleSpecification,
  type ViewStateChangeEvent,
} from '@maplibre/maplibre-react-native';
import { DISASTERS, disasterKey } from '../../theme/disasters';
import { buildRouteLine, distanceM, gpsAccuracyChip, isTargetFixStale, isValidLatLng } from '../services/navigation';
import {
  CONE_MIN_CHANGE_DEG,
  FACING_PITCH,
  FACING_TURN_MS,
  FOLLOW_EASE_MS,
  FOLLOW_RESUME_MS,
  ROUTE_FIT_MS,
  approachZoom,
  coneScreenAngle,
  facingTurnDecision,
  followDecision,
  nextConeAngle,
  type FollowMove,
  type MapOrientation,
} from '../services/mapFollow';
import { rescuerHeading, type HeadingSnapshot } from '../services/headingStore';
import type { MapOwnPod, MapPodEntry } from '../services/podOwnership';
import { subscribeOfflineMap } from '../services/offlineMapPack';
import {
  CIRCLE_RADIUS_METERS_EXPRESSION,
  DEFAULT_CENTER,
  DEFAULT_ZOOM,
  FALLBACK_MAP_STYLE,
  OFFLINE_MAP_STYLE_URL,
  boundsAround,
  easeOutCubic,
  radiusAtZoom0,
  type OfflineMapState,
} from '../services/offlineMapRegion';
import { closeRingRadiusExpression } from '../services/closeRange';
import type { BackupPin } from '../services/backupRules';
import { BACKUP_COLORS, RESCUER_SOS_COLORS } from '../theme/backup';

/** One SOS pin, as MapView builds it. */
export interface GpsMapVictim {
  id: string;
  label: string;
  name: string | null;
  idx: number;
  lat: number;
  lng: number;
  situation: string;
  isSelected: boolean;
  disasterType: string | null;
  isLive: boolean;
  hasGpsFix: boolean;
  approxNote: string | null;
  fixSource: string | null;
  accuracy: number | null;
  fixAge: string | null;
}

export interface GpsMapRescuer {
  lat: number;
  lng: number;
  accuracy?: number | null;
  heading: number | null;
}

export interface GpsMapRoute {
  id: number;
  target: { lat: number; lng: number };
  /** Road route as [lat, lng] points. */
  route: [number, number][] | null;
  /** road / direct: solid line; straight: dashed (no road route). */
  mode: 'road' | 'direct' | 'straight';
  /** When the target's position was fixed (ms); older than 60 s draws the line faded. */
  fixAt?: number | null;
}

/**
 * Close-range ring around the rescuer for a selected SOS heard only over
 * Bluetooth with no GPS (closeRange.ts): approximate radius from the signal
 * band, colour from the trend, pulse period (null = no pulse).
 */
export interface GpsMapCloseRing {
  radiusM: number;
  color: string;
  pulseMs: number | null;
}

/** What the header shows: the saved street map, and whether streets draw now. */
export interface GpsMapStatus {
  offline: OfflineMapState;
  /** False while the street style could not load (blank background instead). */
  streets: boolean;
}

type LatLng = { lat: number; lng: number };
type PopupTarget = { kind: 'victim' | 'pod' | 'owner' | 'me'; id: string } | null;

const BLUE = '#2563eb';
const GLIDE_MAX_MS = 1200;
const TELEPORT_M = 500;
const EMPTY: GeoJSON.FeatureCollection = { type: 'FeatureCollection', features: [] };

function situationColor(situation: string | null | undefined): string {
  if (situation === 'SOS' || situation === 'trapped') return '#dc2626';
  if (situation === 'injured') return '#d97706';
  if (situation === 'safe') return '#15803d';
  return '#9ca3af';
}

function ownerStatusColor(status: string | null | undefined): string {
  const s = String(status || '').toLowerCase();
  if (s === 'available') return '#22c55e';
  if (s === 'en-route' || s === 'en_route' || s === 'busy') return '#f59e0b';
  return '#9ca3af';
}

function situationText(situation: string): string {
  return situation === 'SOS' ? 'SOS · NOT CHECKED' : String(situation || '').toUpperCase();
}

function disasterOf(type: string | null | undefined) {
  const key = disasterKey(type);
  return key ? DISASTERS[key] : null;
}

const lngLat = (p: LatLng): [number, number] => [p.lng, p.lat];

/**
 * Where a moving marker is drawn: it glides from the drawn spot to each new
 * fix, easing out over the time since the last fix (at most 1.2 s). Jumps
 * over 500 m snap.
 */
function useGlidedPosition(target: LatLng | null): LatLng | null {
  const [drawn, setDrawn] = useState<LatLng | null>(target);
  const state = useRef({ fix: target, fixAt: Date.now(), drawn: target, anim: null as number | null });
  const lat = target?.lat;
  const lng = target?.lng;

  useEffect(() => {
    const s = state.current;
    const stop = () => {
      if (s.anim !== null) cancelAnimationFrame(s.anim);
      s.anim = null;
    };
    if (lat === undefined || lng === undefined) {
      stop();
      s.fix = null;
      s.drawn = null;
      setDrawn(null);
      return;
    }
    if (s.fix && s.fix.lat === lat && s.fix.lng === lng && s.drawn) return;
    const next = { lat, lng };
    const now = Date.now();
    const duration = Math.min(GLIDE_MAX_MS, now - s.fixAt);
    s.fix = next;
    s.fixAt = now;
    stop();
    const from = s.drawn;
    if (!from || !(duration > 0) || distanceM(from, next) > TELEPORT_M) {
      s.drawn = next;
      setDrawn(next);
      return;
    }
    let started: number | null = null;
    const step = (ts: number) => {
      if (started === null) started = ts;
      const e = easeOutCubic((ts - started) / duration);
      const pos = { lat: from.lat + (lat - from.lat) * e, lng: from.lng + (lng - from.lng) * e };
      s.drawn = pos;
      setDrawn(pos);
      s.anim = e < 1 ? requestAnimationFrame(step) : null;
    };
    s.anim = requestAnimationFrame(step);
  }, [lat, lng]);

  useEffect(
    () => () => {
      if (state.current.anim !== null) cancelAnimationFrame(state.current.anim);
    },
    [],
  );

  return drawn;
}

/** Repeating 0 -> 1 value for pulse rings. */
function useLoop(durationMs: number): Animated.Value {
  const value = useRef(new Animated.Value(0)).current;
  useEffect(() => {
    const loop = Animated.loop(
      Animated.timing(value, { toValue: 1, duration: durationMs, useNativeDriver: true }),
    );
    loop.start();
    return () => loop.stop();
  }, [value, durationMs]);
  return value;
}

/** Red ring that grows and fades while a pod hears an SOS. */
function SosRing({ left, top }: { left: number; top: number }) {
  const t = useLoop(1400);
  return (
    <Animated.View
      pointerEvents="none"
      style={[
        pinStyles.sosRing,
        {
          left,
          top,
          opacity: t.interpolate({ inputRange: [0, 1], outputRange: [1, 0] }),
          transform: [{ scale: t.interpolate({ inputRange: [0, 1], outputRange: [0.75, 1.25] }) }],
        },
      ]}
    />
  );
}

function PodBadge({ left, top }: { left: number; top: number }) {
  return (
    <View pointerEvents="none" style={[pinStyles.podBadge, { left, top }]}>
      <Text style={pinStyles.podBadgeText}>P</Text>
    </View>
  );
}

// Short: compass updates come about 12 times a second.
const CONE_TURN_MS = 120;

/** Which way the phone points, live from the compass (see headingStore). */
function useLiveHeading(): HeadingSnapshot {
  return useSyncExternalStore(rescuerHeading.subscribe, rescuerHeading.get);
}

/**
 * Angle the heading cone is drawn at, turning smoothly the short way round
 * (never spinning back across 359 -> 0) and ignoring changes under 2 degrees.
 * Null while there is no heading (plain dot).
 */
function useConeRotation(heading: number | null): { shown: boolean; rotate: Animated.AnimatedInterpolation<string> } {
  const initial = nextConeAngle(null, heading);
  const angle = useRef<number | null>(initial);
  const value = useRef(new Animated.Value(initial ?? 0)).current;
  const anim = useRef<Animated.CompositeAnimation | null>(null);
  const rotate = useMemo(
    () => value.interpolate({ inputRange: [0, 360], outputRange: ['0deg', '360deg'] }),
    [value],
  );

  // Layout effect: a cone that reappears is set to its angle before it paints.
  useLayoutEffect(() => {
    const prev = angle.current;
    const next = nextConeAngle(prev, heading, CONE_MIN_CHANGE_DEG);
    angle.current = next;
    if (next === null || next === prev) return;
    anim.current?.stop();
    if (prev === null) {
      value.setValue(next);
      return;
    }
    anim.current = Animated.timing(value, { toValue: next, duration: CONE_TURN_MS, useNativeDriver: true });
    anim.current.start();
  }, [heading, value]);

  useEffect(() => () => anim.current?.stop(), []);

  return { shown: initial !== null, rotate };
}

/**
 * Blue dot with heading cone, pulse, and the own pod's badge / SOS ring. The
 * cone follows the live compass (`fixHeading` until it has one) and points
 * where the rescuer faces on the turned map: markers stay upright, so the
 * map's bearing is taken off. Only this pin re-renders on compass readings.
 */
function RescuerPin({
  fixHeading,
  mapBearing,
  ownPod,
}: {
  fixHeading: number | null;
  mapBearing: number;
  ownPod: MapOwnPod | null;
}) {
  const t = useLoop(1800);
  const live = useLiveHeading().heading;
  const cone = useConeRotation(coneScreenAngle(live ?? fixHeading, mapBearing));
  return (
    <View style={pinStyles.rescuerBox}>
      {ownPod?.isAlert ? <SosRing left={-7.5} top={-7.5} /> : null}
      {cone.shown ? (
        // 46 x 84 box centred on the dot; the wedge fills its top half, tip on
        // the dot, so rotating the box turns the wedge about the dot.
        <Animated.View pointerEvents="none" style={[pinStyles.coneBox, { transform: [{ rotate: cone.rotate }] }]}>
          <Svg width={46} height={42}>
            <Defs>
              <LinearGradient id="cone" x1="0" y1="1" x2="0" y2="0">
                <Stop offset="0" stopColor={BLUE} stopOpacity={0.35} />
                <Stop offset="1" stopColor={BLUE} stopOpacity={0.08} />
              </LinearGradient>
            </Defs>
            <Polygon points="23,42 0,0 46,0" fill="url(#cone)" />
          </Svg>
        </Animated.View>
      ) : null}
      <Animated.View
        pointerEvents="none"
        style={[
          pinStyles.rescuerPulse,
          {
            opacity: t.interpolate({ inputRange: [0, 0.7, 1], outputRange: [0.7, 0, 0] }),
            transform: [{ scale: t.interpolate({ inputRange: [0, 0.7, 1], outputRange: [1, 1.7, 1.7] }) }],
          },
        ]}
      />
      <View style={pinStyles.rescuerHalo} />
      <View style={pinStyles.rescuerDot} />
      {ownPod ? <PodBadge left={13} top={-7} /> : null}
    </View>
  );
}

/**
 * Top left of the map: how exact the rescuer's GPS is ("GPS ±8 m", amber
 * "Weak GPS ±45 m" over 30 m), and while the phone calls its compass rough,
 * how to fix the cone. Its own component: it listens to the compass store.
 */
function GpsStatusChips({ accuracy, hasFix }: { accuracy: number | null; hasFix: boolean }) {
  const { needsCalibration } = useLiveHeading();
  const chip = gpsAccuracyChip(accuracy, hasFix);
  return (
    <View pointerEvents="none" style={pinStyles.statusColumn}>
      <View
        style={[pinStyles.gpsChip, chip.tone === 'weak' ? pinStyles.gpsChipWeak : null]}
        accessible
        accessibilityLiveRegion="polite"
        accessibilityLabel={chip.tone === 'good' ? `Your GPS: ${chip.text.replace('±', 'within ')}` : chip.text}
      >
        <View
          style={[
            pinStyles.gpsDot,
            { backgroundColor: chip.tone === 'good' ? BLUE : chip.tone === 'weak' ? '#d97706' : '#9ca3af' },
          ]}
        />
        <Text style={[pinStyles.gpsChipText, chip.tone === 'weak' ? pinStyles.gpsChipTextWeak : null]}>{chip.text}</Text>
      </View>
      {needsCalibration ? (
        <View style={pinStyles.calibrateHint} accessible accessibilityLiveRegion="polite">
          <Text style={pinStyles.calibrateText}>
            Arrow may point wrong: move your phone in a figure 8 to fix the compass.
          </Text>
        </View>
      ) : null}
    </View>
  );
}

function PodPin({ isAlert }: { isAlert: boolean }) {
  return (
    <View style={[pinStyles.square, { backgroundColor: isAlert ? '#dc2626' : '#334155' }]}>
      <Text style={pinStyles.pinText}>P</Text>
    </View>
  );
}

/** Another rescuer with their pod, gliding between positions. */
function OwnerMarker({ pod, onPress }: { pod: MapPodEntry; onPress: (id: string) => void }) {
  const drawn = useGlidedPosition({ lat: pod.lat, lng: pod.lng }) ?? { lat: pod.lat, lng: pod.lng };
  return (
    <Marker id={`owner-${pod.nodeId}`} lngLat={lngLat(drawn)} onPress={() => onPress(pod.nodeId)}>
      <View style={pinStyles.ownerBox}>
        {pod.isAlert ? <SosRing left={-8} top={-8} /> : null}
        <View style={[pinStyles.square, { backgroundColor: ownerStatusColor(pod.owner?.status) }]}>
          <Text style={pinStyles.pinText}>R</Text>
        </View>
        <PodBadge left={12} top={-8} />
      </View>
    </Marker>
  );
}

/**
 * Another rescuer's backup call: a green label with their name, its tip at
 * their position, gliding as they move. A label, so it is not taken for a
 * citizen SOS (round and numbered), also without seeing the colour. A rescuer
 * SOS is the same label in red with "SOS" before the name and a pulsing ring.
 */
function BackupMarker({ pin, onPress }: { pin: BackupPin; onPress: (id: string) => void }) {
  const drawn = useGlidedPosition({ lat: pin.lat, lng: pin.lng }) ?? { lat: pin.lat, lng: pin.lng };
  const Icon = pin.sos ? Siren : LifeBuoy;
  return (
    <Marker id={`backup-${pin.id}`} lngLat={lngLat(drawn)} anchor="bottom" onPress={() => onPress(pin.id)}>
      <View style={pinStyles.backupBox} accessible accessibilityRole="button" accessibilityLabel={pin.label}>
        {pin.sos ? (
          // Centred on the tip (the caller's position).
          <View pointerEvents="none" style={pinStyles.backupSosRing}>
            <SosRing left={0} top={0} />
          </View>
        ) : null}
        <View
          style={[
            pinStyles.backupLabel,
            pin.sos ? pinStyles.backupLabelSos : null,
            pin.selected ? pinStyles.backupLabelSelected : null,
          ]}
        >
          <Icon size={14} color={BACKUP_COLORS.onFill} />
          <Text style={pinStyles.backupText} numberOfLines={1}>
            {pin.sos ? `SOS · ${pin.name}` : pin.name}
          </Text>
        </View>
        <View style={[pinStyles.backupStem, pin.sos ? pinStyles.backupStemSos : null]} />
      </View>
    </Marker>
  );
}

function VictimPin({ v }: { v: GpsMapVictim }) {
  const disaster = disasterOf(v.disasterType);
  return (
    <View
      style={[
        pinStyles.victim,
        { backgroundColor: situationColor(v.situation) },
        v.isSelected ? pinStyles.victimSelected : null,
      ]}
    >
      <Text style={pinStyles.pinText}>{v.idx}</Text>
      {disaster ? (
        <View style={pinStyles.disasterBadge}>
          <Image source={disaster.image} style={[pinStyles.disasterGlyph, { tintColor: disaster.color }]} />
        </View>
      ) : null}
    </View>
  );
}

const CLOSE_RING_RADIUS = closeRingRadiusExpression();

/**
 * Close-range ring (source `close-ring`) centred on the rescuer's glided dot.
 * Its own component, so the pulse re-renders only this layer. The pulse
 * alternates a bright and a faint ring every half period; none when the
 * period is null or Reduce Motion is on.
 */
function CloseRangeRing({ center, ring }: { center: LatLng; ring: GpsMapCloseRing }) {
  const [reduceMotion, setReduceMotion] = useState(false);
  useEffect(() => {
    let alive = true;
    AccessibilityInfo.isReduceMotionEnabled()
      .then((on) => {
        if (alive) setReduceMotion(on);
      })
      .catch(() => undefined);
    const sub = AccessibilityInfo.addEventListener('reduceMotionChanged', setReduceMotion);
    return () => {
      alive = false;
      sub.remove();
    };
  }, []);

  const period = reduceMotion ? null : ring.pulseMs;
  const [bright, setBright] = useState(false);
  useEffect(() => {
    if (period === null || !(period > 0)) {
      setBright(false);
      return;
    }
    const timer = setInterval(() => setBright((b) => !b), period / 2);
    return () => clearInterval(timer);
  }, [period]);

  const data = useMemo<GeoJSON.FeatureCollection>(
    () => ({
      type: 'FeatureCollection',
      features: [
        {
          type: 'Feature',
          properties: { r0: radiusAtZoom0(ring.radiusM, center.lat) },
          geometry: { type: 'Point', coordinates: lngLat(center) },
        },
      ],
    }),
    [ring.radiusM, center],
  );

  return (
    <GeoJSONSource id="close-ring" data={data}>
      <Layer
        id="close-ring-fill"
        type="circle"
        paint={
          {
            'circle-radius': CLOSE_RING_RADIUS,
            'circle-color': ring.color,
            'circle-opacity': bright ? 0.2 : 0.1,
            'circle-stroke-color': ring.color,
            'circle-stroke-width': bright ? 4 : 2.5,
            'circle-stroke-opacity': bright ? 1 : 0.75,
            'circle-pitch-alignment': 'map',
          } as unknown as CircleLayerSpecification['paint']
        }
      />
    </GeoJSONSource>
  );
}

function victimLocationNote(v: GpsMapVictim): string | null {
  if (!v.isLive) return null;
  if (v.fixSource) {
    return (
      'Location: citizen GPS' +
      (v.accuracy ? ` ±${Math.round(v.accuracy)} m` : '') +
      ` · ${v.fixSource}` +
      (v.fixAge ? ` · ${v.fixAge}` : '')
    );
  }
  return v.hasGpsFix ? 'Location: GPS fix' : `Location: approximate — ${v.approxNote || 'pod has no GPS fix'}`;
}

export function GpsMap({
  victims,
  pods,
  ownPod,
  rescuer,
  route,
  hasSelectedVictim,
  onSelectVictim,
  onStatusChange,
  closeRing = null,
  backups = [],
  onSelectBackup,
}: {
  victims: GpsMapVictim[];
  pods: MapPodEntry[];
  ownPod: MapOwnPod | null;
  rescuer: GpsMapRescuer | null;
  route: GpsMapRoute | null;
  hasSelectedVictim: boolean;
  onSelectVictim: (id: string) => void;
  onStatusChange?: (status: GpsMapStatus) => void;
  /** Close-range ring around the rescuer (selected SOS with no GPS); null = none. */
  closeRing?: GpsMapCloseRing | null;
  /** Other rescuers who called for backup. */
  backups?: BackupPin[];
  onSelectBackup?: (id: string) => void;
}) {
  const mapRef = useRef<MapRef>(null);
  const cameraRef = useRef<CameraRef>(null);
  const [mapReady, setMapReady] = useState(false);
  const [offline, setOffline] = useState<OfflineMapState>({ kind: 'checking' });
  const [styleFailed, setStyleFailed] = useState(false);
  const [popup, setPopup] = useState<PopupTarget>(null);

  useEffect(() => subscribeOfflineMap(setOffline), []);

  // The street style failed (no internet, nothing saved yet): retry it once
  // the pack downloads again, which means the network is back.
  useEffect(() => {
    if (styleFailed && (offline.kind === 'downloading' || offline.kind === 'ready')) setStyleFailed(false);
  }, [styleFailed, offline]);

  useEffect(() => {
    onStatusChange?.({ offline, streets: !styleFailed });
  }, [offline, styleFailed, onStatusChange]);

  const rescuerTarget = rescuer ? { lat: rescuer.lat, lng: rescuer.lng } : null;
  const rescuerDrawn = useGlidedPosition(rescuerTarget);

  // ── Camera ────────────────────────────────────────────────────────────
  const camera = (run: (cam: CameraRef) => Promise<void> | void) => {
    const cam = cameraRef.current;
    if (!cam || !mapReady) return;
    try {
      void Promise.resolve(run(cam)).catch(() => undefined);
    } catch {
      // Camera not attached yet.
    }
  };

  // First GPS fix: centre on the rescuer unless an SOS is being shown.
  const centeredOnRescuer = useRef(false);
  const hasFix = rescuerTarget !== null;
  useEffect(() => {
    if (!mapReady || !hasFix || centeredOnRescuer.current || !rescuerTarget) return;
    centeredOnRescuer.current = true;
    if (hasSelectedVictim || route) return;
    const center = lngLat(rescuerTarget);
    camera(async (cam) => {
      const zoom = await mapRef.current?.getZoom().catch(() => DEFAULT_ZOOM);
      cam.easeTo({ center, zoom: Math.max(zoom ?? DEFAULT_ZOOM, 17), duration: 600 });
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [mapReady, hasFix]);

  // A live SOS that appears is shown once (not while a route is up).
  const centeredLive = useRef(new Set<string>());
  useEffect(() => {
    if (!mapReady) return;
    for (const v of victims) {
      if (!v.isLive || centeredLive.current.has(v.id)) continue;
      centeredLive.current.add(v.id);
      if (!route) camera((cam) => cam.easeTo({ center: [v.lng, v.lat], zoom: 17, duration: 600 }));
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [mapReady, victims]);

  // ── Orientation ───────────────────────────────────────────────────────
  // North up, or facing up (the map turns so the rescuer's facing points up
  // the screen, tilted). Like Google Maps: a route turns the map to face
  // ahead, its end turns it back to north; the compass button switches.
  const [orientation, setOrientation] = useState<MapOrientation>('north');
  // The map's bearing as last turned or reported: the cone takes it off.
  const [mapBearing, setMapBearing] = useState(0);
  const facing = orientation === 'facing';

  // ── Follow (while a route is up, or facing up) ────────────────────────
  // The camera keeps the rescuer centred as they walk; a hand gesture pauses
  // it (recenter button, or 10 s quiet, resumes). Bookkeeping lives in refs so
  // camera moves never re-render the map; only the button's visibility is state.
  const followOn = route !== null || facing;
  const [followPaused, setFollowPaused] = useState(false);
  const follow = useRef({
    paused: false,
    lastMove: null as FollowMove | null,
    /** No follow move before this time (route fit or zoom button animating). */
    notBefore: 0,
    /** This approach's zoom-in to 17 is used up. */
    approachApplied: false,
    /** Last zoom the map reported. */
    zoom: DEFAULT_ZOOM as number,
    waitTimer: null as ReturnType<typeof setTimeout> | null,
    resumeTimer: null as ReturnType<typeof setTimeout> | null,
  });
  const mounted = useRef(true);
  const reduceMotion = useRef(false);

  // Once per selection: fit the rescuer and the target together.
  const routeFitId = useRef<number | null>(null);
  const dot = rescuerDrawn ?? rescuerTarget;
  const routeId = route?.id ?? null;
  const hasDot = dot !== null;
  useEffect(() => {
    if (!mapReady || !route || !dot || routeFitId.current === route.id) return;
    routeFitId.current = route.id;
    // Follow starts once the fit below has finished animating.
    follow.current.notBefore = Date.now() + ROUTE_FIT_MS + 100;
    const bounds = boundsAround(dot, route.target);
    camera((cam) =>
      cam.fitBounds(bounds, {
        padding: { top: 70, left: 40, right: 40, bottom: 220 },
        duration: 800,
        easing: 'ease',
      }),
    );
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [mapReady, routeId, hasDot]);

  // Follow effects are declared after the fit above: effects run in order, so
  // a new route's fit sets `notBefore` before the first follow tick reads it.
  const clearFollowTimers = () => {
    const f = follow.current;
    if (f.waitTimer !== null) clearTimeout(f.waitTimer);
    if (f.resumeTimer !== null) clearTimeout(f.resumeTimer);
    f.waitTimer = null;
    f.resumeTimer = null;
  };

  useEffect(() => {
    mounted.current = true;
    let alive = true;
    AccessibilityInfo.isReduceMotionEnabled()
      .then((on) => {
        if (alive) reduceMotion.current = on;
      })
      .catch(() => undefined);
    const sub = AccessibilityInfo.addEventListener('reduceMotionChanged', (on) => {
      reduceMotion.current = on;
    });
    return () => {
      alive = false;
      mounted.current = false;
      sub.remove();
      clearFollowTimers();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // A new route faces ahead; no route: north up again.
  useEffect(() => {
    setOrientation(routeId !== null ? 'facing' : 'north');
  }, [routeId]);

  // Each new route session, or a change of orientation, starts following;
  // nothing to follow: timers cleared.
  useEffect(() => {
    const f = follow.current;
    clearFollowTimers();
    f.paused = false;
    f.lastMove = null;
    f.approachApplied = false;
    setFollowPaused(false);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [routeId, orientation]);

  // The facing-up turn: the bearing the map was last turned to, and when.
  const turn = useRef({ bearing: null as number | null, at: 0 });

  /** Ease the camera centre to the dot, keeping the zoom (zoom >= 17 once near the target). */
  const followMoveTo = (pos: LatLng, target: LatLng | null) => {
    const f = follow.current;
    const toTarget = target && isValidLatLng(target) ? distanceM(pos, target) : null;
    const approach = approachZoom(toTarget, f.zoom, f.approachApplied);
    f.approachApplied = approach.applied;
    f.lastMove = { at: Date.now(), pos };
    const duration = reduceMotion.current ? 0 : FOLLOW_EASE_MS;
    // Facing up: the same move keeps the map turned (one camera move at a
    // time, so a turn and a follow never cut each other short).
    const heading = facing ? rescuerHeading.get().heading : null;
    if (heading !== null) {
      turn.current = { bearing: heading, at: Date.now() };
      setMapBearing(heading);
    }
    camera((cam) =>
      cam.easeTo({
        center: lngLat(pos),
        ...(approach.zoom !== null ? { zoom: approach.zoom } : {}),
        ...(heading !== null ? { bearing: heading, pitch: FACING_PITCH } : {}),
        duration,
        easing: 'linear',
      }),
    );
  };

  // Timers call the latest render's tick (current dot, route, map state);
  // the refs are pointed at this render's functions in a layout effect below.
  const followTick = useRef<() => void>(() => undefined);
  const tickNow = () => {
    const f = follow.current;
    if (!mounted.current || f.waitTimer !== null) return;
    if (!mapReady || !followOn || f.paused || !dot || !isValidLatLng(dot)) return;
    const decision = followDecision({ now: Date.now(), pos: dot, lastMove: f.lastMove, notBefore: f.notBefore });
    if (decision.kind === 'move') {
      followMoveTo(dot, route ? route.target : null);
    } else if (decision.kind === 'wait') {
      f.waitTimer = setTimeout(() => {
        follow.current.waitTimer = null;
        followTick.current();
      }, decision.ms);
    }
  };

  /** Follow again now (recenter button, or 10 s without a gesture). */
  const resumeFollow = useRef<() => void>(() => undefined);
  const resumeNow = () => {
    const f = follow.current;
    clearFollowTimers();
    if (!mounted.current) return;
    f.paused = false;
    setFollowPaused(false);
    if (mapReady && followOn && dot && isValidLatLng(dot)) followMoveTo(dot, route ? route.target : null);
  };

  /** A hand gesture on the map (not an app camera move): pause, resume after 10 s quiet. */
  const onUserGesture = () => {
    if (!followOn) return;
    const f = follow.current;
    if (f.waitTimer !== null) clearTimeout(f.waitTimer);
    f.waitTimer = null;
    if (f.resumeTimer !== null) clearTimeout(f.resumeTimer);
    f.resumeTimer = setTimeout(() => {
      follow.current.resumeTimer = null;
      resumeFollow.current();
    }, FOLLOW_RESUME_MS);
    if (!f.paused) {
      f.paused = true;
      setFollowPaused(true);
    }
  };

  // The library flags camera changes from touch gestures with
  // `userInteraction`; the app's own easeTo / fitBounds / zoomTo report false.
  const onRegionWillChange = (e: NativeSyntheticEvent<ViewStateChangeEvent>) => {
    if (e.nativeEvent?.userInteraction) onUserGesture();
  };
  const onRegionDidChange = (e: NativeSyntheticEvent<ViewStateChangeEvent>) => {
    const zoom = e.nativeEvent?.zoom;
    if (typeof zoom === 'number' && Number.isFinite(zoom)) follow.current.zoom = zoom;
    const bearing = e.nativeEvent?.bearing;
    if (typeof bearing === 'number' && Number.isFinite(bearing)) {
      setMapBearing((b) => (Math.abs(b - bearing) > 0.5 ? bearing : b));
    }
    if (e.nativeEvent?.userInteraction) onUserGesture();
  };

  // Facing up, following: the map turns with the compass (8 degrees or more,
  // at most every 0.5 s), centred on the dot. Read from the heading store, so
  // compass readings never re-render the map; only a turn does (mapBearing).
  const dotRef = useRef<LatLng | null>(null);
  dotRef.current = dot;
  const turnToHeading = useRef<(heading: number | null, force: boolean) => void>(() => undefined);
  useLayoutEffect(() => {
    turnToHeading.current = (heading, force) => {
      const f = follow.current;
      if (!mapReady || !facing || f.paused || heading === null) return;
      const now = Date.now();
      if (now < f.notBefore) return;
      if (!force && !facingTurnDecision({ now, heading, lastBearing: turn.current.bearing, lastAt: turn.current.at })) return;
      turn.current = { bearing: heading, at: now };
      setMapBearing(heading);
      const center = dotRef.current;
      const duration = reduceMotion.current ? 0 : FACING_TURN_MS;
      camera((cam) =>
        center && isValidLatLng(center)
          ? cam.easeTo({ center: lngLat(center), bearing: heading, pitch: FACING_PITCH, duration, easing: 'linear' })
          : cam.setStop({ bearing: heading, pitch: FACING_PITCH, duration, easing: 'linear' }),
      );
    };
  });
  useEffect(() => rescuerHeading.subscribe((s) => turnToHeading.current(s.heading, false)), []);

  // Switching orientation: facing turns to the heading at once; north turns
  // back and lays the map flat.
  useEffect(() => {
    if (!mapReady) return;
    turn.current = { bearing: null, at: 0 };
    if (facing) {
      turnToHeading.current(rescuerHeading.get().heading, true);
    } else {
      setMapBearing(0);
      camera((cam) => cam.setStop({ bearing: 0, pitch: 0, duration: reduceMotion.current ? 0 : FACING_TURN_MS }));
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [orientation, mapReady]);

  // After the recenter button: back to the current facing at once.
  useEffect(() => {
    if (!followPaused && facing) turnToHeading.current(rescuerHeading.get().heading, true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [followPaused]);

  useLayoutEffect(() => {
    followTick.current = tickNow;
    resumeFollow.current = resumeNow;
  });

  const dotLat = dot?.lat;
  const dotLng = dot?.lng;
  useEffect(() => {
    followTick.current();
  }, [dotLat, dotLng, routeId, mapReady, followPaused]);

  const zoomBy = (delta: number) =>
    camera(async (cam) => {
      const zoom = (await mapRef.current?.getZoom().catch(() => null)) ?? DEFAULT_ZOOM;
      // Let the zoom finish before the next follow move (follow keeps this zoom).
      follow.current.notBefore = Math.max(follow.current.notBefore, Date.now() + 300);
      cam.zoomTo(zoom + delta, { duration: 250 });
    });

  // ── Shapes (GL layers under the markers) ─────────────────────────────
  const victimCircles = useMemo<GeoJSON.FeatureCollection>(
    () => ({
      type: 'FeatureCollection',
      features: victims
        .filter((v) => v.isLive && v.accuracy && v.accuracy > 0)
        .map((v) => ({
          type: 'Feature',
          properties: { r0: radiusAtZoom0(v.accuracy as number, v.lat), color: situationColor(v.situation) },
          geometry: { type: 'Point', coordinates: [v.lng, v.lat] },
        })),
    }),
    [victims],
  );

  const rescuerAccuracy = rescuer && typeof rescuer.accuracy === 'number' && rescuer.accuracy > 0 ? rescuer.accuracy : 0;
  const rescuerCircle = useMemo<GeoJSON.FeatureCollection>(
    () =>
      rescuerDrawn && rescuerAccuracy > 0
        ? {
            type: 'FeatureCollection',
            features: [
              {
                type: 'Feature',
                properties: { r0: radiusAtZoom0(rescuerAccuracy, rescuerDrawn.lat), color: BLUE },
                geometry: { type: 'Point', coordinates: lngLat(rescuerDrawn) },
              },
            ],
          }
        : EMPTY,
    [rescuerDrawn, rescuerAccuracy],
  );

  // Solid line (road route, or direct when close): redrawn from the glided
  // dot on every position, trimmed to what is left, ending at the pin. No
  // network call here.
  const roadRoute = route && route.mode === 'road' && route.route && route.route.length > 1 ? route.route : null;
  const solidMode = route !== null && (roadRoute !== null || route.mode === 'direct');
  const routeTarget = route ? route.target : null;
  const roadLine = useMemo<GeoJSON.FeatureCollection>(
    () =>
      solidMode && dot && routeTarget
        ? {
            type: 'FeatureCollection',
            features: [
              {
                type: 'Feature',
                properties: {},
                geometry: {
                  type: 'LineString',
                  coordinates: buildRouteLine(dot, roadRoute, routeTarget).map(([lat, lng]) => [lng, lat]),
                },
              },
            ],
          }
        : EMPTY,
    [solidMode, roadRoute, dot, routeTarget],
  );

  const straightLine = useMemo<GeoJSON.FeatureCollection>(
    () =>
      route && !solidMode && dot
        ? {
            type: 'FeatureCollection',
            features: [
              {
                type: 'Feature',
                properties: {},
                geometry: { type: 'LineString', coordinates: [lngLat(dot), lngLat(route.target)] },
              },
            ],
          }
        : EMPTY,
    [route, solidMode, dot],
  );

  // A target position older than 60 s: the line is drawn faded.
  const routeOpacity = route && isTargetFixStale(route.fixAt, Date.now()) ? 0.45 : 1;

  const targetPoint = useMemo<GeoJSON.FeatureCollection>(
    () =>
      route && Number.isFinite(route.target.lat) && Number.isFinite(route.target.lng)
        ? {
            type: 'FeatureCollection',
            features: [{ type: 'Feature', properties: {}, geometry: { type: 'Point', coordinates: lngLat(route.target) } }],
          }
        : EMPTY,
    [route],
  );

  const accuracyPaint = {
    'circle-radius': CIRCLE_RADIUS_METERS_EXPRESSION,
    'circle-color': ['get', 'color'],
    'circle-opacity': 0.08,
    'circle-stroke-color': ['get', 'color'],
    'circle-stroke-width': 1,
    'circle-stroke-opacity': 0.4,
    'circle-pitch-alignment': 'map',
  } as unknown as CircleLayerSpecification['paint'];

  // ── Popup (tap a marker) ──────────────────────────────────────────────
  const plainPods = pods.filter((p) => p.kind !== 'owner');
  const ownerPods = pods.filter((p) => p.kind === 'owner');

  const popupContent = (() => {
    if (!popup) return null;
    if (popup.kind === 'me') {
      if (!rescuer) return null;
      const lines = ownPod
        ? [`Your pod ${ownPod.nodeId}`, ...(ownPod.isAlert ? [`SOS callers: ${ownPod.sosCallers}`] : [])]
        : [];
      return { title: 'You are here', lines, disaster: null };
    }
    if (popup.kind === 'victim') {
      const v = victims.find((x) => x.id === popup.id);
      if (!v) return null;
      const d = disasterOf(v.disasterType);
      const name = v.name || v.label;
      const title = v.fixSource
        ? name + (v.disasterType ? ` · ${String(v.disasterType).toUpperCase()}` : '')
        : name + (d ? ` (${d.name})` : v.disasterType ? ` (${v.disasterType})` : '');
      const note = victimLocationNote(v);
      return { title, lines: [`Status: ${situationText(v.situation)}`, ...(note ? [note] : [])], disaster: d };
    }
    const p = pods.find((x) => x.nodeId === popup.id && x.kind === (popup.kind === 'owner' ? 'owner' : 'plain'));
    if (!p) return null;
    if (popup.kind === 'owner') {
      return {
        title: `${p.owner?.name || 'Rescuer'} · ${p.owner?.status || 'unknown'}`,
        lines: [`Pod ${p.nodeId}`, ...(p.isAlert ? [`SOS callers: ${p.sosCallers}`] : [])],
        disaster: null,
      };
    }
    return {
      title: `Pod ${p.nodeId}`,
      lines: [
        ...(p.owner ? [`Registered to ${p.owner.name || 'Rescuer'} (offline)`] : []),
        `RSSI ${p.loraRssi} dBm · Hops: ${p.hopCount}`,
        `Victims nearby: ${p.bleVictims}`,
        `Last seen: ${p.lastSeenSec == null ? 'unknown' : `${p.lastSeenSec}s ago`}`,
      ],
      disaster: null,
    };
  })();

  return (
    <View style={StyleSheet.absoluteFill}>
      <MapLibreMap
        ref={mapRef}
        style={StyleSheet.absoluteFill}
        mapStyle={styleFailed ? (FALLBACK_MAP_STYLE as unknown as StyleSpecification) : OFFLINE_MAP_STYLE_URL}
        onDidFinishLoadingMap={() => setMapReady(true)}
        onDidFailLoadingMap={() => {
          setMapReady(true);
          setStyleFailed(true);
        }}
        onPress={() => setPopup(null)}
        onRegionWillChange={onRegionWillChange}
        onRegionDidChange={onRegionDidChange}
        touchRotate={false}
        touchPitch={false}
        compass={false}
        logo={false}
        attribution
        attributionPosition={{ bottom: 8, right: 8 }}
      >
        <Camera
          ref={cameraRef}
          initialViewState={{ center: lngLat(DEFAULT_CENTER), zoom: DEFAULT_ZOOM }}
          minZoom={3}
          maxZoom={20}
        />

        <GeoJSONSource id="victim-accuracy" data={victimCircles}>
          <Layer id="victim-accuracy-fill" type="circle" paint={accuracyPaint} />
        </GeoJSONSource>
        <GeoJSONSource id="rescuer-accuracy" data={rescuerCircle}>
          <Layer id="rescuer-accuracy-fill" type="circle" paint={accuracyPaint} />
        </GeoJSONSource>
        <GeoJSONSource id="route-road" data={roadLine}>
          <Layer
            id="route-road-casing"
            type="line"
            layout={{ 'line-cap': 'round', 'line-join': 'round' }}
            paint={{ 'line-color': '#ffffff', 'line-width': 9, 'line-opacity': routeOpacity }}
          />
          <Layer
            id="route-road-line"
            type="line"
            layout={{ 'line-cap': 'round', 'line-join': 'round' }}
            paint={{ 'line-color': BLUE, 'line-width': 5, 'line-opacity': routeOpacity }}
          />
        </GeoJSONSource>
        <GeoJSONSource id="route-straight" data={straightLine}>
          <Layer
            id="route-straight-line"
            type="line"
            paint={{
              'line-color': BLUE,
              'line-width': 4,
              'line-opacity': routeOpacity < 1 ? routeOpacity : 0.9,
              'line-dasharray': [2, 2.5],
            }}
          />
        </GeoJSONSource>
        <GeoJSONSource id="route-target" data={targetPoint}>
          <Layer
            id="route-target-ring"
            type="circle"
            paint={{
              'circle-radius': 20,
              'circle-color': BLUE,
              'circle-opacity': 0.12,
              'circle-stroke-color': BLUE,
              'circle-stroke-width': 3,
              'circle-stroke-opacity': 0.9,
            }}
          />
        </GeoJSONSource>
        {closeRing && rescuerDrawn ? <CloseRangeRing center={rescuerDrawn} ring={closeRing} /> : null}

        {plainPods.map((p) => (
          <Marker
            key={`pod-${p.nodeId}`}
            id={`pod-${p.nodeId}`}
            lngLat={[p.lng, p.lat]}
            onPress={() => setPopup({ kind: 'pod', id: p.nodeId })}
          >
            <PodPin isAlert={p.isAlert} />
          </Marker>
        ))}

        {victims.map((v) => (
          <Marker
            key={`victim-${v.id}`}
            id={`victim-${v.id}`}
            lngLat={[v.lng, v.lat]}
            onPress={() => {
              setPopup({ kind: 'victim', id: v.id });
              onSelectVictim(v.id);
            }}
          >
            <VictimPin v={v} />
          </Marker>
        ))}

        {ownerPods.map((p) => (
          <OwnerMarker
            key={`owner-${p.nodeId}`}
            pod={p}
            onPress={(id) => setPopup({ kind: 'owner', id })}
          />
        ))}

        {backups.map((b) => (
          <BackupMarker
            key={`backup-${b.id}`}
            pin={b}
            onPress={(id) => {
              setPopup(null);
              onSelectBackup?.(id);
            }}
          />
        ))}

        {rescuerDrawn ? (
          <Marker id="rescuer-me" lngLat={lngLat(rescuerDrawn)} onPress={() => setPopup({ kind: 'me', id: 'me' })}>
            <RescuerPin fixHeading={rescuer?.heading ?? null} mapBearing={mapBearing} ownPod={ownPod} />
          </Marker>
        ) : null}
      </MapLibreMap>

      <View style={pinStyles.zoomColumn}>
        <TouchableOpacity
          style={pinStyles.zoomBtn}
          onPress={() => zoomBy(1)}
          accessibilityRole="button"
          accessibilityLabel="Zoom in"
        >
          <Plus size={18} color="#111827" />
        </TouchableOpacity>
        <TouchableOpacity
          style={[pinStyles.zoomBtn, pinStyles.zoomBtnLast]}
          onPress={() => zoomBy(-1)}
          accessibilityRole="button"
          accessibilityLabel="Zoom out"
        >
          <Minus size={18} color="#111827" />
        </TouchableOpacity>
      </View>

      {/* Compass: the N needle turns with the map; tap switches north up / facing up. */}
      <TouchableOpacity
        style={[pinStyles.compassBtn, facing ? pinStyles.compassBtnOn : null]}
        onPress={() => setOrientation(facing ? 'north' : 'facing')}
        accessibilityRole="button"
        accessibilityLabel={facing ? 'Map turns with you. Tap for north up' : 'North up. Tap to turn the map with you'}
      >
        <View style={{ alignItems: 'center', transform: [{ rotate: `${-mapBearing}deg` }] }}>
          <Navigation2 size={16} color="#dc2626" fill="#dc2626" />
          <Text style={pinStyles.compassN}>N</Text>
        </View>
      </TouchableOpacity>

      <GpsStatusChips accuracy={rescuer?.accuracy ?? null} hasFix={rescuer !== null} />

      {followOn && followPaused ? (
        <TouchableOpacity
          style={pinStyles.recenterBtn}
          onPress={() => resumeFollow.current()}
          accessibilityRole="button"
          accessibilityLabel="Re-centre: follow my position"
        >
          <Crosshair size={20} color="#111827" />
        </TouchableOpacity>
      ) : null}

      {popupContent ? (
        <View style={pinStyles.popup}>
          <View style={pinStyles.popupTitleRow}>
            {popupContent.disaster ? (
              <Image
                source={popupContent.disaster.image}
                style={[pinStyles.popupGlyph, { tintColor: popupContent.disaster.color }]}
              />
            ) : null}
            <Text style={pinStyles.popupTitle} numberOfLines={2}>
              {popupContent.title}
            </Text>
            <TouchableOpacity
              onPress={() => setPopup(null)}
              hitSlop={10}
              accessibilityRole="button"
              accessibilityLabel="Close"
            >
              <X size={16} color="#6b7280" />
            </TouchableOpacity>
          </View>
          {popupContent.lines.map((line, i) => (
            <Text key={i} style={pinStyles.popupLine}>
              {line}
            </Text>
          ))}
        </View>
      ) : null}
    </View>
  );
}

// Marker sizes stay fixed (not font-scaled), like map pins elsewhere.
const pinStyles = StyleSheet.create({
  pinText: {
    color: '#ffffff',
    fontSize: 11,
    fontWeight: 'bold',
  },
  victim: {
    width: 24,
    height: 24,
    borderRadius: 12,
    borderWidth: 2,
    borderColor: '#ffffff',
    alignItems: 'center',
    justifyContent: 'center',
    overflow: 'visible',
    elevation: 3,
  },
  victimSelected: {
    borderWidth: 3.5,
    borderColor: '#000000',
    transform: [{ scale: 1.25 }],
  },
  disasterBadge: {
    position: 'absolute',
    top: -10,
    right: -10,
    width: 18,
    height: 18,
    borderRadius: 9,
    backgroundColor: '#ffffff',
    alignItems: 'center',
    justifyContent: 'center',
    elevation: 2,
  },
  disasterGlyph: {
    width: 12,
    height: 12,
    resizeMode: 'contain',
  },
  square: {
    width: 22,
    height: 22,
    borderRadius: 6,
    borderWidth: 2,
    borderColor: '#ffffff',
    alignItems: 'center',
    justifyContent: 'center',
    elevation: 3,
  },
  ownerBox: {
    width: 22,
    height: 22,
    overflow: 'visible',
  },
  // At least 48 dp to tap; the tip is at the bottom, on the caller.
  backupBox: {
    minWidth: 48,
    minHeight: 48,
    alignItems: 'center',
    justifyContent: 'flex-end',
    overflow: 'visible',
  },
  backupLabel: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    maxWidth: 150,
    paddingHorizontal: 8,
    paddingVertical: 5,
    borderRadius: 8,
    borderWidth: 2,
    borderColor: '#ffffff',
    backgroundColor: BACKUP_COLORS.fill,
    elevation: 4,
  },
  backupLabelSos: {
    backgroundColor: RESCUER_SOS_COLORS.fill,
  },
  backupSosRing: {
    position: 'absolute',
    bottom: -19,
    alignSelf: 'center',
    width: 38,
    height: 38,
  },
  backupLabelSelected: {
    borderColor: '#000000',
  },
  backupText: {
    flexShrink: 1,
    color: BACKUP_COLORS.onFill,
    fontSize: 11,
    fontWeight: 'bold',
  },
  backupStem: {
    width: 3,
    height: 10,
    backgroundColor: BACKUP_COLORS.fill,
  },
  backupStemSos: {
    backgroundColor: RESCUER_SOS_COLORS.fill,
  },
  podBadge: {
    position: 'absolute',
    width: 16,
    height: 16,
    borderRadius: 8,
    borderWidth: 2,
    borderColor: '#ffffff',
    backgroundColor: BLUE,
    alignItems: 'center',
    justifyContent: 'center',
    elevation: 4,
  },
  podBadgeText: {
    color: '#ffffff',
    fontSize: 8,
    fontWeight: 'bold',
    lineHeight: 10,
  },
  sosRing: {
    position: 'absolute',
    width: 38,
    height: 38,
    borderRadius: 19,
    borderWidth: 3,
    borderColor: '#dc2626',
  },
  // Own marker: 23 px dot (18 + 2.5 border each side), centre at 11.5.
  rescuerBox: {
    width: 23,
    height: 23,
    overflow: 'visible',
  },
  coneBox: {
    position: 'absolute',
    left: -11.5,
    top: -30.5,
    width: 46,
    height: 84,
  },
  rescuerPulse: {
    position: 'absolute',
    left: 0,
    top: 0,
    width: 23,
    height: 23,
    borderRadius: 11.5,
    backgroundColor: 'rgba(37, 99, 235, 0.7)',
  },
  rescuerHalo: {
    position: 'absolute',
    left: -4,
    top: -4,
    width: 31,
    height: 31,
    borderRadius: 15.5,
    backgroundColor: 'rgba(37, 99, 235, 0.4)',
  },
  rescuerDot: {
    width: 23,
    height: 23,
    borderRadius: 11.5,
    backgroundColor: BLUE,
    borderWidth: 2.5,
    borderColor: '#ffffff',
  },
  // Top right: the compass button, the zoom buttons below it, then recenter.
  compassBtn: {
    position: 'absolute',
    right: 12,
    top: 12,
    width: 44,
    height: 44,
    borderRadius: 22,
    backgroundColor: '#ffffff',
    borderWidth: 1,
    borderColor: 'rgba(0,0,0,0.1)',
    alignItems: 'center',
    justifyContent: 'center',
    elevation: 3,
    shadowColor: '#000',
    shadowOffset: { width: 0, height: 1 },
    shadowOpacity: 0.2,
    shadowRadius: 2,
  },
  compassBtnOn: {
    borderColor: BLUE,
    borderWidth: 2,
  },
  compassN: {
    marginTop: -2,
    fontSize: 10,
    fontWeight: 'bold',
    color: '#111827',
  },
  // Top left, below the map legend.
  statusColumn: {
    position: 'absolute',
    left: 12,
    right: 72,
    top: 52,
    alignItems: 'flex-start',
    gap: 6,
  },
  gpsChip: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    paddingHorizontal: 10,
    paddingVertical: 5,
    borderRadius: 9999,
    backgroundColor: 'rgba(255,255,255,0.95)',
    borderWidth: 1,
    borderColor: 'rgba(0,0,0,0.08)',
    elevation: 2,
  },
  gpsChipWeak: {
    backgroundColor: '#fffbeb',
    borderColor: '#d97706',
  },
  gpsDot: {
    width: 8,
    height: 8,
    borderRadius: 4,
  },
  gpsChipText: {
    fontSize: 12,
    fontWeight: '600',
    color: '#111827',
  },
  gpsChipTextWeak: {
    color: '#92400e',
  },
  calibrateHint: {
    paddingHorizontal: 10,
    paddingVertical: 6,
    borderRadius: 8,
    backgroundColor: '#fffbeb',
    borderWidth: 1,
    borderColor: '#d97706',
  },
  calibrateText: {
    fontSize: 12,
    fontWeight: '600',
    color: '#92400e',
  },
  zoomColumn: {
    position: 'absolute',
    right: 16,
    top: 64,
    borderRadius: 8,
    backgroundColor: '#ffffff',
    elevation: 3,
    shadowColor: '#000',
    shadowOffset: { width: 0, height: 1 },
    shadowOpacity: 0.2,
    shadowRadius: 2,
  },
  zoomBtn: {
    width: 36,
    height: 36,
    alignItems: 'center',
    justifyContent: 'center',
    borderBottomWidth: 1,
    borderBottomColor: '#e5e7eb',
  },
  zoomBtnLast: {
    borderBottomWidth: 0,
  },
  // Under the zoom column (top 56 + 2 x 36 + 1 border, then a 11 dp gap),
  // centred on it: 44 dp wide, so 4 dp further right than the 36 dp column.
  recenterBtn: {
    position: 'absolute',
    right: 12,
    top: 148,
    width: 44,
    height: 44,
    borderRadius: 22,
    backgroundColor: '#ffffff',
    alignItems: 'center',
    justifyContent: 'center',
    elevation: 3,
    shadowColor: '#000',
    shadowOffset: { width: 0, height: 1 },
    shadowOpacity: 0.2,
    shadowRadius: 2,
  },
  popup: {
    position: 'absolute',
    left: 16,
    right: 64,
    top: 56,
    padding: 10,
    borderRadius: 10,
    backgroundColor: 'rgba(255,255,255,0.97)',
    elevation: 5,
    shadowColor: '#000',
    shadowOffset: { width: 0, height: 2 },
    shadowOpacity: 0.2,
    shadowRadius: 4,
  },
  popupTitleRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    marginBottom: 2,
  },
  popupGlyph: {
    width: 18,
    height: 18,
    resizeMode: 'contain',
  },
  popupTitle: {
    flex: 1,
    fontSize: 13,
    fontWeight: 'bold',
    color: '#111827',
  },
  popupLine: {
    fontSize: 12,
    color: '#374151',
    marginTop: 2,
  },
});
