import React, { useState, useEffect, useMemo, useRef, useCallback } from 'react';
import { View, Text, TouchableOpacity, ScrollView, StyleSheet, Platform, Animated, Image } from 'react-native';
import Svg, { Line, Rect, G } from 'react-native-svg';
import { Navigation, MapPin, X, Layers, LifeBuoy, AlertTriangle } from 'lucide-react-native';
import { Mono, PulsingDot } from './SharedUI';
import { situationColors } from '../assets/displayConfig';
import { useRescuerStyles } from '../theme/styles';
import { useFontScale } from '../../context/FontScaleContext';
import { scaleFont } from '../../theme/fontScale';
import type { PodTelemetry } from '../services/telemetry';
import type { RescuerCoords } from '../services/rescuerLocation';
import type { SosRouteView } from '../utils/useSosRoute';
import {
  bearingDeg,
  compassLabel,
  distanceM,
  formatDistance,
  formatEta,
  hasArrived,
  isNavigableVictim,
} from '../services/navigation';
import { situationLabel } from '../services/sosResolution';
import { mapPodPayload } from '../services/podOwnership';
import { DISASTERS, disasterKey } from '../../theme/disasters';
import { formatFixAge } from '../services/sosFix';
import { GpsMap, type GpsMapStatus, type GpsMapVictim } from './GpsMap';
import { offlineMapBadge } from '../services/offlineMapRegion';
import { CitizenNeeds, LevelBadge, reasonsLine, type SosQueueInfo } from './SosQueueBadges';
import { closeRangeGuide, isCloseRangeTarget } from '../services/closeRange';
import { OFFLINE_ROUTE_CREDIT } from '../services/offlineRouter';


function situationChipColors(situation: string | null | undefined) {
  const key = String(situation || '').toLowerCase() as keyof typeof situationColors;
  return situationColors[key] ?? { text: '#ffffff', bg: '#dc2626', dot: '#ef4444' };
}

