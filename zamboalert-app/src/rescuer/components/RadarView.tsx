import React, { useState, useEffect, useRef } from 'react';
import { View, Text, TouchableOpacity, Animated, StyleSheet, Vibration, Image } from 'react-native';
import Svg, { Circle, Line } from 'react-native-svg';
import { ArrowDown, ArrowUp, Minus } from 'lucide-react-native';
import { Mono, PulsingDot } from './SharedUI';
import { situationColors } from '../assets/displayConfig';
import { useRescuerStyles } from '../theme/styles';
import { useFontScale } from '../../context/FontScaleContext';
import { scaleFont } from '../../theme/fontScale';
import { DISASTERS, disasterKey } from '../../theme/disasters';
import { useAnimatedValue } from '../utils/hooks';
import { pulseIntervalMs, signalBand, type SignalTrend } from '../services/signalTrend';
import { situationLabel } from '../services/sosResolution';
import { QueueMetaRow, reasonsLine } from './SosQueueBadges';

// An unchecked SOS (and any unknown situation) shows in red.
const SOS_COLORS = { text: '#ffffff', bg: '#dc2626', dot: '#ef4444' };

const BAND_TEXT = {
  very_close: 'VERY CLOSE',
  nearby: 'NEARBY',
  far: 'WEAK / FAR',
} as const;

const TREND_STYLE: Record<SignalTrend, { text: string; hint: string; color: string }> = {
  closer: { text: 'GETTING CLOSER', hint: 'Right direction. Keep going.', color: '#16a34a' },
  farther: { text: 'GETTING FARTHER', hint: 'Wrong way. Turn back.', color: '#d97706' },
  steady: { text: 'STEADY', hint: 'Distance not changing. Try another direction.', color: '#6b7280' },
};

function TrendIcon({ trend, color }: { trend: SignalTrend; color: string }) {
  if (trend === 'closer') return <ArrowUp size={18} color={color} strokeWidth={2.5} />;
  if (trend === 'farther') return <ArrowDown size={18} color={color} strokeWidth={2.5} />;
  return <Minus size={18} color={color} strokeWidth={2.5} />;
}

/** Short vibration pulses while a nearby SOS is selected: faster when closer. */
function useSignalPulse(rssi: number | null, enabled: boolean) {
  const period = enabled ? pulseIntervalMs(rssi) : null;
  useEffect(() => {
    if (period === null) return;
    Vibration.vibrate(60);
    const timer = setInterval(() => Vibration.vibrate(60), period);
    return () => clearInterval(timer);
  }, [period]);
}

function signalSubtitle(v: any): string {
  if (!Number.isFinite(v.signalStrength)) {
    return v.signalSource === 'pod' ? 'Pod to victim signal unavailable' : 'Signal unavailable';
  }
  if (v.signalSource === 'direct') {
    const trend = v.signalTrend ? ` ${TREND_STYLE[v.signalTrend as SignalTrend].text}` : '';
    return `Your phone hears it ${v.signalStrength} dBm${trend}`;
  }
  return `Pod to victim signal ${v.signalStrength} dBm`;
}

/** The reported disaster's icon, tinted in its color; nothing for an unknown type. */
function DisasterIcon({ type }: { type?: string }) {
  const key = disasterKey(type);
  if (!key) return null;
  const d = DISASTERS[key];
  return (
    <Image
      source={d.image}
      style={{ width: 12, height: 12, marginRight: 3, resizeMode: 'contain', tintColor: d.color }}
      accessibilityIgnoresInvertColors
    />
  );
}

