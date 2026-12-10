import React, { useMemo, useState } from 'react';
import { View, Text, TouchableOpacity, TextInput, Image, StyleSheet, ScrollView } from 'react-native';
import {
  Bluetooth,
  Check,
  CircleHelp,
  CloudCheck,
  CloudOff,
  HeartPulse,
  History,
  Info,
  MapPin,
  MapPinOff,
  Minus,
  Plus,
  Radio,
  ShieldCheck,
  TriangleAlert,
  UserRound,
  Users,
} from 'lucide-react-native';
import { useToast } from '../context/ToastContext';
import { RescuerLogPayload } from '../services/rescuerLogs';
import { Mono } from '../components/SharedUI';
import { situationColors, logTypeColors } from '../assets/displayConfig';
import { colors } from '../../theme/colors';
import { DISASTERS, DisasterKey } from '../../theme/disasters';
import { sameSosCitizen } from '../../services/sosBeacon';

export interface VictimItem {
  id: string;
  label: string;
  situation: 'safe' | 'injured' | 'trapped' | 'lost or unable to move';
  disasterType?: string;
  floor?: number;
  distance?: number;
  bearing?: number;
}

/** A live SOS the rescuer can log a status for. */
export interface SosPick {
  id: string;
  label: string;
  /** Citizen name (or the label when the SOS has none). */
  name: string;
  matchName: string | null;
  matchType: string | null;
  /** "SOS" until a rescuer checks them, else one of the conditions. */
  situation: string;
  disasterType: string;
}

export interface LogEntry {
  id: string;
  time: string;
  type: string;
  message: string;
}

export interface LogViewProps {
  log: LogEntry[];
  onAddLog: (
    type: string,
    message: string,
    showToast?: boolean,
    toastTitle?: string,
    toastDesc?: string
  ) => void;
  victims: VictimItem[];
  /** Live SOS citizens; a status logged for one goes through `onRecordSosStatus`. */
  sosVictims?: SosPick[];
  /** Records a status for a live SOS (one log; Safe closes the SOS). */
  onRecordSosStatus?: (
    id: string,
    status: Situation,
    extra: { notes?: string; disasterType?: string },
  ) => void;
  onUpdateVictimSituation: (
    id: string,
    newSituation: string,
    newDisaster?: string,
    coords?: { lat: number; lng: number } | null,
  ) => void;
  onAddNewVictim: (
    label: string,
    situation: string,
    disaster?: string,
    coords?: { lat: number; lng: number } | null,
  ) => string;
  /** Rescuer's live phone GPS; used as the victim's location when logging. */
  rescuerCoords?: { lat: number; lng: number; accuracy: number | null } | null;
  /** Saves the log on the phone and sends it to the dashboard (now or once online). */
  onSubmitLog?: (payload: RescuerLogPayload) => Promise<'sent' | 'queued'>;
  /** Logs saved on the phone that have not reached the dashboard yet. */
  unsentLogCount?: number;
}

type Situation = VictimItem['situation'];
type DisasterName = 'Flood' | 'Landslide' | 'Earthquake';
type Mode = 'victim' | 'casualty';
type HistoryFilter = 'all' | 'victim' | 'alert' | 'network' | 'system';

// Ordered by urgency; laid out as a 2 x 2 grid. Each has an icon and words, so
// the choice never depends on color alone.
const CONDITIONS: { key: Situation; label: string; hint: string; Icon: typeof TriangleAlert }[] = [
  { key: 'trapped', label: 'Trapped', hint: 'Cannot get out', Icon: TriangleAlert },
  { key: 'injured', label: 'Injured', hint: 'Needs medical care', Icon: HeartPulse },
  { key: 'lost or unable to move', label: "Lost / can't move", hint: 'Missing or immobile', Icon: CircleHelp },
  { key: 'safe', label: 'Safe', hint: 'No help needed', Icon: ShieldCheck },
];

const DISASTER_OPTIONS: { name: DisasterName; key: DisasterKey }[] = [
  { name: 'Flood', key: 'flood' },
  { name: 'Landslide', key: 'landslide' },
  { name: 'Earthquake', key: 'earthquake' },
];

const HISTORY_FILTERS: { key: HistoryFilter; label: string; types: string[] }[] = [
  { key: 'all', label: 'All', types: [] },
  { key: 'victim', label: 'Victims', types: ['victim'] },
  { key: 'alert', label: 'Alerts', types: ['alert'] },
  { key: 'network', label: 'Network', types: ['ble', 'mesh'] },
  { key: 'system', label: 'System', types: ['system'] },
];