export function MapView({
  victims,
  selectedVictim,
  onSelectVictim,
  selectedFloor,
  setSelectedFloor,
  userPos,
  setUserPos,
  rescuerCoords = null,
  pods = [],
  myPodId = null,
  isNavigating,
  setIsNavigating,
  toast,
  onUpdateSituation,
  rescuerEmergency,
  onUpdateRescuerEmergency,
  route = null,
  routeTargetCard = null,
  onClearSelection,
  queueInfo = {},
  onTogglePin,
  onOpenRadar,
}: {
  /** Opens the Radar tab with this SOS selected (close-range SOS card). */
  onOpenRadar?: (id: string) => void;
  /** Rescue-queue place of each live SOS, by entry id (sosPriority.ts). */
  queueInfo?: Record<string, SosQueueInfo>;
  /** Pins or unpins an SOS "Rescue first"; selection and route stay as they are. */
  onTogglePin?: (id: string) => void;
  /** Route to the selected SOS (GPS map only); null when none is selected. */
  route?: SosRouteView | null;
  /** Card for a route to an assignment with no pin on the map. */
  routeTargetCard?: { name: string; disasterType: string | null } | null;
  /** Deselects the pin and removes its route. */
  onClearSelection?: () => void;
  victims: any[];
  selectedVictim: string;
  onSelectVictim: (id: string) => void;
  selectedFloor: string;
  setSelectedFloor: (floor: string) => void;
  userPos: { x: number; y: number };
  setUserPos: (pos: { x: number; y: number }) => void;
  rescuerCoords?: RescuerCoords | null;
  pods?: PodTelemetry[];
  /** The pod this rescuer registered: drawn as a badge on the own marker. */
  myPodId?: string | null;
  isNavigating: boolean;
  setIsNavigating: (val: boolean) => void;
  toast: any;
  /** Opens the status modal for a victim. */
  onUpdateSituation: (id: string) => void;
  rescuerEmergency: "trapped" | "injured" | null;
  onUpdateRescuerEmergency: (status: "trapped" | "injured" | null) => void;
}) {
  // React Native text around the map follows the Text size setting; the
  // map's marker labels stay a fixed size.
  const styles = useRescuerStyles();
  const { scale } = useFontScale();
  const localStyles = useMemo(() => createLocalStyles(scale), [scale]);
  const gridCells = 12;
  const [mapLayout, setMapLayout] = useState({ width: 0, height: 0 });
  const [showSosModal, setShowSosModal] = useState(false);

  // Rescuer node blinking animation
  const rescuerScale = useRef(new Animated.Value(1)).current;
  const rescuerOpacity = useRef(new Animated.Value(0.8)).current;

  useEffect(() => {
    Animated.loop(
      Animated.parallel([
        Animated.sequence([
          Animated.timing(rescuerScale, {
            toValue: 2.2,
            duration: 1200,
            useNativeDriver: Platform.OS !== 'web',
          }),
          Animated.timing(rescuerScale, {
            toValue: 1,
            duration: 0,
            useNativeDriver: Platform.OS !== 'web',
          }),
        ]),
        Animated.sequence([
          Animated.timing(rescuerOpacity, {
            toValue: 0,
            duration: 1200,
            useNativeDriver: Platform.OS !== 'web',
          }),
          Animated.timing(rescuerOpacity, {
            toValue: 0.8,
            duration: 0,
            useNativeDriver: Platform.OS !== 'web',
          }),
        ]),
      ])
    ).start();
  }, [rescuerScale, rescuerOpacity]);

  // GPS map (MapLibre, street map saved offline) or the indoor floor plan.
  const [mapType, setMapType] = useState<'gps' | 'indoor'>('gps');

  const hasLiveAlert = victims.some((victim) => victim.isLive);

  useEffect(() => {
    if (hasLiveAlert) setMapType('gps');
  }, [hasLiveAlert]);

  // A route (selected SOS or "Show route" on the assignment) is drawn on the GPS map only.
  const routeId = route ? route.id : null;
  useEffect(() => {
    if (routeId !== null) setMapType('gps');
  }, [routeId]);

  const nowMs = Date.now();
  const victimGpsList: (GpsMapVictim & { floor: unknown })[] = victims
    .filter((v) => Number.isFinite(v.lat) && Number.isFinite(v.lng))
    .map((v, idx) => {
      return {
        id: v.id,
        label: v.label,
        name: v.matchName || null,
        idx: idx + 1,
        lat: v.lat,
        lng: v.lng,
        situation: v.situation,
        floor: v.floor,
        isSelected: selectedVictim === v.id,
        disasterType: v.disasterType,
        isLive: Boolean(v.isLive),
        hasGpsFix: Boolean(v.hasGpsFix),
        approxNote: typeof v.approxNote === "string" ? v.approxNote : null,
        // Set when the pin sits at a beacon's GPS (heard here or via a pod).
        fixSource: typeof v.fixSource === "string" ? v.fixSource : null,
        accuracy: typeof v.accuracy === "number" && Number.isFinite(v.accuracy) && v.accuracy > 0 ? v.accuracy : null,
        fixAge: typeof v.fixSource === "string" ? formatFixAge(v.fixAt, nowMs) : null,
      };
    });

  const rescuerGps =
    rescuerCoords && Number.isFinite(rescuerCoords.lat) && Number.isFinite(rescuerCoords.lng)
      ? {
          lat: rescuerCoords.lat,
          lng: rescuerCoords.lng,
          accuracy: rescuerCoords.accuracy,
          heading: typeof rescuerCoords.heading === 'number' ? rescuerCoords.heading : null,
        }
      : null;

  // Plain pods (at their fix), other rescuers with their pod (at the rescuer),
  // and the own pod (a badge on the own marker).
  const podPayload = mapPodPayload(pods, { myPodId, ownPosition: rescuerGps });

  // GPS map (MapLibre) state reported for the header badge.
  const [gpsStatus, setGpsStatus] = useState<GpsMapStatus | null>(null);
  const handleGpsStatus = useCallback((status: GpsMapStatus) => setGpsStatus(status), []);
  const gpsBadge = offlineMapBadge(gpsStatus ? gpsStatus.offline : { kind: 'checking' });

  const handleMapLayout = (e: any) => {
    const { width, height } = e.nativeEvent.layout;
    setMapLayout({ width, height });
  };

  const handleMapPress = (e: any) => {
    if (isNavigating) return;
    const { locationX, locationY } = e.nativeEvent;
    if (mapLayout.width > 0 && mapLayout.height > 0) {
      const x = (locationX / mapLayout.width) * 100;
      const y = (locationY / mapLayout.height) * 100;
      const clampedX = Math.max(12, Math.min(88, x));
      const clampedY = Math.max(10, Math.min(90, y));
      setUserPos({ x: clampedX, y: clampedY });
    }
  };

  const selectedV = victims.find(
    (v) => !v.isLive && v.id === selectedVictim && Number.isFinite(v.lat) && Number.isFinite(v.lng),
  );
  const [dashOffset, setDashOffset] = useState(0);
  useEffect(() => {
    if (!isNavigating) {
      setDashOffset(0);
      return;
    }
    const interval = setInterval(() => {
      setDashOffset((prev) => (prev - 2) % 20);
    }, 80);
    return () => clearInterval(interval);
  }, [isNavigating]);

  // GPS map bottom card: the selected pin, with its route when it has one.
  const isGps = mapType === 'gps';
  const selectedMapVictim = isGps ? victims.find((v) => v.id === selectedVictim) : undefined;
  const selectedFromMe =
    selectedMapVictim && rescuerGps && Number.isFinite(selectedMapVictim.lat) && Number.isFinite(selectedMapVictim.lng)
      ? {
          distance: distanceM(rescuerGps, selectedMapVictim),
          bearing: bearingDeg(rescuerGps, selectedMapVictim),
        }
      : null;
  const assignmentCard = isGps && !selectedMapVictim && route && routeTargetCard ? routeTargetCard : null;
  const assignmentFromMe =
    assignmentCard && route && rescuerGps
      ? { distance: distanceM(rescuerGps, route.target), bearing: bearingDeg(rescuerGps, route.target) }
      : null;
  const bottomCardShown = isGps ? Boolean(selectedMapVictim || assignmentCard) : Boolean(selectedV);
  // The selected live SOS's place in the rescue queue (none for a safe one).
  const selectedQueue =
    selectedMapVictim && selectedMapVictim.isLive ? queueInfo[selectedMapVictim.id] ?? null : null;

  // Selected SOS heard only by this phone over Bluetooth, no GPS: no route,
  // a close-range ring around the rescuer instead (closeRange.ts). It goes
  // once the citizen's GPS arrives (the entry becomes navigable).
  const closeRange =
    selectedMapVictim && isCloseRangeTarget(selectedMapVictim)
      ? closeRangeGuide(selectedMapVictim.signalStrength, selectedMapVictim.signalTrend)
      : null;
  const closeRing =
    closeRange && rescuerGps
      ? { radiusM: closeRange.radiusM, color: closeRange.color, pulseMs: closeRange.pulseMs }
      : null;

  // Line 4 of the card: how the route is drawn, or why there is none.
  const routeLine = (() => {
    if (!selectedMapVictim && !assignmentCard) return null;
    if (selectedMapVictim && !selectedMapVictim.isLive) return null;
    if (closeRange) return closeRange.line;
    if (selectedMapVictim && !isNavigableVictim(selectedMapVictim)) {
      return selectedMapVictim.hasLocation
        ? `Approximate location · ${selectedMapVictim.approxNote || 'pod has no GPS fix'} · no route`
        : 'No location for this SOS · no route';
    }
    if (!route || !rescuerGps) return 'Waiting for your GPS fix to draw the route';
    const toPin = distanceM(rescuerGps, route.target);
    const how = (() => {
      if (hasArrived(toPin, rescuerGps.accuracy)) return `You're here · ${formatDistance(toPin)}`;
      if (route.mode === 'road') {
        const eta = route.etaS !== null ? formatEta(route.etaS) : '—';
        return route.source === 'offline' ? `Road route (offline map) · ~${eta}` : `Road route · ~${eta}`;
      }
      if (route.mode === 'direct') return `Direct line · ${formatDistance(toPin)}`;
      if (route.pending) return 'Finding road route…';
      return 'Straight line · offline';
    })();
    // How old the citizen's position is, when known ("12 s ago" -> "12 s old").
    const age = formatFixAge(route.fixAt, nowMs);
    return age ? `${how} · position ${age.replace(/ ago$/, ' old')}` : how;
  })();
  // A road route from the bundled street graph (OpenStreetMap data) is on the map.
  const offlineRouteShown =
    !closeRange && route !== null && route.mode === 'road' && route.source === 'offline' && route.route !== null;

  const renderDistanceLine = (fromMe: { distance: number; bearing: number } | null) => (
    <Mono style={localStyles.cardDistance}>
      {fromMe
        ? `${formatDistance(fromMe.distance)} · ${Math.round(fromMe.bearing)}° ${compassLabel(fromMe.bearing)} from you`
        : '—'}
    </Mono>
  );

  const legendOverlay = bottomCardShown ? null : (
    <View pointerEvents="none" style={[styles.legendContainer, localStyles.legendOverlay]}>
      <View style={styles.legendItem}>
        <View style={[styles.legendDot, { backgroundColor: '#334155', borderRadius: 3 }]} />
        <Mono style={styles.legendText}>Pod (LoRa node)</Mono>
      </View>
      <View style={styles.legendItem}>
        <View style={[styles.legendDot, { backgroundColor: '#2563eb' }]} />
        <Mono style={styles.legendText}>You</Mono>
      </View>
    </View>
  );

  return (
    <View style={[styles.viewContainer, localStyles.fill]}>
      <View style={[styles.mapCard, localStyles.mapCardFull]}>
        <View style={styles.mapHeader}>
          <View style={[styles.row, localStyles.shrink]}>
            {isGps ? (
              <MapPin size={14} color="#dc2626" style={{ marginRight: 6 }} />
            ) : (
              <Layers size={14} color="#000000" style={{ marginRight: 6 }} />
            )}
            <Text style={styles.mapHeaderText}>
              {isGps
                ? gpsStatus && !gpsStatus.streets
                  ? 'GPS Map — street map not saved yet'
                  : 'GPS Map'
                : `Offline Map — Floor ${selectedFloor}`}
            </Text>
          </View>
          <View style={{ flexDirection: 'row', alignItems: 'center', gap: 10 }}>
            {/* Saved street map: ready offline, saving, or not saved */}
            <View style={styles.row}>
              <View
                style={[
                  styles.mapDotIndicator,
                  { backgroundColor: isGps ? gpsBadge.color : '#f59e0b' },
                ]}
              />
              <Mono style={styles.mapHeaderStatusText}>{isGps ? gpsBadge.label : 'CACHED'}</Mono>
            </View>
          </View>
        </View>

        {mapType === 'indoor' ? (
          <TouchableOpacity
            activeOpacity={isNavigating ? 1 : 0.9}
            onPress={handleMapPress}
            onLayout={handleMapLayout}
            style={[styles.mapBody, localStyles.mapBodyFill]}
          >
            {mapLayout.width > 0 && mapLayout.height > 0 && (
              <Svg width={mapLayout.width} height={mapLayout.height} style={StyleSheet.absoluteFill}>
                {Array.from({ length: gridCells }).map((_, i) => (
                  <G key={i}>
                    <Line
                      x1={`${(i / gridCells) * 100}%`}
                      y1="0"
                      x2={`${(i / gridCells) * 100}%`}
                      y2="100%"
                      stroke="rgba(0,0,0,0.04)"
                      strokeWidth="1"
                    />
                    <Line
                      x1="0"
                      y1={`${(i / gridCells) * 100}%`}
                      x2="100%"
                      y2={`${(i / gridCells) * 100}%`}
                      stroke="rgba(0,0,0,0.04)"
                      strokeWidth="1"
                    />
                  </G>
                ))}

                <Rect x="12%" y="10%" width="76%" height="80%" rx="4" fill="none" stroke="rgba(0,0,0,0.15)" strokeWidth="2" />
                <Rect x="12%" y="10%" width="35%" height="38%" fill="rgba(0,0,0,0.03)" stroke="rgba(0,0,0,0.08)" strokeWidth="1" />
                <Rect x="53%" y="10%" width="35%" height="38%" fill="rgba(0,0,0,0.03)" stroke="rgba(0,0,0,0.08)" strokeWidth="1" />
                <Rect x="12%" y="52%" width="76%" height="38%" fill="rgba(0,0,0,0.03)" stroke="rgba(0,0,0,0.08)" strokeWidth="1" />
                <Line x1="47%" y1="10%" x2="47%" y2="90%" stroke="rgba(0,0,0,0.06)" strokeWidth="12" />
                <Line x1="12%" y1="48%" x2="88%" y2="48%" stroke="rgba(0,0,0,0.06)" strokeWidth="12" />

              </Svg>
            )}

            <View
              style={[
                styles.userIconContainer,
                {
                  left: `${userPos.x}%`,
                  top: `${userPos.y}%`,
                }
              ]}
            >
              <View style={styles.userIconWrapper}>
                <Animated.View
                  style={[
                    rescuerEmergency === "trapped"
                      ? styles.userIconPingTrapped
                      : rescuerEmergency === "injured"
                      ? styles.userIconPingInjured
                      : styles.userIconPing,
                    {
                      transform: [{ scale: rescuerScale }],
                      opacity: rescuerOpacity,
                    }
                  ]}
                />
                <Animated.View
                  style={[
                    rescuerEmergency === "trapped"
                      ? styles.userIconPulseTrapped
                      : rescuerEmergency === "injured"
                      ? styles.userIconPulseInjured
                      : styles.userIconPulse,
                    {
                      transform: [{ scale: Animated.multiply(rescuerScale, 0.7) }],
                      opacity: rescuerOpacity,
                    }
                  ]}
                />
                <View
                  style={
                    rescuerEmergency === "trapped"
                      ? styles.userIconCenterTrapped
                      : rescuerEmergency === "injured"
                      ? styles.userIconCenterInjured
                      : styles.userIconCenter
                  }
                >
                  {rescuerEmergency && (
                    <AlertTriangle size={8} color="#ffffff" />
                  )}
                </View>
              </View>
            </View>

            {victims.map((v, idx) => {
              if (v.isLive) return null;
              if (!Number.isFinite(v.mapX) || !Number.isFinite(v.mapY)) return null;
              const coords = { x: v.mapX, y: v.mapY };
              const isSelected = selectedVictim === v.id;

              const victimFloorStr = v.floor === 0 ? "G" : String(v.floor);
              if (victimFloorStr !== selectedFloor) return null;

              const dotColor =
                v.situation === "trapped" ? "#dc2626" :
                v.situation === "injured" ? "#d97706" :
                v.situation === "safe" ? "#15803d" :
                "#9ca3af";

              const disasterKeyed = disasterKey(v.disasterType);
              const disaster = disasterKeyed ? DISASTERS[disasterKeyed] : null;

              return (
                <TouchableOpacity
                  key={v.id}
                  onPress={() => onSelectVictim(v.id)}
                  style={[
                    styles.mapVictimContainer,
                    {
                      left: `${coords.x}%`,
                      top: `${coords.y}%`,
                      zIndex: isSelected ? 30 : 10,
                    }
                  ]}
                >
                  <View
                    style={[
                      styles.mapVictimDot,
                      {
                        backgroundColor: dotColor,
                        borderWidth: isSelected ? 2.5 : 2,
                        borderColor: '#ffffff',
                      }
                    ]}
                  >
                    <Text style={styles.mapVictimText}>{idx + 1}</Text>
                    {disaster && (
                      <View style={{
                        position: 'absolute',
                        top: -6,
                        right: -6,
                        backgroundColor: '#ffffff',
                        borderRadius: 6,
                        width: 13,
                        height: 13,
                        alignItems: 'center',
                        justifyContent: 'center',
                        shadowColor: '#000',
                        shadowOffset: { width: 0, height: 1 },
                        shadowOpacity: 0.2,
                        shadowRadius: 1,
                        elevation: 2,
                      }}>
                        <Image
                          source={disaster.image}
                          style={{ width: 9, height: 9, resizeMode: 'contain', tintColor: disaster.color }}
                        />
                      </View>
                    )}
                  </View>
                  <View style={[styles.mapVictimStem, { backgroundColor: dotColor }]} />
                </TouchableOpacity>
              );
            })}

            <TouchableOpacity
              onPress={() => setShowSosModal(true)}
              style={styles.mapSosHud}
            >
              <LifeBuoy size={16} color="#ffffff" />
              <Text style={styles.mapSosHudText}>SOS</Text>
            </TouchableOpacity>

            <View style={styles.mapCompassHud}>
              <Mono style={styles.mapCompassText}>N</Mono>
            </View>

            <View style={styles.mapScaleHud}>
              <View style={styles.mapScaleBar} />
              <Mono style={styles.mapScaleText}>20 m</Mono>
            </View>

            {legendOverlay}
          </TouchableOpacity>
        ) : (
          <View style={[styles.mapBody, localStyles.mapBodyFill, { overflow: 'hidden' }]}>
            <GpsMap
              victims={victimGpsList}
              pods={podPayload.pods}
              ownPod={podPayload.ownPod}
              rescuer={rescuerGps}
              route={
                route
                  ? { id: route.id, target: route.target, route: route.route, mode: route.mode, fixAt: route.fixAt }
                  : null
              }
              hasSelectedVictim={victimGpsList.some((v) => v.isSelected)}
              onSelectVictim={onSelectVictim}
              onStatusChange={handleGpsStatus}
              closeRing={closeRing}
            />

            {/* HUD over the map */}
            <TouchableOpacity
              onPress={() => setShowSosModal(true)}
              style={styles.mapSosHud}
            >
              <LifeBuoy size={16} color="#ffffff" />
              <Text style={styles.mapSosHudText}>SOS</Text>
            </TouchableOpacity>

            <View style={styles.mapCompassHud}>
              <Mono style={styles.mapCompassText}>N</Mono>
            </View>
            {victimGpsList.length === 0 && (
              <View
                pointerEvents="none"
                style={{
                  position: 'absolute',
                  top: '45%',
                  alignSelf: 'center',
                  paddingHorizontal: 14,
                  paddingVertical: 10,
                  borderRadius: 8,
                  backgroundColor: 'rgba(255,255,255,0.92)',
                }}
              >
                <Text style={{ color: '#4b5563', fontSize: scaleFont(12, scale) }}>
                  No GPS-based SOS locations received.
                </Text>
              </View>
            )}

            {legendOverlay}
          </View>
        )}

        {(selectedMapVictim || assignmentCard) && (
          <View style={[styles.navPanel, localStyles.navPanelOverlay]}>
            <View>
              <View style={localStyles.navTitleRow}>
                <Text style={localStyles.navTargetName} numberOfLines={1}>
                  {selectedMapVictim
                    ? selectedMapVictim.matchName || selectedMapVictim.label
                    : assignmentCard?.name}
                </Text>
                {selectedMapVictim?.situation ? (
                  <View
                    style={[
                      localStyles.navChip,
                      { backgroundColor: situationChipColors(selectedMapVictim.situation).bg },
                    ]}
                  >
                    <Text
                      style={[
                        localStyles.navChipText,
                        { color: situationChipColors(selectedMapVictim.situation).text },
                      ]}
                    >
                      {situationLabel(selectedMapVictim.situation)}
                    </Text>
                  </View>
                ) : null}
              </View>
              {(() => {
                const disaster = selectedMapVictim ? selectedMapVictim.disasterType : assignmentCard?.disasterType;
                return disaster ? (
                  <Text style={styles.navStatusText}>
                    Disaster:{' '}
                    <Text style={{ fontWeight: 'bold', color: '#dc2626' }}>{String(disaster).toUpperCase()}</Text>
                  </Text>
                ) : null;
              })()}
              {/* A close-range pin sits at the rescuer: "0 m" would be false, so "—". */}
              {renderDistanceLine(selectedMapVictim ? (closeRange ? null : selectedFromMe) : assignmentFromMe)}
              {routeLine ? <Mono style={localStyles.navModeText}>{routeLine}</Mono> : null}
              {/* ODbL credit for the bundled street graph, only while its route is drawn. */}
              {routeLine && offlineRouteShown ? (
                <Mono style={localStyles.navModeText}>{OFFLINE_ROUTE_CREDIT}</Mono>
              ) : null}
              {selectedQueue ? (
                <View style={localStyles.queueRow}>
                  <LevelBadge level={selectedQueue.level} />
                  {selectedQueue.reasons.length > 0 ? (
                    <Mono style={localStyles.queueReasons} numberOfLines={2}>
                      {reasonsLine(selectedQueue.reasons)}
                    </Mono>
                  ) : null}
                </View>
              ) : null}
              {/* What the citizen said they need (server SOS only), as plain text. */}
              {selectedMapVictim && selectedMapVictim.isLive ? (
                <CitizenNeeds
                  needs={selectedMapVictim.needs}
                  description={selectedMapVictim.description}
                  ageNote={selectedMapVictim.needsAgeNote}
                />
              ) : null}
            </View>
            {selectedMapVictim && selectedQueue && onTogglePin ? (
              <TouchableOpacity
                onPress={() => onTogglePin(selectedMapVictim.id)}
                style={[localStyles.pinBtn, selectedQueue.pinned ? localStyles.pinBtnOn : null]}
                accessibilityRole="button"
                accessibilityState={{ selected: selectedQueue.pinned }}
                accessibilityLabel={
                  selectedQueue.pinned
                    ? `Unpin ${selectedMapVictim.matchName || selectedMapVictim.label} from rescue first`
                    : `Pin ${selectedMapVictim.matchName || selectedMapVictim.label} to rescue first`
                }
              >
                <Text style={[localStyles.pinBtnText, selectedQueue.pinned ? localStyles.pinBtnTextOn : null]}>
                  {selectedQueue.pinned ? '★ Pinned' : '★ Rescue first'}
                </Text>
              </TouchableOpacity>
            ) : null}
            {selectedMapVictim && closeRange && onOpenRadar ? (
              <TouchableOpacity
                onPress={() => onOpenRadar(selectedMapVictim.id)}
                style={localStyles.openRadarBtn}
                accessibilityRole="button"
                accessibilityLabel={`Open radar to find ${selectedMapVictim.matchName || selectedMapVictim.label} by Bluetooth signal`}
              >
                <Text style={localStyles.openRadarText}>Open radar</Text>
              </TouchableOpacity>
            ) : null}
            <View style={styles.navActionRow}>
              <TouchableOpacity
                onPress={() => onClearSelection?.()}
                style={localStyles.navStopBtn}
                accessibilityRole="button"
                accessibilityLabel="Clear selection and route"
              >
                <Text style={localStyles.navStopText}>Clear</Text>
              </TouchableOpacity>
              {selectedMapVictim && (
                <TouchableOpacity
                  onPress={() => onUpdateSituation(selectedMapVictim.id)}
                  style={[styles.navBtnPrimary, styles.navBtnInactive]}
                  accessibilityRole="button"
                  accessibilityLabel={`Set status of ${selectedMapVictim.matchName || selectedMapVictim.label}`}
                >
                  <Text style={styles.navBtnText}>Set status</Text>
                </TouchableOpacity>
              )}
            </View>
          </View>
        )}

        {!isGps && selectedV && (
        <View style={[styles.navPanel, localStyles.navPanelOverlay]}>
          <View style={styles.navPanelHeader}>
            <View style={localStyles.shrink}>
              <View style={[styles.row, { flexWrap: 'wrap' }]}>
                <View
                  style={[
                    styles.navStatusDot,
                    {
                      backgroundColor:
                        selectedV.situation === 'trapped' ? '#ef4444' :
                        selectedV.situation === 'injured' ? '#d97706' :
                        selectedV.situation === 'safe' ? '#22c55e' :
                        '#9ca3af',
                    },
                  ]}
                />
                <Text style={styles.navVictimLabel}>{selectedV.label}</Text>
                <Mono style={styles.navVictimFloor}>Floor {selectedV.floor === 0 ? "G" : selectedV.floor}</Mono>
              </View>
              <Text style={styles.navStatusText}>
                Situation: <Text style={(selectedV.situation === 'trapped' || selectedV.situation === 'injured') ? styles.textRedBold : styles.textBlackBold}>{selectedV.situation.toUpperCase()}</Text>
              </Text>
              {selectedV.disasterType && (
                <Text style={[styles.navStatusText, { marginTop: 2 }]}>
                  Disaster: <Text style={{ fontWeight: 'bold', color: '#dc2626' }}>{selectedV.disasterType.toUpperCase()}</Text>
                </Text>
              )}
            </View>
            <View style={styles.alignRight}>
              <Mono style={styles.navDistanceText}>
                {Number.isFinite(selectedV.distance) ? `${(selectedV.distance as number).toFixed(1)}m` : "—"}
              </Mono>
              {Number.isFinite(selectedV.bearing) && (
                <Mono style={styles.navBearingText}>{selectedV.bearing}° Bearing</Mono>
              )}
            </View>
          </View>

          <View style={styles.navActionRow}>
            {selectedV.floor === (selectedFloor === "G" ? 0 : Number(selectedFloor)) ? (
              <TouchableOpacity
                onPress={() => setIsNavigating(!isNavigating)}
                style={[
                  styles.navBtnPrimary,
                  isNavigating ? styles.navBtnActive : styles.navBtnInactive
                ]}
              >
                <Navigation size={13} color="#ffffff" />
                <Text style={styles.navBtnText}>
                  {isNavigating ? "Stop Navigation" : "Auto Navigate"}
                </Text>
              </TouchableOpacity>
            ) : (
              <TouchableOpacity
                onPress={() => setSelectedFloor(selectedV.floor === 0 ? "G" : String(selectedV.floor))}
                style={styles.navBtnSwitch}
              >
                <Layers size={13} color="#374151" />
                <Text style={styles.navBtnSwitchText}>
                  Switch to Floor {selectedV.floor === 0 ? "G" : selectedV.floor}
                </Text>
              </TouchableOpacity>
            )}

            <TouchableOpacity
              onPress={() => onUpdateSituation(selectedV.id)}
              style={styles.navBtnUpdate}
            >
              <Text style={styles.navBtnUpdateText}>Update Status</Text>
            </TouchableOpacity>

            <TouchableOpacity
              onPress={() => {
                setUserPos({ x: 47, y: 48 });
                setIsNavigating(false);
                toast.info("Rescuer position reset to starting point.");
              }}
              style={styles.navBtnReset}
            >
              <Text style={styles.navBtnResetText}>Reset</Text>
            </TouchableOpacity>
          </View>
        </View>
        )}
      </View>

      {showSosModal && (
        <View style={styles.modalOverlay}>
          <View style={styles.modalContent}>
            <View style={{ flexDirection: "row", justifyContent: "space-between", alignItems: "center", gap: 12, marginBottom: 16 }}>
              <Text style={styles.modalTitle}>Rescuer Emergency (SOS)</Text>
              <TouchableOpacity onPress={() => setShowSosModal(false)}>
                <X size={20} color="#6b7280" />
              </TouchableOpacity>
            </View>
            <Text style={styles.modalSubtitle}>
              Marks your status on this phone only. It is not sent to command or other rescuers yet.
            </Text>

            {/* Trapped Option */}
            <TouchableOpacity
              onPress={() => {
                onUpdateRescuerEmergency("trapped");
                setShowSosModal(false);
              }}
              style={[
                styles.modalOptionRow,
                {
                  backgroundColor: rescuerEmergency === "trapped" ? "#dc2626" : "#ffffff",
                  borderColor: "#dc2626",
                },
              ]}
            >
              <View
                style={[
                  styles.modalOptionDot,
                  { backgroundColor: rescuerEmergency === "trapped" ? "#ffffff" : "#dc2626" },
                ]}
              />
              <Text
                style={[
                  styles.modalOptionText,
                  { color: rescuerEmergency === "trapped" ? "#ffffff" : "#dc2626" },
                ]}
              >
                TRAPPED
              </Text>
            </TouchableOpacity>

            {/* Injured Option */}
            <TouchableOpacity
              onPress={() => {
                onUpdateRescuerEmergency("injured");
                setShowSosModal(false);
              }}
              style={[
                styles.modalOptionRow,
                {
                  backgroundColor: rescuerEmergency === "injured" ? "#d97706" : "#ffffff",
                  borderColor: "#d97706",
                },
              ]}
            >
              <View
                style={[
                  styles.modalOptionDot,
                  { backgroundColor: rescuerEmergency === "injured" ? "#ffffff" : "#d97706" },
                ]}
              />
              <Text
                style={[
                  styles.modalOptionText,
                  { color: rescuerEmergency === "injured" ? "#ffffff" : "#d97706" },
                ]}
              >
                INJURED
              </Text>
            </TouchableOpacity>

            {/* Safe / Clear Option */}
            {rescuerEmergency !== null && (
              <TouchableOpacity
                onPress={() => {
                  onUpdateRescuerEmergency(null);
                  setShowSosModal(false);
                }}
                style={[
                  styles.modalOptionRow,
                  {
                    backgroundColor: "#15803d",
                    borderColor: "#15803d",
                  },
                ]}
              >
                <View style={[styles.modalOptionDot, { backgroundColor: "#ffffff" }]} />
                <Text style={[styles.modalOptionText, { color: "#ffffff" }]}>
                  RESOLVE / I'M SAFE
                </Text>
              </TouchableOpacity>
            )}

            <TouchableOpacity
              onPress={() => setShowSosModal(false)}
              style={styles.modalCancelBtn}
            >
              <Text style={styles.modalCancelBtnText}>Cancel</Text>
            </TouchableOpacity>
          </View>
        </View>
      )}
    </View>
  );
}

