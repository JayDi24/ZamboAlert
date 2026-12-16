import React, { useEffect, useState } from 'react';
import { View, Text, StyleSheet, ActivityIndicator } from 'react-native';
import { NavigationContainer, createNavigationContainerRef } from '@react-navigation/native';
import { createBottomTabNavigator } from '@react-navigation/bottom-tabs';
import { createNativeStackNavigator } from '@react-navigation/native-stack';
import { Ionicons } from '@expo/vector-icons';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { colors } from '../theme/colors';
import { scaleFont } from '../theme/fontScale';
import { useAuth } from '../context/AuthContext';
import { useFontScale, useScaledTypography } from '../context/FontScaleContext';
import { useAppState } from '../context/AppStateContext';
import {
  hasResumableSos,
  loadPermissionsOnboarded,
  savePermissionsOnboarded,
} from '../services/permissionOnboarding';
import { useNotificationPrompt } from '../services/notificationPrompt';
import { onNotificationTap } from '../services/notifications';

import WelcomeScreen  from '../screens/auth/WelcomeScreen';
import LoginScreen    from '../screens/auth/LoginScreen';
import SignUpScreen   from '../screens/auth/SignUpScreen';
import TermsScreen    from '../screens/auth/TermsScreen';
import RescuerVerificationScreen from '../screens/auth/RescuerVerificationScreen';
import PermissionsOnboardingScreen from '../screens/shared/PermissionsOnboardingScreen';

import SOSScreen      from '../screens/Citizen/SOSScreen';
import StatusScreen   from '../screens/Citizen/StatusScreen';
import LogScreen      from '../screens/Citizen/LogScreen';
import SettingsScreen from '../screens/Citizen/SettingsScreen';
import { ToastProvider } from '../rescuer/context/ToastContext';
import { MainTabNavigator as RescuerTabNavigator } from '../rescuer/navigation/MainTabNavigator';
const Tab   = createBottomTabNavigator();
const Stack = createNativeStackNavigator();
const navigationRef = createNavigationContainerRef<{ Status: undefined }>();

const TAB_ICONS: Record<string, { active: keyof typeof Ionicons.glyphMap; inactive: keyof typeof Ionicons.glyphMap }> = {
  SOS:      { active: 'warning',   inactive: 'warning-outline' },
  Status:   { active: 'bluetooth', inactive: 'bluetooth-outline' },
  Log:      { active: 'time',      inactive: 'time-outline' },
  Settings: { active: 'settings',  inactive: 'settings-outline' },
};

function CitizenTabs() {
  const insets = useSafeAreaInsets();
  const { scale } = useFontScale();
  const type = useScaledTypography();
  // Extra bar height for labels above the default size (0 at Default/Small).
  const labelGrowth = Math.max(0, scaleFont(14, scale) - 14);

  // A tapped rescue update opens the Status tab, also when the tap opened the app.
  useEffect(() => onNotificationTap('sos', () => {
    if (navigationRef.isReady()) navigationRef.navigate('Status');
  }), []);

  return (
    <Tab.Navigator
      id="citizen-tabs"
      screenOptions={({ route }) => ({
        headerShown: false,
        tabBarStyle: [styles.tabBar, { height: 64 + labelGrowth + insets.bottom, paddingBottom: 8 + insets.bottom }],
        tabBarIcon: ({ focused }) => {
          const icons = TAB_ICONS[route.name];
          return (
            <View style={[styles.iconWrap, focused && styles.iconWrapActive]}>
              <Ionicons
                name={focused ? icons.active : icons.inactive}
                size={20}
                color={focused ? colors.primary : colors.textMuted}
              />
            </View>
          );
        },
        tabBarLabel: ({ focused }) => (
          <Text style={[type.tabLabel, { color: focused ? colors.primary : colors.textMuted }]}>
            {route.name}
          </Text>
        ),
      })}
    >
      <Tab.Screen name="SOS"      component={SOSScreen} />
      <Tab.Screen name="Status"   component={StatusScreen} />
      <Tab.Screen name="Log"      component={LogScreen} />
      <Tab.Screen name="Settings" component={SettingsScreen} />
    </Tab.Navigator>
  );
}

