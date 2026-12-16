import React from 'react';
import { Text, View } from 'react-native';
import { Mono } from './SharedUI';
import { useRescuerStyles } from '../theme/styles';
import { levelLabel, type SosLevel } from '../services/sosPriority';
import { needsInMask } from '../../services/sosNeeds';

/** A live SOS's place in the rescue queue, as the lists and cards show it. */
export interface SosQueueInfo {
  /** 1-based place in the queue. */
  rank: number;
  level: SosLevel;
  reasons: string[];
  /** Pinned "Rescue first" by this rescuer. */
  pinned: boolean;
}

/** Level badge colours: CRITICAL red, HIGH amber, NORMAL slate (all filled). */
export const LEVEL_COLORS: Record<SosLevel, { bg: string; text: string }> = {
  critical: { bg: '#ef4444', text: '#ffffff' },
  high: { bg: '#f59e0b', text: '#111827' },
  normal: { bg: '#64748b', text: '#ffffff' },
};

/** The first few reasons as one short line ("Trapped · Waiting 6 min · 180 m away"). */
export function reasonsLine(reasons: string[] | null | undefined, max = 3): string {
  return Array.isArray(reasons) ? reasons.slice(0, max).join(' · ') : '';
}

/** Words for a screen reader: "Number 1 in the rescue queue, critical, pinned rescue first". */
export function queueA11yText(info: SosQueueInfo): string {
  const parts = [`Number ${info.rank} in the rescue queue`, levelLabel(info.level).toLowerCase()];
  if (info.pinned) parts.push('pinned rescue first');
  const why = reasonsLine(info.reasons);
  if (why) parts.push(why);
  return parts.join(', ');
}

/** CRITICAL / HIGH / NORMAL badge. `onRed` adds a white edge so it reads on the red banner. */
export function LevelBadge({ level, onRed = false }: { level: SosLevel; onRed?: boolean }) {
  const styles = useRescuerStyles();
  const colors = LEVEL_COLORS[level] ?? LEVEL_COLORS.normal;
  return (
    <View
      style={[
        styles.miniBadge,
        { backgroundColor: colors.bg },
        onRed ? { borderWidth: 1, borderColor: '#ffffff' } : null,
      ]}
    >
      <Text style={[styles.miniBadgeText, { color: colors.text }]}>{levelLabel(level)}</Text>
    </View>
  );
}

/**
 * `#rank`, the level badge (hidden for NORMAL in lists, to cut noise) and a
 * star when pinned, in one row. Used by the Radar list and the Pods SOS rows.
 */
export function QueueMetaRow({ info, hideNormal = true }: { info: SosQueueInfo; hideNormal?: boolean }) {
  const styles = useRescuerStyles();
  return (
    <View style={{ flexDirection: 'row', alignItems: 'center', flexWrap: 'wrap', gap: 6 }}>
      <Mono style={[styles.miniBadgeText, { color: '#111827' }]}>#{info.rank}</Mono>
      {hideNormal && info.level === 'normal' ? null : <LevelBadge level={info.level} />}
      {info.pinned ? (
        <Text style={[styles.miniBadgeText, { color: '#b45309' }]} accessibilityLabel="Pinned rescue first">
          ★
        </Text>
      ) : null}
    </View>
  );
}

/** One need the citizen picked, as a small chip in its level's colour (LEVEL_COLORS). */
export function NeedChip({ label, level }: { label: string; level: SosLevel }) {
  const styles = useRescuerStyles();
  const colors = LEVEL_COLORS[level] ?? LEVEL_COLORS.normal;
  return (
    <View style={[styles.miniBadge, { backgroundColor: colors.bg }]}>
      <Text style={[styles.miniBadgeText, { color: colors.text }]}>{label}</Text>
    </View>
  );
}

/**
 * What the citizen said when pressing SOS (from the server SOS list; the
 * Bluetooth beacon does not carry it): every need as a chip, then their own
 * words as one quoted line under "Citizen says:". Plain Text only, never HTML
 * or markdown. `ageNote` is the "last online update N min ago" note while the
 * rescuer is offline (these are the last needs received). Nothing when the
 * citizen gave neither.
 */
export function CitizenNeeds({
  needs,
  description,
  ageNote = '',
}: {
  needs?: number | null;
  description?: string | null;
  ageNote?: string | null;
}) {
  const styles = useRescuerStyles();
  const list = needsInMask(needs);
  const words = typeof description === 'string' && description.trim() ? description : null;
  if (list.length === 0 && !words) return null;
  const age = typeof ageNote === 'string' ? ageNote.replace(/^\s*·\s*/, '').trim() : '';
  return (
    <View style={{ marginTop: 6, gap: 4 }}>
      {list.length > 0 ? (
        <View
          style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 4 }}
          accessible
          accessibilityLabel={`Citizen needs: ${list.map((n) => n.label).join(', ')}`}
        >
          {list.map((n) => (
            <NeedChip key={n.id} label={n.label} level={n.level} />
          ))}
        </View>
      ) : null}
      {words ? (
        <View>
          <Text style={[styles.miniBadgeText, { color: '#6b7280' }]}>
            Citizen says:{age ? ` (${age})` : ''}
          </Text>
          <Text style={[styles.victimCardSubText, { color: '#111827' }]} numberOfLines={2}>
            {`\u201c${words}\u201d`}
          </Text>
        </View>
      ) : null}
    </View>
  );
}
