// src/components/HelpOnTheWayCard.tsx
//
// Citizen Status tab, once a rescuer is assigned to the SOS: how far along the
// rescuer is (4 steps) and a live map of the citizen and the rescuer.
// The map is Leaflet in a WebView with Leaflet inlined, so the page opens
// offline (street tiles then fall back to a plain grid).
import React from 'react';
import { Platform, StyleSheet, Text, View } from 'react-native';
import { WebView, WebViewMessageEvent } from 'react-native-webview';
import { Ionicons } from '@expo/vector-icons';
import * as Haptics from 'expo-haptics';
import Card from './Card';
import StatusDot from './StatusDot';
import { colors } from '../theme/colors';
import { typography } from '../theme/typography';
import { scaleTypography } from '../theme/fontScale';
import { useFontScale } from '../context/FontScaleContext';
import type { SosServerStatus } from '../context/AppStateContext';
import {
  formatAge,
  helpStage,
  HELP_STAGE_COPY,
  HELP_STAGES,
  HelpStage,
  RescuerPosition,
  stageSummary,
} from '../services/helpProgress';
import { formatDistance } from '../rescuer/services/navigation';
import { LEAFLET_CSS, LEAFLET_JS } from '../rescuer/components/leafletAssets';

const YOU_COLOR = '#2F6FED';
const RESCUER_COLOR = '#22C55E';

type LatLng = { lat: number; lng: number };

type HelpOnTheWayCardProps = {
  status: SosServerStatus | null;
  rescuerName: string | null;
  rescuer: RescuerPosition | null;
  citizen: LatLng | null;
};

