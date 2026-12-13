import React, { useState, useEffect, useRef, useCallback } from 'react';
import { View, Text, StyleSheet, Image, Animated, Easing, ScrollView, Pressable } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { Ionicons } from '@expo/vector-icons';
import { StatusBar } from 'expo-status-bar';
import { colors } from '../../theme/colors';
import { typography } from '../../theme/typography';
import { loadTermsAccepted } from '../../services/termsConsent';

const INTRO_LOGO_SIZE = 170;

export default function WelcomeScreen({ navigation }: any) {
  // Whether this phone already agreed to the Terms. Read on mount and on each
  // return to this screen; a press while it is still loading waits for it.
  const termsCheck = useRef<Promise<boolean> | null>(null);
  if (termsCheck.current === null) termsCheck.current = loadTermsAccepted();
  const opening = useRef(false);
  useEffect(() => {
    return navigation.addListener('focus', () => {
      termsCheck.current = loadTermsAccepted();
    });
  }, [navigation]);

  const openAuth = useCallback(async (next: 'Login' | 'SignUp') => {
    if (opening.current) return; // ignore a second tap while the first is deciding
    opening.current = true;
    let accepted = false;
    try {
      accepted = (await termsCheck.current) === true;
    } catch {
      accepted = false;
    }
    opening.current = false;
    if (accepted) navigation.navigate(next);
    else navigation.navigate('Terms', { next });
  }, [navigation]);

  // Intro: the logo fades in on a white screen, a shine sweeps across it,
  // then the intro fades away to show this page. The logo does not move.
  const [introDone, setIntroDone] = useState(false);
  const introOpacity = useRef(new Animated.Value(1)).current;
  const logoOpacity = useRef(new Animated.Value(0)).current;
  const logoScale = useRef(new Animated.Value(0.94)).current;
  const shineX = useRef(new Animated.Value(0)).current;
  const contentOpacity = useRef(new Animated.Value(0)).current;

  useEffect(() => {
    const intro = Animated.sequence([
      Animated.parallel([
        Animated.timing(logoOpacity, {
          toValue: 1,
          duration: 400,
          easing: Easing.out(Easing.cubic),
          useNativeDriver: true,
        }),
        Animated.timing(logoScale, {
          toValue: 1,
          duration: 400,
          easing: Easing.out(Easing.cubic),
          useNativeDriver: true,
        }),
      ]),
      Animated.timing(shineX, {
        toValue: 1,
        duration: 900,
        easing: Easing.inOut(Easing.quad),
        useNativeDriver: true,
      }),
      Animated.delay(250),
      Animated.parallel([
        Animated.timing(introOpacity, {
          toValue: 0,
          duration: 450,
          easing: Easing.out(Easing.quad),
          useNativeDriver: true,
        }),
        Animated.timing(contentOpacity, {
          toValue: 1,
          duration: 450,
          useNativeDriver: true,
        }),
      ]),
    ]);
    intro.start(({ finished }) => {
      if (finished) setIntroDone(true);
    });
    return () => intro.stop();
  }, []);

  // The shine band travels from left of the logo to right of it.
  const shineTranslate = shineX.interpolate({
    inputRange: [0, 1],
    outputRange: [-INTRO_LOGO_SIZE, INTRO_LOGO_SIZE * 1.4],
  });

  return (
    <View style={styles.container}>
      <SafeAreaView style={styles.safe}>
        <StatusBar style="dark" />

        <ScrollView
          contentContainerStyle={styles.scrollContainer}
          showsVerticalScrollIndicator={false}
        >
          <Animated.View style={[styles.mainContent, { opacity: contentOpacity }]}>
            <View style={styles.logoWrap}>
              <Image source={require('../../assets/zamboalert.png')} style={styles.logoImage} />
            </View>

            {/* Google-style Text Presentation */}
            <View style={styles.headerTextContainer}>
              <Text style={styles.appName}>ZamboAlert</Text>
              <Text style={styles.eyebrow}>Barangay Tumaga</Text>
              <Text style={styles.tagline}>
                Decentralized emergency communication for Barangay Tumaga. Keep in touch with responders even when all networks and internet are completely down.
              </Text>
            </View>

            {/* Google-style Cards */}
            <View style={styles.featuresContainer}>
              <FeatureCard 
                icon="bluetooth-outline" 
                title="Offline BLE Beaconing" 
                description="Broadcasts high-priority emergency distress signals to nearby search & rescue pods."
              />
              <FeatureCard 
                icon="radio-outline" 
                title="LoRa Mesh Routing" 
                description="Bridges messages across active rescuer nodes to extend coverage in crisis zones."
              />
              <FeatureCard 
                icon="navigate-outline" 
                title="GPS Offline Localization" 
                description="Encodes precise geographical coordinates directly into beacon data for rapid response."
              />
            </View>
          </Animated.View>
        </ScrollView>

        {/* Sticky bottom Google-style action buttons */}
        <Animated.View style={[styles.bottomContainer, { opacity: contentOpacity }]}>
          <View style={styles.buttonStack}>
            <GooglePrimaryButton label="Sign in" onPress={() => openAuth('Login')} />
            <GoogleSecondaryButton label="Create an account" onPress={() => openAuth('SignUp')} />
          </View>
          <Text style={styles.disclaimer}>
            By continuing, you agree to ZamboAlert's terms of use and privacy policy.
          </Text>
        </Animated.View>
      </SafeAreaView>

      {/* Intro: centered logo with a shine, blocks taps until it fades out */}
      {!introDone && (
        <Animated.View style={[styles.introContainer, { opacity: introOpacity }]}>
          <Animated.View
            style={[
              styles.introLogoClip,
              { opacity: logoOpacity, transform: [{ scale: logoScale }] },
            ]}
          >
            <Image source={require('../../assets/zamboalert.png')} style={styles.introLogo} />
            <Animated.View
              pointerEvents="none"
              style={[styles.shine, { transform: [{ translateX: shineTranslate }, { rotate: '20deg' }] }]}
            >
              <View style={[styles.shineBand, { opacity: 0.25 }]} />
              <View style={[styles.shineBand, { opacity: 0.6 }]} />
              <View style={[styles.shineBand, { opacity: 0.25 }]} />
            </Animated.View>
          </Animated.View>
        </Animated.View>
      )}
    </View>
  );
}

