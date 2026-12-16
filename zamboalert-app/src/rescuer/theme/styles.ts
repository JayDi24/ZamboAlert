// Shared styles for the signed-in rescuer screens. Every fontSize and
// lineHeight follows the Text size setting (FontScaleContext); at Default
// (scale 1) the sizes are exactly the literals below.
import { useMemo } from 'react';
import { StyleSheet, Platform } from 'react-native';
import { scaleFont } from '../../theme/fontScale';
import { useFontScale } from '../../context/FontScaleContext';

function buildStyles(scale: number) {
  const f = (size: number) => scaleFont(size, scale);
  return StyleSheet.create({
    container: {
      flex: 1,
      backgroundColor: "#ffffff",
    },
    topStatusBar: {
      backgroundColor: "#ffffff",
      paddingHorizontal: 20,
      paddingTop: Platform.OS === 'ios' ? 0 : 12,
      paddingBottom: 8,
      flexDirection: "row",
      alignItems: "center",
      justifyContent: "space-between",
      borderBottomWidth: 1,
      borderBottomColor: "rgba(0,0,0,0.06)",
    },
    topStatusClock: {
      fontSize: f(12),
      fontWeight: "bold",
      color: "#000000",
    },
    topStatusRight: {
      flexDirection: "row",
      alignItems: "center",
      gap: 12,
    },
    topStatusBleText: {
      fontSize: f(10),
      color: "#2563eb",
      fontWeight: "600",
      marginLeft: 4,
    },
    row: {
      flexDirection: "row",
      alignItems: "center",
    },
    header: {
      backgroundColor: "#ffffff",
      paddingHorizontal: 20,
      paddingBottom: 12,
      flexDirection: "row",
      alignItems: "center",
      justifyContent: "space-between",
      borderBottomWidth: 1,
      borderBottomColor: "rgba(0,0,0,0.06)",
    },
    headerLeft: {
      flex: 1,
      flexDirection: "column",
      marginRight: 12,
    },
    headerLogoBox: {
      width: 20,
      height: 20,
      backgroundColor: "#dc2626",
      borderRadius: 4,
      alignItems: "center",
      justifyContent: "center",
      marginRight: 8,
    },
    headerTitle: {
      flexShrink: 1,
      fontSize: f(15),
      fontWeight: "bold",
      color: "#000000",
      letterSpacing: -0.3,
    },
    headerBadge: {
      backgroundColor: "#dc2626",
      paddingHorizontal: 6,
      paddingVertical: 2,
      borderRadius: 4,
      marginLeft: 8,
    },
    headerBadgeText: {
      fontSize: f(9),
      fontFamily: Platform.OS === 'ios' ? 'Courier' : 'monospace',
      color: "#ffffff",
      fontWeight: "bold",
      letterSpacing: 0.5,
    },
    headerSubtitle: {
      flexShrink: 1,
      fontSize: f(10),
      color: "#9ca3af",
      marginLeft: 6,
    },
    headerHelpBtn: {
      flexDirection: "row",
      alignItems: "center",
      backgroundColor: "#ef4444",
      paddingHorizontal: 12,
      paddingVertical: 8,
      borderRadius: 18,
      gap: 6,
    },
    headerHelpText: {
      color: "#ffffff",
      fontSize: f(12),
      fontWeight: "bold",
    },

    sectionTitle: {
      fontSize: f(16),
      fontWeight: "bold",
      color: "#111827",
      marginBottom: 12,
    },
    logActionCard: {
      backgroundColor: "#ffffff",
      padding: 16,
      borderRadius: 12,
      marginBottom: 16,
      borderWidth: 1,
      borderColor: "rgba(0,0,0,0.08)",
    },
    disasterButtons: {
      flexDirection: "row",
      justifyContent: "space-between",
      marginBottom: 12,
    },
    disasterBtn: {
      flex: 1,
      paddingVertical: 10,
      backgroundColor: "#f3f4f6",
      borderRadius: 8,
      marginHorizontal: 4,
      alignItems: "center",
    },
    disasterBtnActive: {
      backgroundColor: "#dc2626",
    },
    disasterBtnText: {
      color: "#4b5563",
      fontSize: f(12),
      fontWeight: "600",
    },
    disasterBtnTextActive: {
      color: "#ffffff",
    },
    input: {
      backgroundColor: "#f9fafb",
      color: "#1f2937",
      padding: 12,
      borderRadius: 8,
      borderWidth: 1,
      borderColor: "rgba(0,0,0,0.08)",
      fontSize: f(16),
      marginBottom: 12,
    },
    submitLogBtn: {
      backgroundColor: "#dc2626",
      padding: 14,
      borderRadius: 8,
      alignItems: "center",
    },
    submitLogBtnText: {
      color: "#ffffff",
      fontWeight: "bold",
      fontSize: f(16),
    },
    headerSettingsBtn: {
      width: 36,
      height: 36,
      backgroundColor: "#f3f4f6",
      borderRadius: 18,
      alignItems: "center",
      justifyContent: "center",
    },
    criticalAlertBanner: {
      backgroundColor: "#dc2626",
      paddingHorizontal: 20,
      paddingVertical: 10,
      flexDirection: "row",
      alignItems: "center",
      justifyContent: "space-between",
    },
    criticalAlertText: {
      flexShrink: 1,
      fontSize: f(11),
      color: "#ffffff",
      fontWeight: "600",
    },
    scrollContent: {
      flex: 1,
    },
    scrollContentContainer: {
      paddingHorizontal: 16,
      paddingVertical: 16,
    },
    bottomNav: {
      backgroundColor: "#ffffff",
      borderTopWidth: 1,
      borderTopColor: "rgba(0,0,0,0.08)",
      paddingHorizontal: 8,
      paddingTop: 8,
      flexDirection: "row",
    },
    bottomNavTab: {
      flex: 1,
      alignItems: "center",
      gap: 4,
      paddingVertical: 8,
      borderRadius: 12,
    },
    bottomNavTabActive: {
      backgroundColor: "#fef2f2",
    },
    bottomNavText: {
      fontSize: f(10),
      fontWeight: "600",
    },
    // Shared Components styles extracted
    // Radar View styles
    viewContainer: {
      flexDirection: "column",
      gap: 16,
    },
    card: {
      backgroundColor: "#ffffff",
      borderRadius: 16,
      borderWidth: 1,
      borderColor: "rgba(0,0,0,0.08)",
      padding: 20,
      shadowColor: "#000",
      shadowOffset: { width: 0, height: 1 },
      shadowOpacity: 0.05,
      shadowRadius: 2,
      elevation: 1,
    },
    cardHeader: {
      flexDirection: "row",
      justifyContent: "space-between",
      alignItems: "center",
      marginBottom: 16,
    },
    cardSubtitle: {
      fontSize: f(10),
      fontWeight: "600",
      color: "#9ca3af",
      letterSpacing: 1,
    },
    cardTitle: {
      fontSize: f(18),
      fontWeight: "bold",
      color: "#000000",
      marginTop: 2,
    },
    badge: {
      paddingHorizontal: 12,
      paddingVertical: 4,
      borderRadius: 9999,
    },
    badgeText: {
      fontSize: f(11),
      fontFamily: Platform.OS === 'ios' ? 'Courier' : 'monospace',
      fontWeight: "bold",
    },
    radarWrapper: {
      alignItems: "center",
      justifyContent: "center",
      marginVertical: 12,
    },
    radarCircle: {
      width: 208,
      height: 208,
      borderRadius: 104,
      position: "relative",
      alignItems: "center",
      justifyContent: "center",
    },
    radarCenterDot: {
      width: 12,
      height: 12,
      borderRadius: 6,
      backgroundColor: "#dc2626",
      position: "absolute",
      zIndex: 10,
      shadowColor: "#000",
      shadowOffset: { width: 0, height: 2 },
      shadowOpacity: 0.3,
      shadowRadius: 2,
      elevation: 3,
    },
    compassLabelContainer: {
      position: "absolute",
      alignItems: "center",
      justifyContent: "center",
      zIndex: 5,
    },
    compassLabelText: {
      fontSize: f(10),
      fontWeight: "bold",
      textAlign: "center",
    },
    arrowWrapper: {
      position: "absolute",
      left: 0,
      right: 0,
      top: 0,
      bottom: 0,
      alignItems: "center",
      justifyContent: "center",
      zIndex: 2,
    },
    arrowContainer: {
      height: 80,
      alignItems: "center",
      justifyContent: "flex-start",
    },
    radarDot: {
      position: "absolute",
      zIndex: 15,
    },
    statsRow: {
      flexDirection: "row",
      justifyContent: "center",
      alignItems: "center",
      gap: 20,
      marginTop: 16,
    },
    statCell: {
      flex: 1,
      alignItems: "center",
    },
    statVal: {
      fontSize: f(26),
      fontWeight: "bold",
      color: "#000000",
    },
    statLabel: {
      fontSize: f(10),
      color: "#9ca3af",
      fontFamily: Platform.OS === 'ios' ? 'Courier' : 'monospace',
      marginTop: 2,
    },
    statDivider: {
      width: 1,
      height: 28,
      backgroundColor: "rgba(0,0,0,0.1)",
    },
    listContainer: {
      flexDirection: "column",
      gap: 8,
    },
    victimCard: {
      width: "100%",
      backgroundColor: "#ffffff",
      borderRadius: 12,
      borderWidth: 1,
      padding: 16,
      flexDirection: "column",
    },
    victimCardNormal: {
      borderColor: "rgba(0,0,0,0.08)",
    },
    victimCardSelected: {
      borderColor: "#dc2626",
      shadowColor: "#dc2626",
      shadowOffset: { width: 0, height: 4 },
      shadowOpacity: 0.1,
      shadowRadius: 6,
      elevation: 2,
    },
    victimCardHeader: {
      flexDirection: "row",
      justifyContent: "space-between",
      alignItems: "center",
    },
    victimCardLeft: {
      flexDirection: "row",
      alignItems: "center",
      gap: 12,
      flex: 1,
    },
    victimCardMeta: {
      flexDirection: "column",
      flexShrink: 1,
    },
    victimCardTitle: {
      fontSize: f(12),
      fontWeight: "bold",
      color: "#000000",
    },
    victimCardSubRow: {
      flexDirection: "row",
      flexWrap: "wrap",
      alignItems: "center",
      marginTop: 2,
    },
    victimCardSubText: {
      fontSize: f(11),
      color: "#9ca3af",
    },
    bullet: {
      color: "#e5e7eb",
      marginHorizontal: 8,
    },
    victimCardRight: {
      flexDirection: "row",
      alignItems: "center",
      gap: 12,
    },
    heartRateContainer: {
      flexDirection: "row",
      alignItems: "center",
      gap: 4,
    },
    heartRateText: {
      fontSize: f(11),
      color: "#000000",
    },
    miniBadge: {
      paddingHorizontal: 8,
      paddingVertical: 2,
      borderRadius: 9999,
    },
    miniBadgeText: {
      fontSize: f(10),
      fontFamily: Platform.OS === 'ios' ? 'Courier' : 'monospace',
      fontWeight: "bold",
    },
    victimDetails: {
      marginTop: 12,
      paddingTop: 12,
      borderTopWidth: 1,
      borderTopColor: "rgba(0,0,0,0.06)",
      flexDirection: "row",
      justifyContent: "space-between",
    },
    detailCol: {
      flex: 1,
    },
    detailLabel: {
      fontSize: f(9),
      fontFamily: Platform.OS === 'ios' ? 'Courier' : 'monospace',
      color: "#9ca3af",
      textTransform: "uppercase",
      letterSpacing: 0.5,
    },
    detailVal: {
      fontSize: f(14),
      fontWeight: "bold",
      marginTop: 4,
    },
    detailUnit: {
      fontSize: f(10),
      color: "#9ca3af",
      fontWeight: "normal",
    },
    // Map View styles
    mapCard: {
      backgroundColor: "#ffffff",
      borderRadius: 16,
      borderWidth: 1,
      borderColor: "rgba(0,0,0,0.08)",
      overflow: "hidden",
      shadowColor: "#000",
      shadowOffset: { width: 0, height: 1 },
      shadowOpacity: 0.05,
      shadowRadius: 2,
      elevation: 1,
    },
    mapHeader: {
      paddingHorizontal: 16,
      paddingVertical: 12,
      flexDirection: "row",
      justifyContent: "space-between",
      alignItems: "center",
      borderBottomWidth: 1,
      borderBottomColor: "rgba(0,0,0,0.06)",
    },
    mapHeaderText: {
      flexShrink: 1,
      fontSize: f(12),
      fontWeight: "600",
      color: "#000000",
      marginLeft: 8,
    },
    mapDotIndicator: {
      width: 6,
      height: 6,
      borderRadius: 3,
      backgroundColor: "#22c55e",
      marginRight: 6,
    },
    mapHeaderStatusText: {
      fontSize: f(10),
      color: "#6b7280",
    },
    mapBody: {
      backgroundColor: "#f9fafb",
      height: 280,
      position: "relative",
    },
    userIconContainer: {
      position: "absolute",
      width: 24,
      height: 24,
      marginLeft: -12,
      marginTop: -12,
      alignItems: "center",
      justifyContent: "center",
      zIndex: 10,
    },
    userIconWrapper: {
      position: "relative",
      width: 24,
      height: 24,
      alignItems: "center",
      justifyContent: "center",
    },
    userIconPing: {
      position: "absolute",
      width: 20,
      height: 20,
      borderRadius: 10,
      backgroundColor: "rgba(37, 99, 235, 0.2)",
    },
    userIconPulse: {
      position: "absolute",
      width: 14,
      height: 14,
      borderRadius: 7,
      backgroundColor: "rgba(37, 99, 235, 0.4)",
    },
    userIconCenter: {
      position: "absolute",
      width: 12,
      height: 12,
      borderRadius: 6,
      backgroundColor: "#2563eb",
      alignItems: "center",
      justifyContent: "center",
    },
    mapCompassHud: {
      position: "absolute",
      top: 12,
      right: 16,
      backgroundColor: "#ffffff",
      width: 32,
      height: 32,
      borderRadius: 16,
      alignItems: "center",
      justifyContent: "center",
      borderWidth: 1,
      borderColor: "rgba(0,0,0,0.1)",
      shadowColor: "#000",
      shadowOffset: { width: 0, height: 1 },
      shadowOpacity: 0.1,
      shadowRadius: 1,
      elevation: 2,
    },
    mapCompassText: {
      fontSize: 10,
      fontWeight: "bold",
      color: "#dc2626",
    },
    mapScaleHud: {
      position: "absolute",
      bottom: 12,
      right: 16,
      alignItems: "flex-end",
      gap: 4,
    },
    mapScaleBar: {
      height: 2,
      width: 48,
      backgroundColor: "rgba(0,0,0,0.4)",
    },
    mapScaleText: {
      fontSize: 9,
      color: "rgba(0,0,0,0.4)",
    },
    legendContainer: {
      paddingHorizontal: 16,
      paddingVertical: 10,
      borderTopWidth: 1,
      borderTopColor: "rgba(0,0,0,0.06)",
      flexDirection: "row",
      flexWrap: "wrap",
      gap: 16,
      backgroundColor: "#ffffff",
    },
    legendItem: {
      flexDirection: "row",
      alignItems: "center",
      gap: 6,
    },
    legendDot: {
      width: 10,
      height: 10,
      borderRadius: 5,
    },
    legendText: {
      fontSize: f(10),
      color: "#6b7280",
    },
    navPanel: {
      backgroundColor: "#ffffff",
      borderRadius: 16,
      borderWidth: 1,
      borderColor: "rgba(0,0,0,0.08)",
      padding: 16,
      flexDirection: "column",
      gap: 12,
    },
    navPanelHeader: {
      flexDirection: "row",
      justifyContent: "space-between",
      alignItems: "flex-start",
    },
    navStatusDot: {
      width: 8,
      height: 8,
      borderRadius: 4,
      marginRight: 8,
    },
    navVictimLabel: {
      fontSize: f(13),
      fontWeight: "bold",
      color: "#000000",
    },
    navVictimFloor: {
      fontSize: f(10),
      color: "#9ca3af",
      marginLeft: 8,
    },
    navStatusText: {
      fontSize: f(10),
      color: "#9ca3af",
      fontFamily: Platform.OS === 'ios' ? 'Courier' : 'monospace',
      marginTop: 4,
    },
    navDistanceText: {
      fontSize: f(14),
      fontWeight: "bold",
      color: "#dc2626",
    },
    navBearingText: {
      fontSize: f(10),
      color: "#9ca3af",
      marginTop: 2,
    },
    navActionRow: {
      flexDirection: "row",
      gap: 8,
    },
    navBtnPrimary: {
      flex: 1,
      minHeight: 40,
      paddingVertical: 6,
      paddingHorizontal: 8,
      borderRadius: 10,
      flexDirection: "row",
      alignItems: "center",
      justifyContent: "center",
      gap: 6,
    },
    navBtnActive: {
      backgroundColor: "#f59e0b",
    },
    navBtnInactive: {
      backgroundColor: "#dc2626",
    },
    navBtnText: {
      flexShrink: 1,
      textAlign: "center",
      fontSize: f(12),
      fontWeight: "600",
      color: "#ffffff",
    },
    navBtnSwitch: {
      flex: 1,
      minHeight: 40,
      paddingVertical: 6,
      paddingHorizontal: 8,
      borderRadius: 10,
      backgroundColor: "#f3f4f6",
      flexDirection: "row",
      alignItems: "center",
      justifyContent: "center",
      gap: 6,
    },
    navBtnSwitchText: {
      flexShrink: 1,
      textAlign: "center",
      fontSize: f(12),
      fontWeight: "600",
      color: "#374151",
    },
    navBtnReset: {
      paddingHorizontal: 12,
      minHeight: 40,
      paddingVertical: 6,
      borderRadius: 10,
      borderWidth: 1,
      borderColor: "rgba(0,0,0,0.08)",
      alignItems: "center",
      justifyContent: "center",
    },
    navBtnResetText: {
      fontSize: f(12),
      fontWeight: "600",
      color: "#6b7280",
    },
    floorCard: {
      backgroundColor: "#ffffff",
      borderRadius: 16,
      borderWidth: 1,
      borderColor: "rgba(0,0,0,0.08)",
      padding: 16,
    },
    floorCardTitle: {
      fontSize: f(10),
      color: "#9ca3af",
      letterSpacing: 1,
      marginBottom: 12,
    },
    floorBtnRow: {
      flexDirection: "row",
      gap: 8,
    },
    floorBtn: {
      flex: 1,
      minHeight: 36,
      paddingVertical: 4,
      borderRadius: 8,
      alignItems: "center",
      justifyContent: "center",
    },
    floorBtnNormal: {
      backgroundColor: "#f3f4f6",
    },
    floorBtnSelected: {
      backgroundColor: "#dc2626",
    },
    floorBtnText: {
      fontSize: f(12),
      fontWeight: "bold",
    },
    disabledBtn: {
      opacity: 0.5,
    },
    // Assignment card (top of Pods view)
    assignmentHeaderRow: {
      flexDirection: "row",
      justifyContent: "space-between",
      alignItems: "center",
      marginBottom: 8,
    },
    assignmentChip: {
      paddingHorizontal: 10,
      paddingVertical: 3,
      borderRadius: 9999,
    },
    assignmentChipAssigned: {
      backgroundColor: "#fef3c7",
    },
    assignmentChipAccepted: {
      backgroundColor: "#dbeafe",
    },
    assignmentChipArrived: {
      backgroundColor: "#dcfce7",
    },
    assignmentChipTextAssigned: {
      color: "#b45309",
    },
    assignmentChipTextAccepted: {
      color: "#1d4ed8",
    },
    assignmentChipTextArrived: {
      color: "#15803d",
    },
    assignmentTitle: {
      fontSize: f(16),
      fontWeight: "bold",
      color: "#000000",
    },
    assignmentDetail: {
      fontSize: f(11),
      color: "#6b7280",
      marginTop: 4,
    },
    assignmentActions: {
      flexDirection: "row",
      gap: 8,
      marginTop: 12,
    },
    assignmentBtn: {
      minHeight: 44,
    },
    assignmentBtnOutline: {
      flex: 1,
      minHeight: 44,
      paddingHorizontal: 8,
      borderRadius: 10,
      borderWidth: 1,
      borderColor: "#dc2626",
      backgroundColor: "#ffffff",
      flexDirection: "row",
      alignItems: "center",
      justifyContent: "center",
      gap: 6,
    },
    assignmentBtnOutlineText: {
      flexShrink: 1,
      textAlign: "center",
      fontSize: f(12),
      fontWeight: "600",
      color: "#dc2626",
    },
    assignmentOnSceneText: {
      fontSize: f(12),
      color: "#15803d",
      fontWeight: "600",
      marginTop: 12,
    },
    // Pods View styles
    podsOverviewGrid: {
      flexDirection: "row",
      gap: 12,
    },
    podsOverviewCard: {
      flex: 1,
      backgroundColor: "#ffffff",
      borderRadius: 12,
      borderWidth: 1,
      borderColor: "rgba(0,0,0,0.08)",
      paddingVertical: 12,
      alignItems: "center",
    },
    podsOverviewVal: {
      fontSize: f(24),
      fontWeight: "bold",
    },
    podsOverviewLabel: {
      fontSize: f(9),
      color: "#9ca3af",
      letterSpacing: 0.5,
      marginTop: 4,
    },
    podCard: {
      backgroundColor: "#ffffff",
      borderRadius: 12,
      borderWidth: 1,
      borderColor: "rgba(0,0,0,0.08)",
      padding: 16,
      flexDirection: "column",
    },
    podCardOffline: {
      opacity: 0.6,
    },
    podCardHeader: {
      flexDirection: "row",
      justifyContent: "space-between",
      alignItems: "flex-start",
      marginBottom: 12,
    },
    podCardLeft: {
      flexDirection: "row",
      alignItems: "center",
      gap: 10,
      flex: 1,
    },
    podCardMeta: {
      flexDirection: "column",
      flexShrink: 1,
    },
    podCardTitle: {
      fontSize: f(13),
      fontWeight: "bold",
      color: "#000000",
    },
    podCardSubText: {
      fontSize: f(10),
      color: "#9ca3af",
      marginTop: 2,
    },
    podStatsRow: {
      flexDirection: "row",
      gap: 12,
    },
    podStatCol: {
      flex: 1,
    },
    podStatLabel: {
      fontSize: f(9),
      fontFamily: Platform.OS === 'ios' ? 'Courier' : 'monospace',
      color: "#9ca3af",
      textTransform: "uppercase",
      letterSpacing: 0.5,
      marginBottom: 4,
    },
    progressBarBg: {
      height: 6,
      backgroundColor: "#f3f4f6",
      borderRadius: 3,
      overflow: "hidden",
      marginBottom: 4,
    },
    progressBarFill: {
      height: "100%",
      borderRadius: 3,
    },
    podStatVal: {
      fontSize: f(11),
      fontWeight: "600",
    },
    hopsVal: {
      fontSize: f(18),
      fontWeight: "bold",
      color: "#000000",
    },
    podAlertBanner: {
      marginTop: 12,
      flexDirection: "row",
      alignItems: "center",
      backgroundColor: "#fef2f2",
      borderColor: "#fecaca",
      borderWidth: 1,
      borderRadius: 8,
      paddingHorizontal: 12,
      paddingVertical: 8,
      gap: 8,
    },
    podAlertText: {
      fontSize: f(11),
      color: "#dc2626",
    },
    // Log View styles
    logCard: {
      backgroundColor: "#ffffff",
      borderRadius: 12,
      borderWidth: 1,
      borderColor: "rgba(0,0,0,0.08)",
      padding: 16,
      flexDirection: "column",
    },
    logCardHeader: {
      flexDirection: "row",
      justifyContent: "space-between",
      alignItems: "center",
      marginBottom: 6,
    },
    logCardLabel: {
      fontSize: f(10),
      fontWeight: "bold",
    },
    logCardTime: {
      fontSize: f(10),
      color: "#9ca3af",
    },
    logCardMessage: {
      fontSize: f(12),
      color: "rgba(0,0,0,0.8)",
      lineHeight: f(18),
    },
    // Toast notifications styles
    toastOverlay: {
      position: "absolute",
      top: Platform.OS === 'ios' ? 60 : 40,
      left: 20,
      right: 20,
      zIndex: 9999,
      alignItems: "center",
    },
    toastAlert: {
      width: "100%",
      borderRadius: 12,
      paddingHorizontal: 16,
      paddingVertical: 12,
      shadowColor: "#000",
      shadowOffset: { width: 0, height: 4 },
      shadowOpacity: 0.15,
      shadowRadius: 8,
      elevation: 6,
      borderWidth: 1,
    },
    toastSuccess: {
      backgroundColor: "#f0fdf4",
      borderColor: "#bbf7d0",
    },
    toastInfo: {
      backgroundColor: "#eff6ff",
      borderColor: "#bfdbfe",
    },
    toastTitle: {
      flexShrink: 1,
      fontSize: f(12),
      fontWeight: "bold",
      color: "#1f2937",
    },
    toastDesc: {
      fontSize: f(11),
      color: "#4b5563",
      marginTop: 4,
      lineHeight: f(15),
    },
    // Helper utility styles
    textRed: {
      color: "#dc2626",
    },
    textRedBold: {
      color: "#dc2626",
      fontWeight: "bold",
    },
    textBlack: {
      color: "#000000",
    },
    textBlackBold: {
      color: "#000000",
      fontWeight: "bold",
    },
    textWhite: {
      color: "#ffffff",
    },
    textMuted: {
      color: "#9ca3af",
    },
    alignRight: {
      alignItems: "flex-end",
    },
    // Victim marker positions on Map
    mapVictimContainer: {
      position: 'absolute',
      width: 40,
      height: 30,
      alignItems: 'center',
      justifyContent: 'flex-start',
      transform: [{ translateX: -20 }, { translateY: -30 }],
    },
    mapVictimDot: {
      width: 22,
      height: 22,
      borderRadius: 11,
      alignItems: 'center',
      justifyContent: 'center',
      shadowColor: '#000',
      shadowOffset: { width: 0, height: 2 },
      shadowOpacity: 0.2,
      shadowRadius: 2,
      elevation: 3,
    },
    // Map marker labels stay at a fixed size, like the Leaflet markers.
    mapVictimText: {
      fontSize: 9,
      fontWeight: 'bold',
      color: '#ffffff',
      fontFamily: Platform.OS === 'ios' ? 'Courier' : 'monospace',
    },
    mapVictimStem: {
      width: 1.5,
      height: 8,
    },
    navBtnUpdate: {
      paddingHorizontal: 12,
      minHeight: 40,
      paddingVertical: 6,
      borderRadius: 10,
      backgroundColor: "#eff6ff",
      borderWidth: 1,
      borderColor: "#bfdbfe",
      alignItems: "center",
      justifyContent: "center",
      marginRight: 8,
    },
    navBtnUpdateText: {
      fontSize: f(12),
      fontWeight: "600",
      color: "#2563eb",
    },
    modalOverlay: {
      position: "absolute",
      top: 0,
      left: 0,
      right: 0,
      bottom: 0,
      backgroundColor: "rgba(0,0,0,0.5)",
      justifyContent: "center",
      alignItems: "center",
      zIndex: 10000,
      paddingHorizontal: 24,
    },
    modalContent: {
      width: "100%",
      backgroundColor: "#ffffff",
      borderRadius: 16,
      padding: 24,
      shadowColor: "#000",
      shadowOffset: { width: 0, height: 4 },
      shadowOpacity: 0.25,
      shadowRadius: 10,
      elevation: 8,
    },
    modalTitle: {
      flexShrink: 1,
      fontSize: f(18),
      fontWeight: "bold",
      color: "#111827",
      marginBottom: 8,
    },
    modalSubtitle: {
      fontSize: f(13),
      color: "#6b7280",
      marginBottom: 20,
    },
  });
}

export type RescuerStyles = ReturnType<typeof buildStyles>;

// One StyleSheet per scale (there are only four text sizes).
const cache = new Map<number, RescuerStyles>();

/** The rescuer styles with text at the given scale. */
export function createStyles(scale: number): RescuerStyles {
  let found = cache.get(scale);
  if (!found) {
    found = buildStyles(scale);
    cache.set(scale, found);
  }
  return found;
}

/** The rescuer styles at the current Text size setting. */
export function useRescuerStyles(): RescuerStyles {
  const { scale } = useFontScale();
  return useMemo(() => createStyles(scale), [scale]);
}
