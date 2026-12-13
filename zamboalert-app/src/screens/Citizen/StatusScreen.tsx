// src/screens/StatusScreen.js
import React, { useEffect, useMemo, useState } from 'react';
import { View, Text, StyleSheet, ScrollView } from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { colors } from '../../theme/colors';
import { typography } from '../../theme/typography';
import { scaleFont, scaleTypography } from '../../theme/fontScale';
import { useFontScale } from '../../context/FontScaleContext';
import Header from '../../components/Header';
import Card from '../../components/Card';
import StatusDot from '../../components/StatusDot';
import SosStatusBanner from '../../components/SosStatusBanner';
import DeviceWarningBanner from '../../components/DeviceWarningBanner';
import HelpOnTheWayCard from '../../components/HelpOnTheWayCard';
import { useAppState } from '../../context/AppStateContext';
import { gpsStatusLabel } from '../../services/phoneLocation';
import { helpStage } from '../../services/helpProgress';

const STALE_AFTER_MS = 2 * 60 * 1000;

function ageLabel(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 5) return 'just now';
  if (s < 60) return `${s}s ago`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m} min ago`;
  return `${Math.floor(m / 60)} h ago`;
}

export default function StatusScreen({ navigation }: any) {
  const {
    sosActive, coords, gpsLocked, gpsStatus,
    sosServerStatus, sosRescuerName, sosRescuerPosition, dismissSosStatus,
  } = useAppState();
  const { scale } = useFontScale();
  const styles = useMemo(() => createStyles(scale), [scale]);

  // Re-render every few seconds so the "updated … ago" text keeps counting.
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 5000);
    return () => clearInterval(t);
  }, []);

  const age = coords?.fixedAt ? now - coords.fixedAt : null;
  const stale = age !== null && age > STALE_AFTER_MS;
  // A rescuer is assigned/coming: the progress card and map replace the banner.
  const helpShown = helpStage(sosServerStatus, coords, sosRescuerPosition).stage !== null;
  const accuracy =
    typeof coords?.accuracy === 'number' ? `±${Math.round(coords.accuracy)} m` : 'accuracy unknown';

  return (
    <View style={styles.screen}>
      <Header
        statusLine={sosActive ? 'SOS beacon active' : 'No active SOS beacon'}
        statusDotColor={sosActive ? colors.primary : colors.statusUnknown}
      />

      <ScrollView contentContainerStyle={styles.content}>
        <DeviceWarningBanner />
        {helpShown ? (
          <HelpOnTheWayCard
            status={sosServerStatus}
            rescuerName={sosRescuerName}
            rescuer={sosRescuerPosition}
            citizen={coords}
          />
        ) : (
          <SosStatusBanner
            status={sosServerStatus}
            rescuerName={sosRescuerName}
            onDismiss={dismissSosStatus}
            announce={false}
          />
        )}

        <Card>
          <View style={styles.cardHeaderRow}>
            <Text style={styles.cardTitle}>Last known position</Text>
            <View style={styles.cachedBadge}>
              <View style={[styles.cachedDot, stale && styles.staleDot]} />
              <Text style={styles.cachedText}>
                {!gpsLocked ? 'NO FIX' : stale ? 'STALE' : 'GPS'}
              </Text>
            </View>
          </View>

          <View style={styles.coordsBox}>
            <Ionicons name="location-outline" size={18} color={colors.textSecondary} />
            <Text style={styles.coordsText}>
              {coords
                ? `${coords.lat.toFixed(5)}, ${coords.lng.toFixed(5)}`
                : gpsStatus === 'searching' ? 'No GPS fix yet' : gpsStatusLabel(gpsStatus)}
            </Text>
          </View>

          {coords && (
            <Text style={[styles.meta, styles.fixMeta, stale && styles.fixMetaStale]}>
              {age !== null ? `Updated ${ageLabel(age)} · ` : ''}
              {accuracy}
              {stale ? ' · position may be outdated' : ''}
            </Text>
          )}

          <View style={styles.legendRow}>
            <StatusDot color={colors.statusSelf} label="You" />
            <StatusDot color={colors.statusCritical} label="Beacon" />
            <StatusDot color={colors.statusUnknown} label="No fix" />
          </View>
        </Card>

        <Card>
          <Text style={[styles.eyebrow, styles.cardLabel]}>Rescuer pod network</Text>
          <View style={styles.emptyState}>
            <Ionicons name="radio-outline" size={22} color={colors.textMuted} />
            <Text style={[styles.meta, styles.emptyText]}>
              Pod locations and SOS detections are available on the operations dashboard after the gateway receives LoRa telemetry.
            </Text>
          </View>
        </Card>
      </ScrollView>
    </View>
  );
}

function createStyles(scale: number) {
  const type = scaleTypography(typography, scale);
  return StyleSheet.create({
    screen: { flex: 1, backgroundColor: colors.background },
    content: { padding: 16, gap: 14, paddingBottom: 32 },
    meta: type.meta,
    eyebrow: type.eyebrow,
    cardTitle: { ...type.h2, flexShrink: 1 },
    coordsText: { ...type.body, flexShrink: 1 },
    cardHeaderRow: {
      flexDirection: 'row',
      flexWrap: 'wrap',
      justifyContent: 'space-between',
      alignItems: 'center',
      columnGap: 8,
    },
    cachedBadge: { flexDirection: 'row', alignItems: 'center', gap: 6 },
    cachedDot: { width: 6, height: 6, borderRadius: 3, backgroundColor: colors.success },
    cachedText: { fontFamily: 'Inter_600SemiBold', fontSize: scaleFont(11, scale), color: colors.textSecondary, letterSpacing: 0.5 },
    coordsBox: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 8,
      backgroundColor: colors.background,
      borderRadius: 10,
      padding: 12,
      marginTop: 12,
    },
    staleDot: { backgroundColor: colors.statusUnknown },
    fixMeta: { marginTop: 8 },
    fixMetaStale: { color: colors.primary },
    legendRow: { flexDirection: 'row', flexWrap: 'wrap', columnGap: 18, rowGap: 8, marginTop: 14 },
    cardLabel: { marginBottom: 10 },
    emptyState: { alignItems: 'center', gap: 8, paddingVertical: 18 },
    emptyText: { textAlign: 'center', maxWidth: 240 },
  });
}
