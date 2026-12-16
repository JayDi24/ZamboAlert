import React, { useEffect, useRef, useState } from 'react';
import {
  BackHandler,
  Keyboard,
  Platform,
  ScrollView,
  Text,
  TouchableOpacity,
  View,
  type ScrollViewInstance,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { X } from 'lucide-react-native';
import { holdPrompts } from '../../services/devicePermissions';
import { BACKUP_COLORS, useBackupStyles } from '../theme/backup';
import { useRescuerStyles } from '../theme/styles';

/** How much of a full-screen view the keyboard covers, and the view's onLayout for measuring it. */
function useKeyboardCover() {
  const [keyboardHeight, setKeyboardHeight] = useState(0);
  const [height, setHeight] = useState(0);
  const fullHeight = useRef(0);
  useEffect(() => {
    const show = Keyboard.addListener('keyboardDidShow', (e) => setKeyboardHeight(e.endCoordinates.height));
    const hide = Keyboard.addListener('keyboardDidHide', () => setKeyboardHeight(0));
    return () => {
      show.remove();
      hide.remove();
    };
  }, []);
  // Android: the window may or may not shrink for the keyboard (edge-to-edge).
  fullHeight.current = Math.max(fullHeight.current, height);
  const covered = Math.max(0, keyboardHeight - (fullHeight.current - height));
  return { covered, open: keyboardHeight > 0, onHeight: setHeight };
}

/**
 * Dialog over the whole rescuer screen, like the other rescuer dialogs, with a
 * close button. Long content scrolls; `footer` stays in view, also above the
 * keyboard. While it is open, no notification prompt comes up.
 */
export function BackupSheetFrame({
  title,
  onClose,
  footer,
  endWithKeyboard = false,
  children,
}: {
  title: string;
  onClose: () => void;
  footer?: React.ReactNode;
  /** The text field is the last thing in the sheet: scroll to it when the keyboard opens. */
  endWithKeyboard?: boolean;
  children: React.ReactNode;
}) {
  const styles = useRescuerStyles();
  const s = useBackupStyles();
  const insets = useSafeAreaInsets();
  const { covered, open, onHeight } = useKeyboardCover();
  const scroll = useRef<ScrollViewInstance>(null);

  useEffect(() => holdPrompts(), []);

  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  useEffect(() => {
    if (Platform.OS !== 'android') return;
    const sub = BackHandler.addEventListener('hardwareBackPress', () => {
      onCloseRef.current();
      return true;
    });
    return () => sub.remove();
  }, []);

  return (
    <View
      style={[
        styles.modalOverlay,
        { paddingTop: insets.top + 12, paddingBottom: insets.bottom + 12 + covered },
      ]}
      onLayout={(e) => onHeight(e.nativeEvent.layout.height)}
      accessibilityViewIsModal
    >
      <View style={[styles.modalContent, s.sheet]}>
        <View style={s.sheetHeader}>
          <Text style={s.sheetTitle} accessibilityRole="header">{title}</Text>
          <TouchableOpacity
            onPress={onClose}
            style={s.closeBtn}
            accessibilityRole="button"
            accessibilityLabel="Close"
          >
            <X size={22} color={BACKUP_COLORS.ink} />
          </TouchableOpacity>
        </View>
        <ScrollView
          ref={scroll}
          style={s.sheetScroll}
          contentContainerStyle={s.sheetBody}
          keyboardShouldPersistTaps="handled"
          onLayout={() => {
            if (endWithKeyboard && open) scroll.current?.scrollToEnd({ animated: true });
          }}
        >
          {children}
        </ScrollView>
        {footer}
      </View>
    </View>
  );
}
