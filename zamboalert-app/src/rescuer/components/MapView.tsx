import React, { useState, useEffect, useRef } from 'react';
import { View, Text, TouchableOpacity, ScrollView, StyleSheet, Platform, Animated, Image } from 'react-native';
import { WebView } from 'react-native-webview';
import Svg, { Line, Rect, G } from 'react-native-svg';
import { Navigation, MapPin, X, Layers, LifeBuoy, AlertTriangle } from 'lucide-react-native';
import { Mono, PulsingDot } from './SharedUI';
import { situationColors } from '../assets/displayConfig';
import { styles } from '../theme/styles';
import type { PodTelemetry } from '../services/telemetry';
import type { RescuerCoords } from '../services/rescuerLocation';
import type { SosRouteView } from '../utils/useSosRoute';
import { bearingDeg, compassLabel, distanceM, formatDistance, formatEta, isNavigableVictim } from '../services/navigation';
import { situationLabel } from '../services/sosResolution';
import { LEAFLET_CSS, LEAFLET_JS } from './leafletAssets';
import { DISASTERS, disasterKey } from '../../theme/disasters';


function situationChipColors(situation: string | null | undefined) {
  const key = String(situation || '').toLowerCase() as keyof typeof situationColors;
  return situationColors[key] ?? { text: '#ffffff', bg: '#dc2626', dot: '#ef4444' };
}

// Disaster icon + color per type, for the map page (it cannot load app assets).
const MAP_DISASTERS = JSON.stringify(
  Object.fromEntries(
    Object.entries(DISASTERS).map(([key, d]) => [key, { name: d.name, color: d.color, uri: d.dataUri }]),
  ),
);

/** Street-tile state reported by the map page: all tiles, some, or none loaded. */
type BaseMapState = 'loading' | 'online' | 'partial' | 'offline';