function AuthStack() {
  return (
    <Stack.Navigator
      id="auth-stack"
      screenOptions={{
        headerStyle: { backgroundColor: colors.background },
        headerTintColor: colors.textPrimary,
        headerTitleStyle: { fontFamily: 'Inter_600SemiBold', fontSize: 16 },
        headerShadowVisible: false,
      }}
    >
      <Stack.Screen name="Welcome" component={WelcomeScreen} options={{ headerShown: false }} />
      <Stack.Screen
        name="Terms"
        component={TermsScreen}
        options={{ headerShown: false, gestureEnabled: false }}
      />
      <Stack.Screen name="Login"   component={LoginScreen}   options={{ title: 'Login' }} />
      <Stack.Screen name="SignUp"  component={SignUpScreen}  options={{ title: 'Sign Up' }} />
      <Stack.Screen
        name="RescuerVerification"
        component={RescuerVerificationScreen}
        options={{ headerShown: false }}
      />
    </Stack.Navigator>
  );
}

/**
 * Whether the signed-in user must first go through the Bluetooth + Location
 * setup (once per install). A citizen whose SOS is on, or is about to be
 * resumed from the phone, goes straight to the tabs: the setup never stands in
 * front of an SOS. `onboarded` is true only once the setup itself is done.
 */
function usePermissionOnboardingGate(userId: string | null, role: string | null) {
  const { sosActive } = useAppState();
  // null while the saved flag is read.
  const [onboarded, setOnboarded] = useState<boolean | null>(null);
  // Citizen (user id) that skips the setup this session because of an SOS.
  const [sosBypassFor, setSosBypassFor] = useState<string | null>(null);
  // Citizen whose saved SOS was already looked for.
  const [sosCheckedFor, setSosCheckedFor] = useState<string | null>(null);

  useEffect(() => {
    let alive = true;
    void loadPermissionsOnboarded().then((done) => {
      // A finish while loading wins.
      if (alive) setOnboarded((prev) => prev || done);
    });
    return () => {
      alive = false;
    };
  }, []);

  const isCitizen = Boolean(userId) && role !== 'rescuer';

  useEffect(() => {
    if (!userId || !isCitizen || onboarded !== false) return;
    let alive = true;
    void hasResumableSos(userId)
      .catch(() => false)
      .then((resumable) => {
        if (!alive) return;
        if (resumable) setSosBypassFor(userId);
        setSosCheckedFor(userId);
      });
    return () => {
      alive = false;
    };
  }, [userId, isCitizen, onboarded]);

  // An SOS that comes on keeps the tabs for the rest of this session.
  useEffect(() => {
    if (sosActive && userId && isCitizen) setSosBypassFor(userId);
  }, [sosActive, userId, isCitizen]);

  const finish = () => {
    setOnboarded(true);
    void savePermissionsOnboarded();
  };

  const base = { onboarded: onboarded === true, finish };
  if (!userId || onboarded === true) return { state: 'tabs' as const, ...base };
  if (isCitizen && (sosActive || sosBypassFor === userId)) return { state: 'tabs' as const, ...base };
  if (onboarded === null || (isCitizen && sosCheckedFor !== userId)) return { state: 'loading' as const, ...base };
  return { state: 'onboarding' as const, ...base };
}

export default function RootNavigator() {
  const { user, restoring } = useAuth();
  const { sosActive } = useAppState();
  const gate = usePermissionOnboardingGate(user?.id ?? null, user?.role ?? null);
  useNotificationPrompt({
    userId: user && gate.onboarded ? user.id : null,
    isCitizen: user?.role === 'citizen',
    sosActive,
  });
  // Don't flash the Welcome screen while the saved login (or the setup flag)
  // is still being read.
  if (restoring || (user && gate.state === 'loading')) {
    return (
      <View style={styles.restoring}>
        <ActivityIndicator color={colors.primary} size="large" />
      </View>
    );
  }
  if (user && gate.state === 'onboarding') {
    return <PermissionsOnboardingScreen onDone={gate.finish} />;
  }
  return (
    <ToastProvider>
      <NavigationContainer ref={navigationRef}>
        {!user ? (
          <AuthStack />
        ) : user.role === 'rescuer' ? (
          <RescuerTabNavigator />
        ) : (
          <CitizenTabs />
        )}
      </NavigationContainer>
    </ToastProvider>
  );
}

const styles = StyleSheet.create({
  restoring: { flex: 1, alignItems: 'center', justifyContent: 'center' },
  tabBar: {
    backgroundColor: colors.surface,
    borderTopColor: colors.border,
    height: 64,
    paddingTop: 6,
    paddingBottom: 8,
  },
  iconWrap: {
    width: 40, height: 28, borderRadius: 10,
    alignItems: 'center', justifyContent: 'center',
  },
  iconWrapActive: { backgroundColor: colors.primaryLight },
});
