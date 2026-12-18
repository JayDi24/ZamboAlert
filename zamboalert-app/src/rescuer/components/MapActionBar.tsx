import React, { useEffect, useMemo, useRef } from 'react';
import { AccessibilityInfo, Animated, StyleSheet, Text, TouchableOpacity, View } from 'react-native';
import { LifeBuoy, Siren } from 'lucide-react-native';
import { BACKUP_BUTTON_TEXT, SOS_BUTTON_TEXT, type BackupButtonState } from '../services/backupRules';
import { BACKUP_COLORS, RESCUER_SOS_COLORS } from '../theme/backup';
import { useFontScale } from '../../context/FontScaleContext';
import { scaleFont } from '../../theme/fontScale';

/**
 * The two buttons at the bottom of both map views, side by side:
 * BACKUP (green): calls other rescuers to come, or shows the own open call.
 * SOS (red): this rescuer is trapped or hurt; pulses while it is on.
 * `bottom` lifts the row above a card at the bottom of the map.
 */
export function MapActionBar({
  backupState,
  sosState,
  bottom,
  onBackup,
  onSos,
}: {
  backupState: BackupButtonState;
  sosState: BackupButtonState;
  bottom: number;
  onBackup: () => void;
  onSos: () => void;
}) {
  const { scale } = useFontScale();
  const s = useMemo(() => createStyles(scale), [scale]);
  const pulse = useSosPulse(sosState !== 'off');

  return (
    <View pointerEvents="box-none" style={[s.row, { bottom }]}>
      <TouchableOpacity
        onPress={onBackup}
        style={[s.btn, s.backup, backupState === 'off' ? null : s.btnOn]}
        accessibilityRole="button"
        accessibilityLabel="Call for backup"
        accessibilityValue={
          backupState === 'off' ? undefined : { text: backupState === 'on' ? 'Your call is open' : 'Not sent yet' }
        }
      >
        <LifeBuoy size={20} color={BACKUP_COLORS.onFill} />
        <Text style={s.text} numberOfLines={1}>
          {BACKUP_BUTTON_TEXT[backupState]}
        </Text>
      </TouchableOpacity>

      <View>
        {sosState !== 'off' ? (
          <Animated.View
            pointerEvents="none"
            style={[s.halo, { opacity: pulse.opacity, transform: [{ scale: pulse.scale }] }]}
          />
        ) : null}
        <TouchableOpacity
          onPress={onSos}
          style={[s.btn, s.sos, sosState === 'off' ? null : s.btnOn]}
          accessibilityRole="button"
          accessibilityLabel={sosState === 'off' ? 'Send SOS: I am trapped or hurt' : 'Your SOS'}
          accessibilityHint={sosState === 'off' ? 'Starts a 3 second countdown you can cancel' : 'Shows your SOS and lets you end it'}
          accessibilityValue={sosState === 'off' ? undefined : { text: sosState === 'on' ? 'Sent' : 'Not sent yet' }}
        >
          <Siren size={20} color={RESCUER_SOS_COLORS.onFill} />
          <Text style={s.text} numberOfLines={1}>
            {SOS_BUTTON_TEXT[sosState]}
          </Text>
        </TouchableOpacity>
      </View>
    </View>
  );
}

/** A ring that grows and fades behind the SOS button while the SOS is on (still with Reduce Motion). */
function useSosPulse(on: boolean) {
  const t = useRef(new Animated.Value(0)).current;
  const reduceMotion = useRef(false);
  useEffect(() => {
    let alive = true;
    AccessibilityInfo.isReduceMotionEnabled()
      .then((v) => {
        if (alive) reduceMotion.current = v;
      })
      .catch(() => undefined);
    return () => {
      alive = false;
    };
  }, []);
  useEffect(() => {
    if (!on) return;
    const loop = Animated.loop(Animated.timing(t, { toValue: 1, duration: 1400, useNativeDriver: true }));
    loop.start();
    return () => {
      loop.stop();
      t.setValue(0);
    };
  }, [on, t]);
  return {
    opacity: t.interpolate({ inputRange: [0, 1], outputRange: [reduceMotion.current ? 0.35 : 0.6, 0] }),
    scale: t.interpolate({ inputRange: [0, 1], outputRange: [1, reduceMotion.current ? 1 : 1.35] }),
  };
}

function createStyles(scale: number) {
  const f = (size: number) => scaleFont(size, scale);
  return StyleSheet.create({
    row: {
      position: 'absolute',
      left: 12,
      right: 12,
      flexDirection: 'row',
      justifyContent: 'center',
      gap: 12,
      zIndex: 60,
    },
    // At least 56 dp tall: pressed with gloves or wet hands.
    btn: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'center',
      gap: 8,
      minHeight: 56,
      minWidth: 132,
      paddingHorizontal: 18,
      borderRadius: 28,
      borderWidth: 2,
      borderColor: '#ffffff',
      shadowColor: '#000',
      shadowOffset: { width: 0, height: 2 },
      shadowOpacity: 0.3,
      shadowRadius: 4,
      elevation: 6,
    },
    backup: { backgroundColor: BACKUP_COLORS.fill },
    sos: { backgroundColor: RESCUER_SOS_COLORS.fill },
    // A call of this rescuer is on: a dark ring says so without colour.
    btnOn: { borderColor: BACKUP_COLORS.ink },
    halo: {
      position: 'absolute',
      top: 0,
      right: 0,
      bottom: 0,
      left: 0,
      borderRadius: 28,
      backgroundColor: RESCUER_SOS_COLORS.fill,
    },
    text: { fontSize: f(14), fontWeight: 'bold', color: '#ffffff', letterSpacing: 0.5 },
  });
}
