import React, { useState } from 'react';
import { View, Text, TouchableOpacity, StyleSheet } from 'react-native';
import { CircleHelp, HeartPulse, ShieldCheck, TriangleAlert } from 'lucide-react-native';
import { styles } from '../theme/styles';

type StatusKey = 'safe' | 'injured' | 'trapped' | 'lost or unable to move';

const OPTIONS: { key: StatusKey; label: string; hint: string; color: string; Icon: typeof ShieldCheck }[] = [
  { key: 'safe', label: 'Safe', hint: 'Out of danger · closes this SOS', color: '#15803d', Icon: ShieldCheck },
  { key: 'injured', label: 'Injured', hint: 'Needs medical care', color: '#d97706', Icon: HeartPulse },
  { key: 'trapped', label: 'Trapped', hint: 'Cannot get out', color: '#dc2626', Icon: TriangleAlert },
  { key: 'lost or unable to move', label: "Lost / can't move", hint: 'Missing or immobile', color: '#475569', Icon: CircleHelp },
];

/**
 * Asks how a victim is once the rescuer reaches them. A live SOS gets Safe,
 * Injured or Trapped; Safe asks to confirm, since it closes the SOS. A victim
 * logged on this phone also gets the fourth Log tab condition.
 */
export function VictimStatusModal({
  name,
  situation,
  isSos,
  onPick,
  onClose,
}: {
  name: string;
  situation: string | null | undefined;
  /** A live SOS (3 choices, Safe closes it) rather than a victim logged on this phone. */
  isSos: boolean;
  onPick: (status: StatusKey) => void;
  onClose: () => void;
}) {
  const [confirmSafe, setConfirmSafe] = useState(false);
  const options = isSos ? OPTIONS.slice(0, 3) : OPTIONS;

  if (confirmSafe) {
    return (
      <View style={styles.modalOverlay}>
        <View style={styles.modalContent}>
          <Text style={styles.modalTitle}>Mark {name} safe and close this SOS?</Text>
          <View style={s.confirmRow}>
            <TouchableOpacity
              onPress={() => setConfirmSafe(false)}
              style={s.backBtn}
              accessibilityRole="button"
            >
              <Text style={s.backText}>Back</Text>
            </TouchableOpacity>
            <TouchableOpacity
              onPress={() => onPick('safe')}
              style={s.closeSosBtn}
              accessibilityRole="button"
            >
              <Text style={s.closeSosText}>Close SOS</Text>
            </TouchableOpacity>
          </View>
        </View>
      </View>
    );
  }

  return (
    <View style={styles.modalOverlay}>
      <View style={styles.modalContent}>
        <Text style={styles.modalTitle}>How is {name}?</Text>
        <Text style={styles.modalSubtitle}>Pick their condition now that you have reached them.</Text>

        {options.map(({ key, label, hint, color, Icon }) => {
          const current = situation === key;
          const text = current ? '#ffffff' : '#111827';
          return (
            <TouchableOpacity
              key={key}
              onPress={() => (key === 'safe' && isSos ? setConfirmSafe(true) : onPick(key))}
              style={[s.tile, { borderColor: color, backgroundColor: current ? color : '#ffffff' }]}
              accessibilityRole="button"
              accessibilityState={{ selected: current }}
              accessibilityLabel={`${label}: ${isSos || key !== 'safe' ? hint : 'Out of danger'}`}
            >
              <Icon size={24} color={current ? '#ffffff' : color} strokeWidth={2.4} />
              <View style={{ flex: 1 }}>
                <Text style={[s.tileLabel, { color: text }]}>{label}</Text>
                <Text style={[s.tileHint, { color: current ? 'rgba(255,255,255,0.85)' : '#6b7280' }]}>
                  {isSos || key !== 'safe' ? hint : 'Out of danger'}
                </Text>
              </View>
            </TouchableOpacity>
          );
        })}

        <TouchableOpacity onPress={onClose} style={s.cancelLink} accessibilityRole="button">
          <Text style={s.cancelText}>Cancel</Text>
        </TouchableOpacity>
      </View>
    </View>
  );
}

const s = StyleSheet.create({
  tile: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    minHeight: 64,
    paddingHorizontal: 16,
    paddingVertical: 12,
    borderRadius: 12,
    borderWidth: 2,
    marginBottom: 10,
  },
  tileLabel: { fontSize: 16, fontWeight: '800' },
  tileHint: { fontSize: 12, marginTop: 2 },
  cancelLink: { alignSelf: 'center', paddingVertical: 10, paddingHorizontal: 16, marginTop: 2 },
  cancelText: { fontSize: 14, fontWeight: '600', color: '#6b7280', textDecorationLine: 'underline' },
  confirmRow: { flexDirection: 'row', gap: 8, marginTop: 12 },
  backBtn: {
    flex: 1,
    height: 44,
    borderRadius: 10,
    borderWidth: 1,
    borderColor: '#d1d5db',
    backgroundColor: '#ffffff',
    alignItems: 'center',
    justifyContent: 'center',
  },
  backText: { fontSize: 14, fontWeight: '600', color: '#374151' },
  closeSosBtn: {
    flex: 1,
    height: 44,
    borderRadius: 10,
    backgroundColor: '#15803d',
    alignItems: 'center',
    justifyContent: 'center',
  },
  closeSosText: { fontSize: 14, fontWeight: '700', color: '#ffffff' },
});
