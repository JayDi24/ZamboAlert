// src/screens/SOSScreen.tsx
import React from 'react';
import {
  View, Text, StyleSheet, ScrollView, Pressable, Image, Animated, Dimensions, Modal,
  KeyboardAvoidingView, Keyboard, Platform,
} from 'react-native';
import type { ImageSourcePropType } from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import * as Haptics from 'expo-haptics';
import * as ImagePicker from 'expo-image-picker';
import { colors } from '../../theme/colors';
import { typography } from '../../theme/typography';
import { scaleFont, scaleTypography } from '../../theme/fontScale';
import { useFontScale } from '../../context/FontScaleContext';
import Header from '../../components/Header';
import AlertBanner from '../../components/AlertBanner';
import Card from '../../components/Card';
import SosStatusBanner from '../../components/SosStatusBanner';
import SosDetailsCard from '../../components/SosDetailsCard';
import { helpStage, stageSummary } from '../../services/helpProgress';
import DeviceWarningBanner from '../../components/DeviceWarningBanner';
import { useAppState, SosPhotoStatus } from '../../context/AppStateContext';
import { holdPrompts } from '../../services/devicePermissions';
import { prepareSosPhoto } from '../../services/sosPhotoResize';
import type { SosPhoto } from '../../services/sosPhotoUpload';
import { gpsStatusLabel } from '../../services/phoneLocation';
import { DISASTERS as DISASTER_STYLES } from '../../theme/disasters';

// ─── Types ──────────────────────────────────────────────────────────────────
type Disaster = {
  id: string;
  label: string;
  /** White silhouette on transparent; tinted with `color`, or white when active. */
  image: ImageSourcePropType;
  color: string;
  bg: string;
};

type DisasterCardProps = {
  disaster: Disaster;
  active: boolean;
  dimmed: boolean;
  onPress: () => void;
};

type StatusRowProps = {
  icon: keyof typeof Ionicons.glyphMap;
  label: string;
  value: string;
  ok: boolean;
  isLast?: boolean;
};

// ─── Disaster types ─────────────────────────────────────────────────────────
const DISASTERS: Disaster[] = [
  { id: 'earthquake', label: 'Earthquake', ...DISASTER_STYLES.earthquake },
  { id: 'flood', label: 'Flash Flood', ...DISASTER_STYLES.flood },
  { id: 'landslide', label: 'Landslide', ...DISASTER_STYLES.landslide },
];

// Line under the SOS photo, by delivery state.
const PHOTO_STATUS_TEXT: Record<SosPhotoStatus, string> = {
  none: '',
  sending: 'Sending photo to responders…',
  sent: 'Photo sent to responders.',
  retrying: 'Photo not sent yet. Retrying…',
  failed: 'Photo could not be sent.',
};

