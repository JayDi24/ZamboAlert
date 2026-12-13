// src/components/DeviceWarningBanner.tsx
//
// Warns on the main screens when Bluetooth or Location cannot be used (no
// permission, or switched off), with a button that fixes it. Hidden when
// everything works. Which rows show is decided in permissionRules.
import React from 'react';
import { Pressable, StyleSheet, Text, View, type StyleProp, type ViewStyle } from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { colors } from '../theme/colors';
import { typography } from '../theme/typography';
import { scaleFont, scaleTypography } from '../theme/fontScale';
import { useFontScale } from '../context/FontScaleContext';
import { useAuth } from '../context/AuthContext';
import { deviceWarnings, warningCopy, type AppRole, type Warning } from '../services/permissionRules';
import {
  openAppSettings,
  requestBluetoothPermission,
  requestLocationPermission,
  turnOnBluetooth,
  turnOnLocation,
  useBluetoothStatus,
  useLocationStatus,
} from '../services/devicePermissions';

type Props = {
  style?: StyleProp<ViewStyle>;
};

function fix(warning: Warning) {
  if (warning.problem === 'blocked') return openAppSettings();
  if (warning.kind === 'bluetooth') {
    return warning.problem === 'off' ? turnOnBluetooth() : requestBluetoothPermission();
  }
  return warning.problem === 'off' ? turnOnLocation() : requestLocationPermission();
}

export default function DeviceWarningBanner({ style }: Props) {
  const { scale } = useFontScale();
  const styles = React.useMemo(() => createStyles(scale), [scale]);
  const { user } = useAuth();
  const role: AppRole = user?.role === 'rescuer' ? 'rescuer' : 'citizen';
  const bluetooth = useBluetoothStatus();
  const location = useLocationStatus();
  const rows = deviceWarnings({ bluetooth, location });

  if (rows.length === 0) return null;

  return (
    <View style={[styles.stack, style]}>
      {rows.map((warning) => {
        const copy = warningCopy(warning, role);
        const subject = warning.kind === 'bluetooth' ? 'Bluetooth' : 'Location';
        return (
          <View key={warning.kind} style={styles.row} accessibilityRole="alert">
            <Ionicons
              name={warning.kind === 'bluetooth' ? 'bluetooth' : 'location'}
              size={22}
              color={colors.warningText}
            />
            <View style={styles.textBlock}>
              <Text style={styles.title} numberOfLines={1}>{copy.title}</Text>
              <Text style={styles.detail}>{copy.detail}</Text>
            </View>
            <Pressable
              onPress={() => void fix(warning)}
              accessibilityRole="button"
              accessibilityLabel={
                warning.problem === 'blocked'
                  ? `Open settings to allow ${subject}`
                  : warning.problem === 'off'
                    ? `Turn on ${subject}`
                    : `Allow ${subject} permission`
              }
              hitSlop={8}
              style={({ pressed }) => [styles.action, pressed && styles.actionPressed]}
            >
              <Text style={styles.actionText}>{copy.action}</Text>
            </Pressable>
          </View>
        );
      })}
    </View>
  );
}

function createStyles(scale: number) {
  const type = scaleTypography(typography, scale);
  return StyleSheet.create({
    stack: { gap: 8 },
    row: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 12,
      borderRadius: 14,
      borderLeftWidth: 4,
      borderLeftColor: colors.warning,
      backgroundColor: colors.warningLight,
      paddingVertical: 12,
      paddingHorizontal: 14,
    },
    textBlock: { flex: 1, gap: 2 },
    title: { ...type.h2, color: colors.textPrimary },
    detail: { ...type.body, color: colors.textPrimary },
    action: { minHeight: 44, justifyContent: 'center', paddingHorizontal: 4 },
    actionPressed: { opacity: 0.6 },
    actionText: {
      fontFamily: 'Inter_600SemiBold',
      fontSize: scaleFont(14, scale),
      color: colors.warningText,
      textDecorationLine: 'underline',
    },
  });
}
