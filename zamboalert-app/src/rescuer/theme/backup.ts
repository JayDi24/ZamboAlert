// Look of everything about backup calls: green. A rescuer SOS (a rescuer who is
// trapped or hurt) is red, like every SOS.
import { useMemo } from 'react';
import { StyleSheet } from 'react-native';
import { scaleFont } from '../../theme/fontScale';
import { useFontScale } from '../../context/FontScaleContext';

export const BACKUP_COLORS = {
  /** Fills; text and icons on it are `onFill` (white: 5:1 contrast). */
  fill: '#15803d',
  onFill: '#ffffff',
  ink: '#111827',
  /** Green text on white or on `pale`. */
  text: '#166534',
  pale: '#f0fdf4',
  done: '#15803d',
};

export const RESCUER_SOS_COLORS = {
  /** Fills; text and icons on it are white (4.8:1 contrast). */
  fill: '#dc2626',
  onFill: '#ffffff',
  /** Red text on white or on `pale`. */
  text: '#b91c1c',
  pale: '#fef2f2',
};

function createStyles(scale: number) {
  const f = (size: number) => scaleFont(size, scale);
  return StyleSheet.create({
    row: { flexDirection: 'row', alignItems: 'center', gap: 8 },
    shrink: { flexShrink: 1 },
    // Buttons: at least 48 dp tall.
    btn: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'center',
      gap: 6,
      minHeight: 48,
      paddingHorizontal: 14,
      paddingVertical: 8,
      borderRadius: 10,
      borderWidth: 1,
    },
    btnPrimary: { backgroundColor: BACKUP_COLORS.fill, borderColor: BACKUP_COLORS.fill },
    btnSos: { backgroundColor: RESCUER_SOS_COLORS.fill, borderColor: RESCUER_SOS_COLORS.fill },
    btnOutline: { backgroundColor: '#ffffff', borderColor: '#9ca3af' },
    btnText: { flexShrink: 1, fontSize: f(14), fontWeight: '700', color: BACKUP_COLORS.ink, textAlign: 'center' },
    /** On `btnPrimary` or `btnSos`. */
    btnTextOnFill: { color: BACKUP_COLORS.onFill },
    disabled: { opacity: 0.5 },
    grow: { flexGrow: 1 },
    // Card above the tabs' content.
    card: {
      paddingHorizontal: 16,
      paddingVertical: 10,
      gap: 4,
      backgroundColor: BACKUP_COLORS.pale,
      borderLeftWidth: 6,
      borderLeftColor: BACKUP_COLORS.fill,
      borderBottomWidth: 1,
      borderBottomColor: 'rgba(0,0,0,0.08)',
    },
    cardSos: { backgroundColor: RESCUER_SOS_COLORS.pale, borderLeftColor: RESCUER_SOS_COLORS.fill },
    cardTitleRow: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 12 },
    cardTitle: { flexShrink: 1, fontSize: f(13), fontWeight: 'bold', color: BACKUP_COLORS.text },
    cardTitleSos: { color: RESCUER_SOS_COLORS.text },
    cardDistance: { fontSize: f(13), fontWeight: 'bold', color: BACKUP_COLORS.ink },
    cardLine: { fontSize: f(13), color: BACKUP_COLORS.ink },
    cardNote: { fontSize: f(13), fontStyle: 'italic', color: '#374151' },
    cardSmall: { fontSize: f(12), color: '#4b5563' },
    cardButtons: { flexDirection: 'row', flexWrap: 'wrap', gap: 8, marginTop: 4 },
    // Sheets.
    sheet: { maxHeight: '100%', paddingTop: 12, paddingBottom: 20 },
    sheetHeader: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 8 },
    sheetTitle: { flexShrink: 1, fontSize: f(18), fontWeight: 'bold', color: BACKUP_COLORS.ink },
    closeBtn: { width: 48, height: 48, marginRight: -14, alignItems: 'center', justifyContent: 'center' },
    sheetScroll: { flexGrow: 0, flexShrink: 1 },
    sheetBody: { gap: 10, paddingBottom: 12 },
    text: { fontSize: f(13), color: '#4b5563' },
    label: { fontSize: f(14), fontWeight: '600', color: BACKUP_COLORS.ink, marginTop: 4 },
    reasons: { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
    reason: { flexBasis: '46%', flexGrow: 1 },
    stepper: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 8 },
    stepBtn: { width: 48, paddingHorizontal: 0 },
    stepValue: { minWidth: 36, textAlign: 'center', fontSize: f(20), fontWeight: 'bold', color: BACKUP_COLORS.ink },
    input: {
      minHeight: 48,
      maxHeight: 96,
      paddingHorizontal: 12,
      paddingVertical: 10,
      borderRadius: 10,
      borderWidth: 1,
      borderColor: '#9ca3af',
      fontSize: f(15),
      color: BACKUP_COLORS.ink,
      textAlignVertical: 'top',
    },
    counter: { alignSelf: 'flex-end', fontSize: f(12), color: '#4b5563', marginTop: -6 },
    warning: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 8,
      padding: 10,
      borderRadius: 10,
      backgroundColor: BACKUP_COLORS.pale,
      borderWidth: 1,
      borderColor: BACKUP_COLORS.fill,
    },
    warningSos: { backgroundColor: RESCUER_SOS_COLORS.pale, borderColor: RESCUER_SOS_COLORS.fill },
    warningText: { flexShrink: 1, fontSize: f(13), fontWeight: '600', color: BACKUP_COLORS.text },
    sentText: { flexShrink: 1, fontSize: f(15), fontWeight: 'bold', color: BACKUP_COLORS.done },
    listRow: {
      minHeight: 56,
      justifyContent: 'center',
      gap: 2,
      paddingVertical: 8,
      borderTopWidth: 1,
      borderTopColor: 'rgba(0,0,0,0.08)',
    },
    listTitle: { flexShrink: 1, fontSize: f(14), fontWeight: 'bold', color: BACKUP_COLORS.ink },
  });
}

/** The backup styles at the current Text size setting. */
export function useBackupStyles() {
  const { scale } = useFontScale();
  return useMemo(() => createStyles(scale), [scale]);
}
