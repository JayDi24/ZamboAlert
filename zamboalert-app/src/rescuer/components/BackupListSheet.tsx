import React from 'react';
import { Text, TouchableOpacity, View } from 'react-native';
import type { BackupCall } from '../services/backupCalls';
import { callerDistanceText, comingText, isRescuerSos, reasonLabel } from '../services/backupRules';
import type { LatLng } from '../services/navigation';
import { useBackupStyles } from '../theme/backup';
import { BackupSheetFrame } from './BackupSheetFrame';

/** Every backup call that is shown, behind "+2 more" on the card; picking one shows its card. */
export function BackupListSheet({
  calls,
  me,
  onPick,
  onClose,
}: {
  calls: BackupCall[];
  me: LatLng | null;
  onPick: (id: string) => void;
  onClose: () => void;
}) {
  const s = useBackupStyles();
  return (
    <BackupSheetFrame title="Calls for help" onClose={onClose}>
      <View>
        {calls.map((call) => (
          <TouchableOpacity
            key={call.id}
            onPress={() => onPick(call.id)}
            style={s.listRow}
            accessibilityRole="button"
            accessibilityHint={isRescuerSos(call) ? 'Shows this rescuer SOS' : 'Shows this backup call'}
          >
            <View style={s.cardTitleRow}>
              <Text style={[s.listTitle, isRescuerSos(call) ? s.cardTitleSos : null]}>{call.caller.name}</Text>
              <Text style={s.cardDistance}>{callerDistanceText(me, call)}</Text>
            </View>
            <Text style={s.cardLine}>
              {reasonLabel(call.reason)} · {comingText(call)}
              {call.myState ? ' · You are going' : ''}
            </Text>
          </TouchableOpacity>
        ))}
      </View>
    </BackupSheetFrame>
  );
}