const LOG_ICONS: Record<string, typeof Info> = {
  victim: UserRound,
  alert: TriangleAlert,
  ble: Bluetooth,
  mesh: Radio,
  system: Info,
};

const URGENCY: Record<string, number> = { trapped: 0, 'lost or unable to move': 1, injured: 2, safe: 3 };

function conditionLabel(key: string) {
  if (key === 'SOS') return 'SOS · not checked';
  return CONDITIONS.find((c) => c.key === key)?.label ?? key;
}

const isCondition = (key: string): key is Situation => CONDITIONS.some((c) => c.key === key);

// Chip colour for a situation; an unchecked SOS shows red.
const chipColor = (key: string) =>
  isCondition(key) ? situationColors[key].bg : situationColors.trapped.bg;

/**
 * The live SOS a typed name refers to: its label or name exactly, else (from
 * 3 letters) the one SOS whose short beacon name matches.
 */
function findSos(text: string, list: SosPick[]): SosPick | undefined {
  const t = text.trim().toLowerCase();
  if (!t) return undefined;
  const exact = list.find(
    (v) => v.label.toLowerCase() === t || v.name.toLowerCase() === t || v.id.toLowerCase() === t,
  );
  if (exact || t.length < 3) return exact;
  // Only when one SOS fits: with several, a status (Safe closes it) could land on the wrong citizen.
  const hits = list.filter((v) => sameSosCitizen(text, null, v.matchName, v.matchType));
  return hits.length === 1 ? hits[0] : undefined;
}

/** Translucent version of a #rrggbb color, for soft backgrounds. */
function tint(hex: string, alpha: number) {
  const a = Math.round(alpha * 255).toString(16).padStart(2, '0');
  return `${hex}${a}`;
}

