// src/screens/Citizen/SOSScreen.tsx
//
// The SOS tab. No SOS: pick the emergency; one tap starts a short countdown
// (SosCountdownPage) that sends it unless cancelled. SOS on: SosActivePage. Which page shows follows the SOS itself, so an SOS resumed
// after a restart opens its page, and one the barangay closed comes back here.
import React from 'react';
import { View, Text, StyleSheet, ScrollView, Pressable, Image } from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import * as Haptics from 'expo-haptics';
import { colors } from '../../theme/colors';
import { typography } from '../../theme/typography';
import { scaleFont, scaleTypography } from '../../theme/fontScale';
import { useFontScale } from '../../context/FontScaleContext';
import Header from '../../components/Header';
import Card from '../../components/Card';
import SosStatusBanner from '../../components/SosStatusBanner';
import DeviceWarningBanner from '../../components/DeviceWarningBanner';
import { useAppState } from '../../context/AppStateContext';
import { useBluetoothStatus } from '../../services/devicePermissions';
import { gpsStatusLabel } from '../../services/phoneLocation';
import { DISASTERS as DISASTER_STYLES, type DisasterKey, type DisasterStyle } from '../../theme/disasters';
import SosActivePage from './SosActivePage';
import SosCountdownPage, { SOS_COUNTDOWN_S } from './SosCountdownPage';

type Disaster = DisasterStyle & { id: DisasterKey; label: string };

type StatusRowProps = {
  icon: keyof typeof Ionicons.glyphMap;
  label: string;
  value: string;
  ok: boolean;
  isLast?: boolean;
};

const DISASTERS: Disaster[] = [
  { id: 'earthquake', label: 'Earthquake', ...DISASTER_STYLES.earthquake },
  { id: 'flood', label: 'Flash Flood', ...DISASTER_STYLES.flood },
  { id: 'landslide', label: 'Landslide', ...DISASTER_STYLES.landslide },
];

export default function SOSScreen({ navigation }: any) {
  const {
    sosActive, disasterType, gpsLocked, gpsStatus,
    startBeacon, sosServerStatus, sosRescuerName, dismissSosStatus,
  } = useAppState();
  const bluetoothOn = useBluetoothStatus().adapter === 'on';
  const { scale } = useFontScale();
  const styles = React.useMemo(() => createStyles(scale), [scale]);

  // The emergency that was tapped, while it counts down.
  const [pending, setPending] = React.useState<Disaster | null>(null);
  // An SOS that is on (also one resumed after a restart) ends the countdown.
  React.useEffect(() => {
    if (sosActive) setPending(null);
  }, [sosActive]);

  const activeDisaster = sosActive ? DISASTERS.find((d) => d.id === disasterType) : undefined;
  if (activeDisaster) {
    return (
      <SosActivePage
        label={activeDisaster.label}
        color={activeDisaster.color}
        image={activeDisaster.image}
        onShowMap={() => navigation.navigate('Status')}
      />
    );
  }

  function handleSend(disaster: Disaster) {
    Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success).catch(() => {});
    setPending(null);
    void startBeacon(disaster.id);
  }

  if (pending) {
    return (
      <SosCountdownPage
        label={pending.label}
        color={pending.color}
        image={pending.image}
        onSend={() => handleSend(pending)}
        onCancel={() => setPending(null)}
        isFocused={() => navigation.isFocused()}
      />
    );
  }

  return (
    <View style={styles.screen}>
      <Header statusLine="No active SOS" statusDotColor={colors.statusUnknown} />

      <ScrollView contentContainerStyle={styles.content} showsVerticalScrollIndicator={false}>
        <DeviceWarningBanner />
        {/* The last SOS was closed by a rescuer or the barangay. */}
        <SosStatusBanner
          status={sosServerStatus}
          rescuerName={sosRescuerName}
          onDismiss={dismissSosStatus}
        />

        <View style={styles.heading}>
          <Text style={styles.headingTitle} accessibilityRole="header">What is your emergency?</Text>
          <Text style={styles.headingSub}>Tap once. Your SOS sends after {SOS_COUNTDOWN_S} seconds.</Text>
        </View>

        <View style={styles.buttons}>
          {DISASTERS.map((d) => (
            <Pressable
              key={d.id}
              onPress={() => setPending(d)}
              style={({ pressed }) => [
                styles.disasterButton,
                { backgroundColor: d.color },
                pressed && styles.pressed,
              ]}
              accessibilityRole="button"
              accessibilityLabel={`Send ${d.label} SOS`}
            >
              <Image source={d.image} style={styles.disasterIcon} accessibilityIgnoresInvertColors />
              <Text style={styles.disasterLabel}>{d.label}</Text>
              <Text style={styles.sosTag}>SOS</Text>
            </Pressable>
          ))}
        </View>

        <Card>
          <Text style={[styles.eyebrow, styles.cardLabel]}>Device status</Text>
          <StatusRow icon="bluetooth" label="Bluetooth" value={bluetoothOn ? 'On' : 'Off'} ok={bluetoothOn} />
          <StatusRow icon="navigate" label="GPS lock" value={gpsStatusLabel(gpsStatus)} ok={gpsLocked} isLast />
        </Card>
      </ScrollView>
    </View>
  );
}