// ─── Screen ─────────────────────────────────────────────────────────────────
export default function SOSScreen({ navigation }: any) {
  const {
    sosActive, disasterType,
    bluetoothOn, gpsLocked, gpsStatus,
    startBeacon, stopBeacon, attachSosPhoto,
    sosServerStatus, sosRescuerName, sosRescuerPosition, dismissSosStatus,
    sosPhotoStatus, sosPhotoUri, coords,
    sosDetails, sendSosDetails,
  } = useAppState();
  const [pendingDisaster, setPendingDisaster] = React.useState<Disaster | null>(null);
  const { scale } = useFontScale();
  const styles = React.useMemo(() => createStyles(scale), [scale]);

  // No notification prompt over the emergency choice.
  const choosing = pendingDisaster !== null;
  React.useEffect(() => (choosing ? holdPrompts() : undefined), [choosing]);

  // Android: the window may not resize for the keyboard (edge-to-edge), so the
  // details text box and its buttons could stay hidden behind it. Add the
  // keyboard height as scroll padding so they can scroll into view.
  const [keyboardHeight, setKeyboardHeight] = React.useState(0);
  React.useEffect(() => {
    if (Platform.OS !== 'android') return;
    const show = Keyboard.addListener('keyboardDidShow', (e) => setKeyboardHeight(e.endCoordinates.height));
    const hide = Keyboard.addListener('keyboardDidHide', () => setKeyboardHeight(0));
    return () => {
      show.remove();
      hide.remove();
    };
  }, []);

  const activeDisaster = DISASTERS.find((d) => d.id === disasterType);

  // A rescuer is assigned/coming: the banner shows their progress and links to the map.
  // Stage sentence only, no distance: the banner is a live region, and a distance
  // that changes on every poll would make screen readers repeat it.
  const help = helpStage(sosServerStatus, coords, sosRescuerPosition);
  const helpDetail = help.stage ? stageSummary(help.stage, null) : undefined;

  const statusLine = sosActive
    ? 'SOS beacon broadcasting over Bluetooth'
    : 'Tap your emergency to send SOS instantly';

  /**
   * Opens the camera. null when permission is denied or the citizen cancels.
   * When the camera or the resize fails, returns a photo with no image data
   * (and the local uri if one was taken), so the screen says it was not sent.
   */
  async function capturePhotoProof(): Promise<SosPhoto | null> {
    let takenUri = '';
    try {
      const { status } = await ImagePicker.requestCameraPermissionsAsync();
      if (status !== 'granted') return null;

      const result = await ImagePicker.launchCameraAsync({
        mediaTypes: ['images'],
        allowsEditing: true,
        quality: 0.8,
      });

      const asset = result.canceled ? null : result.assets?.[0];
      if (!asset?.uri) return null;
      takenUri = asset.uri;
      // Shrink before upload so it stays under the backend's 3 MB limit.
      return await prepareSosPhoto(asset.uri, asset.width, asset.height);
    } catch (error) {
      console.warn('Camera or photo resize failed; SOS stays sent without a photo', error);
      return { uri: takenUri, base64: '', mimeType: 'image/jpeg' };
    }
  }

  async function handleTap(disaster: Disaster) {
    if (sosActive) {
      if (disasterType === disaster.id) {
        Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Heavy).catch(() => {});
        setPendingDisaster(null);
        stopBeacon();
      }
      return;
    }

    Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success).catch(() => {});
    setPendingDisaster(disaster);
  }

  async function handleSendPhoto() {
    if (!pendingDisaster) return;

    // The SOS goes out first; the camera never delays it.
    Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success).catch(() => {});
    void startBeacon(pendingDisaster.id);
    setPendingDisaster(null);

    const photo = await capturePhotoProof();
    if (photo) attachSosPhoto(photo);
  }

  function handleSendWithoutPhoto() {
    if (!pendingDisaster) return;
    Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success).catch(() => {});
    startBeacon(pendingDisaster.id);
    setPendingDisaster(null);
  }

  function handleCancelSOS() {
    Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light).catch(() => {});
    setPendingDisaster(null);
  }

  return (
    <View style={styles.screen}>
      <Header
        statusLine={statusLine}
        statusDotColor={sosActive ? colors.primary : colors.statusUnknown}
      />

      {sosActive && activeDisaster && (
        <AlertBanner
          message={`SOS ACTIVE — ${activeDisaster.label.toUpperCase()} EMERGENCY`}
          onPress={() => {}}
        />
      )}

      <KeyboardAvoidingView
        style={styles.keyboardAvoid}
        behavior={Platform.OS === 'ios' ? 'padding' : undefined}
      >
      <ScrollView
        contentContainerStyle={[styles.content, keyboardHeight > 0 && { paddingBottom: 32 + keyboardHeight }]}
        showsVerticalScrollIndicator={false}
        keyboardShouldPersistTaps="handled"
      >
        <DeviceWarningBanner />

        {/* ── Heading ──────────────────────────────────────────────────── */}
        <View style={styles.heading}>
          <Text style={styles.headingTitle}>
            {sosActive ? 'SOS Beacon Live' : 'What is your emergency?'}
          </Text>
          <Text style={styles.headingSub}>
            {sosActive
              ? 'Your beacon is broadcasting. Stay where you are if it\'s safe.'
              : 'Tap once to immediately broadcast your SOS. No confirmation needed.'}
          </Text>
        </View>

        {/* ── Disaster grid ─────────────────────────────────────────────── */}
        <View style={styles.grid}>
          {/* Single horizontal row: Earthquake + Flash Flood + Landslide */}
          <View style={styles.gridRow}>
            {DISASTERS.map((d) => {
              const isActive = sosActive && disasterType === d.id;
              const isOther  = sosActive && disasterType !== d.id;
              return (
                <DisasterCard
                  key={d.id}
                  disaster={d}
                  active={isActive}
                  dimmed={isOther}
                  onPress={() => handleTap(d)}
                />
              );
            })}
          </View>
        </View>

        {/* ── Server status (rescuer assignment / resolved) ────────────── */}
        <SosStatusBanner
          status={sosServerStatus}
          rescuerName={sosRescuerName}
          onDismiss={dismissSosStatus}
          detailOverride={helpDetail}
          onShowMap={help.stage ? () => navigation.navigate('Status') : undefined}
        />

        {/* ── What the citizen needs (optional, after the SOS was sent) ──── */}
        {sosActive && (
          <SosDetailsCard
            disasterType={disasterType}
            details={sosDetails}
            onSend={sendSosDetails}
          />
        )}

        <Modal
          visible={Boolean(pendingDisaster) && !sosActive}
          transparent
          animationType="fade"
          onRequestClose={handleCancelSOS}
        >
          <Pressable style={styles.modalOverlay} onPress={handleCancelSOS}>
            <Pressable style={styles.actionPanel} onPress={() => {}}>
              <Text style={styles.actionTitle}>{pendingDisaster?.label || 'Emergency'} emergency</Text>
              <Pressable onPress={handleSendPhoto} style={styles.primaryAction}>
                <Ionicons name="camera-outline" size={18} color={colors.textOnPrimary} />
                <Text style={styles.primaryActionText}>Add photo</Text>
              </Pressable>
              <Pressable onPress={handleSendWithoutPhoto} style={styles.secondaryAction}>
                <Ionicons name="send-outline" size={18} color={colors.textPrimary} />
                <Text style={styles.secondaryActionText}>Send without photo</Text>
              </Pressable>
              <Pressable onPress={handleCancelSOS} style={styles.cancelAction}>
                <Ionicons name="close-circle-outline" size={18} color={colors.textSecondary} />
                <Text style={styles.cancelActionText}>Cancel</Text>
              </Pressable>
            </Pressable>
          </Pressable>
        </Modal>

        {sosActive && (sosPhotoUri || sosPhotoStatus === 'failed') && (
          <Card style={styles.proofCard}>
            <Text style={[styles.eyebrow, { marginBottom: 8 }]}>Photo proof</Text>
            {/* No preview when the camera failed before a photo was taken. */}
            {sosPhotoUri ? <Image source={{ uri: sosPhotoUri }} style={styles.proofImage} /> : null}
            {PHOTO_STATUS_TEXT[sosPhotoStatus] ? (
              <Text
                style={[
                  styles.meta,
                  { marginTop: 8 },
                  sosPhotoStatus === 'failed' && { color: colors.primary },
                ]}
              >
                {PHOTO_STATUS_TEXT[sosPhotoStatus]}
              </Text>
            ) : null}
          </Card>
        )}

        {/* ── Device status ─────────────────────────────────────────────── */}
        <Card style={styles.statusCard}>
          <Text style={[styles.eyebrow, { marginBottom: 10 }]}>Device status</Text>
          <StatusRow icon="bluetooth"     label="Bluetooth"     value={bluetoothOn ? 'On' : 'Off'} ok={bluetoothOn} />
          <StatusRow icon="navigate"      label="GPS lock"      value={gpsStatusLabel(gpsStatus)} ok={gpsLocked} />
          <StatusRow icon="radio-outline" label="SOS beacon" value={sosActive ? 'Broadcasting' : 'Standby'} ok={sosActive} isLast />
        </Card>
      </ScrollView>
      </KeyboardAvoidingView>
    </View>
  );
}

