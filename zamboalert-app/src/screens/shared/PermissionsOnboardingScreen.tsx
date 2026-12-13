// src/screens/shared/PermissionsOnboardingScreen.tsx
//
// First-run setup after login (citizen and rescuer): Bluetooth, then
// Location. Each step asks for the permission and turns the radio on; it can
// be skipped after a warning. Shown once per install (see RootNavigator).
import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Alert, BackHandler, Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { colors } from '../../theme/colors';
import { typography } from '../../theme/typography';
import { scaleFont, scaleTypography } from '../../theme/fontScale';
import { useFontScale } from '../../context/FontScaleContext';
import { useAuth } from '../../context/AuthContext';
import { PrimaryButton } from '../../components/Button';
import { setupStepAction, type AppRole, type WarningKind } from '../../services/permissionRules';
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

type StepCopy = {
  icon: keyof typeof Ionicons.glyphMap;
  title: string;
  body: string;
  points: [string, string];
  configureLabel: string;
  turnOnLabel: string;
  readyLabel: string;
  skipTitle: string;
  skipMessage: string;
};

const SKIP_BLUETOOTH_TITLE = 'Continue without Bluetooth?';
const SKIP_LOCATION_TITLE = 'Continue without location?';

const COPY: Record<AppRole, Record<WarningKind, StepCopy>> = {
  citizen: {
    bluetooth: {
      icon: 'bluetooth',
      title: 'Bluetooth',
      body: 'ZamboAlert uses Bluetooth to send your SOS to nearby rescue pods and rescuers.',
      points: ['Works with no mobile signal or internet', 'Sends only your name and the emergency type'],
      configureLabel: 'Configure Bluetooth permission',
      turnOnLabel: 'Turn on Bluetooth',
      readyLabel: 'Bluetooth is ready',
      skipTitle: SKIP_BLUETOOTH_TITLE,
      skipMessage:
        'Without Bluetooth, your SOS cannot reach rescue pods when there is no mobile signal. You can turn it on later from the warning on the SOS screen.',
    },
    location: {
      icon: 'location',
      title: 'Location',
      body: 'Your location lets rescuers find you fast.',
      points: ['Sent with your SOS', "Shown on the rescuer's map"],
      configureLabel: 'Configure location permission',
      turnOnLabel: 'Turn on location',
      readyLabel: 'Location is ready',
      skipTitle: SKIP_LOCATION_TITLE,
      skipMessage: 'Without location, rescuers cannot see where you are.',
    },
  },
  rescuer: {
    bluetooth: {
      icon: 'bluetooth',
      title: 'Bluetooth',
      body: 'ZamboAlert uses Bluetooth to find SOS phones and your pod nearby.',
      points: ['Works with no mobile signal or internet', 'Finds victims your pod cannot reach'],
      configureLabel: 'Configure Bluetooth permission',
      turnOnLabel: 'Turn on Bluetooth',
      readyLabel: 'Bluetooth is ready',
      skipTitle: SKIP_BLUETOOTH_TITLE,
      skipMessage:
        'Without Bluetooth, you cannot find SOS phones or your pod offline. You can turn it on later from the warning on the main screen.',
    },
    location: {
      icon: 'location',
      title: 'Location',
      body: 'Your location guides you to victims and shows the barangay where you are.',
      points: ['Turn-by-turn route to each SOS', 'Officials see you on the dashboard'],
      configureLabel: 'Configure location permission',
      turnOnLabel: 'Turn on location',
      readyLabel: 'Location is ready',
      skipTitle: SKIP_LOCATION_TITLE,
      skipMessage: 'Without location, you get no route to victims and the barangay cannot see you.',
    },
  },
};

const STEPS: WarningKind[] = ['bluetooth', 'location'];

type Props = {
  /** Called once the last step is finished or skipped. */
  onDone: () => void;
};