function StatusRow({ icon, label, value, ok, isLast }: StatusRowProps) {
  const { scale } = useFontScale();
  const styles = React.useMemo(() => createStyles(scale), [scale]);
  return (
    <View style={[styles.statusRow, !isLast && styles.statusRowBorder]}>
      <View style={styles.statusLeft}>
        <Ionicons name={icon} size={16} color={colors.textSecondary} />
        <Text style={[styles.body, styles.statusLabel]}>{label}</Text>
      </View>
      <Text style={[styles.body, styles.statusValue, { color: ok ? colors.successText : colors.textSecondary }]}>
        {value}
      </Text>
    </View>
  );
}

function createStyles(scale: number) {
  const type = scaleTypography(typography, scale);
  return StyleSheet.create({
    screen: { flex: 1, backgroundColor: colors.background },
    content: { padding: 16, paddingBottom: 32, gap: 20 },
    body: type.body,
    eyebrow: type.eyebrow,

    heading: { gap: 4 },
    headingTitle: {
      fontFamily: 'Inter_700Bold',
      fontSize: scaleFont(22, scale),
      color: colors.textPrimary,
    },
    headingSub: { ...type.body, color: colors.textSecondary },

    buttons: { gap: 12 },
    disasterButton: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 16,
      minHeight: 96,
      paddingHorizontal: 20,
      paddingVertical: 16,
      borderRadius: 20,
    },
    pressed: { opacity: 0.8, transform: [{ scale: 0.98 }] },
    disasterIcon: { width: 48, height: 48, resizeMode: 'contain', tintColor: colors.textOnPrimary },
    disasterLabel: {
      flex: 1,
      fontFamily: 'Inter_700Bold',
      fontSize: scaleFont(20, scale),
      color: colors.textOnPrimary,
    },
    sosTag: {
      fontFamily: 'Inter_700Bold',
      fontSize: scaleFont(18, scale),
      color: colors.textOnPrimary,
      letterSpacing: 1,
    },

    cardLabel: { marginBottom: 6 },
    statusRow: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      paddingVertical: 10,
      flexWrap: 'wrap',
      gap: 6,
    },
    statusRowBorder: { borderBottomWidth: 1, borderBottomColor: colors.border },
    statusLeft: { flexDirection: 'row', alignItems: 'center', gap: 8, flexShrink: 1, maxWidth: '65%' },
    statusLabel: { flexShrink: 1 },
    statusValue: { fontFamily: 'Inter_600SemiBold' },
  });
}
