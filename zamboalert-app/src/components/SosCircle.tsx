// src/components/SosCircle.tsx
//
// The big round emergency button of the SOS tab, with a pulsing ring. Shows the
// disaster icon, or a number while the SOS counts down. Pressable only with onPress.
import React from 'react';
import { Animated, Image, Pressable, StyleSheet, Text, useWindowDimensions, View } from 'react-native';
import type { ImageSourcePropType } from 'react-native';
import { colors } from '../theme/colors';
import { scaleFont } from '../theme/fontScale';
import { useFontScale } from '../context/FontScaleContext';

type Props = {
  label: string;
  color: string;
  image: ImageSourcePropType;
  /** Line under the label, e.g. "SOS ON". */
  state: string;
  /** Shown in place of the icon. */
  count?: number;
  onPress?: () => void;
  accessibilityLabel: string;
  accessibilityHint?: string;
};

export default function SosCircle({
  label, color, image, state, count, onPress, accessibilityLabel, accessibilityHint,
}: Props) {
  const { scale } = useFontScale();
  const styles = React.useMemo(() => createStyles(scale), [scale]);
  const { width } = useWindowDimensions();
  const size = Math.min(width * 0.56, 230);
  const pulse = React.useRef(new Animated.Value(0)).current;

  React.useEffect(() => {
    const animation = Animated.loop(
      Animated.timing(pulse, { toValue: 1, duration: 1600, useNativeDriver: true }),
    );
    animation.start();
    return () => animation.stop();
  }, [pulse]);

  const circle = { width: size, height: size, borderRadius: size / 2, backgroundColor: color };
  return (
    // Room for the ring, which grows to 1.2 times the button.
    <View style={[styles.wrap, { width: size * 1.2, height: size * 1.2 }]}>
      <Animated.View
        pointerEvents="none"
        style={[
          styles.ring,
          circle,
          {
            opacity: pulse.interpolate({ inputRange: [0, 1], outputRange: [0.35, 0] }),
            transform: [{ scale: pulse.interpolate({ inputRange: [0, 1], outputRange: [1, 1.2] }) }],
          },
        ]}
      />
      <Pressable
        onPress={onPress}
        disabled={!onPress}
        style={({ pressed }) => [styles.button, circle, pressed && styles.pressed]}
        accessibilityRole={onPress ? 'button' : 'text'}
        accessibilityLabel={accessibilityLabel}
        accessibilityHint={accessibilityHint}
      >
        {count === undefined ? (
          <Image
            source={image}
            style={[styles.icon, { width: size * 0.34, height: size * 0.34 }]}
            accessibilityIgnoresInvertColors
          />
        ) : (
          <Text style={[styles.count, { fontSize: size * 0.34, lineHeight: size * 0.4 }]} allowFontScaling={false}>
            {count}
          </Text>
        )}
        <Text style={styles.label} numberOfLines={1} adjustsFontSizeToFit minimumFontScale={0.6}>
          {label}
        </Text>
        <Text style={styles.state}>{state}</Text>
      </Pressable>
    </View>
  );
}

function createStyles(scale: number) {
  return StyleSheet.create({
    wrap: { alignItems: 'center', justifyContent: 'center' },
    ring: { position: 'absolute' },
    button: { alignItems: 'center', justifyContent: 'center', gap: 6, paddingHorizontal: 20 },
    pressed: { opacity: 0.85 },
    icon: { resizeMode: 'contain', tintColor: colors.textOnPrimary },
    count: { fontFamily: 'Inter_700Bold', color: colors.textOnPrimary },
    label: {
      width: '100%',
      fontFamily: 'Inter_700Bold',
      fontSize: scaleFont(22, scale),
      color: colors.textOnPrimary,
      textAlign: 'center',
    },
    state: {
      fontFamily: 'Inter_700Bold',
      fontSize: scaleFont(15, scale),
      color: colors.textOnPrimary,
      letterSpacing: 1,
    },
  });
}
