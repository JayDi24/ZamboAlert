// src/screens/Citizen/SosCountdownPage.tsx
//
// The few seconds between tapping an emergency and sending the SOS, so a tap by
// mistake can be cancelled. Doing nothing sends it. Leaving the app sends it at
// once: timers may not run in the background, and an SOS must never be lost.
import React from 'react';
import {
  AccessibilityInfo, AppState, BackHandler, Pressable, ScrollView, StyleSheet, Text, View,
} from 'react-native';
import type { ImageSourcePropType } from 'react-native';
import * as Haptics from 'expo-haptics';
import { colors } from '../../theme/colors';
import { scaleFont } from '../../theme/fontScale';
import { useFontScale } from '../../context/FontScaleContext';
import Header from '../../components/Header';
import SosCircle from '../../components/SosCircle';

export const SOS_COUNTDOWN_S = 3;
/** A double tap on the first page must not land on Cancel. */
const CANCEL_GUARD_MS = 500;

type Props = {
  label: string;
  color: string;
  image: ImageSourcePropType;
  onSend: () => void;
  onCancel: () => void;
  /** Whether the SOS tab is in front (Back cancels only then). */
  isFocused: () => boolean;
};

export default function SosCountdownPage({ label, color, image, onSend, onCancel, isFocused }: Props) {
  const { scale } = useFontScale();
  const styles = React.useMemo(() => createStyles(scale), [scale]);
  const [left, setLeft] = React.useState(SOS_COUNTDOWN_S);
  const [shownAt] = React.useState(() => Date.now());

  // Sent or cancelled, once: whichever comes first wins.
  const doneRef = React.useRef(false);
  const handlersRef = React.useRef({ onSend, onCancel, isFocused });
  handlersRef.current = { onSend, onCancel, isFocused };
  const finish = React.useCallback((send: boolean) => {
    if (doneRef.current) return;
    doneRef.current = true;
    if (send) handlersRef.current.onSend();
    else handlersRef.current.onCancel();
  }, []);

  React.useEffect(() => {
    if (left <= 0) {
      finish(true);
      return;
    }
    Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium).catch(() => {});
    const timer = setTimeout(() => setLeft(left - 1), 1000);
    return () => clearTimeout(timer);
  }, [left, finish]);

  React.useEffect(() => {
    AccessibilityInfo.announceForAccessibility(
      `Sending ${label} SOS in ${SOS_COUNTDOWN_S} seconds. Press Cancel to stop.`,
    );
    const app = AppState.addEventListener('change', (state) => {
      if (state === 'background') finish(true);
    });
    const back = BackHandler.addEventListener('hardwareBackPress', () => {
      if (!handlersRef.current.isFocused()) return false;
      finish(false);
      return true;
    });
    return () => {
      app.remove();
      back.remove();
    };
  }, [label, finish]);

  return (
    <View style={styles.screen}>
      <Header statusLine="SOS not sent yet" statusDotColor={colors.warning} />
      <ScrollView contentContainerStyle={styles.content} showsVerticalScrollIndicator={false}>
        <View style={styles.hero}>
          <SosCircle
            label={label}
            color={color}
            image={image}
            count={Math.max(left, 1)}
            state="SENDING SOS"
            accessibilityLabel={`Sending ${label} SOS`}
          />
          <Text style={styles.text}>Your SOS sends by itself. Cancel if this was a mistake.</Text>
        </View>
        <Pressable
          onPress={() => {
            if (Date.now() - shownAt >= CANCEL_GUARD_MS) finish(false);
          }}
          style={({ pressed }) => [styles.cancel, pressed && styles.pressed]}
          accessibilityRole="button"
          accessibilityLabel="Cancel, do not send the SOS"
        >
          <Text style={styles.cancelText}>Cancel</Text>
        </Pressable>
      </ScrollView>
    </View>
  );
}

function createStyles(scale: number) {
  return StyleSheet.create({
    screen: { flex: 1, backgroundColor: colors.background },
    content: { flexGrow: 1, padding: 16, paddingBottom: 24, gap: 24 },
    hero: { flex: 1, alignItems: 'center', justifyContent: 'center', gap: 8 },
    text: {
      fontFamily: 'Inter_600SemiBold',
      fontSize: scaleFont(16, scale),
      lineHeight: scaleFont(23, scale),
      color: colors.textPrimary,
      textAlign: 'center',
      maxWidth: 300,
    },
    cancel: {
      minHeight: 64,
      alignItems: 'center',
      justifyContent: 'center',
      borderRadius: 16,
      borderWidth: 2,
      borderColor: colors.textPrimary,
      backgroundColor: colors.surface,
    },
    pressed: { opacity: 0.75 },
    cancelText: {
      fontFamily: 'Inter_700Bold',
      fontSize: scaleFont(20, scale),
      color: colors.textPrimary,
    },
  });
}
