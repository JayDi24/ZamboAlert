// Rescuer GPS map: MapLibre Native with the Zamboanga City street map saved on
// the phone (offlineMapPack), so streets, pins and routes all draw offline.
import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Animated, Image, StyleSheet, Text, TouchableOpacity, View } from 'react-native';
import Svg, { Defs, LinearGradient, Polygon, Stop } from 'react-native-svg';
import { Minus, Plus, X } from 'lucide-react-native';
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
} from '@maplibre/maplibre-react-native';
import { DISASTERS, disasterKey } from '../../theme/disasters';
import { distanceM } from '../services/navigation';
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
  mode: 'road' | 'straight';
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

/** Blue dot with heading cone, pulse, and the own pod's badge / SOS ring. */
function RescuerPin({ heading, ownPod }: { heading: number | null; ownPod: MapOwnPod | null }) {
  const t = useLoop(1800);
  return (
    <View style={pinStyles.rescuerBox}>
      {ownPod?.isAlert ? <SosRing left={-7.5} top={-7.5} /> : null}
      {heading !== null ? (
        // 46 x 84 box centred on the dot; the wedge fills its top half, tip on
        // the dot, so rotating the box turns the wedge about the dot.
        <View pointerEvents="none" style={[pinStyles.coneBox, { transform: [{ rotate: `${heading}deg` }] }]}>
          <Svg width={46} height={42}>
            <Defs>
              <LinearGradient id="cone" x1="0" y1="1" x2="0" y2="0">
                <Stop offset="0" stopColor={BLUE} stopOpacity={0.35} />
                <Stop offset="1" stopColor={BLUE} stopOpacity={0.08} />
              </LinearGradient>
            </Defs>
            <Polygon points="23,42 0,0 46,0" fill="url(#cone)" />
          </Svg>
        </View>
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
}: {
  victims: GpsMapVictim[];
  pods: MapPodEntry[];
  ownPod: MapOwnPod | null;
  rescuer: GpsMapRescuer | null;
  route: GpsMapRoute | null;
  hasSelectedVictim: boolean;
  onSelectVictim: (id: string) => void;
  onStatusChange?: (status: GpsMapStatus) => void;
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

  // Once per selection: fit the rescuer and the target together.
  const routeFitId = useRef<number | null>(null);
  const dot = rescuerDrawn ?? rescuerTarget;
  const routeId = route?.id ?? null;
  const hasDot = dot !== null;
  useEffect(() => {
    if (!mapReady || !route || !dot || routeFitId.current === route.id) return;
    routeFitId.current = route.id;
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

  const zoomBy = (delta: number) =>
    camera(async (cam) => {
      const zoom = (await mapRef.current?.getZoom().catch(() => null)) ?? DEFAULT_ZOOM;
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

  const roadRoute = route && route.mode === 'road' && route.route && route.route.length > 1 ? route.route : null;
  const roadLine = useMemo<GeoJSON.FeatureCollection>(
    () =>
      roadRoute
        ? {
            type: 'FeatureCollection',
            features: [
              {
                type: 'Feature',
                properties: {},
                geometry: { type: 'LineString', coordinates: roadRoute.map(([lat, lng]) => [lng, lat]) },
              },
            ],
          }
        : EMPTY,
    [roadRoute],
  );

  const straightLine = useMemo<GeoJSON.FeatureCollection>(
    () =>
      route && !roadRoute && dot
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
    [route, roadRoute, dot],
  );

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
            paint={{ 'line-color': '#ffffff', 'line-width': 9 }}
          />
          <Layer
            id="route-road-line"
            type="line"
            layout={{ 'line-cap': 'round', 'line-join': 'round' }}
            paint={{ 'line-color': BLUE, 'line-width': 5 }}
          />
        </GeoJSONSource>
        <GeoJSONSource id="route-straight" data={straightLine}>
          <Layer
            id="route-straight-line"
            type="line"
            paint={{ 'line-color': BLUE, 'line-width': 4, 'line-opacity': 0.9, 'line-dasharray': [2, 2.5] }}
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

        {rescuerDrawn ? (
          <Marker id="rescuer-me" lngLat={lngLat(rescuerDrawn)} onPress={() => setPopup({ kind: 'me', id: 'me' })}>
            <RescuerPin heading={rescuer?.heading ?? null} ownPod={ownPod} />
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
  zoomColumn: {
    position: 'absolute',
    right: 16,
    top: 56,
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
