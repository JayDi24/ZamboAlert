import React, { useEffect, useMemo, useState } from 'react';
import { View, Text, TouchableOpacity, ActivityIndicator, TextInput, Alert, StyleSheet, Platform } from 'react-native';
import { AlertTriangle, MapPin, Route } from 'lucide-react-native';
import { Mono, PulsingDot } from '../components/SharedUI';
import { useRescuerStyles } from '../theme/styles';
import { useFontScale } from '../../context/FontScaleContext';
import { scaleFont } from '../../theme/fontScale';
import { CitizenSosReport } from '../services/telemetry';
import type { SosSignal } from '../services/sosSignal';
import { Assignment, AssignmentStatus } from '../services/assignment';
import { AssignmentAction } from '../utils/hooks';
import { describeSosBeacon } from '../../services/sosBeacon';
import { normalizePodId, type MyPodLink } from '../services/podOwnership';
import type { MyPodResult } from '../services/rescuerPod';
import { CitizenNeeds, QueueMetaRow, reasonsLine, type SosQueueInfo } from '../components/SosQueueBadges';

export interface PodNode {
  id: string;
  rssi: number;
  snr: number;
  hops: number;
  receivedAt: string;
  hasGpsFix: boolean;
  isSos?: boolean;
  bleVictims?: number;
  nearestVictimId?: string;
  /** SOS button pressed on the nearest phone; null/undefined if unknown. */
  disasterType?: string | null;
  /** Every SOS phone the pod names (it takes turns); empty on older pod firmware. */
  callers?: Array<{ name: string; disasterType: string | null }>;
  gatewayId?: string;
  /** The rescuer's own registered pod. */
  isMine?: boolean;
  /** Name of the rescuer this pod is registered to, or null. */
  ownerName?: string | null;
}

interface PodsViewProps {
  nodes: PodNode[];
  /** The rescuer's registered pod and how it is heard right now. */
  myPod?: { podId: string | null; loaded: boolean; link: MyPodLink };
  /** Full ID of the pod this phone is connected to over Bluetooth, or null. */
  connectedPodId?: string | null;
  onRegisterPod?: (podId: string) => Promise<MyPodResult>;
  onRemovePod?: () => Promise<MyPodResult>;
  citizenSosList?: Array<
    CitizenSosReport & {
      signal?: SosSignal;
      /** The citizen's GPS from their Bluetooth beacon when the server has none (or a newer one). */
      beaconFix?: { lat: number; lng: number; source: string } | null;
      /** Its place in the rescue queue (sosPriority.ts), or null when not in it. */
      queue?: SosQueueInfo | null;
      /** "· last online update N min ago" while offline (needs are the last received), else ''. */
      needsAgeNote?: string;
    }
  >;
  onSelectSos?: (id: string) => void;
  assignment?: Assignment | null;
  /** The dispatched SOS has gone silent (it may have been cancelled offline), or null. */
  assignmentWarning?: string | null;
  assignmentPendingAction?: AssignmentAction | null;
  /** Accept/Arrived saved while offline, not yet on the server. */
  assignmentQueuedAction?: AssignmentAction | null;
  onAssignmentAction?: (action: AssignmentAction) => void;
  /** Opens the GPS map with the route to the assignment's target. */
  onShowAssignmentRoute?: () => void;
}

// Style names, looked up in the scaled styles at render time.
const STATUS_CHIP = {
  assigned: { label: 'Assigned', chip: 'assignmentChipAssigned', text: 'assignmentChipTextAssigned' },
  accepted: { label: 'Accepted', chip: 'assignmentChipAccepted', text: 'assignmentChipTextAccepted' },
  arrived: { label: 'Arrived', chip: 'assignmentChipArrived', text: 'assignmentChipTextArrived' },
} as const satisfies Record<AssignmentStatus, { label: string; chip: string; text: string }>;

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