export default function PermissionsOnboardingScreen({ onDone }: Props) {
  const insets = useSafeAreaInsets();
  const { scale } = useFontScale();
  const styles = useMemo(() => createStyles(scale), [scale]);
  const { user } = useAuth();
  const role: AppRole = user?.role === 'rescuer' ? 'rescuer' : 'citizen';

  const [stepIndex, setStepIndex] = useState(0);
  const [busy, setBusy] = useState(false);
  const bluetooth = useBluetoothStatus();
  const location = useLocationStatus();

  const kind = STEPS[stepIndex];
  const copy = COPY[role][kind];
  const isLast = stepIndex === STEPS.length - 1;
  const action =
    kind === 'bluetooth'
      ? setupStepAction(bluetooth.permission, bluetooth.adapter)
      : setupStepAction(location.permission, location.services);
  const ready = action === 'ready';

  // Ignore results that arrive after the user moved on or left.
  const aliveRef = useRef(true);
  useEffect(() => {
    aliveRef.current = true;
    return () => {
      aliveRef.current = false;
    };
  }, []);

  // Android back: from step 2 return to step 1 (step 1 keeps the default).
  useEffect(() => {
    const sub = BackHandler.addEventListener('hardwareBackPress', () => {
      if (stepIndex > 0) {
        setStepIndex(stepIndex - 1);
        return true;
      }
      return false;
    });
    return () => sub.remove();
  }, [stepIndex]);

  function advance() {
    if (isLast) onDone();
    else setStepIndex(stepIndex + 1);
  }

  /** The skip warning; after a refusal its first button tries again instead of going back. */
  function warn(retry: (() => void) | null) {
    Alert.alert(copy.skipTitle, copy.skipMessage, [
      retry
        ? { text: 'Try again', style: 'cancel', onPress: retry }
        : { text: 'Go back', style: 'cancel' },
      { text: 'Skip anyway', style: 'destructive', onPress: advance },
    ]);
  }

  async function configure() {
    setBusy(true);
    let result: RequestResult;
    try {
      result = kind === 'bluetooth' ? await requestBluetoothPermission() : await requestLocationPermission();
    } finally {
      if (aliveRef.current) setBusy(false);
    }
    if (!aliveRef.current || result === 'granted') return;
    // Refused for good: trying again can only go through the app's settings.
    warn(result === 'blocked' ? () => void openAppSettings() : () => void configure());
  }

  async function turnOn() {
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
        advance();
        return;
      case 'request':
        void configure();
        return;
      case 'settings':
        void openAppSettings();
        return;
      case 'turn-on':
        void turnOn();
        return;
      default:
        return;
    }
  }

  const primaryLabel =
    action === 'ready'
      ? isLast ? 'Finish' : 'Next'
      : action === 'settings'
        ? 'Open settings'
        : action === 'turn-on'
          ? copy.turnOnLabel
          : copy.configureLabel;

  return (
    <View
      style={[
        styles.screen,
        { paddingTop: insets.top + 16, paddingBottom: insets.bottom + 16 },
      ]}
    >
      <View style={styles.topRow}>
        <Text style={styles.eyebrow}>{`Step ${stepIndex + 1} of ${STEPS.length}`}</Text>
        <View style={styles.dots} accessible={false} importantForAccessibility="no-hide-descendants">
          {STEPS.map((step, i) => (
            <View key={step} style={[styles.dot, i === stepIndex && styles.dotActive]} />
          ))}
        </View>
      </View>

      <ScrollView
        style={styles.scroll}
        contentContainerStyle={styles.center}
        showsVerticalScrollIndicator={false}
      >
        <View style={styles.iconCircle}>
          <Ionicons name={copy.icon} size={44} color={colors.primary} />
        </View>
        <Text style={styles.title} accessibilityRole="header">
          {copy.title}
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
      </ScrollView>

      <View style={styles.bottom}>
        {ready && (
          <View style={styles.readyRow} accessibilityLiveRegion="polite">
            <Ionicons name="checkmark-circle" size={18} color={colors.success} />
            <Text style={styles.readyText}>{copy.readyLabel}</Text>
          </View>
        )}
        <PrimaryButton
          label={primaryLabel}
          onPress={handlePrimary}
          loading={busy || action === 'checking'}
          accessibilityLabel={
            action === 'settings' ? `Open settings to allow ${copy.title}` : primaryLabel
          }
        />
        {!ready && (
          <Pressable
            onPress={() => warn(null)}
            accessibilityRole="button"
            accessibilityLabel={`Skip ${copy.title} setup`}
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
    topRow: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
    },
    eyebrow: type.eyebrow,
    dots: { flexDirection: 'row', alignItems: 'center', gap: 6 },
    dot: { width: 8, height: 8, borderRadius: 4, backgroundColor: colors.border },
    dotActive: { width: 20, backgroundColor: colors.primary },
    scroll: { flex: 1 },
    center: {
      flexGrow: 1,
      alignItems: 'center',
      justifyContent: 'center',
      paddingVertical: 24,
      gap: 16,
    },
    iconCircle: {
      width: 96,
      height: 96,
      borderRadius: 48,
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
    bottom: { gap: 8, paddingTop: 8 },
    readyRow: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'center',
      gap: 6,
      marginBottom: 4,
    },
    readyText: { ...type.h2, color: colors.successText },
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
