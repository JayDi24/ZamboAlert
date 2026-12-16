// src/components/SosDetailsCard.tsx
//
// "Tell rescuers what you need": optional need chips + a short description,
// shown on the active-SOS screen AFTER the SOS was sent (it never delays it).
// Once sent it collapses to a one-line summary with Edit details. The logic
// (toggling, summary, which part shows, send-state lines) is in
// services/sosDetails.ts; delivery and retries in services/sosDetailsQueue.ts.
import React from 'react';
import { View, Text, StyleSheet, Pressable, TextInput } from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { colors } from '../theme/colors';
import { typography } from '../theme/typography';
import { scaleFont, scaleTypography } from '../theme/fontScale';
import { useFontScale } from '../context/FontScaleContext';
import Card from './Card';
import { needChipsFor, SOS_DESCRIPTION_MAX } from '../services/sosNeeds';
import {
  DETAILS_OFFLINE_TEXT,
  canSendDraft,
  detailsCardMode,
  detailsStatusText,
  detailsSummary,
  keepChipsFor,
  toggleChip,
} from '../services/sosDetails';
import type { SosDetailsState } from '../services/sosDetailsQueue';

type SosDetailsCardProps = {
  disasterType: string | null;
  details: SosDetailsState;
  onSend: (chipIds: string[], description: string) => void;
};

export default function SosDetailsCard({ disasterType, details, onSend }: SosDetailsCardProps) {
  const { scale } = useFontScale();
  const styles = React.useMemo(() => createStyles(scale), [scale]);
  const [editing, setEditing] = React.useState(false);
  const [skipped, setSkipped] = React.useState(false);
  const [chipIds, setChipIds] = React.useState<string[]>([]);
  const [text, setText] = React.useState('');

  const chips = React.useMemo(() => needChipsFor(disasterType), [disasterType]);

  // A changed disaster type keeps the chips both show and drops the rest.
  React.useEffect(() => {
    setChipIds((prev) => keepChipsFor(prev, disasterType));
  }, [disasterType]);

  const mode = detailsCardMode({ status: details.status, closed: details.closed, editing, skipped });
  if (mode === 'hidden') return null;

  /** Opens the form with what was sent before (nothing the first time). */
  function openForm() {
    setChipIds(keepChipsFor(details.chipIds, disasterType));
    setText(details.description);
    setSkipped(false);
    setEditing(true);
  }

  function handleSend() {
    if (!canSendDraft({ chipIds, description: text }, details.status)) return;
    onSend(chipIds, text);
    setEditing(false);
  }

  function handleSkip() {
    setEditing(false);
    if (details.status === 'none') setSkipped(true);
  }

  if (mode === 'collapsed') {
    return (
      <Card style={styles.card}>
        <Pressable
          onPress={openForm}
          style={({ pressed }) => [styles.secondaryButton, pressed && styles.pressed]}
          accessibilityRole="button"
          accessibilityLabel="Add details"
          accessibilityHint="Tell rescuers what you need"
        >
          <Ionicons name="add-circle-outline" size={18} color={colors.primary} />
          <Text style={styles.secondaryButtonText}>Add details</Text>
        </Pressable>
      </Card>
    );
  }

  if (mode === 'summary') {
    const summary = detailsSummary(details.chipIds, details.description, disasterType);
    const statusText = detailsStatusText(details.status);
    const sent = details.status === 'sent';
    return (
      <Card style={styles.card}>
        <Text style={styles.eyebrow}>What you need</Text>
        <Text style={styles.summary} numberOfLines={1} accessibilityLabel={`What you need: ${summary}`}>
          {summary}
        </Text>
        <View style={styles.statusRow} accessibilityLiveRegion="polite">
          <Ionicons
            name={sent ? 'checkmark-circle' : 'time-outline'}
            size={16}
            color={sent ? colors.successText : colors.warningText}
          />
          <Text style={[styles.statusText, { color: sent ? colors.successText : colors.warningText }]}>
            {statusText}
          </Text>
        </View>
        {details.offline ? <Text style={styles.meta}>{DETAILS_OFFLINE_TEXT}</Text> : null}
        <Pressable
          onPress={openForm}
          style={({ pressed }) => [styles.secondaryButton, pressed && styles.pressed]}
          accessibilityRole="button"
          accessibilityLabel="Edit details"
        >
          <Ionicons name="create-outline" size={18} color={colors.primary} />
          <Text style={styles.secondaryButtonText}>Edit details</Text>
        </Pressable>
      </Card>
    );
  }

  const canSend = canSendDraft({ chipIds, description: text }, details.status);
  return (
    <Card style={styles.card}>
      <Text style={styles.title} accessibilityRole="header">Tell rescuers what you need</Text>

      <View style={styles.chips}>
        {chips.map((chip) => {
          const selected = chipIds.includes(chip.id);
          return (
            <Pressable
              key={chip.id}
              onPress={() => setChipIds((prev) => toggleChip(prev, chip.id))}
              style={({ pressed }) => [
                styles.chip,
                selected && styles.chipSelected,
                pressed && styles.pressed,
              ]}
              accessibilityRole="checkbox"
              accessibilityState={{ checked: selected }}
              accessibilityLabel={chip.label}
            >
              {selected ? <Ionicons name="checkmark" size={16} color={colors.primary} /> : null}
              <Text style={[styles.chipText, selected && styles.chipTextSelected]}>{chip.label}</Text>
            </Pressable>
          );
        })}
      </View>

      <Text style={styles.inputLabel}>Describe what you need (optional)</Text>
      <TextInput
        value={text}
        onChangeText={setText}
        maxLength={SOS_DESCRIPTION_MAX}
        multiline
        style={styles.input}
        accessibilityLabel="Describe what you need (optional)"
        accessibilityHint={`Up to ${SOS_DESCRIPTION_MAX} letters`}
      />
      <Text
        style={styles.counter}
        accessibilityLabel={`${text.length} of ${SOS_DESCRIPTION_MAX} letters used`}
      >
        {text.length}/{SOS_DESCRIPTION_MAX}
      </Text>
      <Text style={styles.meta}>Rescuers and barangay officials can read this.</Text>

      <View style={styles.buttons}>
        <Pressable
          onPress={handleSend}
          disabled={!canSend}
          style={({ pressed }) => [
            styles.primaryButton,
            !canSend && styles.disabled,
            pressed && canSend && styles.pressed,
          ]}
          accessibilityRole="button"
          accessibilityLabel="Send details"
          accessibilityState={{ disabled: !canSend }}
          accessibilityHint={canSend ? undefined : 'Pick a need or type a description first'}
        >
          <Ionicons name="send-outline" size={18} color={colors.textOnPrimary} />
          <Text style={styles.primaryButtonText}>Send details</Text>
        </Pressable>
        <Pressable
          onPress={handleSkip}
          style={({ pressed }) => [styles.skipButton, pressed && styles.pressed]}
          accessibilityRole="button"
          accessibilityLabel="Skip"
        >
          <Text style={styles.skipButtonText}>Skip</Text>
        </Pressable>
      </View>
    </Card>
  );
}