function createLocalStyles(scale: number) {
  const f = (size: number) => scaleFont(size, scale);
  return StyleSheet.create({
    fill: {
      flex: 1,
    },
    shrink: {
      flexShrink: 1,
    },
    // Selected SOS card (GPS map)
    navTitleRow: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 8,
    },
    navTargetName: {
      flexShrink: 1,
      fontSize: f(15),
      fontWeight: 'bold',
      color: '#000000',
    },
    navChip: {
      paddingHorizontal: 8,
      paddingVertical: 2,
      borderRadius: 9999,
    },
    navChipText: {
      fontSize: f(10),
      fontWeight: 'bold',
      letterSpacing: 0.4,
    },
    cardDistance: {
      fontSize: f(12),
      fontWeight: 'bold',
      color: '#dc2626',
      marginTop: 6,
    },
    navModeText: {
      fontSize: f(11),
      color: '#6b7280',
      marginTop: 4,
    },
    navStopBtn: {
      flex: 1,
      minHeight: 40,
      paddingVertical: 6,
      paddingHorizontal: 8,
      borderRadius: 10,
      borderWidth: 1,
      borderColor: '#d1d5db',
      backgroundColor: '#ffffff',
      alignItems: 'center',
      justifyContent: 'center',
    },
    navStopText: {
      fontSize: f(12),
      fontWeight: '600',
      color: '#374151',
      textAlign: 'center',
    },
    // Rescue queue on the selected SOS card: level, reasons, "Rescue first".
    queueRow: {
      flexDirection: 'row',
      alignItems: 'center',
      flexWrap: 'wrap',
      gap: 6,
      marginTop: 6,
    },
    queueReasons: {
      flexShrink: 1,
      fontSize: f(11),
      color: '#374151',
    },
    pinBtn: {
      minHeight: 44,
      paddingVertical: 8,
      paddingHorizontal: 12,
      borderRadius: 10,
      borderWidth: 1,
      borderColor: '#f59e0b',
      backgroundColor: '#ffffff',
      alignItems: 'center',
      justifyContent: 'center',
    },
    pinBtnOn: {
      backgroundColor: '#f59e0b',
    },
    pinBtnText: {
      fontSize: f(12),
      fontWeight: '600',
      color: '#b45309',
      textAlign: 'center',
    },
    pinBtnTextOn: {
      color: '#111827',
    },
    // "Open radar" on a close-range SOS card (no GPS, heard over Bluetooth).
    openRadarBtn: {
      minHeight: 44,
      paddingVertical: 8,
      paddingHorizontal: 12,
      borderRadius: 10,
      borderWidth: 1,
      borderColor: '#2563eb',
      backgroundColor: '#ffffff',
      alignItems: 'center',
      justifyContent: 'center',
    },
    openRadarText: {
      fontSize: f(12),
      fontWeight: '600',
      color: '#1d4ed8',
      textAlign: 'center',
    },
    // Full-bleed map: fills the tab area instead of sitting in a card.
    mapCardFull: {
      flex: 1,
      borderRadius: 0,
      borderWidth: 0,
      shadowOpacity: 0,
      elevation: 0,
    },
    mapBodyFill: {
      flex: 1,
      height: undefined,
    },
    legendOverlay: {
      position: 'absolute',
      left: 12,
      bottom: 12,
      paddingHorizontal: 10,
      paddingVertical: 6,
      gap: 12,
      borderTopWidth: 0,
      borderRadius: 8,
      backgroundColor: 'rgba(255,255,255,0.92)',
    },
    navPanelOverlay: {
      position: 'absolute',
      left: 12,
      right: 12,
      bottom: 12,
      zIndex: 50,
      shadowColor: '#000',
      shadowOffset: { width: 0, height: 4 },
      shadowOpacity: 0.15,
      shadowRadius: 8,
      elevation: 6,
    },
    toggleContainer: {
      flexDirection: 'row',
      backgroundColor: 'rgba(0,0,0,0.06)',
      borderRadius: 8,
      padding: 2,
    },
    toggleButton: {
      paddingHorizontal: 10,
      paddingVertical: 4,
      borderRadius: 6,
    },
    toggleButtonActive: {
      backgroundColor: '#ffffff',
      shadowColor: '#000',
      shadowOffset: { width: 0, height: 1 },
      shadowOpacity: 0.1,
      shadowRadius: 1,
      elevation: 1,
    },
    toggleText: {
      fontFamily: 'Inter_600SemiBold',
      fontSize: f(10),
      color: '#4b5563',
    },
    toggleTextActive: {
      color: '#111827',
    },
  });
}
