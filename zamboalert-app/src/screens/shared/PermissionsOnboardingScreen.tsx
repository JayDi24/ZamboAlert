// src/screens/shared/PermissionsOnboardingScreen.tsx
//
// First-run setup after login (citizen and rescuer): one page for Bluetooth
// and Location. One button asks for both permissions, then turns each radio
// on; it can be skipped after a warning. Shown once per install (see
// RootNavigator).
import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Alert, Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { colors } from '../../theme/colors';
import { typography } from '../../theme/typography';
import { scaleFont, scaleTypography } from '../../theme/fontScale';
import { useFontScale } from '../../context/FontScaleContext';
import { useAuth } from '../../context/AuthContext';
import { PrimaryButton } from '../../components/Button';
import {
  setupAction,
  type AdapterState,
  type AppRole,
  type PermissionState,
  type ServicesState,
  type WarningKind,
} from '../../services/permissionRules';
import {
  openAppSettings,
  requestBluetoothPermission,
  requestLocationPermission,
  turnOnBluetooth,
  turnOnLocation,
  useBluetoothStatus,
  useLocationStatus,
  type RequestResult,
} from '../../services/devicePermissions';

type PageCopy = {
  body: string;
  points: [string, string];
  /** Per kind: what the user loses by skipping it. */
  skip: Record<WarningKind, string>;
  laterHint: string;
};

const COPY: Record<AppRole, PageCopy> = {
  citizen: {
    body: 'ZamboAlert uses Bluetooth to send your SOS to nearby rescue pods, and your location so rescuers can find you fast.',
    points: ['Works with no mobile signal or internet', 'Sends your name, the emergency type and where you are'],
    skip: {
      bluetooth: 'your SOS cannot reach rescue pods when there is no mobile signal',
      location: 'rescuers cannot see where you are',
    },
    laterHint: 'You can turn them on later from the warning on the SOS screen.',
  },
  rescuer: {
    body: 'ZamboAlert uses Bluetooth to find SOS phones and your pod nearby, and your location to guide you to victims.',
    points: ['Works with no mobile signal or internet', 'Officials see you on the dashboard'],
    skip: {
      bluetooth: 'you cannot find SOS phones or your pod offline',
      location: 'you get no route to victims and the barangay cannot see you',
    },
    laterHint: 'You can turn them on later from the warning on the main screen.',
  },
};

const NAMES: Record<WarningKind, string> = { bluetooth: 'Bluetooth', location: 'location' };

function isReady(permission: PermissionState, power: AdapterState | ServicesState): boolean {
  return permission === 'granted' && power !== 'off';
}

function statusText(permission: PermissionState, power: AdapterState | ServicesState): string {
  if (permission === 'unknown') return 'Checking…';
  if (permission === 'blocked') return 'Not allowed';
  if (permission === 'denied') return 'Needs permission';
  if (power === 'off') return 'Turned off';
  return 'Ready';
}

type Props = {
  /** Called once the setup is finished or skipped. */
  onDone: () => void;
};

