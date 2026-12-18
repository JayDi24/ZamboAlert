import React, { useEffect, useRef, useState } from 'react';
import { Text, TextInput, TouchableOpacity, View } from 'react-native';
import { Check, Clock, Minus, Plus, TriangleAlert } from 'lucide-react-native';
import {
  BACKUP_REASONS,
  NO_GPS_TEXT,
  PEOPLE_MAX,
  PEOPLE_MIN,
  clampPeople,
  comingText,
  ownStateText,
  reasonLabel,
  responderText,
} from '../services/backupRules';
import type { LatLng } from '../services/navigation';
import { BACKUP_NOTE_MAX, type BackupDraft, type OwnBackupView } from '../services/ownBackupCall';
import { BACKUP_COLORS, RESCUER_SOS_COLORS, useBackupStyles } from '../theme/backup';
import { BackupSheetFrame } from './BackupSheetFrame';

type OwnCall = NonNullable<OwnBackupView['own']>;

function Warning({ text }: { text: string }) {
  const s = useBackupStyles();
  return (
    <View style={s.warning}>
      <TriangleAlert size={18} color={BACKUP_COLORS.text} />
      <Text style={s.warningText}>{text}</Text>
    </View>
  );
}

/**
 * "Call for backup": the form, or while this rescuer has a call, its state and
 * who is coming. `me` is the live GPS position that others will see.
 */
export function BackupSheet({
  view,
  me,
  stale,
  onSend,
  onEnd,
  onClose,
}: {
  view: OwnBackupView;
  me: LatLng | null;
  /** How old the state is while there is no connection, else null. */
  stale: string | null;
  onSend: (draft: Omit<BackupDraft, 'sosId'>) => void;
  onEnd: () => void;
  onClose: () => void;
}) {
  // The call shown here ended (closed by the barangay, or refused): no empty form in its place.
  const shown = useRef(false);
  const hasOwn = view.own !== null;
  useEffect(() => {
    if (shown.current && !hasOwn) onClose();
    shown.current = hasOwn;
  }, [hasOwn]);

  return view.own ? (
    <OwnCallSheet own={view.own} me={me} stale={stale} onEnd={onEnd} onClose={onClose} />
  ) : (
    <BackupForm closePending={view.closePending} hasGps={me !== null} onSend={onSend} onClose={onClose} />
  );
}

function BackupForm({
  closePending,
  hasGps,
  onSend,
  onClose,
}: {
  closePending: boolean;
  hasGps: boolean;
  onSend: (draft: Omit<BackupDraft, 'sosId'>) => void;
  onClose: () => void;
}) {
  const s = useBackupStyles();
  const [reason, setReason] = useState<string | null>(null);
  const [people, setPeople] = useState(PEOPLE_MIN);
  const [note, setNote] = useState('');

  const stepper = (delta: number, label: string, Icon: typeof Plus) => {
    const disabled = clampPeople(people + delta) === people;
    return (
      <TouchableOpacity
        onPress={() => setPeople((n) => clampPeople(n + delta))}
        disabled={disabled}
        style={[s.btn, s.btnOutline, s.stepBtn, disabled ? s.disabled : null]}
        accessibilityRole="button"
        accessibilityLabel={label}
        accessibilityState={{ disabled }}
      >
        <Icon size={20} color={BACKUP_COLORS.ink} />
      </TouchableOpacity>
    );
  };

  return (
    <BackupSheetFrame
      title="CALL FOR BACKUP"
      onClose={onClose}
      endWithKeyboard
      footer={
        <TouchableOpacity
          onPress={() => reason && onSend({ reason, peopleNeeded: people, note })}
          disabled={!reason}
          style={[s.btn, s.btnPrimary, reason ? null : s.disabled]}
          accessibilityRole="button"
          accessibilityState={{ disabled: !reason }}
          accessibilityHint={reason ? undefined : 'Pick why you need help first'}
        >
          <Text style={[s.btnText, s.btnTextOnFill]}>SEND BACKUP CALL</Text>
        </TouchableOpacity>
      }
    >
      <Text style={s.text}>Other rescuers and the barangay will see your location.</Text>
      {hasGps ? null : <Warning text={NO_GPS_TEXT} />}
      {closePending ? (
        <Warning text="Your last backup call may still show for others. Trying to close it." />
      ) : null}

      <Text style={s.label}>Why do you need help?</Text>
      <View style={s.reasons} accessibilityRole="radiogroup">
        {BACKUP_REASONS.map(({ value, label }) => {
          const selected = reason === value;
          return (
            <TouchableOpacity
              key={value}
              onPress={() => setReason(value)}
              style={[s.btn, s.reason, selected ? s.btnPrimary : s.btnOutline]}
              accessibilityRole="radio"
              accessibilityLabel={label}
              accessibilityState={{ checked: selected }}
            >
              {selected ? <Check size={16} color={BACKUP_COLORS.onFill} /> : null}
              <Text style={[s.btnText, selected ? s.btnTextOnFill : null]}>{label}</Text>
            </TouchableOpacity>
          );
        })}
      </View>

      <View style={s.stepper}>
        <Text style={[s.label, s.shrink]}>How many rescuers?</Text>
        <View style={s.row}>
          {stepper(-1, 'Fewer rescuers', Minus)}
          <Text
            style={s.stepValue}
            accessibilityLiveRegion="polite"
            accessibilityLabel={`${people} of at most ${PEOPLE_MAX} rescuers`}
          >
            {people}
          </Text>
          {stepper(1, 'More rescuers', Plus)}
        </View>
      </View>

      <Text style={s.label}>Note (optional)</Text>
      <TextInput
        value={note}
        onChangeText={setNote}
        maxLength={BACKUP_NOTE_MAX}
        multiline
        submitBehavior="blurAndSubmit"
        style={s.input}
        accessibilityLabel="Note (optional)"
        accessibilityHint={`Up to ${BACKUP_NOTE_MAX} letters`}
      />
      <Text style={s.counter} accessibilityLabel={`${note.length} of ${BACKUP_NOTE_MAX} letters used`}>
        {note.length}/{BACKUP_NOTE_MAX}
      </Text>
    </BackupSheetFrame>
  );
}