// Built once: the WebView keeps this page for its whole life and markers are
// moved by messages, so polls never reload the map.
const HELP_MAP_HTML = `
<!DOCTYPE html>
<html>
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0, maximum-scale=1.0, user-scalable=no" />
  <style>${LEAFLET_CSS}</style>
  <script>${LEAFLET_JS}</script>
  <style>
    html, body, #map { height: 100%; margin: 0; padding: 0; background-color: #f3f4f6; }
    .you-dot {
      width: 18px; height: 18px; border-radius: 50%;
      background: ${YOU_COLOR}; border: 3px solid #ffffff;
      box-shadow: 0 1px 4px rgba(0,0,0,0.35);
    }
    .rescuer-pin {
      box-sizing: border-box; width: 30px; height: 30px; border-radius: 50%;
      background: ${RESCUER_COLOR}; border: 3px solid #ffffff;
      box-shadow: 0 1px 4px rgba(0,0,0,0.35);
      display: flex; align-items: center; justify-content: center;
    }
    .rescuer-pin svg { width: 16px; height: 16px; display: block; }
  </style>
</head>
<body>
  <div id="map"></div>
  <script>
    var map = L.map('map', { zoomControl: false, scrollWheelZoom: false })
      .setView([6.9214, 122.0790], 15);

    function postToApp(payload) {
      var msg = JSON.stringify(payload);
      if (window.ReactNativeWebView) window.ReactNativeWebView.postMessage(msg);
    }

    // Plain grid under the street tiles: with no internet the tiles fail and
    // the grid stays, so the markers still show where they are.
    var OfflineGrid = L.GridLayer.extend({
      createTile: function() {
        var tile = document.createElement('canvas');
        var size = this.getTileSize();
        tile.width = size.x;
        tile.height = size.y;
        var ctx = tile.getContext('2d');
        ctx.fillStyle = '#eef0f3';
        ctx.fillRect(0, 0, size.x, size.y);
        ctx.strokeStyle = 'rgba(0,0,0,0.10)';
        ctx.lineWidth = 1;
        ctx.strokeRect(0.5, 0.5, size.x - 1, size.y - 1);
        return tile;
      }
    });
    new OfflineGrid({ zIndex: 0, maxZoom: 19 }).addTo(map);

    L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', {
      maxZoom: 19,
      zIndex: 1,
      attribution: '© OpenStreetMap',
      errorTileUrl: 'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7'
    }).addTo(map);

    window.addEventListener('resize', function() { map.invalidateSize(); });

    var youIcon = L.divIcon({
      className: '',
      html: '<div class="you-dot"></div>',
      iconSize: [24, 24],
      iconAnchor: [12, 12]
    });
    var rescuerIcon = L.divIcon({
      className: '',
      html: '<div class="rescuer-pin"><svg viewBox="0 0 24 24" fill="#ffffff" aria-hidden="true">' +
        '<circle cx="12" cy="7" r="4"/><path d="M4 21c0-4.4 3.6-8 8-8s8 3.6 8 8z"/></svg></div>',
      iconSize: [30, 30],
      iconAnchor: [15, 15]
    });

    var youMarker = null;
    var rescuerMarker = null;
    var line = null;
    var last = { you: null, rescuer: null };

    // Once the user pans or zooms, stop refitting on every poll; refit again
    // only if a marker leaves the view.
    var userMoved = false;
    var fitting = false;
    map.on('movestart', function() { if (!fitting) userMoved = true; });
    function fitTo(fn) { fitting = true; try { fn(); } finally { fitting = false; } }
    function inView(p) { return !p || map.getBounds().contains([p.lat, p.lng]); }

    function samePoint(a, b) {
      if (!a || !b) return a === b;
      return a.lat === b.lat && a.lng === b.lng;
    }

    function placeMarker(marker, point, icon, label, z, lift) {
      if (!point) {
        if (marker) map.removeLayer(marker);
        return null;
      }
      if (marker) {
        marker.setLatLng([point.lat, point.lng]);
        return marker;
      }
      return L.marker([point.lat, point.lng], { icon: icon, zIndexOffset: z, keyboard: false })
        .bindTooltip(label, { permanent: true, direction: 'top', offset: [0, -lift] })
        .addTo(map);
    }

    function update(data) {
      var you = data.you || null;
      var rescuer = data.rescuer || null;
      var moved = !samePoint(last.you, you) || !samePoint(last.rescuer, rescuer);
      last = { you: you, rescuer: rescuer };

      youMarker = placeMarker(youMarker, you, youIcon, 'You', 0, 12);
      rescuerMarker = placeMarker(rescuerMarker, rescuer, rescuerIcon, 'Rescuer', 100, 15);

      if (you && rescuer) {
        var pts = [[you.lat, you.lng], [rescuer.lat, rescuer.lng]];
        if (line) line.setLatLngs(pts);
        else line = L.polyline(pts, { color: '${YOU_COLOR}', weight: 3, dashArray: '6 6', interactive: false }).addTo(map);
      } else if (line) {
        map.removeLayer(line);
        line = null;
      }

      if (!moved) return;
      if (userMoved && inView(you) && inView(rescuer)) return;
      userMoved = false;
      if (you && rescuer) {
        fitTo(function() {
          map.fitBounds(L.latLngBounds([[you.lat, you.lng], [rescuer.lat, rescuer.lng]]), {
            padding: [40, 40],
            maxZoom: 17
          });
        });
      } else if (you || rescuer) {
        var p = you || rescuer;
        fitTo(function() { map.setView([p.lat, p.lng], 16); });
      }
    }

    function handleMessage(e) {
      try {
        var data = JSON.parse(e.data);
        if (data.type === 'update') update(data);
      } catch (err) {}
    }
    document.addEventListener('message', handleMessage);
    window.addEventListener('message', handleMessage);

    postToApp({ type: 'ready' });
  </script>
</body>
</html>
`;

