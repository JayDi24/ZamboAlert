import React from 'react';
import { View, Text, TouchableOpacity, ActivityIndicator } from 'react-native';
import { AlertTriangle, MapPin, Navigation } from 'lucide-react-native';
import { Mono, PulsingDot } from '../components/SharedUI';
import { styles } from '../theme/styles';
import { CitizenSosReport } from '../services/telemetry';
import { Assignment, AssignmentStatus } from '../services/assignment';
import { AssignmentAction } from '../utils/hooks';
import { describeSosBeacon } from '../../services/sosBeacon';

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
}

interface PodsViewProps {
  nodes: PodNode[];
  citizenSosList?: CitizenSosReport[];
  onSelectSos?: (id: string) => void;
  assignment?: Assignment | null;
  assignmentPendingAction?: AssignmentAction | null;
  /** Accept/Arrived saved while offline, not yet on the server. */
  assignmentQueuedAction?: AssignmentAction | null;
  onAssignmentAction?: (action: AssignmentAction) => void;
  /** Opens the GPS map and starts navigation to the assignment's target. */
  onNavigateAssignment?: () => void;
}

const STATUS_CHIP: Record<AssignmentStatus, { label: string; chip: object; text: object }> = {
  assigned: { label: 'Assigned', chip: styles.assignmentChipAssigned, text: styles.assignmentChipTextAssigned },
  accepted: { label: 'Accepted', chip: styles.assignmentChipAccepted, text: styles.assignmentChipTextAccepted },
  arrived: { label: 'Arrived', chip: styles.assignmentChipArrived, text: styles.assignmentChipTextArrived },
};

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
  pendingAction,
  queuedAction,
  onAction,
  onNavigate,
}: {
  assignment: Assignment;
  pendingAction: AssignmentAction | null;
  queuedAction: AssignmentAction | null;
  onAction?: (action: AssignmentAction) => void;
  onNavigate?: () => void;
}) {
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
        <View style={[styles.assignmentChip, chip.chip]}>
          <Text style={[styles.badgeText, chip.text]}>{chip.label}</Text>
        </View>
      </View>

      <Text style={styles.assignmentTitle}>{assignment.targetName}</Text>
      <Mono style={styles.assignmentDetail}>{detail}</Mono>
      <Mono style={styles.assignmentDetail}>{coordsLine}</Mono>

      {onNavigate &&
        (assignment.status === 'assigned' || assignment.status === 'accepted') &&
        isFiniteNumber(lat) &&
        isFiniteNumber(lng) && (
          <View style={styles.assignmentActions}>
            <TouchableOpacity
              onPress={onNavigate}
              accessibilityRole="button"
              accessibilityLabel={`Navigate to ${assignment.targetName}`}
              style={[styles.navBtnPrimary, styles.assignmentBtn, { backgroundColor: '#2563eb' }]}
            >
              <Navigation size={14} color="#ffffff" />
              <Text style={styles.navBtnText}>Navigate</Text>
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

export function PodsView({
  nodes,
  citizenSosList = [],
  onSelectSos,
  assignment = null,
  assignmentPendingAction = null,
  assignmentQueuedAction = null,
  onAssignmentAction,
  onNavigateAssignment,
}: PodsViewProps) {
  const podSosCount = nodes.filter((n) => n.isSos || (n.bleVictims && n.bleVictims > 0)).length;
  const totalSosCount = podSosCount + citizenSosList.length;

  return (
    <View style={styles.viewContainer}>
      {assignment && (
        <AssignmentCard
          assignment={assignment}
          pendingAction={assignmentPendingAction}
          queuedAction={assignmentQueuedAction}
          onAction={onAssignmentAction}
          onNavigate={onNavigateAssignment}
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
            <Text style={{ fontSize: 11, fontWeight: 'bold', color: '#dc2626', letterSpacing: 0.5 }}>
              DIRECT CITIZEN SOS ALERTS ({citizenSosList.length})
            </Text>
          </View>

          {citizenSosList.map((sos) => {
            const hasLocation =
              typeof sos.lat === 'number' && Number.isFinite(sos.lat) &&
              typeof sos.lng === 'number' && Number.isFinite(sos.lng);
            return (
            <View
              key={sos.id}
              style={[styles.podCard, { borderColor: '#fca5a5', backgroundColor: '#fff5f5' }]}
            >
              <View style={styles.podCardHeader}>
                <View style={styles.podCardLeft}>
                  <PulsingDot color="#ef4444" />
                  <View style={styles.podCardMeta}>
                    <Mono style={[styles.podCardTitle, { color: '#b91c1c' }]}>
                      CITIZEN SOS: {sos.name || 'Citizen'}
                    </Mono>
                    <Mono style={styles.podCardSubText}>
                      {new Date(sos.receivedAt).toLocaleTimeString()} ·{' '}
                      {hasLocation
                        ? `GPS ${(sos.lat as number).toFixed(5)}, ${(sos.lng as number).toFixed(5)}`
                        : 'Location unavailable'}
                    </Mono>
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
                  <Text style={{ fontSize: 11, fontWeight: 'bold', color: '#ffffff' }}>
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
                      <Mono style={[styles.podCardTitle, hasSosAlert ? { color: '#dc2626' } : null]}>
                        POD {node.id}
                        {node.gatewayId === 'CITIZEN-APP-GATEWAY' ? ' (App Beacon)' : ''}
                      </Mono>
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