export default function PermissionsOnboardingScreen({ onDone }: Props) {
  const insets = useSafeAreaInsets();
  const { scale } = useFontScale();
  const styles = useMemo(() => createStyles(scale), [scale]);
  const { user } = useAuth();
  const role: AppRole = user?.role === 'rescuer' ? 'rescuer' : 'citizen';
  const copy = COPY[role];

  const [busy, setBusy] = useState(false);
  const bluetooth = useBluetoothStatus();
  const location = useLocationStatus();

  const action = setupAction(bluetooth, location);
  const ready = action === 'ready';
  const rows: { kind: WarningKind; ok: boolean; text: string }[] = [
    {
      kind: 'bluetooth',
      ok: isReady(bluetooth.permission, bluetooth.adapter),
      text: statusText(bluetooth.permission, bluetooth.adapter),
    },
    {
      kind: 'location',
      ok: isReady(location.permission, location.services),
      text: statusText(location.permission, location.services),
    },
  ];

  // Ignore results that arrive after the user left.
  const aliveRef = useRef(true);
  useEffect(() => {
    aliveRef.current = true;
    return () => {
      aliveRef.current = false;
    };
  }, []);

  /** The skip warning; after a refusal its first button tries again instead of going back. */
  function warn(retry: (() => void) | null) {
    const missing = rows.filter((row) => !row.ok).map((row) => row.kind);
    const kinds: WarningKind[] = missing.length > 0 ? missing : ['bluetooth', 'location'];
    const title = `Continue without ${kinds.map((k) => NAMES[k]).join(' and ')}?`;
    const losses = kinds.map((k) => copy.skip[k]).join(', and ');
    const message = `Without ${kinds.length > 1 ? 'them' : 'it'}, ${losses}. ${copy.laterHint}`;
    Alert.alert(title, message, [
      retry
        ? { text: 'Try again', style: 'cancel', onPress: retry }
        : { text: 'Go back', style: 'cancel' },
      { text: 'Skip anyway', style: 'destructive', onPress: onDone },
    ]);
  }

  /** Asks for every permission still missing: Bluetooth first, then Location, in one tap. */
  async function configure() {
    setBusy(true);
    let results: RequestResult[] = [];
    try {
      const bt: RequestResult =
        bluetooth.permission === 'denied' ? await requestBluetoothPermission() : (bluetooth.permission as RequestResult);
      // Before Android 12 the Bluetooth request already covers location, so this
      // second call then returns at once without a dialog.
      const loc: RequestResult =
        location.permission === 'denied' ? await requestLocationPermission() : (location.permission as RequestResult);
      results = [bt, loc];
    } finally {
      if (aliveRef.current) setBusy(false);
    }
    if (!aliveRef.current || results.every((r) => r === 'granted')) return;
    // Only refusals for good left: trying again can only go through the app's settings.
    const onlyBlocked = !results.includes('denied');
    warn(onlyBlocked ? () => void openAppSettings() : () => void configure());
  }

  async function turnOn(kind: WarningKind) {
    setBusy(true);
    try {
      if (kind === 'bluetooth') await turnOnBluetooth();
      else await turnOnLocation();
    } finally {
      if (aliveRef.current) setBusy(false);
    }
  }

  function handlePrimary() {
    switch (action) {
      case 'ready':
        onDone();
        return;
      case 'request':
        void configure();
        return;
      case 'settings':
        void openAppSettings();
        return;
      case 'turn-on-bluetooth':
        void turnOn('bluetooth');
        return;
      case 'turn-on-location':
        void turnOn('location');
        return;
      default:
        return;
    }
  }

  const primaryLabel =
    action === 'ready'
      ? 'Finish'
      : action === 'settings'
        ? 'Open settings'
        : action === 'turn-on-bluetooth'
          ? 'Turn on Bluetooth'
          : action === 'turn-on-location'
            ? 'Turn on location'
            : 'Allow Bluetooth and location';

  return (
    <View
      style={[
        styles.screen,
        { paddingTop: insets.top + 16, paddingBottom: insets.bottom + 16 },
      ]}
    >
      <ScrollView
        style={styles.scroll}
        contentContainerStyle={styles.center}
        showsVerticalScrollIndicator={false}
      >
        <View style={styles.iconPair} accessible={false} importantForAccessibility="no-hide-descendants">
          <View style={styles.iconCircle}>
            <Ionicons name="bluetooth" size={36} color={colors.primary} />
          </View>
          <View style={styles.iconCircle}>
            <Ionicons name="location" size={36} color={colors.primary} />
          </View>
        </View>
        <Text style={styles.title} accessibilityRole="header">
          Bluetooth and Location
        </Text>
        <Text style={styles.body}>{copy.body}</Text>
        <View style={styles.points}>
          {copy.points.map((point) => (
            <View key={point} style={styles.pointRow}>
              <Ionicons name="checkmark-circle" size={20} color={colors.success} />
              <Text style={styles.pointText}>{point}</Text>
            </View>
          ))}
        </View>
        <View style={styles.statusList} accessibilityLiveRegion="polite">
          {rows.map((row) => (
            <View
              key={row.kind}
              style={styles.statusRow}
              accessible
              accessibilityLabel={`${row.kind === 'bluetooth' ? 'Bluetooth' : 'Location'}: ${row.text}`}
            >
              <Ionicons
                name={row.kind === 'bluetooth' ? 'bluetooth' : 'location'}
                size={18}
                color={colors.textSecondary}
              />
              <Text style={styles.statusName}>{row.kind === 'bluetooth' ? 'Bluetooth' : 'Location'}</Text>
              <Text style={[styles.statusValue, row.ok && styles.statusValueOk]}>{row.text}</Text>
              {row.ok && <Ionicons name="checkmark-circle" size={18} color={colors.success} />}
            </View>
          ))}
        </View>
      </ScrollView>

      <View style={styles.bottom}>
        <PrimaryButton
          label={primaryLabel}
          onPress={handlePrimary}
          loading={busy || action === 'checking'}
          accessibilityLabel={
            action === 'settings' ? 'Open settings to allow Bluetooth and location' : primaryLabel
          }
        />
        {!ready && (
          <Pressable
            onPress={() => warn(null)}
            accessibilityRole="button"
            accessibilityLabel="Skip Bluetooth and location setup"
            style={({ pressed }) => [styles.skip, pressed && styles.skipPressed]}
          >
            <Text style={styles.skipText}>Skip</Text>
          </Pressable>
        )}
      </View>
    </View>
  );
}