function HelpMap({ you, rescuer }: { you: LatLng | null; rescuer: LatLng | null }) {
  const webViewRef = React.useRef<React.ElementRef<typeof WebView>>(null);
  // Counts the page's "ready" messages: a page that reloaded (e.g. after its
  // process was killed) gets the current positions again.
  const [readyCount, setReadyCount] = React.useState(0);

  const youLat = you?.lat ?? null;
  const youLng = you?.lng ?? null;
  const resLat = rescuer?.lat ?? null;
  const resLng = rescuer?.lng ?? null;

  React.useEffect(() => {
    if (readyCount === 0 || !webViewRef.current) return;
    webViewRef.current.postMessage(JSON.stringify({
      type: 'update',
      you: youLat !== null && youLng !== null ? { lat: youLat, lng: youLng } : null,
      rescuer: resLat !== null && resLng !== null ? { lat: resLat, lng: resLng } : null,
    }));
  }, [readyCount, youLat, youLng, resLat, resLng]);

  const handleMessage = (event: WebViewMessageEvent) => {
    try {
      const data = JSON.parse(event.nativeEvent.data);
      if (data?.type === 'ready') setReadyCount((n) => n + 1);
    } catch {
      // Not ours.
    }
  };

  return (
    <WebView
      ref={webViewRef}
      originWhitelist={['*']}
      source={{ html: HELP_MAP_HTML }}
      style={mapStyles.webView}
      javaScriptEnabled
      domStorageEnabled
      // Reuse street tiles already viewed, even when expired (Android only).
      cacheEnabled
      cacheMode="LOAD_CACHE_ELSE_NETWORK"
      onMessage={handleMessage}
    />
  );
}

const mapStyles = StyleSheet.create({
  webView: { flex: 1, backgroundColor: '#f3f4f6' },
});

export default function HelpOnTheWayCard({
  status, rescuerName, rescuer, citizen,
}: HelpOnTheWayCardProps) {
  const { scale } = useFontScale();
  const styles = React.useMemo(() => createStyles(scale), [scale]);

  // Re-render every few seconds so "updated … ago" keeps counting.
  const [now, setNow] = React.useState(Date.now());
  React.useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 5000);
    return () => clearInterval(t);
  }, []);

  const { stage, distanceM } = helpStage(status, citizen, rescuer);

  // Buzz once when the rescuer reaches the citizen (not when the card opens
  // with the rescuer already here).
  const prevStageRef = React.useRef<HelpStage | null>(stage);
  React.useEffect(() => {
    const prev = prevStageRef.current;
    prevStageRef.current = stage;
    if (stage === 'here' && prev !== 'here') {
      Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success).catch(() => {});
    }
  }, [stage]);

  if (!stage) return null;

  const currentIndex = HELP_STAGES.indexOf(stage);
  const sentence = HELP_STAGE_COPY[stage].sentence;
  const distance = distanceM !== null ? formatDistance(distanceM) : null;
  const updatedAtMs = rescuer ? Date.parse(rescuer.updatedAt) : NaN;
  const meta = distance
    ? `${distance} away${Number.isFinite(updatedAtMs) ? ` · updated ${formatAge(now - updatedAtMs)}` : ''}`
    : rescuer && !citizen
      ? 'Waiting for your GPS to show the distance'
      : status === 'arrived'
        ? 'The rescuer reported arriving at your location'
        : 'Rescuer location not available yet';
  const showMap = (rescuer !== null || citizen !== null) && Platform.OS !== 'web';
  const mapLabel = `Map of you and the rescuer. ${stageSummary(stage, distance)}`;

  return (
    <Card>
      <View style={styles.headerRow}>
        <View style={styles.iconCircle}>
          <Ionicons name="people" size={20} color={colors.statusSelf} />
        </View>
        <View style={styles.headerText}>
          <Text style={styles.title} accessibilityRole="header">Help is on the way</Text>
          {rescuerName ? <Text style={styles.meta}>Rescuer {rescuerName}</Text> : null}
        </View>
      </View>

      <View
        style={styles.stepper}
        accessible
        accessibilityLabel={`Step ${currentIndex + 1} of ${HELP_STAGES.length}: ${HELP_STAGE_COPY[stage].step}`}
      >
        {HELP_STAGES.map((s, i) => {
          const reached = i <= currentIndex;
          const current = i === currentIndex;
          return (
            <View key={s} style={styles.step}>
              <View style={styles.track}>
                {i > 0 && (
                  <View style={[styles.line, styles.lineLeft, reached && styles.lineReached]} />
                )}
                {i < HELP_STAGES.length - 1 && (
                  <View style={[styles.line, styles.lineRight, i < currentIndex && styles.lineReached]} />
                )}
                {current ? (
                  <View style={styles.currentBacking}>
                    <View style={styles.currentRing}>
                      <View style={styles.currentDot} />
                    </View>
                  </View>
                ) : (
                  <View style={[styles.dot, reached && styles.dotReached]} />
                )}
              </View>
              <Text
                style={[
                  styles.stepLabel,
                  !reached && styles.stepLabelLater,
                  current && styles.stepLabelCurrent,
                ]}
              >
                {HELP_STAGE_COPY[s].step}
              </Text>
            </View>
          );
        })}
      </View>

      <Text style={styles.sentence} accessibilityLiveRegion="polite">{sentence}</Text>
      <Text style={[styles.meta, styles.metaLine]}>{meta}</Text>

      {showMap && (
        <>
          <View
            style={styles.map}
            accessible
            accessibilityRole="image"
            accessibilityLabel={mapLabel}
          >
            <View
              style={styles.mapInner}
              accessibilityElementsHidden
              importantForAccessibility="no-hide-descendants"
            >
              <HelpMap you={citizen} rescuer={rescuer} />
            </View>
          </View>
          <View style={styles.legendRow}>
            <StatusDot color={YOU_COLOR} label="You" />
            <StatusDot color={RESCUER_COLOR} label="Rescuer" />
          </View>
        </>
      )}
    </Card>
  );
}