function FeatureCard({ icon, title, description }: { icon: keyof typeof Ionicons.glyphMap; title: string; description: string }) {
  return (
    <View style={styles.card}>
      <View style={styles.cardIconContainer}>
        <Ionicons name={icon} size={20} color={colors.primary} />
      </View>
      <View style={styles.cardContent}>
        <Text style={styles.cardTitle}>{title}</Text>
        <Text style={styles.cardDescription}>{description}</Text>
      </View>
    </View>
  );
}

function GooglePrimaryButton({ label, onPress }: { label: string; onPress: () => void }) {
  return (
    <Pressable
      onPress={onPress}
      style={({ pressed }) => [
        styles.googlePrimary,
        pressed && styles.googlePrimaryPressed,
      ]}
    >
      <Text style={styles.googlePrimaryLabel}>{label}</Text>
    </Pressable>
  );
}

function GoogleSecondaryButton({ label, onPress }: { label: string; onPress: () => void }) {
  return (
    <Pressable
      onPress={onPress}
      style={({ pressed }) => [
        styles.googleSecondary,
        pressed && styles.googleSecondaryPressed,
      ]}
    >
      <Text style={styles.googleSecondaryLabel}>{label}</Text>
    </Pressable>
  );
}

const styles = StyleSheet.create({
  container: { 
    flex: 1, 
    backgroundColor: colors.background 
  },
  safe: { 
    flex: 1, 
    backgroundColor: colors.background 
  },
  scrollContainer: {
    flexGrow: 1,
    paddingTop: 36,
    paddingBottom: 20,
  },
  mainContent: {
    alignItems: 'center',
    width: '100%',
  },
  logoWrap: {
    width: 80,
    height: 80,
    alignItems: 'center',
    justifyContent: 'center',
    marginBottom: 16,
  },
  logoImage: {
    width: 80,
    height: 80,
    resizeMode: 'contain',
  },
  headerTextContainer: {
    alignItems: 'center',
    paddingHorizontal: 32,
    marginBottom: 16,
  },
  eyebrow: {
    fontFamily: 'Inter_700Bold',
    fontSize: 11,
    letterSpacing: 1.5,
    color: colors.primary,
    textTransform: 'uppercase',
    marginBottom: 6,
    textAlign: 'center',
  },
  appName: {
    fontFamily: 'Inter_700Bold',
    fontSize: 32,
    color: colors.textPrimary,
    letterSpacing: -0.8,
    marginBottom: 8,
    textAlign: 'center',
  },
  tagline: {
    fontFamily: 'Inter_400Regular',
    fontSize: 14.5,
    color: colors.textSecondary,
    textAlign: 'center',
    lineHeight: 22,
  },
  featuresContainer: {
    width: '100%',
    paddingHorizontal: 24,
    marginTop: 12,
  },
  card: {
    flexDirection: 'row',
    backgroundColor: colors.surface,
    borderRadius: 16,
    borderWidth: 1.5,
    borderColor: colors.border,
    padding: 16,
    marginBottom: 12,
    alignItems: 'center',
    shadowColor: colors.shadow,
    shadowOffset: { width: 0, height: 4 },
    shadowOpacity: 0.4,
    shadowRadius: 6,
    elevation: 2,
  },
  cardIconContainer: {
    width: 44,
    height: 44,
    borderRadius: 22,
    backgroundColor: colors.primaryLight,
    alignItems: 'center',
    justifyContent: 'center',
    marginRight: 16,
  },
  cardContent: {
    flex: 1,
  },
  cardTitle: {
    fontFamily: 'Inter_600SemiBold',
    fontSize: 14.5,
    color: colors.textPrimary,
    marginBottom: 2,
  },
  cardDescription: {
    fontFamily: 'Inter_400Regular',
    fontSize: 13,
    color: colors.textSecondary,
    lineHeight: 18,
  },
  bottomContainer: {
    backgroundColor: colors.surface,
    borderTopWidth: 1,
    borderTopColor: colors.border,
    paddingHorizontal: 24,
    paddingTop: 16,
    paddingBottom: 16,
    width: '100%',
  },
  buttonStack: {
    gap: 12,
    marginBottom: 12,
  },
  googlePrimary: {
    backgroundColor: colors.primary,
    height: 50,
    borderRadius: 25,
    alignItems: 'center',
    justifyContent: 'center',
    shadowColor: colors.primary,
    shadowOffset: { width: 0, height: 3 },
    shadowOpacity: 0.15,
    shadowRadius: 4,
    elevation: 2,
  },
  googlePrimaryPressed: {
    backgroundColor: colors.primaryDark,
  },
  googlePrimaryLabel: {
    color: '#FFFFFF',
    fontFamily: 'Inter_600SemiBold',
    fontSize: 15,
    letterSpacing: 0.1,
  },
  googleSecondary: {
    backgroundColor: 'transparent',
    height: 50,
    borderRadius: 25,
    borderWidth: 1.5,
    borderColor: colors.primary,
    alignItems: 'center',
    justifyContent: 'center',
  },
  googleSecondaryPressed: {
    backgroundColor: colors.primaryLight,
  },
  googleSecondaryLabel: {
    color: colors.primary,
    fontFamily: 'Inter_600SemiBold',
    fontSize: 15,
    letterSpacing: 0.1,
  },
  disclaimer: {
    fontFamily: 'Inter_400Regular',
    fontSize: 11,
    color: colors.textMuted,
    textAlign: 'center',
    lineHeight: 16,
  },
  introContainer: {
    ...StyleSheet.absoluteFill,
    backgroundColor: '#FFFFFF', // same white as the native launch screen
    alignItems: 'center',
    justifyContent: 'center',
    zIndex: 100,
  },
  introLogoClip: {
    width: INTRO_LOGO_SIZE,
    height: INTRO_LOGO_SIZE,
    overflow: 'hidden',
    alignItems: 'center',
    justifyContent: 'center',
  },
  introLogo: {
    width: INTRO_LOGO_SIZE,
    height: INTRO_LOGO_SIZE,
    resizeMode: 'contain',
  },
  // White band on a white screen: seen only where it crosses the logo.
  shine: {
    position: 'absolute',
    top: -INTRO_LOGO_SIZE * 0.5,
    left: 0,
    height: INTRO_LOGO_SIZE * 2,
    flexDirection: 'row',
  },
  shineBand: {
    width: 14,
    height: '100%',
    backgroundColor: '#FFFFFF',
  },
});