export function LogView({
  log,
  onAddLog,
  victims,
  sosVictims = [],
  onRecordSosStatus,
  onUpdateVictimSituation,
  onAddNewVictim,
  rescuerCoords,
  onSubmitLog,
  unsentLogCount = 0,
}: LogViewProps) {
  const [mode, setMode] = useState<Mode>('victim');

  // Casualty state
  const [casualtyCount, setCasualtyCount] = useState('');
  const [disasterType, setDisasterType] = useState<DisasterName | ''>('');

  // Victim state
  const [victimLabel, setVictimLabel] = useState('');
  const [victimSituation, setVictimSituation] = useState<Situation | ''>('');
  const [victimDisaster, setVictimDisaster] = useState<DisasterName | ''>('');
  const [logNotes, setLogNotes] = useState('');

  const [historyFilter, setHistoryFilter] = useState<HistoryFilter>('all');

  const toast = useToast();

  const hasGps =
    !!rescuerCoords && Number.isFinite(rescuerCoords.lat) && Number.isFinite(rescuerCoords.lng);
  const gpsText = hasGps
    ? rescuerCoords?.accuracy != null && Number.isFinite(rescuerCoords.accuracy)
      ? `GPS ±${Math.round(rescuerCoords.accuracy)} m`
      : 'GPS on'
    : 'No GPS fix';

  const trimmedLabel = victimLabel.trim();
  const matchedVictim = trimmedLabel
    ? victims.find(
        (v) =>
          v.label.toLowerCase() === trimmedLabel.toLowerCase() ||
          v.id.toLowerCase() === trimmedLabel.toLowerCase()
      )
    : undefined;
  // A live SOS (only when no logged victim has this name).
  const matchedSos = !matchedVictim && onRecordSosStatus ? findSos(trimmedLabel, sosVictims) : undefined;

  // Live SOS first, then known victims most urgent first, for one-tap selection.
  const quickVictims = useMemo(
    () => [
      ...sosVictims.map((v) => ({ kind: 'sos' as const, id: v.id, label: v.label, situation: v.situation, sos: v })),
      ...[...victims]
        .filter((v) => v.label)
        .sort((a, b) => (URGENCY[a.situation] ?? 9) - (URGENCY[b.situation] ?? 9))
        .map((v) => ({ kind: 'victim' as const, id: v.id, label: v.label, situation: v.situation as string, victim: v })),
    ].slice(0, 12),
    [victims, sosVictims]
  );

  const filteredLog = useMemo(() => {
    const f = HISTORY_FILTERS.find((h) => h.key === historyFilter);
    if (!f || f.types.length === 0) return log;
    return log.filter((entry) => f.types.includes(entry.type));
  }, [log, historyFilter]);

  // Saved on the phone first, then sent so it shows in the web dashboard's
  // Reports & Analytics. Offline, it waits and is sent once a signal returns.
  const syncToAdmin = async (payload: RescuerLogPayload) => {
    if (!onSubmitLog) return;
    const result = await onSubmitLog(payload);
    if (result === 'queued') {
      toast.info('Saved on this phone', {
        description: 'Not sent to the dashboard yet. It will be sent when the phone reconnects.',
      });
    }
  };

  const pickVictim = (v: VictimItem) => {
    setVictimLabel(v.label);
    setVictimSituation(v.situation);
    setVictimDisaster(
      (DISASTER_OPTIONS.find((d) => d.key === (v.disasterType || '').toLowerCase())?.name as DisasterName) || ''
    );
  };

  const pickSos = (v: SosPick) => {
    setVictimLabel(v.label);
    setVictimSituation(isCondition(v.situation) ? v.situation : '');
    setVictimDisaster(
      (DISASTER_OPTIONS.find((d) => d.key === (v.disasterType || '').toLowerCase())?.name as DisasterName) || ''
    );
  };

  const onLabelChange = (text: string) => {
    setVictimLabel(text);
    const found = victims.find(
      (v) =>
        v.label.toLowerCase() === text.trim().toLowerCase() ||
        v.id.toLowerCase() === text.trim().toLowerCase()
    );
    if (found) pickVictim({ ...found, label: text });
  };

  const parsedCount = /^\d+$/.test(casualtyCount.trim()) ? parseInt(casualtyCount, 10) : NaN;
  const casualtyReady = !!disasterType && Number.isInteger(parsedCount) && parsedCount >= 0;
  const victimReady = !!trimmedLabel && !!victimSituation;

  const stepCount = (delta: number) => {
    const current = Number.isInteger(parsedCount) ? parsedCount : 0;
    setCasualtyCount(String(Math.max(0, current + delta)));
  };

  const handleCasualtyLog = () => {
    if (!casualtyReady) return;
    void syncToAdmin({
      log_type: 'casualty_count',
      disaster_type: disasterType,
      casualty_count: parsedCount,
      message: `Casualties recorded for ${disasterType}: ${parsedCount}`,
    });
    onAddLog(
      'alert',
      `Casualties recorded for ${disasterType}: ${parsedCount}`,
      true,
      'Casualties Recorded',
      `Successfully logged ${parsedCount} casualties for ${disasterType}.`
    );
    setCasualtyCount('');
    setDisasterType('');
  };

  const resetVictimForm = () => {
    setVictimLabel('');
    setVictimSituation('');
    setVictimDisaster('');
    setLogNotes('');
  };

  const handleVictimLog = () => {
    if (!victimReady || !victimSituation) return;

    // A live SOS: one log through the SOS path (Safe also closes the SOS).
    if (matchedSos && onRecordSosStatus) {
      onRecordSosStatus(matchedSos.id, victimSituation, {
        notes: logNotes.trim() || undefined,
        disasterType: victimDisaster || undefined,
      });
      resetVictimForm();
      return;
    }

    const label = trimmedLabel.toUpperCase();
    const situation = victimSituation;
    const disaster = victimDisaster || '';

    // The rescuer is at the victim when logging, so use the phone's GPS as the victim's location.
    const coords = hasGps && rescuerCoords ? { lat: rescuerCoords.lat, lng: rescuerCoords.lng } : null;

    let isNew = false;
    if (matchedVictim) {
      onUpdateVictimSituation(matchedVictim.id, situation, disaster, coords);
    } else {
      onAddNewVictim(label, situation, disaster, coords);
      isNew = true;
    }

    let msg = isNew ? `New victim registered: ${label}` : `Victim status update for ${label}`;
    msg += ` · Status: ${situation.toUpperCase()}`;
    if (disaster) msg += ` · Disaster Area: ${disaster.toUpperCase()}`;
    if (logNotes.trim()) msg += ` · Note: ${logNotes.trim()}`;

    void syncToAdmin({
      log_type: 'victim_update',
      victim_label: label,
      victim_status: situation,
      disaster_type: disaster || undefined,
      notes: logNotes.trim() || undefined,
      latitude: coords?.lat,
      longitude: coords?.lng,
      message: msg,
    });

    onAddLog(
      'victim',
      msg,
      true,
      isNew ? 'Victim Registered' : 'Victim Updated',
      isNew
        ? coords
          ? `Recorded ${label} at your current GPS position.`
          : `Recorded ${label}. No phone GPS fix yet, so it won't appear on the map.`
        : `Updated ${label}: ${conditionLabel(situation)}.`
    );

    resetVictimForm();
  };

  const renderDisasterChips = (value: DisasterName | '', onChange: (d: DisasterName | '') => void, optional: boolean) => (
    <View style={s.chipRow}>
      {DISASTER_OPTIONS.map(({ name, key }) => {
        const d = DISASTERS[key];
        const active = value === name;
        return (
          <TouchableOpacity
            key={name}
            onPress={() => onChange(active && optional ? '' : name)}
            style={[s.disasterChip, active && { backgroundColor: d.color, borderColor: d.color }]}
            accessibilityRole="radio"
            accessibilityState={{ selected: active }}
            accessibilityLabel={name}
          >
            <Image
              source={d.image}
              style={[s.disasterIcon, { tintColor: active ? colors.textOnPrimary : d.color }]}
              accessibilityIgnoresInvertColors
            />
            <Text style={[s.disasterChipText, active && { color: colors.textOnPrimary }]}>{name}</Text>
          </TouchableOpacity>
        );
      })}
    </View>
  );

  const renderVictimForm = () => (
    <View>
      {/* 1. Who */}
      <StepLabel n={1} title="Who are you logging?" />
      <TextInput
        style={s.input}
        placeholder="Victim name or ID (e.g. JUAN or V-003)"
        placeholderTextColor={colors.textMuted}
        autoCapitalize="characters"
        value={victimLabel}
        onChangeText={onLabelChange}
        accessibilityLabel="Victim name or ID"
      />
      {trimmedLabel ? (
        <Text style={[s.helper, matchedVictim || matchedSos ? { color: colors.statusSelf } : null]}>
          {matchedVictim
            ? `Updating ${matchedVictim.label} · now ${conditionLabel(matchedVictim.situation)}`
            : matchedSos
            ? `Updating SOS from ${matchedSos.name} · now ${conditionLabel(matchedSos.situation)}${
                victimSituation === 'safe' ? ' · Safe closes this SOS' : ''
              }`
            : 'New victim · will be added to your map'}
        </Text>
      ) : null}
      {quickVictims.length > 0 && (
        <ScrollView
          horizontal
          showsHorizontalScrollIndicator={false}
          contentContainerStyle={s.quickRow}
          keyboardShouldPersistTaps="handled"
        >
          {quickVictims.map((v) => {
            const bg = chipColor(v.situation);
            const active = v.kind === 'sos' ? matchedSos?.id === v.id : matchedVictim?.id === v.id;
            return (
              <TouchableOpacity
                key={`${v.kind}-${v.id}`}
                onPress={() => (v.kind === 'sos' ? pickSos(v.sos) : pickVictim(v.victim))}
                style={[s.quickChip, active && { borderColor: bg, backgroundColor: tint(bg, 0.1) }]}
                accessibilityLabel={`Select ${v.label}, ${conditionLabel(v.situation)}`}
              >
                <View style={[s.dot, { backgroundColor: bg }]} />
                <Text style={s.quickChipText} numberOfLines={1}>
                  {v.label}
                </Text>
              </TouchableOpacity>
            );
          })}
        </ScrollView>
      )}

      {/* 2. Condition */}
      <StepLabel n={2} title="Condition" />
      <View style={s.conditionGrid}>
        {CONDITIONS.map(({ key, label, hint, Icon }) => {
          const c = situationColors[key];
          const active = victimSituation === key;
          return (
            <TouchableOpacity
              key={key}
              onPress={() => setVictimSituation(key)}
              style={[
                s.conditionTile,
                { borderColor: active ? c.bg : colors.border },
                active && { backgroundColor: c.bg },
              ]}
              accessibilityRole="radio"
              accessibilityState={{ selected: active }}
              accessibilityLabel={`${label}: ${hint}`}
            >
              <View style={[s.conditionIcon, { backgroundColor: active ? 'rgba(255,255,255,0.22)' : tint(c.bg, 0.12) }]}>
                <Icon size={20} color={active ? colors.textOnPrimary : c.bg} strokeWidth={2.4} />
              </View>
              <View style={{ flex: 1 }}>
                <Text style={[s.conditionLabel, active && { color: colors.textOnPrimary }]} numberOfLines={1}>
                  {label}
                </Text>
                <Text style={[s.conditionHint, active && { color: 'rgba(255,255,255,0.85)' }]} numberOfLines={1}>
                  {hint}
                </Text>
              </View>
              {active && <Check size={16} color={colors.textOnPrimary} strokeWidth={3} />}
            </TouchableOpacity>
          );
        })}
      </View>

      {/* 3. Details */}
      <StepLabel n={3} title="Disaster" optional />
      {renderDisasterChips(victimDisaster, setVictimDisaster, true)}

      <StepLabel n={4} title="Notes" optional />
      <TextInput
        style={[s.input, s.notes]}
        placeholder="e.g. Found on 2nd floor, stable, given first aid."
        placeholderTextColor={colors.textMuted}
        multiline
        numberOfLines={3}
        value={logNotes}
        onChangeText={setLogNotes}
        accessibilityLabel="Notes"
      />

      <View style={[s.gpsNote, !hasGps && s.gpsNoteWarn]}>
        {hasGps ? (
          <MapPin size={14} color={colors.successText} />
        ) : (
          <MapPinOff size={14} color={colors.warningText} />
        )}
        <Text style={[s.gpsNoteText, !hasGps && { color: colors.warningText }]}>
          {hasGps
            ? `Your location (${gpsText}) is saved as the victim's position.`
            : "No GPS fix: the report is sent, but the victim won't show on the map."}
        </Text>
      </View>

      <SubmitButton
        disabled={!victimReady}
        color={victimSituation ? situationColors[victimSituation].bg : colors.primary}
        onPress={handleVictimLog}
        label={
          victimReady
            ? `Log ${trimmedLabel.toUpperCase()} as ${conditionLabel(victimSituation).toUpperCase()}`
            : !trimmedLabel
            ? 'Enter a victim name to continue'
            : 'Pick a condition to continue'
        }
      />
    </View>
  );

  const renderCasualtyForm = () => (
    <View>
      <StepLabel n={1} title="Disaster" />
      {renderDisasterChips(disasterType, setDisasterType, false)}

      <StepLabel n={2} title="Number of casualties" />
      <View style={s.stepper}>
        <TouchableOpacity
          style={s.stepperBtn}
          onPress={() => stepCount(-1)}
          accessibilityLabel="One fewer"
        >
          <Minus size={22} color={colors.textPrimary} />
        </TouchableOpacity>
        <TextInput
          style={s.stepperInput}
          placeholder="0"
          placeholderTextColor={colors.textMuted}
          keyboardType="number-pad"
          value={casualtyCount}
          onChangeText={(t) => setCasualtyCount(t.replace(/[^0-9]/g, ''))}
          accessibilityLabel="Number of casualties"
          maxLength={5}
        />
        <TouchableOpacity
          style={s.stepperBtn}
          onPress={() => stepCount(1)}
          accessibilityLabel="One more"
        >
          <Plus size={22} color={colors.textPrimary} />
        </TouchableOpacity>
      </View>

      <SubmitButton
        disabled={!casualtyReady}
        color={colors.primary}
        onPress={handleCasualtyLog}
        label={
          casualtyReady
            ? `Record ${parsedCount} ${parsedCount === 1 ? 'casualty' : 'casualties'} · ${disasterType}`
            : !disasterType
            ? 'Pick a disaster to continue'
            : 'Enter the number to continue'
        }
      />
    </View>
  );

  return (
    <View style={s.container}>
      {/* Status strip: is everything sent, and is there a GPS fix */}
      <View style={s.statusRow}>
        <View style={[s.statusPill, unsentLogCount > 0 ? s.pillWarn : s.pillOk]}>
          {unsentLogCount > 0 ? (
            <CloudOff size={14} color={colors.warningText} />
          ) : (
            <CloudCheck size={14} color={colors.successText} />
          )}
          <Text style={[s.statusText, { color: unsentLogCount > 0 ? colors.warningText : colors.successText }]} numberOfLines={1}>
            {unsentLogCount > 0
              ? `${unsentLogCount} waiting to send`
              : 'All logs sent'}
          </Text>
        </View>
        <View style={[s.statusPill, hasGps ? s.pillOk : s.pillWarn]}>
          {hasGps ? <MapPin size={14} color={colors.successText} /> : <MapPinOff size={14} color={colors.warningText} />}
          <Text style={[s.statusText, { color: hasGps ? colors.successText : colors.warningText }]} numberOfLines={1}>
            {gpsText}
          </Text>
        </View>
      </View>
      {unsentLogCount > 0 && (
        <Text style={s.statusHelp}>
          Saved on this phone. They are sent to the dashboard automatically when the phone reconnects.
        </Text>
      )}

      {/* Form card */}
      <View style={s.card}>
        <View style={s.segment} accessibilityRole="tablist">
          {([
            { key: 'victim', label: 'Victim update', Icon: UserRound },
            { key: 'casualty', label: 'Casualty count', Icon: Users },
          ] as const).map(({ key, label, Icon }) => {
            const active = mode === key;
            return (
              <TouchableOpacity
                key={key}
                style={[s.segmentBtn, active && s.segmentBtnActive]}
                onPress={() => setMode(key)}
                accessibilityRole="tab"
                accessibilityState={{ selected: active }}
              >
                <Icon size={16} color={active ? colors.primary : colors.textSecondary} />
                <Text style={[s.segmentText, active && s.segmentTextActive]}>{label}</Text>
              </TouchableOpacity>
            );
          })}
        </View>
        <Text style={s.cardIntro}>
          {mode === 'victim'
            ? 'Report how a victim is doing. The dashboard sees it on the map.'
            : 'Record the total casualties you counted for a disaster.'}
        </Text>

        {mode === 'victim' ? renderVictimForm() : renderCasualtyForm()}
      </View>

      {/* History */}
      <View style={s.historyHeader}>
        <History size={16} color={colors.textPrimary} />
        <Text style={s.historyTitle}>Activity</Text>
        <Text style={s.historyCount}>{log.length}</Text>
      </View>
      <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={s.filterRow}>
        {HISTORY_FILTERS.map((f) => {
          const active = historyFilter === f.key;
          const n = f.types.length === 0 ? log.length : log.filter((e) => f.types.includes(e.type)).length;
          return (
            <TouchableOpacity
              key={f.key}
              onPress={() => setHistoryFilter(f.key)}
              style={[s.filterChip, active && s.filterChipActive]}
              accessibilityRole="radio"
              accessibilityState={{ selected: active }}
            >
              <Text style={[s.filterText, active && s.filterTextActive]}>
                {f.label} {n > 0 ? `· ${n}` : ''}
              </Text>
            </TouchableOpacity>
          );
        })}
      </ScrollView>

      <View style={s.list}>
        {filteredLog.length === 0 ? (
          <View style={s.empty}>
            <History size={28} color={colors.textMuted} />
            <Text style={s.emptyTitle}>{log.length === 0 ? 'No activity yet' : 'Nothing in this filter'}</Text>
            <Text style={s.emptyText}>
              {log.length === 0
                ? 'Victim updates, casualty counts and alerts you log will appear here.'
                : 'Try another filter above.'}
            </Text>
          </View>
        ) : (
          filteredLog.map((entry) => {
            const t = logTypeColors[entry.type as keyof typeof logTypeColors] || { label: 'LOG', color: colors.textSecondary };
            const Icon = LOG_ICONS[entry.type] || Info;
            return (
              <View key={entry.id} style={s.logCard}>
                <View style={[s.logAccent, { backgroundColor: t.color }]} />
                <View style={[s.logIcon, { backgroundColor: tint(t.color, 0.1) }]}>
                  <Icon size={16} color={t.color} />
                </View>
                <View style={{ flex: 1 }}>
                  <View style={s.logHeader}>
                    <Text style={[s.logType, { color: t.color }]}>{t.label}</Text>
                    <Mono style={s.logTime}>{entry.time}</Mono>
                  </View>
                  <Text style={s.logMessage}>{entry.message}</Text>
                </View>
              </View>
            );
          })
        )}
      </View>
    </View>
  );
}