function OwnCallSheet({
  own,
  me,
  stale,
  onEnd,
  onClose,
}: {
  own: OwnCall;
  me: LatLng | null;
  stale: string | null;
  onEnd: () => void;
  onClose: () => void;
}) {
  const s = useBackupStyles();
  const [confirming, setConfirming] = useState(false);
  const { call } = own;
  const sos = own.kind === 'sos';

  if (confirming) {
    return (
      <BackupSheetFrame
        title={sos ? 'Are you safe now?' : 'End your backup call?'}
        onClose={onClose}
        footer={
          <View style={s.cardButtons}>
            <TouchableOpacity
              onPress={() => setConfirming(false)}
              style={[s.btn, s.btnOutline, s.grow]}
              accessibilityRole="button"
            >
              <Text style={s.btnText}>{sos ? 'No, keep SOS on' : 'Back'}</Text>
            </TouchableOpacity>
            <TouchableOpacity
              onPress={onEnd}
              style={[s.btn, sos ? s.btnSos : s.btnPrimary, s.grow]}
              accessibilityRole="button"
            >
              <Text style={[s.btnText, s.btnTextOnFill]}>{sos ? "Yes, I'm safe: end SOS" : 'End backup call'}</Text>
            </TouchableOpacity>
          </View>
        }
      >
        <Text style={s.text}>
          {call
            ? `${sos ? 'Your SOS' : 'It'} closes for the other rescuers and the barangay.`
            : 'It was not confirmed as sent. It will be removed.'}
        </Text>
      </BackupSheetFrame>
    );
  }

  return (
    <BackupSheetFrame
      title={sos ? 'Your SOS' : 'Your backup call'}
      onClose={onClose}
      footer={
        <TouchableOpacity
          onPress={() => setConfirming(true)}
          style={[s.btn, s.btnOutline]}
          accessibilityRole="button"
        >
          <Text style={s.btnText}>{sos ? "I'M SAFE NOW · END SOS" : 'BACKUP NO LONGER NEEDED'}</Text>
        </TouchableOpacity>
      }
    >
      <View style={call ? s.row : [s.warning, sos ? s.warningSos : null]} accessibilityLiveRegion="polite">
        {call ? <Check size={18} color={BACKUP_COLORS.done} /> : <Clock size={18} color={sos ? RESCUER_SOS_COLORS.text : BACKUP_COLORS.text} />}
        <Text style={call ? s.sentText : [s.warningText, sos ? s.cardTitleSos : null]}>{ownStateText(own)}</Text>
      </View>
      {own.hasPosition || me ? null : <Warning text={NO_GPS_TEXT} />}
      <Text style={s.cardLine}>
        {sos
          ? 'Other rescuers and the barangay see where you are. Stay where you are if it is safe.'
          : `${reasonLabel(own.reason)} · ${own.peopleNeeded} ${own.peopleNeeded === 1 ? 'rescuer' : 'rescuers'} needed`}
      </Text>
      {own.note ? <Text style={s.cardNote}>{`“${own.note}”`}</Text> : null}
      {call ? (
        <View>
          <Text style={s.label}>{comingText(call)}</Text>
          {call.responders.map((r, i) => (
            <View key={r.rescuerId ?? i} style={s.listRow} accessible>
              <Text style={s.listTitle}>{r.name}</Text>
              <View style={s.row}>
                {r.state === 'arrived' ? <Check size={16} color={BACKUP_COLORS.done} /> : null}
                <Text style={[s.cardLine, s.shrink]}>{responderText(me, r)}</Text>
              </View>
            </View>
          ))}
          {stale ? <Text style={s.cardSmall}>{stale}</Text> : null}
        </View>
      ) : null}
    </BackupSheetFrame>
  );
}