// Leaflet is bundled inside the app (leafletAssets.ts), so the map opens and
// shows GPS markers with no internet. Only the street tiles need a network.
const LEAFLET_HTML = `
<!DOCTYPE html>
<html>
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0, maximum-scale=1.0, user-scalable=no" />
  <style>${LEAFLET_CSS}</style>
  <script>${LEAFLET_JS}</script>
  <style>
    html, body, #map {
      height: 100%;
      margin: 0;
      padding: 0;
      background-color: #f3f4f6;
    }
    .custom-pin {
      width: 24px;
      height: 24px;
      border-radius: 50%;
      border: 2px solid #ffffff;
      display: flex;
      align-items: center;
      justify-content: center;
      color: #ffffff;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif;
      font-size: 11px;
      font-weight: bold;
      box-shadow: 0 2px 5px rgba(0,0,0,0.3);
      transition: all 0.2s ease-in-out;
    }
    .rescuer-pin {
      width: 18px;
      height: 18px;
      border-radius: 50%;
      background-color: #2563eb;
      border: 2.5px solid #ffffff;
      box-shadow: 0 0 0 4px rgba(37, 99, 235, 0.4);
      position: relative;
    }
    @keyframes pulse {
      0% {
        transform: scale(0.9);
        box-shadow: 0 0 0 0 rgba(37, 99, 235, 0.7);
      }
      70% {
        transform: scale(1);
        box-shadow: 0 0 0 8px rgba(37, 99, 235, 0);
      }
      100% {
        transform: scale(0.9);
        box-shadow: 0 0 0 0 rgba(37, 99, 235, 0);
      }
    }
    .rescuer-pulsing {
      animation: pulse 1.8s infinite;
    }
    /* Heading cone: a wedge whose tip sits on the centre of the blue dot
       (the 18px pin plus its 2.5px border is 23px, centre at 11.5px). */
    .rescuer-cone {
      position: absolute;
      left: -11.5px;
      top: -30.5px;
      width: 46px;
      height: 42px;
      transform-origin: 50% 100%;
      background: linear-gradient(to top, rgba(37, 99, 235, 0.35), rgba(37, 99, 235, 0.08));
      -webkit-clip-path: polygon(50% 100%, 0 0, 100% 0);
      clip-path: polygon(50% 100%, 0 0, 100% 0);
      pointer-events: none;
      display: none;
    }
    @keyframes pulse-circle {
      0% {
        stroke-opacity: 0.3;
        fill-opacity: 0.08;
      }
      50% {
        stroke-opacity: 0.8;
        fill-opacity: 0.18;
      }
      100% {
        stroke-opacity: 0.3;
        fill-opacity: 0.08;
      }
    }
    .glowing-web {
      animation: pulse-circle 2.5s infinite ease-in-out;
      filter: drop-shadow(0 0 4px #2563eb);
    }
    .pod-pin {
      width: 22px;
      height: 22px;
      box-sizing: border-box;
      border-radius: 6px;
      border: 2px solid #ffffff;
      background-color: #334155;
      display: flex;
      align-items: center;
      justify-content: center;
      color: #ffffff;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif;
      font-size: 11px;
      font-weight: bold;
      box-shadow: 0 2px 5px rgba(0,0,0,0.3);
    }
    .pod-pin.pod-alert {
      background-color: #dc2626;
    }
    .disaster-zone-tooltip {
      background: transparent;
      border: none;
      box-shadow: none;
      color: #374151;
      font-weight: bold;
      font-size: 10px;
      text-shadow: 0 0 3px #ffffff, 0 0 3px #ffffff, 0 0 3px #ffffff;
      padding: 0;
    }
    .disaster-badge {
      position: absolute;
      top: -10px;
      right: -10px;
      width: 18px;
      height: 18px;
      border-radius: 50%;
      background: #ffffff;
      box-shadow: 0 1px 3px rgba(0,0,0,0.3);
      display: flex;
      align-items: center;
      justify-content: center;
      z-index: 1000;
    }
    .disaster-glyph {
      display: inline-block;
      width: 12px;
      height: 12px;
      -webkit-mask-size: contain;
      mask-size: contain;
      -webkit-mask-repeat: no-repeat;
      mask-repeat: no-repeat;
      -webkit-mask-position: center;
      mask-position: center;
    }
    .sos-popup-title {
      display: flex;
      align-items: center;
      gap: 6px;
      font-weight: bold;
      font-size: 13px;
    }
    .sos-popup-title .disaster-glyph { width: 18px; height: 18px; flex: none; }
  </style>
</head>
<body>
  <div id="map"></div>
  <script>
    var map = L.map('map', {
      zoomControl: false
    }).setView([6.9394, 122.0796], 16);

    function postToApp(payload) {
      var msg = JSON.stringify(payload);
      if (window.ReactNativeWebView) {
        window.ReactNativeWebView.postMessage(msg);
      } else {
        window.parent.postMessage(msg, '*');
      }
    }

    // Plain grid drawn under the street tiles. With no internet the tiles
    // fail and this grid stays, so markers still sit at their GPS positions.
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

    var streetTiles = L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', {
      maxZoom: 19,
      zIndex: 1,
      attribution: '© OpenStreetMap',
      // Transparent 1x1 GIF: a failed tile shows the grid, not a broken image.
      errorTileUrl: 'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7'
    }).addTo(map);

    // Count tile results per batch and tell the app whether streets loaded.
    var tilesLoaded = 0;
    var tilesFailed = 0;
    var lastBaseMapState = null;
    streetTiles.on('loading', function() { tilesLoaded = 0; tilesFailed = 0; });
    streetTiles.on('tileload', function() { tilesLoaded++; });
    streetTiles.on('tileerror', function() { tilesFailed++; });
    streetTiles.on('load', function() {
      var state = tilesLoaded === 0 ? 'offline' : (tilesFailed > 0 ? 'partial' : 'online');
      if (state !== lastBaseMapState) {
        lastBaseMapState = state;
        postToApp({ type: 'baseMap', state: state });
      }
    });

    // The map fills the WebView; redraw tiles when its size changes.
    window.addEventListener('resize', function() {
      map.invalidateSize();
    });

    L.control.zoom({
      position: 'bottomright'
    }).addTo(map);

    var victimMarkers = {};
    var centeredLiveVictims = {};
    var podMarkers = {};
    var rescuerMarker = null;
    var rescuerAccuracyCircle = null;
    var centeredOnRescuer = false;

    // Blue dot: the latest GPS fix, where the dot is drawn right now (it glides
    // between fixes), and the running glide.
    var rescuerFix = null;
    var rescuerFixAt = 0;
    var rescuerDrawn = null;
    var rescuerDrawnRadius = 0;
    var rescuerTargetRadius = 0;
    var rescuerHeading = null;
    var rescuerAnim = null;
    var RESCUER_GLIDE_MAX_MS = 1200;
    var RESCUER_TELEPORT_M = 500;

    // Route to the selected SOS (set by the app). The map is fitted to the
    // rescuer and the target once per selection, then never moved again.
    var sosRoute = null;
    var routeFitId = null;
    var routeCasing = null;
    var routeLine = null;
    var routeSig = null;
    var straightLine = null;
    var targetRing = null;

    function escapeHtml(value) {
      return String(value == null ? '' : value)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
    }

    function stopRescuerGlide() {
      if (rescuerAnim !== null) {
        cancelAnimationFrame(rescuerAnim);
        rescuerAnim = null;
      }
    }

    // Draws the dot (and its accuracy circle) at a point; the straight
    // route line stays attached to it.
    function drawRescuerAt(latlng, radius) {
      rescuerDrawn = latlng;
      rescuerDrawnRadius = radius;
      if (rescuerMarker) rescuerMarker.setLatLng(latlng);
      if (rescuerAccuracyCircle) {
        rescuerAccuracyCircle.setLatLng(latlng);
        rescuerAccuracyCircle.setRadius(radius);
      }
      if (straightLine && sosRoute) {
        straightLine.setLatLngs([latlng, [sosRoute.target.lat, sosRoute.target.lng]]);
      }
    }

    // Glide from where the dot is drawn now to the new fix, easing out, over
    // the time since the last fix (at most 1.2 s). Big jumps snap.
    function glideRescuerTo(latlng, sinceMs) {
      stopRescuerGlide();
      var from = rescuerDrawn;
      var duration = Math.min(RESCUER_GLIDE_MAX_MS, sinceMs);
      if (!from || !(duration > 0) || map.distance(from, latlng) > RESCUER_TELEPORT_M) {
        drawRescuerAt(latlng, rescuerTargetRadius);
        return;
      }
      var fromRadius = rescuerDrawnRadius;
      var started = null;
      function step(ts) {
        if (started === null) started = ts;
        var p = Math.min(1, (ts - started) / duration);
        var e = 1 - Math.pow(1 - p, 3);
        drawRescuerAt(
          [from[0] + (latlng[0] - from[0]) * e, from[1] + (latlng[1] - from[1]) * e],
          fromRadius + (rescuerTargetRadius - fromRadius) * e
        );
        rescuerAnim = p < 1 ? requestAnimationFrame(step) : null;
      }
      rescuerAnim = requestAnimationFrame(step);
    }

    function applyRescuerHeading() {
      var el = rescuerMarker && rescuerMarker.getElement ? rescuerMarker.getElement() : null;
      var cone = el ? el.querySelector('.rescuer-cone') : null;
      if (!cone) return;
      if (rescuerHeading === null) {
        cone.style.display = 'none';
      } else {
        cone.style.display = 'block';
        cone.style.transform = 'rotate(' + rescuerHeading + 'deg)';
      }
    }

    function updateRescuer(rescuer, hasSelectedVictim) {
      if (!rescuer) {
        stopRescuerGlide();
        if (rescuerMarker) { map.removeLayer(rescuerMarker); rescuerMarker = null; }
        if (rescuerAccuracyCircle) { map.removeLayer(rescuerAccuracyCircle); rescuerAccuracyCircle = null; }
        rescuerFix = null;
        rescuerDrawn = null;
        rescuerHeading = null;
        if (straightLine) { map.removeLayer(straightLine); straightLine = null; }
        return;
      }
      var latlng = [rescuer.lat, rescuer.lng];
      var radius = (typeof rescuer.accuracy === 'number' && rescuer.accuracy > 0) ? rescuer.accuracy : 0;
      rescuerTargetRadius = radius;
      rescuerHeading = (typeof rescuer.heading === 'number' && isFinite(rescuer.heading) && rescuer.heading >= 0)
        ? rescuer.heading
        : null;

      if (!rescuerAccuracyCircle) {
        rescuerAccuracyCircle = L.circle(latlng, {
          radius: radius,
          color: '#2563eb',
          weight: 1,
          opacity: 0.4,
          fillColor: '#2563eb',
          fillOpacity: 0.08,
          interactive: false
        }).addTo(map);
      }

      if (!rescuerMarker) {
        var rescuerIcon = L.divIcon({
          className: 'rescuer-icon',
          html: '<div class="rescuer-cone"></div><div class="rescuer-pin rescuer-pulsing"></div>',
          iconSize: [18, 18],
          iconAnchor: [9, 9]
        });
        rescuerMarker = L.marker(latlng, { icon: rescuerIcon, zIndexOffset: 1000 }).addTo(map);
        rescuerMarker.bindPopup('<b>You are here</b>');
        rescuerFix = latlng;
        rescuerFixAt = Date.now();
        drawRescuerAt(latlng, radius);
      }
      applyRescuerHeading();

      var moved = !rescuerFix || rescuerFix[0] !== latlng[0] || rescuerFix[1] !== latlng[1];
      if (moved) {
        var now = Date.now();
        var since = now - rescuerFixAt;
        rescuerFix = latlng;
        rescuerFixAt = now;
        glideRescuerTo(latlng, since);
      } else if (rescuerAnim === null && radius !== rescuerDrawnRadius) {
        drawRescuerAt(rescuerDrawn || latlng, radius);
      }

      if (!centeredOnRescuer) {
        centeredOnRescuer = true;
        if (!hasSelectedVictim && !sosRoute) {
          map.setView(latlng, Math.max(map.getZoom(), 17));
        }
      }
    }

    // ── Route to the selected SOS ───────────────────────────────────────
    function clearRoute() {
      sosRoute = null;
      routeSig = null;
      if (routeCasing) { map.removeLayer(routeCasing); routeCasing = null; }
      if (routeLine) { map.removeLayer(routeLine); routeLine = null; }
      if (straightLine) { map.removeLayer(straightLine); straightLine = null; }
      if (targetRing) { map.removeLayer(targetRing); targetRing = null; }
    }

    function routeSignature(route) {
      var mid = route[Math.floor(route.length / 2)];
      var last = route[route.length - 1];
      return route.length + ':' + route[0].join(',') + ':' + mid.join(',') + ':' + last.join(',');
    }

    function updateRoute(n) {
      if (!n || !n.target || !isFinite(n.target.lat) || !isFinite(n.target.lng)) {
        if (sosRoute) clearRoute();
        return;
      }
      if (sosRoute && sosRoute.id !== n.id) clearRoute();
      sosRoute = n;
      var target = [n.target.lat, n.target.lng];

      if (targetRing) {
        targetRing.setLatLng(target);
      } else {
        targetRing = L.circleMarker(target, {
          radius: 20,
          color: '#2563eb',
          weight: 3,
          opacity: 0.9,
          fillColor: '#2563eb',
          fillOpacity: 0.12,
          interactive: false
        }).addTo(map);
      }

      var road = n.mode === 'road' && n.route && n.route.length > 1;
      if (road) {
        if (straightLine) { map.removeLayer(straightLine); straightLine = null; }
        var sig = routeSignature(n.route);
        if (sig !== routeSig) {
          routeSig = sig;
          if (routeCasing && routeLine) {
            routeCasing.setLatLngs(n.route);
            routeLine.setLatLngs(n.route);
          } else {
            routeCasing = L.polyline(n.route, {
              color: '#ffffff', weight: 9, opacity: 1, lineCap: 'round', lineJoin: 'round', interactive: false
            }).addTo(map);
            routeLine = L.polyline(n.route, {
              color: '#2563eb', weight: 5, opacity: 1, lineCap: 'round', lineJoin: 'round', interactive: false
            }).addTo(map);
          }
        }
      } else {
        routeSig = null;
        if (routeCasing) { map.removeLayer(routeCasing); routeCasing = null; }
        if (routeLine) { map.removeLayer(routeLine); routeLine = null; }
        var start = rescuerDrawn || rescuerFix;
        if (start) {
          if (straightLine) {
            straightLine.setLatLngs([start, target]);
          } else {
            straightLine = L.polyline([start, target], {
              color: '#2563eb', weight: 4, opacity: 0.9, dashArray: '8 10', interactive: false
            }).addTo(map);
          }
        } else if (straightLine) {
          map.removeLayer(straightLine);
          straightLine = null;
        }
      }
      targetRing.bringToFront();

      // Once per selection: show the dot and the target together.
      if (routeFitId !== n.id) {
        var dot = rescuerDrawn || rescuerFix;
        if (dot) {
          routeFitId = n.id;
          map.fitBounds(L.latLngBounds([dot, target]), {
            paddingTopLeft: [40, 70],
            paddingBottomRight: [40, 220],
            maxZoom: 18
          });
        }
      }
    }

    function podPopupHtml(p) {
      return '<b>Pod ' + escapeHtml(p.nodeId) + '</b>' +
        '<br>RSSI ' + escapeHtml(p.loraRssi) + ' dBm · Hops: ' + escapeHtml(p.hopCount) +
        '<br>Victims nearby: ' + escapeHtml(p.bleVictims) +
        '<br>Last seen: ' + (p.lastSeenSec == null ? 'unknown' : escapeHtml(p.lastSeenSec) + 's ago');
    }

    function updatePods(pods) {
      var newIds = pods.map(function(p) { return p.nodeId; });
      for (var id in podMarkers) {
        if (newIds.indexOf(id) === -1) {
          map.removeLayer(podMarkers[id].marker);
          delete podMarkers[id];
        }
      }

      pods.forEach(function(p) {
        var latlng = [p.lat, p.lng];
        var existing = podMarkers[p.nodeId];
        if (existing) {
          existing.marker.setLatLng(latlng);
          if (existing.isAlert !== p.isAlert) {
            existing.marker.setIcon(makePodIcon(p.isAlert));
            existing.isAlert = p.isAlert;
          }
          existing.marker.setPopupContent(podPopupHtml(p));
        } else {
          // Info-only: popup on tap, no selectVictim message.
          var marker = L.marker(latlng, { icon: makePodIcon(p.isAlert) }).addTo(map);
          marker.bindPopup(podPopupHtml(p));
          podMarkers[p.nodeId] = { marker: marker, isAlert: p.isAlert };
        }
      });
    }

    function makePodIcon(isAlert) {
      return L.divIcon({
        className: 'pod-icon',
        html: '<div class="pod-pin' + (isAlert ? ' pod-alert' : '') + '">P</div>',
        iconSize: [22, 22],
        iconAnchor: [11, 11]
      });
    }

    function getSituationColor(situation) {
      if (situation === 'SOS') return '#dc2626';
      if (situation === 'trapped') return '#dc2626';
      if (situation === 'injured') return '#d97706';
      if (situation === 'safe') return '#15803d';
      return '#9ca3af';
    }

    var DISASTERS = ${MAP_DISASTERS};

    function disasterInfo(type) {
      return DISASTERS[String(type || '').trim().toLowerCase()] || null;
    }

    // The disaster silhouette in its color (a CSS mask over a colored box).
    function disasterGlyph(d) {
      return '<span class="disaster-glyph" style="background-color: ' + d.color +
        '; -webkit-mask-image: url(' + d.uri + '); mask-image: url(' + d.uri + ');"></span>';
    }

    function situationText(situation) {
      return situation === 'SOS' ? 'SOS · NOT CHECKED' : String(situation || '').toUpperCase();
    }

    // Tap popup: "Name (Disaster)" with its icon, then status and location.
    function victimPopupHtml(v, locationNote) {
      var d = disasterInfo(v.disasterType);
      var title = escapeHtml(v.name || v.label) +
        (d ? ' (' + escapeHtml(d.name) + ')' : (v.disasterType ? ' (' + escapeHtml(v.disasterType) + ')' : ''));
      return '<div class="sos-popup-title">' + (d ? disasterGlyph(d) : '') + '<span>' + title + '</span></div>' +
        'Status: ' + escapeHtml(situationText(v.situation)) + locationNote;
    }

    function sendReadyMessage() {
      postToApp({ type: 'ready' });
    }

    map.whenReady(function() {
      sendReadyMessage();
    });

    function updateMap(data) {
      if (data.pods) {
        updatePods(data.pods);
      }
      if ('rescuer' in data) {
        updateRescuer(data.rescuer, Boolean(data.hasSelectedVictim));
      }
      if (data.victims) {
        data.victims.forEach(function(v) {
          if (v.isLive && !centeredLiveVictims[v.id]) {
            // While a route is shown the camera stays where the rescuer put it.
            if (!sosRoute) map.setView([v.lat, v.lng], 17);
            centeredLiveVictims[v.id] = true;
          }
        });
        var newIds = data.victims.map(function(v) { return v.id; });
        for (var id in victimMarkers) {
          if (newIds.indexOf(id) === -1) {
            map.removeLayer(victimMarkers[id]);
            delete victimMarkers[id];
          }
        }

        data.victims.forEach(function(v) {
          var color = getSituationColor(v.situation);
          var borderStyle = v.isSelected ? 'border: 3.5px solid #000000; scale: 1.25;' : 'border: 2px solid #ffffff;';
          var locationNote = v.isLive
            ? (v.hasGpsFix ? '<br>Location: GPS fix' : '<br>Location: approximate — ' + escapeHtml(v.approxNote || 'pod has no GPS fix'))
            : '';
          
          var disaster = disasterInfo(v.disasterType);
          var badgeHtml = disaster ? '<span class="disaster-badge">' + disasterGlyph(disaster) + '</span>' : '';

          var victimIcon = L.divIcon({
            className: 'victim-icon-' + v.id,
            html: '<div class="custom-pin" style="background-color: ' + color + '; ' + borderStyle + '">' + v.idx + badgeHtml + '</div>',
            iconSize: [24, 24],
            iconAnchor: [12, 12]
          });

          if (victimMarkers[v.id]) {
            victimMarkers[v.id].setLatLng([v.lat, v.lng]);
            victimMarkers[v.id].setIcon(victimIcon);
            victimMarkers[v.id].setPopupContent(victimPopupHtml(v, locationNote));
          } else {
            var marker = L.marker([v.lat, v.lng], { icon: victimIcon }).addTo(map);
            // Opens only when the rescuer taps the pin, never on its own.
            marker.bindPopup(victimPopupHtml(v, locationNote));
            
            marker.on('click', function() {
              var msg = JSON.stringify({ type: 'selectVictim', id: v.id });
              if (window.ReactNativeWebView) {
                window.ReactNativeWebView.postMessage(msg);
              } else {
                window.parent.postMessage(msg, '*');
              }
            });

            victimMarkers[v.id] = marker;
          }
        });
      }
      if ('route' in data) {
        updateRoute(data.route);
      }
    }

    function handleWindowMessage(e) {
      try {
        var data = JSON.parse(e.data);
        if (data.type === 'update') {
          updateMap(data);
        }
      } catch (err) {}
    }

    document.addEventListener('message', handleWindowMessage);
    window.addEventListener('message', handleWindowMessage);
  </script>
</body>
</html>
`;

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
  isNavigating,
  setIsNavigating,
  toast,
  onUpdateSituation,
  rescuerEmergency,
  onUpdateRescuerEmergency,
  route = null,
  routeTargetCard = null,
  onClearSelection,
}: {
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
  isNavigating: boolean;
  setIsNavigating: (val: boolean) => void;
  toast: any;
  /** Opens the status modal for a victim. */
  onUpdateSituation: (id: string) => void;
  rescuerEmergency: "trapped" | "injured" | null;
  onUpdateRescuerEmergency: (status: "trapped" | "injured" | null) => void;
}) {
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

  // Leaflet Map Settings & Refs
  const [mapType, setMapType] = useState<'leaflet' | 'indoor'>('leaflet');
  const [mapReady, setMapReady] = useState(false);
  const [baseMap, setBaseMap] = useState<BaseMapState>('loading');
  const webViewRef = useRef<any>(null);
  const iframeRef = useRef<HTMLIFrameElement>(null);

  const hasLiveAlert = victims.some((victim) => victim.isLive);

  useEffect(() => {
    if (hasLiveAlert) setMapType('leaflet');
  }, [hasLiveAlert]);

  // A route (selected SOS or "Show route" on the assignment) is drawn on the GPS map only.
  const routeId = route ? route.id : null;
  useEffect(() => {
    if (routeId !== null) setMapType('leaflet');
  }, [routeId]);

  const victimGpsList = victims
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
      };
    });

  const podGpsList = pods
    .filter((p) => p.fix && p.lat != null && p.lng != null && Number.isFinite(p.lat) && Number.isFinite(p.lng))
    .map((p) => {
      const receivedMs = Date.parse(p.receivedAt);
      return {
        nodeId: p.nodeId,
        lat: p.lat as number,
        lng: p.lng as number,
        loraRssi: p.loraRssi,
        hopCount: p.hopCount,
        bleVictims: p.bleVictims,
        isAlert: p.msgType === 1 || p.bleVictims > 0,
        lastSeenSec: Number.isFinite(receivedMs)
          ? Math.max(0, Math.round((Date.now() - receivedMs) / 1000))
          : null,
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

  const sendMapUpdate = () => {
    const data = {
      type: 'update',
      victims: victimGpsList,
      pods: podGpsList,
      rescuer: rescuerGps,
      hasSelectedVictim: victimGpsList.some((v) => v.isSelected),
      route: route
        ? { id: route.id, target: route.target, route: route.route, mode: route.mode }
        : null,
    };

    const dataStr = JSON.stringify(data);

    if (Platform.OS === 'web') {
      if (iframeRef.current?.contentWindow) {
        iframeRef.current.contentWindow.postMessage(dataStr, '*');
      }
    } else {
      if (webViewRef.current) {
        webViewRef.current.postMessage(dataStr);
      }
    }
  };

  // Sync data to map once ready, or when values update
  useEffect(() => {
    if (mapReady) {
      sendMapUpdate();
    }
  }, [mapReady, victims, selectedVictim, rescuerCoords, pods, route]);

  // Reset ready state when mapType changes to force a fresh hand-shake
  useEffect(() => {
    setMapReady(false);
    setBaseMap('loading');
  }, [mapType]);

  const applyBaseMapMessage = (state: unknown) => {
    if (state === 'online' || state === 'partial' || state === 'offline') setBaseMap(state);
  };

  // Web iframe message listener
  useEffect(() => {
    if (Platform.OS === 'web') {
      const handleWebMessage = (event: MessageEvent) => {
        try {
          const data = JSON.parse(event.data);
          if (data.type === 'ready') {
            setMapReady(true);
          } else if (data.type === 'selectVictim') {
            onSelectVictim(data.id);
          } else if (data.type === 'baseMap') {
            applyBaseMapMessage(data.state);
          }
        } catch (err) {
          // Ignore non-JSON messages
        }
      };
      window.addEventListener('message', handleWebMessage);
      return () => window.removeEventListener('message', handleWebMessage);
    }
  }, [onSelectVictim]);

  const handleWebViewMessage = (event: any) => {
    try {
      const data = JSON.parse(event.nativeEvent.data);
      if (data.type === 'ready') {
        setMapReady(true);
      } else if (data.type === 'selectVictim') {
        onSelectVictim(data.id);
      } else if (data.type === 'baseMap') {
        applyBaseMapMessage(data.state);
      }
    } catch (err) {
      console.warn("Error parsing WebView message:", err);
    }
  };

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
  const isLeaflet = mapType === 'leaflet';
  const selectedMapVictim = isLeaflet ? victims.find((v) => v.id === selectedVictim) : undefined;
  const selectedFromMe =
    selectedMapVictim && rescuerGps && Number.isFinite(selectedMapVictim.lat) && Number.isFinite(selectedMapVictim.lng)
      ? {
          distance: distanceM(rescuerGps, selectedMapVictim),
          bearing: bearingDeg(rescuerGps, selectedMapVictim),
        }
      : null;
  const assignmentCard = isLeaflet && !selectedMapVictim && route && routeTargetCard ? routeTargetCard : null;
  const assignmentFromMe =
    assignmentCard && route && rescuerGps
      ? { distance: distanceM(rescuerGps, route.target), bearing: bearingDeg(rescuerGps, route.target) }
      : null;
  const bottomCardShown = isLeaflet ? Boolean(selectedMapVictim || assignmentCard) : Boolean(selectedV);

  // Line 4 of the card: how the route is drawn, or why there is none.
  const routeLine = (() => {
    if (!selectedMapVictim && !assignmentCard) return null;
    if (selectedMapVictim && !selectedMapVictim.isLive) return null;
    if (selectedMapVictim && !isNavigableVictim(selectedMapVictim)) {
      return selectedMapVictim.hasLocation
        ? `Approximate location · ${selectedMapVictim.approxNote || 'pod has no GPS fix'} · no route`
        : 'No location for this SOS · no route';
    }
    if (!route || !rescuerGps) return 'Waiting for your GPS fix to draw the route';
    if (route.mode === 'road') return `Road route · ~${route.etaS !== null ? formatEta(route.etaS) : '—'}`;
    if (route.pending) return 'Finding road route…';
    return 'Straight line · offline';
  })();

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
          <View style={styles.row}>
            {mapType === 'leaflet' ? (
              <MapPin size={14} color="#dc2626" style={{ marginRight: 6 }} />
            ) : (
              <Layers size={14} color="#000000" style={{ marginRight: 6 }} />
            )}
            <Text style={styles.mapHeaderText}>
              {mapType === 'leaflet'
                ? baseMap === 'offline'
                  ? 'GPS Map — no street map offline'
                  : 'GPS Map'
                : `Offline Map — Floor ${selectedFloor}`}
            </Text>
          </View>
          <View style={{ flexDirection: 'row', alignItems: 'center', gap: 10 }}>
            {/* Toggle Switch */}
            <View style={styles.row}>
              <View
                style={[
                  styles.mapDotIndicator,
                  {
                    backgroundColor:
                      mapType !== 'leaflet' || baseMap === 'partial'
                        ? '#f59e0b'
                        : baseMap === 'online'
                        ? '#22c55e'
                        : baseMap === 'offline'
                        ? '#9ca3af'
                        : '#d1d5db',
                  },
                ]}
              />
              <Mono style={styles.mapHeaderStatusText}>
                {mapType !== 'leaflet'
                  ? 'CACHED'
                  : baseMap === 'online'
                  ? 'ONLINE'
                  : baseMap === 'partial'
                  ? 'PARTIAL'
                  : baseMap === 'offline'
                  ? 'OFFLINE'
                  : 'LOADING'}
              </Mono>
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
            {Platform.OS === 'web' ? (
              <iframe
                ref={iframeRef as any}
                srcDoc={LEAFLET_HTML}
                style={{ width: '100%', height: '100%', border: 'none' }}
              />
            ) : (
              <WebView
                ref={webViewRef}
                originWhitelist={['*']}
                source={{ html: LEAFLET_HTML }}
                style={{ flex: 1, backgroundColor: '#f3f4f6' }}
                javaScriptEnabled={true}
                domStorageEnabled={true}
                // Reuse street tiles already viewed, even when expired, so
                // areas seen while online still draw offline (Android only).
                cacheEnabled={true}
                cacheMode="LOAD_CACHE_ELSE_NETWORK"
                onMessage={handleWebViewMessage}
              />
            )}

            {/* Overlaid HUD HUD elements on Leaflet */}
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
                <Text style={{ color: '#4b5563', fontSize: 12 }}>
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
              {renderDistanceLine(selectedMapVictim ? selectedFromMe : assignmentFromMe)}
              {routeLine ? <Mono style={localStyles.navModeText}>{routeLine}</Mono> : null}
            </View>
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

        {!isLeaflet && selectedV && (
        <View style={[styles.navPanel, localStyles.navPanelOverlay]}>
          <View style={styles.navPanelHeader}>
            <View>
              <View style={styles.row}>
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
            <View style={{ flexDirection: "row", justifyContent: "space-between", alignItems: "center", marginBottom: 16 }}>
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

const localStyles = StyleSheet.create({
  fill: {
    flex: 1,
  },
  // Selected SOS card (GPS map)
  navTitleRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
  navTargetName: {
    flexShrink: 1,
    fontSize: 15,
    fontWeight: 'bold',
    color: '#000000',
  },
  navChip: {
    paddingHorizontal: 8,
    paddingVertical: 2,
    borderRadius: 9999,
  },
  navChipText: {
    fontSize: 10,
    fontWeight: 'bold',
    letterSpacing: 0.4,
  },
  cardDistance: {
    fontSize: 12,
    fontWeight: 'bold',
    color: '#dc2626',
    marginTop: 6,
  },
  navModeText: {
    fontSize: 11,
    color: '#6b7280',
    marginTop: 4,
  },
  navStopBtn: {
    flex: 1,
    height: 40,
    borderRadius: 10,
    borderWidth: 1,
    borderColor: '#d1d5db',
    backgroundColor: '#ffffff',
    alignItems: 'center',
    justifyContent: 'center',
  },
  navStopText: {
    fontSize: 12,
    fontWeight: '600',
    color: '#374151',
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
    fontSize: 10,
    color: '#4b5563',
  },
  toggleTextActive: {
    color: '#111827',
  },
});