// ─── Disaster card ──────────────────────────────────────────────────────────
function DisasterCard({ disaster, active, dimmed, onPress }: DisasterCardProps) {
  const pulseScale = React.useRef(new Animated.Value(1)).current;
  const pulseOpacity = React.useRef(new Animated.Value(0.25)).current;
  const { scale } = useFontScale();
  const cardStyles = React.useMemo(() => createCardStyles(scale), [scale]);

  React.useEffect(() => {
    if (!active) {
      pulseScale.setValue(1);
      pulseOpacity.setValue(0.25);
      return;
    }

    const animation = Animated.loop(
      Animated.sequence([
        Animated.parallel([
          Animated.timing(pulseScale, { toValue: 1.2, duration: 700, useNativeDriver: true }),
          Animated.timing(pulseOpacity, { toValue: 0.1, duration: 700, useNativeDriver: true }),
        ]),
        Animated.parallel([
          Animated.timing(pulseScale, { toValue: 1, duration: 700, useNativeDriver: true }),
          Animated.timing(pulseOpacity, { toValue: 0.25, duration: 700, useNativeDriver: true }),
        ]),
      ])
    );

    animation.start();
    return () => animation.stop();
  }, [active, pulseOpacity, pulseScale]);

  return (
    <Pressable
      onPress={onPress}
      disabled={dimmed}
      style={({ pressed }) => [
        cardStyles.card,
        { backgroundColor: active ? disaster.color : disaster.bg },
        active  && cardStyles.activeElevation,
        dimmed  && cardStyles.dimmed,
        pressed && !dimmed && cardStyles.pressed,
      ]}
    >
      {/* Live pulse ring when active */}
      {active && (
        <Animated.View
          pointerEvents="none"
          style={[
            cardStyles.pulse,
            {
              borderColor: disaster.color,
              opacity: pulseOpacity,
              transform: [{ scale: pulseScale }],
            },
          ]}
        />
      )}

      <Image
        source={disaster.image}
        style={[cardStyles.icon, { tintColor: active ? '#fff' : disaster.color }]}
        accessibilityIgnoresInvertColors
      />
      {/* One line per word; a word too wide for the card shrinks instead of breaking. */}
      <Text
        style={[cardStyles.label, active && cardStyles.labelActive]}
        numberOfLines={disaster.label.split(' ').length}
        adjustsFontSizeToFit
        minimumFontScale={0.6}
      >
        {disaster.label}
      </Text>

      {active && (
        <View style={cardStyles.liveBadge}>
          <Text style={cardStyles.liveBadgeText}>LIVE</Text>
        </View>
      )}
    </Pressable>
  );
}

