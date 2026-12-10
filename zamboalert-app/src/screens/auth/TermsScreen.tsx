// Terms and Conditions + Privacy Policy, shown once per phone install before
// the first sign-in or sign-up. Agreeing saves the flag and continues to the
// screen the user picked on Welcome; declining goes back.
import React, { useCallback, useRef, useState } from 'react';
import {
  View,
  Text,
  StyleSheet,
  Image,
  ScrollView,
  Pressable,
  NativeScrollEvent,
  NativeSyntheticEvent,
} from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { Ionicons } from '@expo/vector-icons';
import { StatusBar } from 'expo-status-bar';
import { colors } from '../../theme/colors';
import { TERMS_EFFECTIVE_DATE, TERMS_SECTIONS, TERMS_VERSION } from '../../legal/terms';
import { saveTermsAccepted } from '../../services/termsConsent';

const END_SLACK = 24;

export default function TermsScreen({ navigation, route }: any) {
  const next: 'Login' | 'SignUp' = route?.params?.next === 'SignUp' ? 'SignUp' : 'Login';

  const [reachedEnd, setReachedEnd] = useState(false);
  const [checked, setChecked] = useState(false);
  const [saving, setSaving] = useState(false);

  // Sizes kept to tell when the text is shorter than the box (no scroll needed).
  const viewportHeight = useRef(0);
  const contentHeight = useRef(0);

  const checkFits = useCallback(() => {
    if (viewportHeight.current > 0 && contentHeight.current > 0 &&
        contentHeight.current <= viewportHeight.current + END_SLACK) {
      setReachedEnd(true);
    }
  }, []);

  const onScroll = useCallback((e: NativeSyntheticEvent<NativeScrollEvent>) => {
    const { layoutMeasurement, contentOffset, contentSize } = e.nativeEvent;
    if (layoutMeasurement.height + contentOffset.y >= contentSize.height - END_SLACK) {
      setReachedEnd(true);
    }
  }, []);

  const onAgree = async () => {
    if (!checked || saving) return;
    setSaving(true);
    try {
      await saveTermsAccepted();
    } catch (error) {
      // Never trap the user here: they agreed, so let them continue.
      console.warn('[terms] could not save the agreement', error);
    }
    navigation.replace(next);
  };

  const canAgree = checked && !saving;

  return (
    <SafeAreaView style={styles.safe} edges={['top', 'bottom']}>
      <StatusBar style="dark" />

      <View style={styles.header}>
        <Image source={require('../../assets/zamboalert.png')} style={styles.logo} />
        <Text style={styles.title} accessibilityRole="header">Terms & Privacy Policy</Text>
        <Text style={styles.subtitle}>
          Please read before you sign in. These apply to citizens and rescuers.
        </Text>
        <Text style={styles.meta}>
          Effective {TERMS_EFFECTIVE_DATE} · Version {TERMS_VERSION}
        </Text>
      </View>

      <View style={styles.card}>
        <ScrollView
          contentContainerStyle={styles.cardContent}
          onScroll={onScroll}
          scrollEventThrottle={64}
          onLayout={(e) => { viewportHeight.current = e.nativeEvent.layout.height; checkFits(); }}
          onContentSizeChange={(_w, h) => { contentHeight.current = h; checkFits(); }}
        >
          {TERMS_SECTIONS.map((section, index) => (
            <View key={section.title} style={index > 0 ? styles.sectionGap : undefined}>
              <Text style={styles.sectionTitle}>{index + 1}. {section.title}</Text>
              {section.body.map((paragraph, i) => (
                <Text key={i} style={[styles.paragraph, i > 0 && styles.paragraphGap]}>
                  {paragraph}
                </Text>
              ))}
            </View>
          ))}
        </ScrollView>
      </View>

      <View style={styles.footer}>
        <Pressable
          onPress={() => reachedEnd && setChecked((c) => !c)}
          disabled={!reachedEnd}
          accessibilityRole="checkbox"
          accessibilityState={{ checked, disabled: !reachedEnd }}
          accessibilityHint={reachedEnd ? undefined : 'Scroll to the end of the terms to continue'}
          style={[styles.checkRow, !reachedEnd && styles.disabled]}
        >
          <View style={[styles.checkbox, checked && styles.checkboxChecked]}>
            {checked && <Ionicons name="checkmark" size={16} color={colors.textOnPrimary} />}
          </View>
          <Text style={styles.checkLabel}>
            I have read and agree to the Terms and Conditions and Privacy Policy.
          </Text>
        </Pressable>

        {!reachedEnd && (
          <View style={styles.hintRow}>
            <Ionicons name="chevron-down" size={14} color={colors.textMuted} />
            <Text style={styles.hint}>Scroll to the end to continue</Text>
          </View>
        )}

        <Pressable
          onPress={onAgree}
          disabled={!canAgree}
          accessibilityRole="button"
          accessibilityState={{ disabled: !canAgree }}
          style={({ pressed }) => [
            styles.primary,
            pressed && canAgree && styles.primaryPressed,
            !canAgree && styles.disabled,
          ]}
        >
          <Text style={styles.primaryLabel}>Agree and continue</Text>
        </Pressable>

        <Pressable
          onPress={() => navigation.goBack()}
          accessibilityRole="button"
          style={styles.declineBtn}
        >
          <Text style={styles.declineLabel}>Decline</Text>
        </Pressable>
      </View>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  safe: { flex: 1, backgroundColor: colors.background },
  header: {
    alignItems: 'center',
    paddingHorizontal: 24,
    paddingTop: 16,
    paddingBottom: 12,
  },
  logo: { width: 44, height: 44, resizeMode: 'contain', marginBottom: 8 },
  title: {
    fontFamily: 'Inter_600SemiBold',
    fontSize: 21,
    color: colors.textPrimary,
    textAlign: 'center',
    marginBottom: 4,
  },
  subtitle: {
    fontFamily: 'Inter_400Regular',
    fontSize: 14,
    lineHeight: 20,
    color: colors.textSecondary,
    textAlign: 'center',
  },
  meta: {
    fontFamily: 'Inter_400Regular',
    fontSize: 12,
    color: colors.textMuted,
    marginTop: 6,
    textAlign: 'center',
  },
  card: {
    flex: 1,
    marginHorizontal: 16,
    marginBottom: 12,
    backgroundColor: colors.surface,
    borderWidth: 1,
    borderColor: colors.border,
    borderRadius: 16,
    overflow: 'hidden',
  },
  cardContent: { padding: 16 },
  sectionGap: { marginTop: 16 },
  sectionTitle: {
    fontFamily: 'Inter_600SemiBold',
    fontSize: 15,
    color: colors.textPrimary,
    marginBottom: 6,
  },
  paragraph: {
    fontFamily: 'Inter_400Regular',
    fontSize: 14,
    lineHeight: 21,
    color: colors.textPrimary,
    opacity: 0.8,
  },
  paragraphGap: { marginTop: 8 },
  footer: {
    backgroundColor: colors.surface,
    borderTopWidth: StyleSheet.hairlineWidth,
    borderTopColor: colors.border,
    paddingHorizontal: 20,
    paddingTop: 8,
    paddingBottom: 8,
  },
  checkRow: {
    flexDirection: 'row',
    alignItems: 'center',
    minHeight: 48,
    gap: 12,
  },
  checkbox: {
    width: 22,
    height: 22,
    borderRadius: 6,
    borderWidth: 1.5,
    borderColor: colors.textSecondary,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: colors.surface,
  },
  checkboxChecked: { backgroundColor: colors.primary, borderColor: colors.primary },
  checkLabel: {
    flex: 1,
    fontFamily: 'Inter_500Medium',
    fontSize: 14,
    lineHeight: 20,
    color: colors.textPrimary,
  },
  hintRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    marginBottom: 8,
    marginLeft: 34,
  },
  hint: { fontFamily: 'Inter_400Regular', fontSize: 12, color: colors.textMuted },
  primary: {
    backgroundColor: colors.primary,
    height: 50,
    borderRadius: 12,
    alignItems: 'center',
    justifyContent: 'center',
    marginTop: 4,
  },
  primaryPressed: { backgroundColor: colors.primaryDark },
  primaryLabel: {
    color: colors.textOnPrimary,
    fontFamily: 'Inter_600SemiBold',
    fontSize: 15,
  },
  disabled: { opacity: 0.4 },
  declineBtn: {
    minHeight: 44,
    alignItems: 'center',
    justifyContent: 'center',
    marginTop: 2,
  },
  declineLabel: {
    fontFamily: 'Inter_500Medium',
    fontSize: 14,
    color: colors.textSecondary,
  },
});