const DOT = 12;
const CURRENT_DOT = 16;
const RING = 4;
const TRACK = CURRENT_DOT + RING * 2;

function createStyles(scale: number) {
  const type = scaleTypography(typography, scale);
  return StyleSheet.create({
    headerRow: { flexDirection: 'row', alignItems: 'center', gap: 12 },
    iconCircle: {
      width: 36,
      height: 36,
      borderRadius: 18,
      backgroundColor: colors.infoLight,
      alignItems: 'center',
      justifyContent: 'center',
    },
    headerText: { flex: 1, gap: 2 },
    title: { ...type.h2, color: colors.textPrimary },
    meta: { ...type.meta, color: colors.textSecondary },

    stepper: { flexDirection: 'row', marginTop: 16 },
    step: { flex: 1, alignItems: 'center', gap: 6 },
    track: {
      height: TRACK,
      alignSelf: 'stretch',
      alignItems: 'center',
      justifyContent: 'center',
    },
    line: {
      position: 'absolute',
      top: (TRACK - 2) / 2,
      height: 2,
      backgroundColor: colors.border,
    },
    lineLeft: { left: 0, right: '50%' },
    lineRight: { left: '50%', right: 0 },
    lineReached: { backgroundColor: colors.statusSelf },
    dot: {
      width: DOT,
      height: DOT,
      borderRadius: DOT / 2,
      backgroundColor: colors.border,
    },
    dotReached: { backgroundColor: colors.statusSelf },
    // Opaque backing so the line does not show through the translucent ring.
    currentBacking: {
      width: TRACK,
      height: TRACK,
      borderRadius: TRACK / 2,
      backgroundColor: colors.surface,
    },
    currentRing: {
      width: TRACK,
      height: TRACK,
      borderRadius: TRACK / 2,
      backgroundColor: colors.infoLight,
      alignItems: 'center',
      justifyContent: 'center',
    },
    currentDot: {
      width: CURRENT_DOT,
      height: CURRENT_DOT,
      borderRadius: CURRENT_DOT / 2,
      backgroundColor: colors.statusSelf,
    },
    stepLabel: {
      ...type.meta,
      color: colors.textPrimary,
      textAlign: 'center',
      paddingHorizontal: 2,
    },
    stepLabelLater: { color: colors.textSecondary },
    stepLabelCurrent: { fontFamily: 'Inter_600SemiBold' },

    sentence: {
      ...type.body,
      fontFamily: 'Inter_600SemiBold',
      color: colors.textPrimary,
      marginTop: 16,
    },
    metaLine: { marginTop: 4 },

    map: {
      height: 240,
      borderRadius: 14,
      overflow: 'hidden',
      marginTop: 12,
      backgroundColor: '#f3f4f6',
    },
    mapInner: { flex: 1 },
    legendRow: { flexDirection: 'row', flexWrap: 'wrap', columnGap: 18, rowGap: 8, marginTop: 10 },
  });
}