function StepLabel({ n, title, optional }: { n: number; title: string; optional?: boolean }) {
  return (
    <View style={s.stepLabel}>
      <View style={s.stepNum}>
        <Text style={s.stepNumText}>{n}</Text>
      </View>
      <Text style={s.stepTitle}>{title}</Text>
      {optional && <Text style={s.optional}>optional</Text>}
    </View>
  );
}

function SubmitButton({
  label,
  onPress,
  disabled,
  color,
}: {
  label: string;
  onPress: () => void;
  disabled: boolean;
  color: string;
}) {
  return (
    <TouchableOpacity
      onPress={onPress}
      disabled={disabled}
      style={[s.submit, { backgroundColor: disabled ? colors.inactiveBg : color }]}
      accessibilityRole="button"
      accessibilityState={{ disabled }}
    >
      <Text style={[s.submitText, disabled && { color: colors.textSecondary }]} numberOfLines={1} adjustsFontSizeToFit>
        {label}
      </Text>
    </TouchableOpacity>
  );
}

const s = StyleSheet.create({
  container: { flexDirection: 'column', gap: 12 },

  statusRow: { flexDirection: 'row', gap: 8 },
  statusPill: {
    flex: 1,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    paddingHorizontal: 12,
    minHeight: 36,
    borderRadius: 18,
    borderWidth: 1,
  },
  pillOk: { backgroundColor: colors.successLight, borderColor: tint(colors.success, 0.3) },
  pillWarn: { backgroundColor: colors.warningLight, borderColor: tint(colors.warning, 0.3) },
  statusText: { fontSize: 12, fontWeight: '700', flexShrink: 1 },
  statusHelp: { fontSize: 12, color: colors.warningText, marginTop: -4, paddingHorizontal: 4 },

  card: {
    backgroundColor: colors.surface,
    borderRadius: 16,
    borderWidth: 1,
    borderColor: colors.border,
    padding: 16,
    shadowColor: '#000',
    shadowOffset: { width: 0, height: 1 },
    shadowOpacity: 0.05,
    shadowRadius: 3,
    elevation: 1,
  },
  segment: { flexDirection: 'row', backgroundColor: colors.inactiveBg, borderRadius: 12, padding: 4, gap: 4 },
  segmentBtn: {
    flex: 1,
    minHeight: 44,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 6,
    borderRadius: 9,
  },
  segmentBtnActive: {
    backgroundColor: colors.surface,
    shadowColor: '#000',
    shadowOffset: { width: 0, height: 1 },
    shadowOpacity: 0.1,
    shadowRadius: 2,
    elevation: 2,
  },
  segmentText: { fontSize: 13, fontWeight: '700', color: colors.textSecondary },
  segmentTextActive: { color: colors.primary },
  cardIntro: { fontSize: 13, color: colors.textSecondary, marginTop: 12, marginBottom: 4, lineHeight: 18 },

  stepLabel: { flexDirection: 'row', alignItems: 'center', gap: 8, marginTop: 16, marginBottom: 8 },
  stepNum: {
    width: 22,
    height: 22,
    borderRadius: 11,
    backgroundColor: colors.textPrimary,
    alignItems: 'center',
    justifyContent: 'center',
  },
  stepNumText: { color: colors.textOnPrimary, fontSize: 12, fontWeight: '800' },
  stepTitle: { fontSize: 14, fontWeight: '800', color: colors.textPrimary },
  optional: { fontSize: 12, color: colors.textMuted, fontWeight: '600' },

  input: {
    backgroundColor: colors.background,
    color: colors.textPrimary,
    paddingHorizontal: 14,
    minHeight: 50,
    borderRadius: 12,
    borderWidth: 1,
    borderColor: colors.border,
    fontSize: 16,
  },
  notes: { minHeight: 80, paddingTop: 12, textAlignVertical: 'top' },
  helper: { fontSize: 12, color: colors.textSecondary, marginTop: 6, fontWeight: '600' },

  quickRow: { gap: 8, paddingTop: 10, paddingRight: 8 },
  quickChip: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    paddingHorizontal: 12,
    minHeight: 40,
    borderRadius: 20,
    borderWidth: 1,
    borderColor: colors.border,
    backgroundColor: colors.surface,
    maxWidth: 160,
  },
  quickChipText: { fontSize: 13, fontWeight: '700', color: colors.textPrimary, flexShrink: 1 },
  dot: { width: 10, height: 10, borderRadius: 5 },

  conditionGrid: { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
  conditionTile: {
    flexBasis: '48%',
    flexGrow: 1,
    minHeight: 64,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    padding: 10,
    borderRadius: 14,
    borderWidth: 1.5,
    backgroundColor: colors.surface,
  },
  conditionIcon: { width: 36, height: 36, borderRadius: 10, alignItems: 'center', justifyContent: 'center' },
  conditionLabel: { fontSize: 14, fontWeight: '800', color: colors.textPrimary },
  conditionHint: { fontSize: 11, color: colors.textSecondary, marginTop: 1 },

  chipRow: { flexDirection: 'row', gap: 8 },
  disasterChip: {
    flex: 1,
    minHeight: 48,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 6,
    borderRadius: 12,
    borderWidth: 1,
    borderColor: colors.border,
    backgroundColor: colors.surface,
    paddingHorizontal: 6,
  },
  disasterIcon: { width: 18, height: 18, resizeMode: 'contain' },
  disasterChipText: { fontSize: 13, fontWeight: '700', color: colors.textPrimary },

  gpsNote: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    marginTop: 14,
    padding: 10,
    borderRadius: 10,
    backgroundColor: colors.successLight,
  },
  gpsNoteWarn: { backgroundColor: colors.warningLight },
  gpsNoteText: { flex: 1, fontSize: 12, color: colors.successText, fontWeight: '600', lineHeight: 16 },

  stepper: { flexDirection: 'row', alignItems: 'center', gap: 10 },
  stepperBtn: {
    width: 56,
    height: 56,
    borderRadius: 14,
    backgroundColor: colors.inactiveBg,
    alignItems: 'center',
    justifyContent: 'center',
  },
  stepperInput: {
    flex: 1,
    height: 56,
    borderRadius: 14,
    borderWidth: 1,
    borderColor: colors.border,
    backgroundColor: colors.background,
    textAlign: 'center',
    fontSize: 26,
    fontWeight: '800',
    color: colors.textPrimary,
  },

  submit: {
    marginTop: 16,
    minHeight: 54,
    borderRadius: 14,
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: 16,
  },
  submitText: { color: colors.textOnPrimary, fontSize: 15, fontWeight: '800', letterSpacing: 0.3 },

  historyHeader: { flexDirection: 'row', alignItems: 'center', gap: 8, marginTop: 4 },
  historyTitle: { fontSize: 16, fontWeight: '800', color: colors.textPrimary },
  historyCount: {
    fontSize: 12,
    fontWeight: '700',
    color: colors.textSecondary,
    backgroundColor: colors.inactiveBg,
    paddingHorizontal: 8,
    paddingVertical: 2,
    borderRadius: 10,
    overflow: 'hidden',
  },
  filterRow: { gap: 8, paddingRight: 8 },
  filterChip: {
    minHeight: 36,
    paddingHorizontal: 14,
    borderRadius: 18,
    borderWidth: 1,
    borderColor: colors.border,
    backgroundColor: colors.surface,
    justifyContent: 'center',
  },
  filterChipActive: { backgroundColor: colors.textPrimary, borderColor: colors.textPrimary },
  filterText: { fontSize: 13, fontWeight: '700', color: colors.textSecondary },
  filterTextActive: { color: colors.textOnPrimary },

  list: { gap: 8 },
  empty: {
    alignItems: 'center',
    padding: 24,
    gap: 6,
    borderRadius: 16,
    borderWidth: 1,
    borderStyle: 'dashed',
    borderColor: colors.border,
    backgroundColor: colors.surface,
  },
  emptyTitle: { fontSize: 14, fontWeight: '800', color: colors.textPrimary },
  emptyText: { fontSize: 12, color: colors.textSecondary, textAlign: 'center', lineHeight: 17 },
  logCard: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    gap: 10,
    backgroundColor: colors.surface,
    borderRadius: 12,
    borderWidth: 1,
    borderColor: colors.border,
    padding: 12,
    paddingLeft: 16,
    overflow: 'hidden',
  },
  logAccent: { position: 'absolute', left: 0, top: 0, bottom: 0, width: 4 },
  logIcon: { width: 32, height: 32, borderRadius: 10, alignItems: 'center', justifyContent: 'center' },
  logHeader: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', marginBottom: 3 },
  logType: { fontSize: 11, fontWeight: '800', letterSpacing: 0.5 },
  logTime: { fontSize: 11, color: colors.textMuted },
  logMessage: { fontSize: 13, color: colors.textPrimary, lineHeight: 19 },
});