function relativeTime(iso: string | null | undefined): string | null {
  if (!iso) return null;
  const then = new Date(iso).getTime();
  if (!Number.isFinite(then)) return null;
  const minutes = Math.floor(Math.max(0, Date.now() - then) / 60000);
  if (minutes < 1) return 'just now';
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours} h ago`;
  return `${Math.floor(hours / 24)} d ago`;
}

function AssignmentCard({
  assignment,
  warning,
  pendingAction,
  queuedAction,
  onAction,
  onShowRoute,
}: {
  assignment: Assignment;
  warning: string | null;
  pendingAction: AssignmentAction | null;
  queuedAction: AssignmentAction | null;
  onAction?: (action: AssignmentAction) => void;
  onShowRoute?: () => void;
}) {
  const styles = useRescuerStyles();
  const chip = STATUS_CHIP[assignment.status] ?? STATUS_CHIP.assigned;
  const target = assignment.target as Record<string, unknown> | null;

  let detail: string;
  if (assignment.targetType === 'alert') {
    const parts = ['SOS'];
    const disaster = target && typeof target.disasterType === 'string' ? target.disasterType.trim() : '';
    if (disaster) parts.push(disaster.toUpperCase());
    const seen = relativeTime(target && typeof target.lastSeenAt === 'string' ? target.lastSeenAt : null);
    if (seen) parts.push(`last seen ${seen}`);
    detail = parts.join(' · ');
  } else {
    detail = 'Victim';
  }

  const lat = target?.lat;
  const lng = target?.lng;
  const coordsLine =
    isFiniteNumber(lat) && isFiniteNumber(lng)
      ? `${lat.toFixed(5)}, ${lng.toFixed(5)}`
      : 'Location unavailable';

  const busy = pendingAction !== null;

  const primaryButton = (action: AssignmentAction, label: string) => (
    <TouchableOpacity
      onPress={() => onAction?.(action)}
      disabled={busy}
      accessibilityRole="button"
      accessibilityState={{ disabled: busy, busy: pendingAction === action }}
      style={[styles.navBtnPrimary, styles.navBtnInactive, styles.assignmentBtn, busy ? styles.disabledBtn : null]}
    >
      {pendingAction === action ? <ActivityIndicator size="small" color="#ffffff" /> : null}
      <Text style={styles.navBtnText}>{label}</Text>
    </TouchableOpacity>
  );

  return (
    <View style={styles.podCard}>
      <View style={styles.assignmentHeaderRow}>
        <Text style={styles.cardSubtitle}>ASSIGNMENT</Text>
        <View style={[styles.assignmentChip, styles[chip.chip]]}>
          <Text style={[styles.badgeText, styles[chip.text]]}>{chip.label}</Text>
        </View>
      </View>

      <Text style={styles.assignmentTitle}>{assignment.targetName}</Text>
      <Mono style={styles.assignmentDetail}>{detail}</Mono>
      <Mono style={styles.assignmentDetail}>{coordsLine}</Mono>
      {warning && (
        <Mono style={[styles.assignmentDetail, { color: '#b45309' }]} accessibilityRole="alert">
          {warning}
        </Mono>
      )}

      {onShowRoute &&
        (assignment.status === 'assigned' || assignment.status === 'accepted') &&
        isFiniteNumber(lat) &&
        isFiniteNumber(lng) && (
          <View style={styles.assignmentActions}>
            <TouchableOpacity
              onPress={onShowRoute}
              accessibilityRole="button"
              accessibilityLabel={`Show route to ${assignment.targetName}`}
              style={[styles.navBtnPrimary, styles.assignmentBtn, { backgroundColor: '#2563eb' }]}
            >
              <Route size={14} color="#ffffff" />
              <Text style={styles.navBtnText}>Show route</Text>
            </TouchableOpacity>
          </View>
        )}

      {assignment.status === 'assigned' && (
        <View style={styles.assignmentActions}>
          {primaryButton('accept', 'Accept')}
          <TouchableOpacity
            onPress={() => onAction?.('arrived')}
            disabled={busy}
            accessibilityRole="button"
            accessibilityState={{ disabled: busy, busy: pendingAction === 'arrived' }}
            style={[styles.assignmentBtnOutline, busy ? styles.disabledBtn : null]}
          >
            {pendingAction === 'arrived' ? <ActivityIndicator size="small" color="#dc2626" /> : null}
            <Text style={styles.assignmentBtnOutlineText}>Arrived</Text>
          </TouchableOpacity>
        </View>
      )}
      {assignment.status === 'accepted' && (
        <View style={styles.assignmentActions}>{primaryButton('arrived', 'Arrived')}</View>
      )}
      {assignment.status === 'arrived' && (
        <Text style={styles.assignmentOnSceneText}>
          On scene. The barangay will close this SOS when done.
        </Text>
      )}
      {queuedAction && (
        <Mono style={[styles.assignmentDetail, { color: '#b45309' }]}>
          {queuedAction === 'accept' ? 'Accept' : 'Arrival'} saved offline. Sends when connected.
        </Mono>
      )}
    </View>
  );
}

const POD_LINK_TEXT: Record<MyPodLink, { label: string; color: string }> = {
  gateway: { label: 'Live via gateway', color: '#22c55e' },
  bluetooth: { label: 'Connected by Bluetooth', color: '#2563eb' },
  none: { label: 'Not seen yet — turn the pod on', color: '#9ca3af' },
};

function MyPodCard({
  podId,
  loaded,
  link,
  connectedPodId,
  onRegister,
  onRemove,
}: {
  podId: string | null;
  loaded: boolean;
  link: MyPodLink;
  connectedPodId: string | null;
  onRegister?: (podId: string) => Promise<MyPodResult>;
  onRemove?: () => Promise<MyPodResult>;
}) {
  const styles = useRescuerStyles();
  const { scale } = useFontScale();
  const myPodStyles = useMemo(() => createMyPodStyles(scale), [scale]);
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState('');
  const [busy, setBusy] = useState<'register' | 'remove' | null>(null);
  const [error, setError] = useState<string | null>(null);

  // A new registration (or a removal from another device) ends editing.
  useEffect(() => {
    setEditing(false);
    setError(null);
  }, [podId]);

  const showForm = !podId || editing;
  const valid = normalizePodId(draft) !== null;

  const submit = async () => {
    const id = normalizePodId(draft);
    if (!id || !onRegister || busy) return;
    setBusy('register');
    setError(null);
    const result = await onRegister(id);
    setBusy(null);
    if (result.status === 'ok') {
      setEditing(false);
      setDraft('');
    } else {
      setError(result.message);
    }
  };

  const confirmRemove = () => {
    if (!onRemove || busy) return;
    Alert.alert('Remove this pod from your account?', undefined, [
      { text: 'Cancel', style: 'cancel' },
      {
        text: 'Remove',
        style: 'destructive',
        onPress: async () => {
          setBusy('remove');
          setError(null);
          const result = await onRemove();
          setBusy(null);
          if (result.status !== 'ok') setError(result.message);
        },
      },
    ]);
  };

  if (!loaded) {
    return (
      <View style={styles.podCard}>
        <Text style={styles.cardSubtitle}>MY POD</Text>
        <ActivityIndicator size="small" color="#9ca3af" style={myPodStyles.loading} />
      </View>
    );
  }

  if (!showForm && podId) {
    const status = POD_LINK_TEXT[link];
    return (
      <View style={styles.podCard}>
        <Text style={styles.assignmentTitle}>
          My pod · <Text style={myPodStyles.mono}>{podId}</Text>
        </Text>
        <View style={myPodStyles.statusRow}>
          <View style={[myPodStyles.statusDot, { backgroundColor: status.color }]} />
          <Text style={myPodStyles.statusText}>{status.label}</Text>
        </View>
        {error ? <Text style={myPodStyles.error}>{error}</Text> : null}
        <View style={styles.assignmentActions}>
          <TouchableOpacity
            onPress={() => {
              setDraft(podId);
              setError(null);
              setEditing(true);
            }}
            disabled={busy !== null}
            accessibilityRole="button"
            style={[myPodStyles.secondaryBtn, busy ? styles.disabledBtn : null]}
          >
            <Text style={myPodStyles.secondaryBtnText}>Change</Text>
          </TouchableOpacity>
          <TouchableOpacity
            onPress={confirmRemove}
            disabled={busy !== null}
            accessibilityRole="button"
            accessibilityState={{ disabled: busy !== null, busy: busy === 'remove' }}
            style={[styles.assignmentBtnOutline, busy ? styles.disabledBtn : null]}
          >
            {busy === 'remove' ? <ActivityIndicator size="small" color="#dc2626" /> : null}
            <Text style={styles.assignmentBtnOutlineText}>Remove</Text>
          </TouchableOpacity>
        </View>
      </View>
    );
  }

  const disabled = !valid || busy !== null;
  return (
    <View style={styles.podCard}>
      <Text style={styles.assignmentTitle}>My pod</Text>
      <Text style={[styles.assignmentDetail, myPodStyles.helper]}>
        Register the pod you carry so the map shows you and your pod as one.
      </Text>
      <TextInput
        style={[styles.input, myPodStyles.mono, myPodStyles.input]}
        value={draft}
        onChangeText={(text) => {
          setDraft(text.toUpperCase().replace(/[\s-]/g, ''));
          setError(null);
        }}
        placeholder="e.g. A1B2C3D4"
        placeholderTextColor="#9ca3af"
        autoCapitalize="characters"
        autoCorrect={false}
        maxLength={8}
        editable={busy === null}
        accessibilityLabel="Pod ID"
      />
      {error ? <Text style={myPodStyles.error}>{error}</Text> : null}
      <View style={[styles.assignmentActions, myPodStyles.formActions]}>
        {connectedPodId ? (
          <TouchableOpacity
            onPress={() => {
              setDraft(connectedPodId);
              setError(null);
            }}
            disabled={busy !== null}
            accessibilityRole="button"
            style={[myPodStyles.secondaryBtn, busy ? styles.disabledBtn : null]}
          >
            <Text style={myPodStyles.secondaryBtnText}>Use connected pod</Text>
          </TouchableOpacity>
        ) : null}
        {editing ? (
          <TouchableOpacity
            onPress={() => {
              setEditing(false);
              setError(null);
            }}
            disabled={busy !== null}
            accessibilityRole="button"
            style={[myPodStyles.secondaryBtn, busy ? styles.disabledBtn : null]}
          >
            <Text style={myPodStyles.secondaryBtnText}>Cancel</Text>
          </TouchableOpacity>
        ) : null}
        <TouchableOpacity
          onPress={submit}
          disabled={disabled}
          accessibilityRole="button"
          accessibilityState={{ disabled, busy: busy === 'register' }}
          style={[styles.navBtnPrimary, styles.navBtnInactive, styles.assignmentBtn, disabled ? styles.disabledBtn : null]}
        >
          {busy === 'register' ? <ActivityIndicator size="small" color="#ffffff" /> : null}
          <Text style={styles.navBtnText}>Register</Text>
        </TouchableOpacity>
      </View>
    </View>
  );
}

function createMyPodStyles(scale: number) {
  const f = (size: number) => scaleFont(size, scale);
  return StyleSheet.create({
    mono: {
      fontFamily: Platform.OS === 'ios' ? 'Courier' : 'monospace',
    },
    loading: {
      marginTop: 8,
      alignSelf: 'flex-start',
    },
    helper: {
      marginBottom: 10,
    },
    input: {
      marginBottom: 0,
      letterSpacing: 2,
    },
    formActions: {
      flexWrap: 'wrap',
    },
    statusRow: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 6,
      marginTop: 6,
    },
    statusDot: {
      width: 8,
      height: 8,
      borderRadius: 4,
    },
    statusText: {
      flexShrink: 1,
      fontSize: f(12),
      color: '#374151',
    },
    error: {
      fontSize: f(12),
      color: '#dc2626',
      marginTop: 8,
    },
    secondaryBtn: {
      flex: 1,
      minHeight: 44,
      borderRadius: 10,
      borderWidth: 1,
      borderColor: '#d1d5db',
      backgroundColor: '#ffffff',
      alignItems: 'center',
      justifyContent: 'center',
      paddingHorizontal: 10,
    },
    secondaryBtnText: {
      fontSize: f(12),
      fontWeight: '600',
      color: '#374151',
      textAlign: 'center',
    },
    yoursChip: {
      backgroundColor: '#dbeafe',
      paddingHorizontal: 6,
      paddingVertical: 1,
      borderRadius: 9999,
      marginLeft: 6,
    },
    yoursChipText: {
      color: '#1d4ed8',
    },
    ownerText: {
      fontSize: f(10),
      color: '#6b7280',
      marginTop: 2,
    },
  });
}

export function PodsView({
  nodes,
  myPod,
  connectedPodId = null,
  onRegisterPod,
  onRemovePod,
  citizenSosList = [],
  onSelectSos,
  assignment = null,
  assignmentWarning = null,
  assignmentPendingAction = null,
  assignmentQueuedAction = null,
  onAssignmentAction,
  onShowAssignmentRoute,
}: PodsViewProps) {
  const styles = useRescuerStyles();
  const { scale } = useFontScale();
  const myPodStyles = useMemo(() => createMyPodStyles(scale), [scale]);
  const podSosCount = nodes.filter((n) => n.isSos || (n.bleVictims && n.bleVictims > 0)).length;
  const totalSosCount = podSosCount + citizenSosList.length;

  return (
    <View style={styles.viewContainer}>
      {myPod && (
        <MyPodCard
          podId={myPod.podId}
          loaded={myPod.loaded}
          link={myPod.link}
          connectedPodId={connectedPodId}
          onRegister={onRegisterPod}
          onRemove={onRemovePod}
        />
      )}

      {assignment && (
        <AssignmentCard
          assignment={assignment}
          warning={assignmentWarning}
          pendingAction={assignmentPendingAction}
          queuedAction={assignmentQueuedAction}
          onAction={onAssignmentAction}
          onShowRoute={onShowAssignmentRoute}
        />
      )}

      <View style={styles.podsOverviewGrid}>
        <View style={styles.podsOverviewCard}>
          <Mono style={[styles.podsOverviewVal, { color: '#000000' }]}>{nodes.length}</Mono>
          <Mono style={styles.podsOverviewLabel}>RECENT PODS</Mono>
        </View>

        <View style={[styles.podsOverviewCard, totalSosCount > 0 ? { borderColor: '#fca5a5', backgroundColor: '#fef2f2' } : null]}>
          <Mono style={[styles.podsOverviewVal, { color: totalSosCount > 0 ? '#dc2626' : '#22c55e' }]}>
            {totalSosCount}
          </Mono>
          <Mono style={[styles.podsOverviewLabel, totalSosCount > 0 ? { color: '#dc2626' } : null]}>
            ACTIVE SOS
          </Mono>
        </View>
      </View>

      {/* Citizen Direct App SOS Section */}
      {citizenSosList.length > 0 && (
        <View style={{ gap: 8 }}>
          <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6, marginTop: 4 }}>
            <AlertTriangle size={14} color="#dc2626" />
            <Text style={{ flexShrink: 1, fontSize: scaleFont(11, scale), fontWeight: 'bold', color: '#dc2626', letterSpacing: 0.5 }}>
              DIRECT CITIZEN SOS ALERTS ({citizenSosList.length})
            </Text>
          </View>

          {citizenSosList.map((sos) => {
            const hasServerLocation =
              typeof sos.lat === 'number' && Number.isFinite(sos.lat) &&
              typeof sos.lng === 'number' && Number.isFinite(sos.lng);
            const beaconFix = sos.beaconFix ?? null;
            const hasLocation = hasServerLocation || beaconFix !== null;
            return (
            <View
              key={sos.id}
              style={[styles.podCard, { borderColor: '#fca5a5', backgroundColor: '#fff5f5' }]}
            >
              <View style={styles.podCardHeader}>
                <View style={styles.podCardLeft}>
                  <PulsingDot color={sos.signal && !sos.signal.live ? "#9ca3af" : "#ef4444"} />
                  <View style={styles.podCardMeta}>
                    {sos.queue ? <QueueMetaRow info={sos.queue} /> : null}
                    <Mono style={[styles.podCardTitle, { color: '#b91c1c' }]}>
                      CITIZEN SOS: {sos.name || 'Citizen'}
                    </Mono>
                    <Mono style={styles.podCardSubText}>
                      {new Date(sos.receivedAt).toLocaleTimeString()} ·{' '}
                      {beaconFix
                        ? `GPS ${beaconFix.lat.toFixed(5)}, ${beaconFix.lng.toFixed(5)} (${beaconFix.source})`
                        : hasServerLocation
                        ? `GPS ${(sos.lat as number).toFixed(5)}, ${(sos.lng as number).toFixed(5)}`
                        : 'Location unavailable'}
                    </Mono>
                    {sos.signal && !sos.signal.live ? (
                      <Mono style={[styles.podCardSubText, { color: '#b45309' }]}>{sos.signal.text}</Mono>
                    ) : null}
                    {sos.queue && sos.queue.reasons.length > 0 ? (
                      <Mono style={[styles.podCardSubText, { color: '#374151' }]}>{reasonsLine(sos.queue.reasons)}</Mono>
                    ) : null}
                    <CitizenNeeds needs={sos.needs} description={sos.description} ageNote={sos.needsAgeNote} />
                  </View>
                </View>
                <View style={{ backgroundColor: '#dc2626', paddingHorizontal: 8, paddingVertical: 2, borderRadius: 9999 }}>
                  <Text style={[styles.miniBadgeText, { color: '#ffffff' }]}>
                    {(sos.disasterType || 'EMERGENCY').toUpperCase()}
                  </Text>
                </View>
              </View>

              {onSelectSos && hasLocation && (
                <TouchableOpacity
                  onPress={() => onSelectSos(sos.id)}
                  style={{
                    marginTop: 8,
                    flexDirection: 'row',
                    alignItems: 'center',
                    justifyContent: 'center',
                    gap: 6,
                    backgroundColor: '#dc2626',
                    paddingVertical: 8,
                    borderRadius: 8,
                  }}
                >
                  <MapPin size={13} color="#ffffff" />
                  <Text style={{ flexShrink: 1, fontSize: scaleFont(11, scale), fontWeight: 'bold', color: '#ffffff', textAlign: 'center' }}>
                    LOCATE ON MAP / RADAR
                  </Text>
                </TouchableOpacity>
              )}
            </View>
            );
          })}
        </View>
      )}

      {/* LoRa Pods List */}
      <View style={styles.listContainer}>
        {nodes.length === 0 ? (
          <View style={styles.podCard}>
            <Text style={styles.podCardSubText}>No recent pod telemetry received from the gateway.</Text>
          </View>
        ) : nodes.map((node) => {
            const hasSosAlert = node.isSos || (typeof node.bleVictims === 'number' && node.bleVictims > 0);
            return (
              <View
                key={node.id}
                style={[styles.podCard, hasSosAlert ? { borderColor: '#fca5a5', backgroundColor: '#fffdfd' } : null]}
              >
                <View style={styles.podCardHeader}>
                  <View style={styles.podCardLeft}>
                    <PulsingDot color={hasSosAlert ? "#ef4444" : "#22c55e"} />
                    <View style={styles.podCardMeta}>
                      <View style={{ flexDirection: 'row', alignItems: 'center', flexWrap: 'wrap' }}>
                        <Mono style={[styles.podCardTitle, { flexShrink: 1 }, hasSosAlert ? { color: '#dc2626' } : null]}>
                          POD {node.id}
                          {node.gatewayId === 'CITIZEN-APP-GATEWAY' ? ' (App Beacon)' : ''}
                        </Mono>
                        {node.isMine ? (
                          <View style={myPodStyles.yoursChip}>
                            <Text style={[styles.miniBadgeText, myPodStyles.yoursChipText]}>YOURS</Text>
                          </View>
                        ) : null}
                      </View>
                      {!node.isMine && node.ownerName ? (
                        <Text style={myPodStyles.ownerText}>{node.ownerName}</Text>
                      ) : null}
                      <Mono style={styles.podCardSubText}>
                        {new Date(node.receivedAt).toLocaleTimeString()} · {node.hasGpsFix ? 'GPS fix' : 'No GPS fix'}
                      </Mono>
                    </View>
                  </View>
                  {hasSosAlert ? (
                    <View style={{ backgroundColor: '#dc2626', paddingHorizontal: 8, paddingVertical: 2, borderRadius: 9999 }}>
                      <Text style={[styles.miniBadgeText, { color: '#ffffff' }]}>SOS ALERT</Text>
                    </View>
                  ) : (
                    <Text style={styles.miniBadgeText}>RECENT</Text>
                  )}
                </View>

                {hasSosAlert && (
                  <View style={styles.podAlertBanner}>
                    <AlertTriangle size={13} color="#dc2626" />
                    <Text style={styles.podAlertText}>
                      SOS Beacon Active · {node.bleVictims || 1} victim(s) in range
                      {(() => {
                        const who = node.callers && node.callers.length
                          ? node.callers.map((c) => describeSosBeacon(c.name, c.disasterType)).filter(Boolean).join(', ')
                          : describeSosBeacon(node.nearestVictimId, node.disasterType);
                        return who ? ` (${who})` : '';
                      })()}
                    </Text>
                  </View>
                )}

                <View style={[styles.podStatsRow, hasSosAlert ? { marginTop: 10 } : null]}>
                  <View style={styles.podStatCol}>
                    <Text style={styles.podStatLabel}>LoRa RSSI</Text>
                    <Mono style={styles.podStatVal}>{node.rssi} dBm</Mono>
                  </View>
                  <View style={styles.podStatCol}>
                    <Text style={styles.podStatLabel}>SNR</Text>
                    <Mono style={styles.podStatVal}>{node.snr.toFixed(1)} dB</Mono>
                  </View>
                  <View style={styles.podStatCol}>
                    <Text style={styles.podStatLabel}>Hops</Text>
                    <Mono style={styles.hopsVal}>{node.hops}</Mono>
                  </View>
                </View>
              </View>
            );
          })}
      </View>
    </View>
  );
}

