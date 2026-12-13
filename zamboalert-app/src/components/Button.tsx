import React, { useMemo } from 'react';
import { Pressable, Text, StyleSheet, View, ActivityIndicator } from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import * as Haptics from 'expo-haptics';
import { colors } from '../theme/colors';
import { scaleFont } from '../theme/fontScale';
import { useFontScale } from '../context/FontScaleContext';

function useStyles() {
  const { scale } = useFontScale();
  return useMemo(() => createStyles(scale), [scale]);
}

type PrimaryButtonProps = {
  label: string;
  icon?: keyof typeof Ionicons.glyphMap;
  onPress: () => void;
  disabled?: boolean;
  fullWidth?: boolean;
  loading?: boolean;
  /** Screen-reader label; defaults to the visible label. */
  accessibilityLabel?: string;
};

type SecondaryButtonProps = {
  label: string;
  icon?: keyof typeof Ionicons.glyphMap;
  onPress: () => void;
  fullWidth?: boolean;
};

type SOSButtonProps = {
  active: boolean;
  onPress: () => void;
};

export function PrimaryButton({ label, icon, onPress, disabled, fullWidth = true, loading = false, accessibilityLabel }: PrimaryButtonProps) {
  const styles = useStyles();
  return (
    <Pressable
      onPress={onPress}
      disabled={disabled || loading}
      accessibilityRole="button"
      accessibilityLabel={accessibilityLabel ?? label}
      accessibilityState={{ disabled: Boolean(disabled || loading), busy: loading }}
      style={({ pressed }) => [
        styles.primary,
        fullWidth && styles.fullWidth,
        (disabled || loading) && styles.disabled,
        pressed && !disabled && !loading && { backgroundColor: colors.primaryDark },
      ]}
    >
      {loading ? (
        <ActivityIndicator color="#FFFFFF" size="small" />
      ) : (
        <>
          {icon ? <Ionicons name={icon} size={18} color="#FFFFFF" style={{ marginRight: 8 }} /> : null}
          <Text style={styles.primaryLabel}>{label}</Text>
        </>
      )}
    </Pressable>
  );
}

export function SecondaryButton({ label, icon, onPress, fullWidth = false }: SecondaryButtonProps) {
  const styles = useStyles();
  return (
    <Pressable
      onPress={onPress}
      style={({ pressed }) => [
        styles.secondary,
        fullWidth && styles.fullWidth,
        pressed && { backgroundColor: colors.border },
      ]}
    >
      {icon ? <Ionicons name={icon} size={18} color={colors.textPrimary} style={{ marginRight: 8 }} /> : null}
      <Text style={styles.secondaryLabel}>{label}</Text>
    </Pressable>
  );
}

export function SOSButton({ active, onPress }: SOSButtonProps) {
  const styles = useStyles();
  function handlePress() {
    Haptics.notificationAsync(
      active ? Haptics.NotificationFeedbackType.Warning : Haptics.NotificationFeedbackType.Success
    ).catch(() => {});
    onPress();
  }
  return (
    <Pressable onPress={handlePress} style={[styles.sos, active && styles.sosActive]}>
      <View style={{ alignItems: 'center', gap: 8 }}>
        <Ionicons name={active ? 'radio' : 'warning'} size={36} color="#FFFFFF" />
        <Text style={styles.sosLabel}>{active ? 'BROADCASTING' : 'SEND SOS'}</Text>
      </View>
    </Pressable>
  );
}

function createStyles(scale: number) {
  return StyleSheet.create({
    primary: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'center',
      backgroundColor: colors.primary,
      paddingVertical: 16,
      paddingHorizontal: 18,
      borderRadius: 12,
    },
    primaryLabel: {
      color: '#FFFFFF',
      fontSize: scaleFont(16, scale),
      fontFamily: 'Inter_600SemiBold',
      flexShrink: 1,
      textAlign: 'center',
    },
    disabled: { opacity: 0.5 },
    secondary: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'center',
      backgroundColor: colors.inactiveBg,
      paddingVertical: 16,
      paddingHorizontal: 18,
      borderRadius: 12,
    },
    secondaryLabel: {
      color: '#1A1A1A',
      fontSize: scaleFont(16, scale),
      fontFamily: 'Inter_600SemiBold',
      flexShrink: 1,
      textAlign: 'center',
    },
    fullWidth: { width: '100%' },
    sos: {
      width: 200, height: 200, borderRadius: 100,
      backgroundColor: colors.primary,
      alignItems: 'center', justifyContent: 'center',
      alignSelf: 'center',
      shadowColor: colors.primary,
      shadowOffset: { width: 0, height: 8 },
      shadowOpacity: 0.3, shadowRadius: 16, elevation: 6,
    },
    sosActive: { backgroundColor: colors.primaryDark },
    sosLabel: { color: '#FFFFFF', fontFamily: 'Inter_700Bold', fontSize: scaleFont(14, scale), letterSpacing: 0.5 },
  });
}