// Web build: MapLibre Native has no web view, so the GPS map is phone-only.
import React, { useEffect } from 'react';
import { StyleSheet, Text, View } from 'react-native';
import type { GpsMapStatus } from './GpsMap';

export type { GpsMapRescuer, GpsMapRoute, GpsMapStatus, GpsMapVictim } from './GpsMap';

export function GpsMap({ onStatusChange }: { onStatusChange?: (status: GpsMapStatus) => void; [key: string]: unknown }) {
  useEffect(() => {
    onStatusChange?.({ offline: { kind: 'error', message: 'web' }, streets: false });
  }, [onStatusChange]);
  return (
    <View style={[StyleSheet.absoluteFill, styles.box]}>
      <Text style={styles.text}>The GPS map works in the Android app.</Text>
    </View>
  );
}

const styles = StyleSheet.create({
  box: { alignItems: 'center', justifyContent: 'center', backgroundColor: '#eef0f3' },
  text: { color: '#4b5563', fontSize: 12 },
});