const screenWidth = Dimensions.get('window').width;
const cardWidth = (screenWidth - 32 - 24) / 3; // (screen - horizontal padding - 2 gaps) / 3

function createCardStyles(scale: number) {
  return StyleSheet.create({
    icon: { width: 44, height: 44, resizeMode: 'contain' },
    card: {
      width: cardWidth,
      // Square by default; grows taller (rather than clipping) with larger text.
      minHeight: cardWidth,
      paddingVertical: 4,
      borderRadius: 20,
      alignItems: 'center',
      justifyContent: 'center',
      gap: 10,
      overflow: 'hidden',
      position: 'relative',
      paddingHorizontal: 10,
    },
    activeElevation: {
      shadowColor: '#000',
      shadowOffset: { width: 0, height: 6 },
      shadowOpacity: 0.25,
      shadowRadius: 12,
      elevation: 8,
    },
    dimmed: { opacity: 0.3 },
    pressed: { opacity: 0.75, transform: [{ scale: 0.97 }] },
    label: {
      fontFamily: 'Inter_700Bold',
      fontSize: scaleFont(15, scale),
      textAlign: 'center',
      width: '100%',
    },
    labelActive: { color: '#fff' },
    liveBadge: {
      position: 'absolute',
      top: 10,
      right: 10,
      backgroundColor: 'rgba(255,255,255,0.25)',
      paddingHorizontal: 8,
      paddingVertical: 3,
      borderRadius: 6,
    },
    liveBadgeText: {
      fontFamily: 'Inter_700Bold',
      fontSize: scaleFont(10, scale),
      color: '#fff',
      letterSpacing: 0.8,
    },
    pulse: {
      position: 'absolute',
      width: '120%',
      aspectRatio: 1,
      borderRadius: 999,
      borderWidth: 2,
    },
  });
}