function createStyles(scale: number) {
  const type = scaleTypography(typography, scale);
  return StyleSheet.create({
    screen: {
      flex: 1,
      backgroundColor: colors.background,
      paddingHorizontal: 24,
    },
    scroll: { flex: 1 },
    center: {
      flexGrow: 1,
      alignItems: 'center',
      justifyContent: 'center',
      paddingVertical: 24,
      gap: 16,
    },
    iconPair: { flexDirection: 'row', gap: 12 },
    iconCircle: {
      width: 80,
      height: 80,
      borderRadius: 40,
      backgroundColor: colors.primaryLight,
      alignItems: 'center',
      justifyContent: 'center',
      marginBottom: 8,
    },
    title: {
      fontFamily: 'Inter_700Bold',
      fontSize: scaleFont(26, scale),
      color: colors.textPrimary,
      letterSpacing: -0.5,
      textAlign: 'center',
    },
    body: {
      ...type.body,
      fontSize: scaleFont(15, scale),
      lineHeight: scaleFont(22, scale),
      color: colors.textPrimary,
      textAlign: 'center',
      maxWidth: 340,
    },
    points: { alignSelf: 'stretch', gap: 12, marginTop: 8, paddingHorizontal: 8 },
    pointRow: { flexDirection: 'row', alignItems: 'flex-start', gap: 10 },
    pointText: { ...type.body, color: colors.textPrimary, flex: 1, lineHeight: scaleFont(20, scale) },
    statusList: {
      alignSelf: 'stretch',
      marginTop: 8,
      borderRadius: 14,
      borderWidth: 1,
      borderColor: colors.border,
      backgroundColor: colors.surface,
    },
    statusRow: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 10,
      minHeight: 48,
      paddingHorizontal: 14,
    },
    statusName: { ...type.body, color: colors.textPrimary, flex: 1 },
    statusValue: { ...type.body, color: colors.textSecondary },
    statusValueOk: { color: colors.successText },
    bottom: { gap: 8, paddingTop: 8 },
    skip: {
      minHeight: 44,
      alignItems: 'center',
      justifyContent: 'center',
      paddingHorizontal: 16,
      alignSelf: 'center',
    },
    skipPressed: { opacity: 0.6 },
    skipText: {
      fontFamily: 'Inter_600SemiBold',
      fontSize: scaleFont(15, scale),
      color: colors.textSecondary,
      textDecorationLine: 'underline',
    },
  });
}