function createStyles(scale: number) {
  const type = scaleTypography(typography, scale);
  return StyleSheet.create({
    card: { gap: 10 },
    eyebrow: type.eyebrow,
    meta: { ...type.meta, lineHeight: scaleFont(18, scale) },
    title: {
      fontFamily: 'Inter_700Bold',
      fontSize: scaleFont(16, scale),
      color: colors.textPrimary,
    },
    chips: { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
    chip: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 6,
      minHeight: 44,
      paddingHorizontal: 14,
      paddingVertical: 8,
      borderRadius: 22,
      borderWidth: 1,
      borderColor: colors.border,
      backgroundColor: colors.inactiveBg,
      maxWidth: '100%',
    },
    chipSelected: {
      borderWidth: 2,
      borderColor: colors.primary,
      backgroundColor: colors.primaryLight,
    },
    chipText: {
      fontFamily: 'Inter_500Medium',
      fontSize: scaleFont(14, scale),
      color: colors.textPrimary,
      flexShrink: 1,
    },
    chipTextSelected: { fontFamily: 'Inter_700Bold', color: colors.primary },
    inputLabel: {
      fontFamily: 'Inter_600SemiBold',
      fontSize: scaleFont(14, scale),
      color: colors.textPrimary,
      marginTop: 4,
    },
    input: {
      ...type.body,
      minHeight: 88,
      borderWidth: 1,
      borderColor: colors.border,
      borderRadius: 12,
      paddingHorizontal: 12,
      paddingVertical: 10,
      backgroundColor: colors.surface,
      textAlignVertical: 'top',
    },
    counter: { ...type.meta, alignSelf: 'flex-end' },
    buttons: { flexDirection: 'row', flexWrap: 'wrap', gap: 10, marginTop: 4 },
    primaryButton: {
      flexGrow: 1,
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'center',
      gap: 8,
      minHeight: 48,
      paddingHorizontal: 16,
      borderRadius: 12,
      backgroundColor: colors.primary,
    },
    primaryButtonText: {
      color: colors.textOnPrimary,
      fontFamily: 'Inter_700Bold',
      fontSize: scaleFont(15, scale),
      flexShrink: 1,
    },
    skipButton: {
      flexGrow: 1,
      alignItems: 'center',
      justifyContent: 'center',
      minHeight: 48,
      paddingHorizontal: 16,
      borderRadius: 12,
      borderWidth: 1,
      borderColor: colors.border,
      backgroundColor: colors.surface,
    },
    skipButtonText: {
      color: colors.textSecondary,
      fontFamily: 'Inter_600SemiBold',
      fontSize: scaleFont(15, scale),
    },
    secondaryButton: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'center',
      gap: 8,
      minHeight: 48,
      paddingHorizontal: 16,
      borderRadius: 12,
      borderWidth: 1,
      borderColor: '#F5C5C5',
      backgroundColor: '#FDECEC',
    },
    secondaryButtonText: {
      color: colors.primary,
      fontFamily: 'Inter_600SemiBold',
      fontSize: scaleFont(15, scale),
      flexShrink: 1,
    },
    summary: {
      fontFamily: 'Inter_600SemiBold',
      fontSize: scaleFont(15, scale),
      color: colors.textPrimary,
    },
    statusRow: { flexDirection: 'row', alignItems: 'center', gap: 6, flexWrap: 'wrap' },
    statusText: {
      fontFamily: 'Inter_600SemiBold',
      fontSize: scaleFont(14, scale),
      flexShrink: 1,
    },
    disabled: { opacity: 0.45 },
    pressed: { opacity: 0.75 },
  });
}
