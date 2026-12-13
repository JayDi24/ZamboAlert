// src/components/SosStatusBanner.tsx
//
// Shows what the barangay server knows about the citizen's SOS
// (sent / rescuer assigned / accepted / arrived / resolved).
import React from 'react';
import { AccessibilityInfo, Platform, View, Text, StyleSheet, Pressable } from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { colors } from '../theme/colors';
import { typography } from '../theme/typography';
import { scaleFont, scaleTypography } from '../theme/fontScale';
import { useFontScale } from '../context/FontScaleContext';
import type { SosServerStatus } from '../context/AppStateContext';

type SosStatusBannerProps = {
  status: SosServerStatus | null;
  rescuerName: string | null;
  onDismiss: () => void;
  /**
   * Announce status changes to screen readers. Set false on secondary copies
   * of the banner (e.g. a second tab) so a change is announced once.
   */
  announce?: boolean;
  /** Replaces the detail line (e.g. the rescuer's progress and distance). */
  detailOverride?: string;
  /** When given, shows a "See map" button (rescuer on the way). */
  onShowMap?: () => void;
};

type BannerContent = {
  title: string;
  detail: string;
  icon: keyof typeof Ionicons.glyphMap;
  accent: string;
  background: string;
};

function bannerContent(status: SosServerStatus, rescuerName: string | null): BannerContent | null {
  const rescuer = rescuerName ? `Rescuer ${rescuerName}` : null;
  switch (status) {
    case 'active':
      return {
        title: 'SOS sent',
        detail: 'Waiting for a rescuer to be assigned.',
        icon: 'time-outline',
        accent: colors.warning,
        background: colors.warningLight,
      };
    case 'assigned':
      return {
        title: 'Help is on the way',
        detail: rescuer ? `${rescuer} has been assigned.` : 'A rescuer has been assigned.',
        icon: 'people-outline',
        accent: colors.statusSelf,
        background: colors.infoLight,
      };
    case 'accepted':
      return {
        title: 'Help is on the way',
        detail: rescuer ? `${rescuer} accepted and is coming.` : 'A rescuer accepted and is coming.',
        icon: 'walk-outline',
        accent: colors.statusSelf,
        background: colors.infoLight,
      };
    case 'arrived':
      return {
        title: 'Help is on the way',
        detail: rescuer ? `${rescuer} has arrived near you.` : 'A rescuer has arrived near you.',
        icon: 'location-outline',
        accent: colors.statusSelf,
        background: colors.infoLight,
      };
    case 'resolved':
      return {
        title: 'Resolved',
        detail: 'The barangay marked your SOS as resolved.',
        icon: 'checkmark-circle-outline',
        accent: colors.success,
        background: colors.successLight,
      };
    case 'cancelled':
    default:
      return null;
  }
}

export default function SosStatusBanner({
  status, rescuerName, onDismiss, announce = true, detailOverride, onShowMap,
}: SosStatusBannerProps) {
  const { scale } = useFontScale();
  const styles = React.useMemo(() => createStyles(scale), [scale]);
  const base = status ? bannerContent(status, rescuerName) : null;
  const content = base && detailOverride ? { ...base, detail: detailOverride } : base;
  const announcement = content ? `${content.title}. ${content.detail}` : '';

  // iOS has no live regions; announce explicitly. Android uses
  // accessibilityLiveRegion below.
  React.useEffect(() => {
    if (announce && announcement && Platform.OS === 'ios') {
      AccessibilityInfo.announceForAccessibility(announcement);
    }
  }, [announce, announcement]);

  if (!content) return null;

  return (
    <View
      style={[styles.banner, { backgroundColor: content.background, borderLeftColor: content.accent }]}
      accessibilityRole="alert"
      accessibilityLiveRegion={announce ? 'polite' : 'none'}
    >
      <Ionicons name={content.icon} size={22} color={content.accent} />
      <View style={styles.textBlock}>
        <Text style={styles.title}>{content.title}</Text>
        <Text style={styles.detail}>{content.detail}</Text>
      </View>
      {status === 'resolved' && (
        <Pressable
          onPress={onDismiss}
          accessibilityRole="button"
          accessibilityLabel="Dismiss resolved SOS status"
          hitSlop={12}
          style={({ pressed }) => [styles.dismiss, pressed && styles.dismissPressed]}
        >
          <Text style={styles.dismissText}>Dismiss</Text>
        </Pressable>
      )}
      {onShowMap && status !== 'resolved' && (
        <Pressable
          onPress={onShowMap}
          accessibilityRole="button"
          accessibilityLabel="See the rescuer on the map"
          hitSlop={12}
          style={({ pressed }) => [styles.dismiss, pressed && styles.dismissPressed]}
        >
          <Text style={styles.dismissText}>See map</Text>
        </Pressable>
      )}
    </View>
  );
}

function createStyles(scale: number) {
  const type = scaleTypography(typography, scale);
  return StyleSheet.create({
    banner: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 12,
      borderRadius: 16,
      borderLeftWidth: 4,
      paddingVertical: 12,
      paddingHorizontal: 14,
    },
    textBlock: { flex: 1, gap: 2 },
    title: { ...type.h2, color: colors.textPrimary },
    detail: { ...type.body, color: colors.textPrimary },
    dismiss: { paddingVertical: 6, paddingHorizontal: 4 },
    dismissPressed: { opacity: 0.6 },
    dismissText: {
      fontFamily: 'Inter_600SemiBold',
      fontSize: scaleFont(14, scale),
      color: colors.textPrimary,
      textDecorationLine: 'underline',
    },
  });
}