export function RadarView({
  victims,
  selected,
  onSelect,
}: {
  victims: any[];
  selected: string;
  onSelect: (id: string) => void;
}) {
  const styles = useRescuerStyles();
  const { scale } = useFontScale();
  const target = victims.find((v) => v.id === selected) ?? victims[0];
  const bearing = useAnimatedValue(target?.bearing ?? 0);
  const arrowAngle = bearing - 180;
  const directionalVictims = victims.filter(
    (victim) => Number.isFinite(victim.bearing) && Number.isFinite(victim.distance),
  );
  const hasDirection = Boolean(
    target && Number.isFinite(target.bearing) && Number.isFinite(target.distance),
  );
  const compassLabels = ["N", "NE", "E", "SE", "S", "SW", "W", "NW"];
  const [vibrateOn, setVibrateOn] = useState(true);
  const isDirectSignal =
    !!target && target.signalSource === 'direct' && typeof target.signalStrength === 'number';
  useSignalPulse(isDirectSignal ? target.signalStrength : null, vibrateOn && isDirectSignal);
  if (!target) {
    return (
      <View style={styles.viewContainer}>
        <View style={styles.card}>
          <Text style={styles.cardTitle}>No active victim alerts</Text>
          <Mono style={styles.cardSubtitle}>Waiting for live SOS telemetry from the gateway.</Mono>
        </View>
      </View>
    );
  }
  const targetColors = situationColors[target.situation as keyof typeof situationColors] || SOS_COLORS;

  return (
    <View style={styles.viewContainer}>
      <View style={styles.card}>
        <View style={styles.cardHeader}>
          <View>
            <Mono style={styles.cardSubtitle}>
              {hasDirection ? "BEARING TO TARGET" : "LIVE VICTIM ALERT"}
            </Mono>
            <Text style={styles.cardTitle}>{target.label}</Text>
          </View>
          <View
            style={[
              styles.badge,
              { backgroundColor: targetColors.bg },
            ]}
          >
            <Text
              style={[
                styles.badgeText,
                { color: targetColors.text },
              ]}
            >
              {situationLabel(target.situation)}
            </Text>
          </View>
        </View>

        {!hasDirection ? (
          <View style={styles.radarWrapper}>
            {isDirectSignal ? (
              <View style={{ alignItems: 'center', gap: 6, paddingHorizontal: 12 }}>
                <Mono style={{ fontSize: scaleFont(24, scale), fontWeight: '700', color: '#dc2626' }}>
                  {target.signalStrength} dBm
                </Mono>
                <Mono style={styles.cardSubtitle}>
                  BLE SIGNAL: {BAND_TEXT[signalBand(target.signalStrength)]}
                </Mono>
                {target.signalTrend ? (
                  <>
                    <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6 }}>
                      <TrendIcon
                        trend={target.signalTrend}
                        color={TREND_STYLE[target.signalTrend as SignalTrend].color}
                      />
                      <Mono
                        style={{
                          fontSize: scaleFont(18, scale),
                          fontWeight: '700',
                          color: TREND_STYLE[target.signalTrend as SignalTrend].color,
                        }}
                      >
                        {TREND_STYLE[target.signalTrend as SignalTrend].text}
                      </Mono>
                    </View>
                    <Mono style={[styles.cardSubtitle, { textAlign: 'center' }]}>
                      {signalBand(target.signalStrength) === 'very_close'
                        ? 'Very close. Search here: call out, check rooms and rubble.'
                        : TREND_STYLE[target.signalTrend as SignalTrend].hint}
                    </Mono>
                  </>
                ) : (
                  <Mono style={[styles.cardSubtitle, { textAlign: 'center' }]}>
                    Reading signal… walk a few steps, then watch for CLOSER or FARTHER.
                  </Mono>
                )}
                <Mono style={[styles.cardSubtitle, { textAlign: 'center', fontSize: scaleFont(10, scale) }]}>
                  Walls, water and rubble weaken the signal: weak does not always mean far.
                </Mono>
                <TouchableOpacity
                  onPress={() => setVibrateOn((on) => !on)}
                  accessibilityRole="switch"
                  accessibilityState={{ checked: vibrateOn }}
                  style={{ paddingVertical: 6, paddingHorizontal: 12 }}
                >
                  <Mono style={[styles.cardSubtitle, { textDecorationLine: 'underline' }]}>
                    VIBRATE WHEN CLOSE: {vibrateOn ? 'ON' : 'OFF'}
                  </Mono>
                </TouchableOpacity>
              </View>
            ) : typeof target.signalStrength === 'number' ? (
              <View style={{ alignItems: 'center', gap: 6, paddingHorizontal: 12 }}>
                <Mono style={{ fontSize: scaleFont(24, scale), fontWeight: '700', color: '#dc2626' }}>
                  {target.signalStrength} dBm
                </Mono>
                <Mono style={[styles.cardSubtitle, { textAlign: 'center' }]}>
                  POD TO CITIZEN SIGNAL: {BAND_TEXT[signalBand(target.signalStrength)]}
                </Mono>
                <Mono style={[styles.cardSubtitle, { textAlign: 'center' }]}>
                  This is the pod's reading, not yours. Go to the pod, then look for a Nearby SOS.
                </Mono>
              </View>
            ) : (
              <Mono style={styles.cardSubtitle}>
                Direction unavailable — gateway telemetry does not include victim bearing or distance.
              </Mono>
            )}
          </View>
        ) : (
          <View style={styles.radarWrapper}>
            <View style={styles.radarCircle}>
            <Svg width="208" height="208" style={StyleSheet.absoluteFill}>
              <Circle cx="104" cy="104" r="102" stroke="rgba(0,0,0,0.1)" strokeWidth="2" fill="none" />
              <Circle cx="104" cy="104" r="80" stroke="rgba(0,0,0,0.06)" strokeWidth="1" fill="none" />
              <Circle cx="104" cy="104" r="50" stroke="rgba(0,0,0,0.04)" strokeWidth="1" fill="none" />
              <Line x1="104" y1="2" x2="104" y2="206" stroke="rgba(0,0,0,0.05)" strokeWidth="1" />
              <Line x1="2" y1="104" x2="206" y2="104" stroke="rgba(0,0,0,0.05)" strokeWidth="1" />
            </Svg>

            <View style={styles.radarCenterDot} />

            {compassLabels.map((label, i) => {
              const angle = (i * 45 * Math.PI) / 180;
              const r = 88;
              const x = 104 + r * Math.sin(angle);
              const y = 104 - r * Math.cos(angle);
              const labelWidth = 30;
              const labelHeight = 20;
              const isN = label === "N";

              return (
                <View
                  key={label}
                  style={[
                    styles.compassLabelContainer,
                    {
                      left: x - labelWidth / 2,
                      top: y - labelHeight / 2,
                      width: labelWidth,
                      height: labelHeight,
                    },
                  ]}
                >
                  <Mono style={[styles.compassLabelText, isN ? styles.textRed : styles.textMuted]}>
                    {label}
                  </Mono>
                </View>
              );
            })}

            <View
              style={[
                styles.arrowWrapper,
                { transform: [{ rotate: `${arrowAngle}deg` }] },
              ]}
            >
              <View style={styles.arrowContainer}>
                <ArrowUp size={36} color="#dc2626" strokeWidth={2.5} />
              </View>
            </View>

            {directionalVictims.map((v) => {
              const a = ((v.bearing - 180) * Math.PI) / 180;
              const maxDist = Math.max(...directionalVictims.map((x) => x.distance));
              const ratio = Math.min(v.distance / (maxDist || 1), 1) * 56;
              const bx = 104 + ratio * Math.sin(a);
              const by = 104 - ratio * Math.cos(a);
              const isSelected = v.id === selected;
              const dotSize = isSelected ? 18 : 12;

              let dotBg = "#9ca3af";
              let dotBorder = "#6b7280";
              if (v.situation === "trapped" || v.situation === "SOS") {
                dotBg = "#ef4444";
                dotBorder = "#dc2626";
              } else if (v.situation === "injured") {
                dotBg = "#fbbf24";
                dotBorder = "#d97706";
              } else if (v.situation === "safe") {
                dotBg = "#22c55e";
                dotBorder = "#15803d";
              }

              return (
                <TouchableOpacity
                  key={v.id}
                  onPress={() => onSelect(v.id)}
                  style={[
                    styles.radarDot,
                    {
                      left: bx - dotSize / 2,
                      top: by - dotSize / 2,
                      width: dotSize,
                      height: dotSize,
                      borderRadius: dotSize / 2,
                      backgroundColor: dotBg,
                      borderColor: dotBorder,
                      borderWidth: 2,
                      elevation: isSelected ? 4 : 0,
                      shadowColor: "#000",
                      shadowOffset: { width: 0, height: 2 },
                      shadowOpacity: isSelected ? 0.3 : 0,
                      shadowRadius: 3,
                    },
                  ]}
                />
              );
            })}
            </View>
          </View>
        )}

        <View style={styles.statsRow}>
          <View style={styles.statCell}>
            <Mono style={styles.statVal} numberOfLines={1} adjustsFontSizeToFit>
              {Number.isFinite(target.bearing) ? `${Math.round(bearing)}°` : "—"}
            </Mono>
            <Text style={styles.statLabel}>BEARING</Text>
          </View>
          <View style={styles.statDivider} />
          <View style={styles.statCell}>
            <Mono style={[styles.statVal, styles.textRed]} numberOfLines={1} adjustsFontSizeToFit>
              {Number.isFinite(target.distance) ? target.distance.toFixed(1) : "—"}
              {Number.isFinite(target.distance) && <Text style={{ fontSize: scaleFont(14, scale) }}>m</Text>}
            </Mono>
            <Text style={styles.statLabel}>DISTANCE</Text>
          </View>
          <View style={styles.statDivider} />
          <View style={styles.statCell}>
            <Mono style={styles.statVal} numberOfLines={1} adjustsFontSizeToFit>
              {Number.isFinite(target.floor) ? (target.floor > 0 ? `+${target.floor}` : target.floor) : "—"}
            </Mono>
            <Text style={styles.statLabel}>FLOOR</Text>
          </View>
        </View>
      </View>

      <View style={styles.listContainer}>
        {victims.map((v) => {
          const isSelected = v.id === selected;
          const config = situationColors[v.situation as keyof typeof situationColors] || SOS_COLORS;

          return (
            <TouchableOpacity
              key={v.id}
              onPress={() => onSelect(v.id)}
              style={[
                styles.victimCard,
                isSelected ? styles.victimCardSelected : styles.victimCardNormal,
              ]}
            >
              <View style={styles.victimCardHeader}>
                <View style={styles.victimCardLeft}>
                  <PulsingDot color={config.dot} />
                  <View style={styles.victimCardMeta}>
                    {/* Place in the rescue queue (live SOS only). */}
                    {v.queue ? <QueueMetaRow info={v.queue} /> : null}
                    <Mono style={styles.victimCardTitle}>{v.label}</Mono>
                    <View style={styles.victimCardSubRow}>
                      <Mono style={styles.victimCardSubText}>
                        {signalSubtitle(v)}
                      </Mono>
                      <Text style={styles.bullet}>·</Text>
                      <Mono style={styles.victimCardSubText}>{v.lastPing || "Live alert"}</Mono>
                      {v.disasterType && (
                        <>
                          <Text style={styles.bullet}>·</Text>
                          <DisasterIcon type={v.disasterType} />
                          <Mono style={[styles.victimCardSubText, { color: '#dc2626', fontWeight: 'bold' }]}>
                            {v.disasterType.toUpperCase()}
                          </Mono>
                        </>
                      )}
                    </View>
                    {v.queue && v.queue.reasons.length > 0 ? (
                      <Mono style={[styles.victimCardSubText, { color: '#374151' }]}>{reasonsLine(v.queue.reasons)}</Mono>
                    ) : null}
                  </View>
                </View>

                <View style={styles.victimCardRight}>
                  <View style={[styles.miniBadge, { backgroundColor: config.bg }]}>
                    <Text style={[styles.miniBadgeText, { color: config.text }]}>
                      {situationLabel(v.situation)}
                    </Text>
                  </View>
                </View>
              </View>
            </TouchableOpacity>
          );
        })}
      </View>
    </View>
  );
}

// ── Map View ───────────────────────────────────────────────────────────────