// ─── Status row ──────────────────────────────────────────────────────────────
function StatusRow({ icon, label, value, ok, isLast }: StatusRowProps) {
  const { scale } = useFontScale();
  const styles = React.useMemo(() => createStyles(scale), [scale]);
  return (
    <View style={[styles.statusRow, !isLast && styles.statusRowBorder]}>
      <View style={styles.statusLeft}>
        <Ionicons name={icon} size={16} color={colors.textSecondary} />
        <Text style={[styles.body, styles.statusLabel]}>{label}</Text>
      </View>
      <Text style={[styles.body, {
        color: ok ? colors.success : colors.textMuted,
        fontFamily: 'Inter_600SemiBold',
      }]}>
        {value}
      </Text>
    </View>
  );
}

// ─── Styles ──────────────────────────────────────────────────────────────────
function createStyles(scale: number) {
  const type = scaleTypography(typography, scale);
  return StyleSheet.create({
    screen: { flex: 1, backgroundColor: colors.background },
    keyboardAvoid: { flex: 1 },
    meta: type.meta,
    body: type.body,
    eyebrow: type.eyebrow,
    content: { padding: 16, paddingBottom: 32, gap: 16 },

    heading: { gap: 4 },
    headingTitle: {
      fontFamily: 'Inter_700Bold',
      fontSize: scaleFont(20, scale),
      color: colors.textPrimary,
    },
    headingSub: { ...type.meta, lineHeight: scaleFont(19, scale) },

    grid: {
      gap: 12,
    },
    gridRow: {
      flexDirection: 'row',
      justifyContent: 'space-between',
      gap: 12,
    },

    modalOverlay: {
      flex: 1,
      backgroundColor: 'rgba(0, 0, 0, 0.45)',
      justifyContent: 'center',
      alignItems: 'center',
      padding: 20,
    },
    actionPanel: {
      gap: 10,
      backgroundColor: colors.surface,
      borderRadius: 18,
      padding: 18,
      borderWidth: 1,
      borderColor: colors.border,
      width: '100%',
      maxWidth: 360,
      shadowColor: '#000',
      shadowOffset: { width: 0, height: 10 },
      shadowOpacity: 0.2,
      shadowRadius: 18,
      elevation: 10,
    },
    actionTitle: {
      fontFamily: 'Inter_700Bold',
      fontSize: scaleFont(15, scale),
      color: colors.textPrimary,
    },
    primaryAction: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'center',
      gap: 8,
      backgroundColor: colors.primary,
      paddingVertical: 14,
      borderRadius: 12,
      shadowColor: colors.primary,
      shadowOffset: { width: 0, height: 4 },
      shadowOpacity: 0.25,
      shadowRadius: 8,
      elevation: 4,
      width: '100%',
    },
    primaryActionText: {
      color: '#FFFFFF',
      fontFamily: 'Inter_700Bold',
      fontSize: scaleFont(15, scale),
      flexShrink: 1,
    },
    secondaryAction: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'center',
      gap: 8,
      backgroundColor: '#FDECEC',
      paddingVertical: 14,
      borderRadius: 12,
      borderWidth: 1,
      borderColor: '#F5C5C5',
      width: '100%',
    },
    secondaryActionText: {
      color: colors.primary,
      fontFamily: 'Inter_600SemiBold',
      fontSize: scaleFont(15, scale),
      flexShrink: 1,
    },
    cancelAction: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'center',
      gap: 8,
      backgroundColor: colors.surface,
      paddingVertical: 12,
      borderRadius: 12,
      borderWidth: 1,
      borderColor: colors.border,
      width: '100%',
    },
    cancelActionText: {
      color: colors.textSecondary,
      fontFamily: 'Inter_600SemiBold',
      fontSize: scaleFont(14, scale),
      flexShrink: 1,
    },
    proofCard: {
      gap: 8,
    },
    proofImage: {
      width: '100%',
      height: Math.min(screenWidth * 0.5, 220),
      borderRadius: 12,
      backgroundColor: colors.inactiveBg,
    },

    statusCard: {},
    statusRow: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      paddingVertical: 10,
      flexWrap: 'wrap',
      gap: 6,
    },
    statusRowBorder: { borderBottomWidth: 1, borderBottomColor: colors.border },
    statusLeft: { flexDirection: 'row', alignItems: 'center', gap: 8, flexShrink: 1, maxWidth: '65%' },
    statusLabel: { flexShrink: 1 },
  });
}