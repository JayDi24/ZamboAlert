// The few seconds between pressing SOS on the map and sending the rescuer SOS,
// so a press by mistake can be cancelled. Doing nothing sends it. Leaving the
// app sends it at once: timers may not run in the background, and an SOS must
// never be lost. Same rules as the citizen's SosCountdownPage.
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AccessibilityInfo,
  AppState,
  BackHandler,
  Modal,
  Pressable,
  StyleSheet,
  Text,
  View,
} from 'react-native';
import * as Haptics from 'expo-haptics';
import { Siren } from 'lucide-react-native';
import { RESCUER_SOS_COUNTDOWN_S } from '../services/backupRules';
import { RESCUER_SOS_COLORS } from '../theme/backup';
import { useFontScale } from '../../context/FontScaleContext';
import { scaleFont } from '../../theme/fontScale';

/** A double press on SOS must not land on Cancel. */
const CANCEL_GUARD_MS = 500;

export function RescuerSosCountdown({
  hasGps,
  onSend,
  onCancel,
}: {
  /** False: others will see the SOS but not where the rescuer is. */
  hasGps: boolean;
  onSend: () => void;
  onCancel: () => void;
}) {
  const { scale } = useFontScale();
  const s = useMemo(() => createStyles(scale), [scale]);
  const [left, setLeft] = useState(RESCUER_SOS_COUNTDOWN_S);
  const [shownAt] = useState(() => Date.now());

  // Sent or cancelled, once: whichever comes first wins.
  const doneRef = useRef(false);
  const handlersRef = useRef({ onSend, onCancel });
  handlersRef.current = { onSend, onCancel };
  const finish = useCallback((send: boolean) => {
    if (doneRef.current) return;
    doneRef.current = true;
    if (send) handlersRef.current.onSend();
    else handlersRef.current.onCancel();
  }, []);

  useEffect(() => {
    if (left <= 0) {
      finish(true);
      return;
    }
    Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Heavy).catch(() => {});
    const timer = setTimeout(() => setLeft(left - 1), 1000);
    return () => clearTimeout(timer);
  }, [left, finish]);

  useEffect(() => {
    AccessibilityInfo.announceForAccessibility(
      `Sending your SOS in ${RESCUER_SOS_COUNTDOWN_S} seconds. Press Cancel to stop.`,
    );
    const app = AppState.addEventListener('change', (state) => {
      if (state === 'background') finish(true);
    });
    const back = BackHandler.addEventListener('hardwareBackPress', () => {
      finish(false);
      return true;
    });
    return () => {
      app.remove();
      back.remove();
    };
  }, [finish]);

  const cancel = () => {
    if (Date.now() - shownAt >= CANCEL_GUARD_MS) finish(false);
  };

  return (
    <Modal visible transparent animationType="fade" statusBarTranslucent onRequestClose={cancel}>
      <View style={s.screen}>
        <View style={s.hero}>
          <Siren size={48} color="#ffffff" />
          <Text style={s.title} accessibilityRole="header">
            SENDING YOUR SOS
          </Text>
          <Text style={s.count} accessibilityLabel={`${Math.max(left, 1)} seconds`}>
            {Math.max(left, 1)}
          </Text>
          <Text style={s.text}>
            Other rescuers and the barangay will be told that you are trapped or hurt
            {hasGps ? ', with your location.' : '. No GPS yet: they will not see where you are.'}
          </Text>
        </View>
        <Pressable
          onPress={cancel}
          style={({ pressed }) => [s.cancel, pressed && s.pressed]}
          accessibilityRole="button"
          accessibilityLabel="Cancel, do not send the SOS"
        >
          <Text style={s.cancelText}>Cancel</Text>
        </Pressable>
      </View>
    </Modal>
  );
}

function createStyles(scale: number) {
  const f = (size: number) => scaleFont(size, scale);
  return StyleSheet.create({
    screen: {
      flex: 1,
      padding: 24,
      paddingTop: 64,
      paddingBottom: 40,
      gap: 24,
      backgroundColor: RESCUER_SOS_COLORS.fill,
    },
    hero: { flex: 1, alignItems: 'center', justifyContent: 'center', gap: 12 },
    title: { fontSize: f(22), fontWeight: 'bold', color: '#ffffff', letterSpacing: 1, textAlign: 'center' },
    count: { fontSize: f(96), fontWeight: 'bold', color: '#ffffff', lineHeight: f(110) },
    text: { fontSize: f(16), lineHeight: f(23), fontWeight: '600', color: '#ffffff', textAlign: 'center', maxWidth: 320 },
    cancel: {
      minHeight: 64,
      alignItems: 'center',
      justifyContent: 'center',
      borderRadius: 16,
      borderWidth: 2,
      borderColor: '#ffffff',
      backgroundColor: '#ffffff',
    },
    pressed: { opacity: 0.8 },
    cancelText: { fontSize: f(20), fontWeight: 'bold', color: RESCUER_SOS_COLORS.text },
  });
}
