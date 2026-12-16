import React from 'react';
import { Text, TouchableOpacity } from 'react-native';
import { LifeBuoy } from 'lucide-react-native';
import { BACKUP_BUTTON_TEXT, type BackupButtonState } from '../services/backupRules';
import { BACKUP_COLORS, useBackupStyles } from '../theme/backup';

/** "BACKUP" on both map views: calls other rescuers to come, or shows the own open call. */
export function BackupButton({ state, onPress }: { state: BackupButtonState; onPress: () => void }) {
  const s = useBackupStyles();
  return (
    <TouchableOpacity
      onPress={onPress}
      style={[s.mapBtn, state === 'off' ? null : s.mapBtnOn]}
      accessibilityRole="button"
      accessibilityLabel="Call for backup"
      accessibilityValue={state === 'off' ? undefined : { text: state === 'on' ? 'Your call is open' : 'Not sent yet' }}
    >
      <LifeBuoy size={18} color={BACKUP_COLORS.ink} />
      <Text style={s.mapBtnText}>{BACKUP_BUTTON_TEXT[state]}</Text>
    </TouchableOpacity>
  );
}
