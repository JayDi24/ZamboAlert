import React from 'react';
import { ActivityIndicator, Text, TouchableOpacity, View } from 'react-native';
import type { BackupAction, BackupCall } from '../services/backupCalls';
import {
  callerDistanceText,
  callerOfflineText,
  cardButtonLabel,
  cardButtons,
  cardTitle,
  comingText,
  isRescuerSos,
  joinBlock,
  reasonLabel,
  type CardButton,
  type JoinSituation,
} from '../services/backupRules';
import type { LatLng } from '../services/navigation';
import { BACKUP_COLORS, useBackupStyles } from '../theme/backup';

/** The button each answer to the server was sent with. */
const ACTION_OF: Partial<Record<CardButton, BackupAction>> = { join: 'join', arrived: 'arrived', leave: 'leave' };

/**
 * Another rescuer's backup call, above the content of every tab: who needs
 * what and how far away, with "I'm coming"; or, once this rescuer is going,
 * the way to the caller. One card at a time; "+2 more" opens the list.
 */
export function BackupCard({
  call,
  moreCount,
  me,
  situation,
  busy,
  stale,
  onButton,
  onShowMore,
}: {
  call: BackupCall;
  moreCount: number;
  me: LatLng | null;
  situation: JoinSituation;
  /** The answer being sent. */
  busy: { id: string; action: BackupAction } | null;
  /** How old the list is while there is no connection, else null. */
  stale: string | null;
  onButton: (button: CardButton, call: BackupCall) => void;
  onShowMore: () => void;
}) {
  const s = useBackupStyles();
  const going = call.myState !== null;
  const blocked = going ? null : joinBlock(call, situation);
  const offline = callerOfflineText(call, Date.now());
  const sos = isRescuerSos(call);
  const what = sos ? 'rescuer SOS' : 'backup call';

  return (
    <View style={[s.card, sos ? s.cardSos : null]}>
      <View style={s.cardTitleRow}>
        <Text style={[s.cardTitle, sos ? s.cardTitleSos : null]} accessibilityRole="header" accessibilityLiveRegion="polite">
          {cardTitle(call)}
        </Text>
        <Text style={s.cardDistance}>{callerDistanceText(me, call)}</Text>
      </View>
      <Text style={s.cardLine}>
        {sos
          ? `${call.caller.name} is trapped or hurt · ${comingText(call)}`
          : `${call.caller.name} · ${reasonLabel(call.reason)} · ${comingText(call)}`}
      </Text>
      {call.note ? <Text style={s.cardNote} numberOfLines={2}>{`“${call.note}”`}</Text> : null}
      {offline ? <Text style={s.cardSmall}>{offline}</Text> : null}
      {blocked ? <Text style={s.cardSmall}>{blocked}</Text> : null}
      {stale ? <Text style={s.cardSmall}>{stale}. Answering needs a connection.</Text> : null}
      <View style={s.cardButtons}>
        {cardButtons(call, situation).map((button, i) => {
          const label = cardButtonLabel(button, call);
          const sending = busy !== null && busy.id === call.id && busy.action === ACTION_OF[button];
          // Showing the route and putting the card away need no server.
          const disabled = busy !== null && ACTION_OF[button] !== undefined;
          const primary = i === 0 && button !== 'notNow' && button !== 'leave';
          return (
            <TouchableOpacity
              key={button}
              onPress={() => onButton(button, call)}
              disabled={disabled}
              style={[
                s.btn,
                s.grow,
                primary ? (sos ? s.btnSos : s.btnPrimary) : s.btnOutline,
                disabled ? s.disabled : null,
              ]}
              accessibilityRole="button"
              accessibilityLabel={`${label}, ${what} from ${call.caller.name}`}
              accessibilityState={{ disabled, busy: sending }}
            >
              {sending ? (
                <ActivityIndicator size="small" color={primary ? BACKUP_COLORS.onFill : BACKUP_COLORS.ink} />
              ) : null}
              <Text style={[s.btnText, primary ? s.btnTextOnFill : null]}>{label}</Text>
            </TouchableOpacity>
          );
        })}
        {moreCount > 0 ? (
          <TouchableOpacity
            onPress={onShowMore}
            style={[s.btn, s.btnOutline]}
            accessibilityRole="button"
            accessibilityLabel={`${moreCount} more ${moreCount === 1 ? 'call' : 'calls'} for help`}
          >
            <Text style={s.btnText}>+{moreCount} more</Text>
          </TouchableOpacity>
        ) : null}
      </View>
    </View>
  );
}
