// src/screens/Citizen/SosActivePage.tsx
//
// The SOS tab while an SOS is on: the big button of the emergency that was
// sent, the rescue status, then "Tell rescuers what you need". Tapping the big
// button asks before it cancels the SOS.
import React from 'react';
import {
  Alert, Keyboard, KeyboardAvoidingView, Platform, ScrollView, StyleSheet, Text, View,
} from 'react-native';
import type { ImageSourcePropType } from 'react-native';
import * as Haptics from 'expo-haptics';
import { colors } from '../../theme/colors';
import { typography } from '../../theme/typography';
import { scaleFont, scaleTypography } from '../../theme/fontScale';
import { useFontScale } from '../../context/FontScaleContext';
import Header from '../../components/Header';
import SosCircle from '../../components/SosCircle';
import SosStatusBanner from '../../components/SosStatusBanner';
import SosDetailsCard from '../../components/SosDetailsCard';
import DeviceWarningBanner from '../../components/DeviceWarningBanner';
import { useAppState } from '../../context/AppStateContext';
import { helpStage, stageSummary } from '../../services/helpProgress';

type Props = {
  label: string;
  color: string;
  image: ImageSourcePropType;
  /** Opens the tab with the rescuer's position. */
  onShowMap: () => void;
};

export default function SosActivePage({ label, color, image, onShowMap }: Props) {
  const {
    disasterType, bluetoothOn, coords, stopBeacon,
    sosServerStatus, sosRescuerName, sosRescuerPosition, dismissSosStatus,
    sosDetails, sendSosDetails,
  } = useAppState();
  const { scale } = useFontScale();
  const styles = React.useMemo(() => createStyles(scale), [scale]);

  // The SOS can end (closed by the barangay) while the cancel question is open.
  const shownRef = React.useRef(true);
  React.useEffect(() => {
    shownRef.current = true;
    return () => {
      shownRef.current = false;
    };
  }, []);

  // Android: the window may not resize for the keyboard (edge-to-edge), so the
  // details text box and its buttons could stay hidden behind it. Add the
  // keyboard height as scroll padding so they can scroll into view.
  const [keyboardHeight, setKeyboardHeight] = React.useState(0);
  React.useEffect(() => {
    if (Platform.OS !== 'android') return;
    const show = Keyboard.addListener('keyboardDidShow', (e) => setKeyboardHeight(e.endCoordinates.height));
    const hide = Keyboard.addListener('keyboardDidHide', () => setKeyboardHeight(0));
    return () => {
      show.remove();
      hide.remove();
    };
  }, []);

  // A rescuer is assigned/coming: the banner shows their progress and links to the map.
  // Stage sentence only, no distance: the banner is a live region, and a distance
  // that changes on every poll would make screen readers repeat it.
  const help = helpStage(sosServerStatus, coords, sosRescuerPosition);
  const helpDetail = help.stage ? stageSummary(help.stage, null) : undefined;

  function askCancel() {
    Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Heavy).catch(() => {});
    Alert.alert('Cancel your SOS?', 'Rescuers will stop looking for you.', [
      { text: 'Keep SOS on', style: 'cancel' },
      {
        text: 'Cancel SOS',
        style: 'destructive',
        onPress: () => {
          if (shownRef.current) void stopBeacon();
        },
      },
    ]);
  }

  return (
    <View style={styles.screen}>
      <Header
        statusLine={bluetoothOn ? 'SOS on · Bluetooth signal on' : 'SOS on · Bluetooth signal off'}
        statusDotColor={colors.primary}
      />

      <KeyboardAvoidingView
        style={styles.keyboardAvoid}
        behavior={Platform.OS === 'ios' ? 'padding' : undefined}
      >
        <ScrollView
          contentContainerStyle={[styles.content, keyboardHeight > 0 && { paddingBottom: 32 + keyboardHeight }]}
          showsVerticalScrollIndicator={false}
          keyboardShouldPersistTaps="handled"
        >
          <DeviceWarningBanner />

          <View style={styles.hero}>
            <SosCircle
              label={label}
              color={color}
              image={image}
              state="SOS ON"
              onPress={askCancel}
              accessibilityLabel={`${label} SOS is on`}
              accessibilityHint="Asks if you want to cancel your SOS"
            />
            <Text style={styles.heroText}>Stay where you are if it's safe.</Text>
            <Text style={styles.heroHint}>Tap the button to cancel your SOS.</Text>
          </View>

          <SosStatusBanner
            status={sosServerStatus}
            rescuerName={sosRescuerName}
            onDismiss={dismissSosStatus}
            detailOverride={helpDetail}
            onShowMap={help.stage ? onShowMap : undefined}
          />

          <SosDetailsCard disasterType={disasterType} details={sosDetails} onSend={sendSosDetails} />
        </ScrollView>
      </KeyboardAvoidingView>
    </View>
  );
}

function createStyles(scale: number) {
  const type = scaleTypography(typography, scale);
  return StyleSheet.create({
    screen: { flex: 1, backgroundColor: colors.background },
    keyboardAvoid: { flex: 1 },
    content: { padding: 16, paddingBottom: 32, gap: 16 },

    hero: { alignItems: 'center', gap: 4 },
    heroText: {
      fontFamily: 'Inter_600SemiBold',
      fontSize: scaleFont(16, scale),
      color: colors.textPrimary,
      textAlign: 'center',
    },
    heroHint: { ...type.body, color: colors.textSecondary, textAlign: 'center' },
  });
}
