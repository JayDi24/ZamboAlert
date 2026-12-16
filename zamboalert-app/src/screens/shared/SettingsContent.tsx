// src/screens/shared/SettingsContent.tsx
//
// Account settings shared by the citizen Settings tab and the rescuer Settings
// modal: profile photo, name and mobile number (saved to the backend, so the
// other side sees and calls the right person), text size, notifications,
// password change, and when this phone's sign-in runs out. The session token and IP address
// are deliberately not shown. The caller draws the header above it.
import React, { useEffect, useMemo, useState } from 'react';
import {
  View,
  Text,
  StyleSheet,
  ScrollView,
  Pressable,
  Image,
  ActivityIndicator,
  Alert,
} from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import * as ImagePicker from 'expo-image-picker';
import { colors } from '../../theme/colors';
import { typography, fontFamily } from '../../theme/typography';
import { FONT_SCALE_OPTIONS, scaleFont, scaleTypography } from '../../theme/fontScale';
import { useFontScale } from '../../context/FontScaleContext';
import Card from '../../components/Card';
import { PrimaryButton, SecondaryButton } from '../../components/Button';
import PasswordStrength from '../../components/PasswordStrength';
import { InputField, ErrorBox } from '../auth/components/AuthComponents';
import { useAuth, checkPasswordPolicy, MIN_PASSWORD_SCORE } from '../../context/AuthContext';
import { createProfileApi, preparePhoto, type ProfileApi, type ProfileRole } from '../../services/profileApi';
import { isOfflineToken } from '../../services/profilePaths';
import { turnOnNotifications, useNotificationStatus } from '../../services/devicePermissions';
import PhotoOptionsModal, { type PhotoOption } from './PhotoOptionsModal';
import {
  NAME_MAX,
  checkProfileDraft,
  cleanPhMobile,
  formatPhMobile,
  initialsOf,
  type ProfileDraft,
  type ProfileErrors,
} from '../../services/profileRules';

type PhotoState = { hasPhoto: boolean; photoAt: string | null; localUri: string | null };

function useStyles() {
  const { scale } = useFontScale();
  return useMemo(() => createStyles(scale), [scale]);
}

const ROLE_TEXT: Record<ProfileRole, { footer: string; photoHint: string; contactHelp: string; savedNote: string }> = {
  citizen: {
    footer: 'ZamboAlert Citizen · v1.0.0',
    photoHint: 'Add a clear photo of your face so rescuers can recognize you.',
    contactHelp: 'Rescuers call this number after you send an SOS.',
    savedNote: 'Saved. Your next SOS will use these details.',
  },
  rescuer: {
    footer: 'ZamboAlert Rescuer · v1.0.0',
    photoHint: 'Add a clear photo of your face so citizens and the barangay can recognize you.',
    contactHelp: 'The barangay calls this number to reach you during a dispatch.',
    savedNote: 'Saved. The barangay now sees these details.',
  },
};

export default function SettingsContent({
  role,
  onLogout,
}: {
  role: ProfileRole;
  /** Runs after the "Log out?" confirmation; defaults to the auth logout. */
  onLogout?: () => void;
}) {
  const styles = useStyles();
  const { user, session, logout, applyProfile } = useAuth();
  const api = useMemo(() => createProfileApi(role), [role]);
  const [photo, setPhoto] = useState<PhotoState>({ hasPhoto: false, photoAt: null, localUri: null });
  const [offline, setOffline] = useState(false);

  // Server copy of the profile: photo state, plus any name/number edited on another phone.
  useEffect(() => {
    if (!session?.token) return;
    // A session started offline has a local token the server never accepts:
    // show the offline note instead of sending requests that cannot succeed.
    if (isOfflineToken(session.token)) {
      setOffline(true);
      return;
    }
    let alive = true;
    api.fetchProfile(session.token)
      .then((p) => {
        if (!alive) return;
        setOffline(false);
        setPhoto((prev) => ({ ...prev, hasPhoto: p.hasPhoto, photoAt: p.photoAt }));
        if (
          user &&
          (p.firstName !== user.firstName || p.lastName !== user.lastName || p.contactNumber !== user.contactNumber)
        ) {
          applyProfile({ firstName: p.firstName, lastName: p.lastName, contactNumber: p.contactNumber });
        }
      })
      .catch((e: Error & { status?: number }) => {
        if (alive && !e.status) setOffline(true);
      });
    return () => {
      alive = false;
    };
    // Load once per session; applyProfile changes `user`, which must not refetch.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [session?.token, api]);

  function confirmLogout() {
    Alert.alert('Log out?', 'You will need your email and password to sign in again.', [
      { text: 'Cancel', style: 'cancel' },
      { text: 'Log out', style: 'destructive', onPress: () => (onLogout ? onLogout() : logout()) },
    ]);
  }

  if (!user || !session) return null;

  return (
    <ScrollView
      contentContainerStyle={styles.content}
      keyboardShouldPersistTaps="handled"
      automaticallyAdjustKeyboardInsets
    >
      <ProfilePhoto
        api={api}
        role={role}
        token={session.token}
        photo={photo}
        setPhoto={setPhoto}
      />

      {offline ? (
        <View style={styles.offlineNote}>
          <Ionicons name="cloud-offline-outline" size={16} color={colors.textSecondary} />
          <Text style={[styles.meta, { flex: 1 }]}>
            No connection. Showing the details saved on this phone; changes need signal.
          </Text>
        </View>
      ) : null}

      <PersonalSection api={api} token={session.token} role={role} />

      <DisplaySection />

      <NotificationsCard />

      <SecuritySection loginTime={session.loginTime} expiresAt={session.expiresAt} />

      <View style={styles.footer}>
        <Pressable
          onPress={confirmLogout}
          style={({ pressed }) => [styles.logout, pressed && { backgroundColor: colors.primaryLight }]}
          accessibilityRole="button"
        >
          <Ionicons name="log-out-outline" size={18} color={colors.primary} />
          <Text style={styles.logoutLabel}>Log out</Text>
        </Pressable>
        <Text style={[styles.meta, styles.version]}>{ROLE_TEXT[role].footer}</Text>
      </View>
    </ScrollView>
  );
}

// ── Profile photo ──────────────────────────────────────────────────────────
function ProfilePhoto({
  api,
  role,
  token,
  photo,
  setPhoto,
}: {
  api: ProfileApi;
  role: ProfileRole;
  token: string;
  photo: PhotoState;
  setPhoto: React.Dispatch<React.SetStateAction<PhotoState>>;
}) {
  const styles = useStyles();
  const { user } = useAuth();
  const [menuOpen, setMenuOpen] = useState(false);
  const [busy, setBusy] = useState<null | 'upload' | 'remove'>(null);
  const [error, setError] = useState('');
  const [broken, setBroken] = useState(false);

  if (!user) return null;

  const source = photo.localUri
    ? { uri: photo.localUri }
    : photo.hasPhoto && !broken
      ? api.photoSource(token, photo.photoAt)
      : null;

  async function pick(from: 'camera' | 'library') {
    setError('');
    try {
      const options: ImagePicker.ImagePickerOptions = {
        mediaTypes: ['images'],
        allowsEditing: true,
        aspect: [1, 1],
        quality: 1,
      };
      let result: ImagePicker.ImagePickerResult;
      if (from === 'camera') {
        const { status } = await ImagePicker.requestCameraPermissionsAsync();
        if (status !== 'granted') {
          setError('Camera access is off. Allow it in your phone settings, or choose a photo instead.');
          return;
        }
        result = await ImagePicker.launchCameraAsync(options);
      } else {
        result = await ImagePicker.launchImageLibraryAsync(options);
      }
      if (result.canceled || !result.assets?.[0]) return;

      setBusy('upload');
      const prepared = await preparePhoto(result.assets[0].uri);
      const saved = await api.uploadPhoto(token, prepared.base64);
      setBroken(false);
      setPhoto({ hasPhoto: true, photoAt: saved.photoAt, localUri: prepared.uri });
    } catch (e) {
      setError(e instanceof Error && e.message ? e.message : 'Could not save the photo. Try again.');
    } finally {
      setBusy(null);
    }
  }

  async function remove() {
    setError('');
    setBusy('remove');
    try {
      await api.removePhoto(token);
      setPhoto({ hasPhoto: false, photoAt: null, localUri: null });
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not remove the photo.');
    } finally {
      setBusy(null);
    }
  }

  // Runs after the popup has closed (see PhotoOptionsModal).
  function onOption(option: PhotoOption) {
    if (option === 'remove') void remove();
    else void pick(option);
  }

  const hasAny = !!source;

  return (
    <View style={styles.profile}>
      <Pressable
        onPress={() => setMenuOpen(true)}
        disabled={!!busy}
        accessibilityRole="button"
        accessibilityLabel={hasAny ? 'Change profile photo' : 'Add profile photo'}
        style={styles.avatarPress}
      >
        <View style={styles.avatar}>
          {source ? (
            <Image source={source} style={styles.avatarImage} onError={() => setBroken(true)} />
          ) : (
            <Text style={styles.initials}>{initialsOf(user.firstName, user.lastName)}</Text>
          )}
          {busy ? (
            <View style={styles.avatarBusy}>
              <ActivityIndicator color="#FFFFFF" />
            </View>
          ) : null}
        </View>
        <View style={styles.cameraBadge}>
          <Ionicons name={hasAny ? 'camera' : 'add'} size={16} color={colors.textOnPrimary} />
        </View>
      </Pressable>

      <Text style={styles.name} numberOfLines={2}>{user.name}</Text>
      <Text style={styles.meta}>{user.email}</Text>
      {role === 'rescuer' ? (
        <View style={styles.verifiedPill}>
          <Text style={styles.verifiedPillText}>Verified rescuer</Text>
        </View>
      ) : null}

      {!hasAny && !busy ? (
        <Text style={[styles.meta, styles.photoHint]}>{ROLE_TEXT[role].photoHint}</Text>
      ) : null}

      {busy === 'upload' ? <Text style={[styles.meta, styles.photoHint]}>Saving photo…</Text> : null}
      {error ? <View style={styles.photoError}><ErrorBox message={error} /></View> : null}

      <PhotoOptionsModal
        visible={menuOpen}
        canRemove={hasAny}
        onClose={() => setMenuOpen(false)}
        onSelect={onOption}
      />
    </View>
  );
}

// ── Personal information ───────────────────────────────────────────────────
function PersonalSection({ api, token, role }: { api: ProfileApi; token: string; role: ProfileRole }) {
  const styles = useStyles();
  const { user, applyProfile } = useAuth();
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState<ProfileDraft>({ firstName: '', lastName: '', contactNumber: '' });
  const [errors, setErrors] = useState<ProfileErrors>({});
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState('');
  const [savedNote, setSavedNote] = useState(false);

  if (!user) return null;

  function startEdit() {
    setDraft({
      firstName: user!.firstName || '',
      lastName: user!.lastName || '',
      contactNumber: user!.contactNumber || '',
    });
    setErrors({});
    setSaveError('');
    setSavedNote(false);
    setEditing(true);
  }

  function update(key: keyof ProfileDraft, value: string) {
    setDraft((d) => ({ ...d, [key]: value }));
    if (errors[key]) setErrors((e) => ({ ...e, [key]: undefined }));
  }

  async function save() {
    const found = checkProfileDraft(draft);
    setErrors(found);
    if (Object.keys(found).length) return;
    setSaving(true);
    setSaveError('');
    try {
      const saved = await api.saveProfile(token, {
        firstName: draft.firstName.trim(),
        lastName: draft.lastName.trim(),
        contactNumber: cleanPhMobile(draft.contactNumber) || draft.contactNumber,
      });
      applyProfile({ firstName: saved.firstName, lastName: saved.lastName, contactNumber: saved.contactNumber });
      setEditing(false);
      setSavedNote(true);
    } catch (e) {
      setSaveError(e instanceof Error ? e.message : 'Could not save. Try again.');
    } finally {
      setSaving(false);
    }
  }

  return (
    <View style={styles.section}>
      <View style={styles.sectionHead}>
        <Text style={styles.sectionTitle}>Personal information</Text>
        {!editing ? (
          <Pressable onPress={startEdit} hitSlop={10} accessibilityRole="button" style={styles.linkBtn}>
            <Ionicons name="create-outline" size={16} color={colors.primary} />
            <Text style={styles.linkLabel}>Edit</Text>
          </Pressable>
        ) : null}
      </View>

      {editing ? (
        <Card>
          <InputField
            label="First name"
            icon="person-outline"
            placeholder="Juan"
            value={draft.firstName}
            onChangeText={(t) => update('firstName', t)}
            autoCapitalize="words"
            autoComplete="given-name"
            textContentType="givenName"
            maxLength={NAME_MAX}
          />
          <FieldError text={errors.firstName} />
          <InputField
            label="Last name"
            icon="person-outline"
            placeholder="Dela Cruz"
            value={draft.lastName}
            onChangeText={(t) => update('lastName', t)}
            autoCapitalize="words"
            autoComplete="family-name"
            textContentType="familyName"
            maxLength={NAME_MAX}
          />
          <FieldError text={errors.lastName} />
          <InputField
            label="Mobile number"
            icon="call-outline"
            placeholder="0917 123 4567"
            value={draft.contactNumber}
            onChangeText={(t) => update('contactNumber', t)}
            keyboardType="phone-pad"
            autoComplete="tel"
            textContentType="telephoneNumber"
            maxLength={20}
          />
          {errors.contactNumber ? (
            <FieldError text={errors.contactNumber} />
          ) : (
            <Text style={[styles.meta, styles.help]}>{ROLE_TEXT[role].contactHelp}</Text>
          )}

          {saveError ? <View style={styles.formError}><ErrorBox message={saveError} /></View> : null}

          <View style={styles.formButtons}>
            <View style={{ flex: 1 }}>
              <SecondaryButton label="Cancel" onPress={() => setEditing(false)} fullWidth />
            </View>
            <View style={{ flex: 1 }}>
              <PrimaryButton label="Save" onPress={save} loading={saving} />
            </View>
          </View>
        </Card>
      ) : (
        <Card style={styles.listCard}>
          <InfoRow icon="person-outline" label="Name" value={user.name} />
          <InfoRow
            icon="call-outline"
            label="Mobile number"
            value={user.contactNumber ? formatPhMobile(user.contactNumber) : 'Not set'}
            missing={!user.contactNumber}
          />
          <InfoRow icon="mail-outline" label="Email" value={user.email} note="Used to sign in; cannot be changed" last />
        </Card>
      )}

      {savedNote && !editing ? (
        <View style={styles.savedNote}>
          <Ionicons name="checkmark-circle" size={16} color={colors.success} />
          <Text style={[styles.meta, styles.savedNoteText]}>{ROLE_TEXT[role].savedNote}</Text>
        </View>
      ) : null}
    </View>
  );
}

function InfoRow({
  icon,
  label,
  value,
  note,
  missing,
  last,
}: {
  icon: keyof typeof Ionicons.glyphMap;
  label: string;
  value: string;
  note?: string;
  missing?: boolean;
  last?: boolean;
}) {
  const styles = useStyles();
  return (
    <View style={[styles.row, !last && styles.rowDivider]}>
      <Ionicons name={icon} size={19} color={colors.textSecondary} style={styles.rowIcon} />
      <View style={{ flex: 1 }}>
        <Text style={styles.meta}>{label}</Text>
        <Text style={[styles.rowValue, missing && { color: colors.warning }]} selectable>
          {value}
        </Text>
        {note ? <Text style={[styles.meta, styles.rowNote]}>{note}</Text> : null}
      </View>
    </View>
  );
}

function FieldError({ text }: { text?: string }) {
  const styles = useStyles();
  if (!text) return null;
  return <Text style={styles.fieldError}>{text}</Text>;
}

// ── Display ────────────────────────────────────────────────────────────────
// Text size. Kept on this phone only; works offline.
function DisplaySection() {
  const styles = useStyles();
  const { option, setOption } = useFontScale();
  const selected = FONT_SCALE_OPTIONS.find((o) => o.id === option) ?? FONT_SCALE_OPTIONS[1];

  return (
    <View style={styles.section}>
      <Text style={styles.sectionTitle}>Display</Text>
      <Card>
        <Text style={styles.rowValue}>Text size</Text>
        <View style={styles.segments} accessibilityRole="radiogroup">
          {FONT_SCALE_OPTIONS.map((o) => {
            const active = o.id === option;
            return (
              <Pressable
                key={o.id}
                onPress={() => setOption(o.id)}
                accessibilityRole="radio"
                accessibilityState={{ selected: active, checked: active }}
                accessibilityLabel={`Text size ${o.label}`}
                style={({ pressed }) => [
                  styles.segment,
                  active && styles.segmentActive,
                  pressed && !active && styles.segmentPressed,
                ]}
              >
                <Text
                  style={[styles.segmentGlyph, { fontSize: scaleFont(15, o.multiplier) }, active && styles.segmentTextActive]}
                >
                  A
                </Text>
                <Text style={[styles.segmentLabel, active && styles.segmentTextActive]}>{o.label}</Text>
              </Pressable>
            );
          })}
        </View>
        <Text style={[styles.preview, { fontSize: scaleFont(typography.body.fontSize, selected.multiplier) }]}>
          This is how text will look.
        </Text>
      </Card>
    </View>
  );
}

// ── Notifications ──────────────────────────────────────────────────────────
// Whether the phone lets this app show notifications. Hidden where there are
// none (web, or an APK built before they were added).
function NotificationsCard() {
  const styles = useStyles();
  const status = useNotificationStatus();
  const [asking, setAsking] = useState(false);
  if (status === 'unknown' || status === 'unavailable') return null;
  const on = status === 'granted';

  async function turnOn() {
    setAsking(true);
    try {
      await turnOnNotifications();
    } finally {
      setAsking(false);
    }
  }

  return (
    <Card style={styles.listCard}>
      <View style={styles.row}>
        <Ionicons name="notifications-outline" size={19} color={colors.textSecondary} style={styles.rowIcon} />
        <View style={{ flex: 1 }}>
          <Text style={styles.rowValue}>Notifications</Text>
          <Text style={styles.meta}>{on ? 'On' : 'You will not get disaster or rescue alerts.'}</Text>
        </View>
        {on ? null : (
          <Pressable
            onPress={turnOn}
            disabled={asking}
            hitSlop={10}
            accessibilityRole="button"
            accessibilityLabel="Turn on notifications"
            style={styles.linkBtn}
          >
            <Text style={styles.linkLabel}>Turn on</Text>
          </Pressable>
        )}
      </View>
    </Card>
  );
}

// ── Security ───────────────────────────────────────────────────────────────
function formatWhen(ms: number) {
  return new Date(ms).toLocaleString(undefined, {
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
  });
}

function SecuritySection({ loginTime, expiresAt }: { loginTime: number; expiresAt: number }) {
  const styles = useStyles();
  const { changePassword } = useAuth();
  const [open, setOpen] = useState(false);
  const [current, setCurrent] = useState('');
  const [next, setNext] = useState('');
  const [confirm, setConfirm] = useState('');
  const [show, setShow] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [done, setDone] = useState('');

  function close() {
    setOpen(false);
    setCurrent('');
    setNext('');
    setConfirm('');
    setShow(false);
    setError('');
  }

  async function submit() {
    setError('');
    if (!current || !next) return setError('Enter your current password and a new one.');
    if (checkPasswordPolicy(next).score < MIN_PASSWORD_SCORE) {
      return setError('Make the new password stronger: meet at least 4 of the 5 checks below it.');
    }
    if (next !== confirm) return setError('The new passwords do not match.');
    if (next === current) return setError('The new password must be different from the current one.');
    setSaving(true);
    try {
      const message = await changePassword(current, next);
      close();
      setDone(message);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not change the password.');
    } finally {
      setSaving(false);
    }
  }

  const eye = show ? 'eye-off-outline' : 'eye-outline';

  return (
    <View style={styles.section}>
      <Text style={styles.sectionTitle}>Sign-in and security</Text>
      <Card style={styles.listCard}>
        <Pressable
          onPress={() => {
            setDone('');
            if (open) close();
            else setOpen(true);
          }}
          accessibilityRole="button"
          accessibilityState={{ expanded: open }}
          style={({ pressed }) => [styles.row, styles.rowDivider, pressed && styles.rowPressed]}
        >
          <Ionicons name="key-outline" size={19} color={colors.textSecondary} style={styles.rowIcon} />
          <View style={{ flex: 1 }}>
            <Text style={styles.rowValue}>Change password</Text>
            {done ? <Text style={[styles.meta, { color: colors.success }]}>{done}</Text> : null}
          </View>
          <Ionicons name={open ? 'chevron-up' : 'chevron-down'} size={18} color={colors.textMuted} />
        </Pressable>

        {open ? (
          <View style={[styles.passwordForm, styles.rowDivider]}>
            <InputField
              label="Current password"
              icon="lock-closed-outline"
              placeholder="Current password"
              value={current}
              onChangeText={setCurrent}
              secureTextEntry={!show}
              autoComplete="current-password"
              textContentType="password"
              rightIcon={eye}
              onRightIconPress={() => setShow((s) => !s)}
            />
            <InputField
              label="New password"
              icon="lock-open-outline"
              placeholder="New password"
              value={next}
              onChangeText={setNext}
              secureTextEntry={!show}
              autoComplete="new-password"
              textContentType="newPassword"
              maxLength={128}
            />
            <PasswordStrength password={next} />
            <InputField
              label="Confirm new password"
              icon="lock-open-outline"
              placeholder="Type it again"
              value={confirm}
              onChangeText={setConfirm}
              secureTextEntry={!show}
              autoComplete="new-password"
              textContentType="newPassword"
              maxLength={128}
            />
            {error ? <View style={styles.formError}><ErrorBox message={error} /></View> : null}
            <View style={styles.formButtons}>
              <View style={{ flex: 1 }}>
                <SecondaryButton label="Cancel" onPress={close} fullWidth />
              </View>
              <View style={{ flex: 1 }}>
                <PrimaryButton label="Update" onPress={submit} loading={saving} />
              </View>
            </View>
          </View>
        ) : null}

        <View style={styles.row}>
          <Ionicons name="phone-portrait-outline" size={19} color={colors.textSecondary} style={styles.rowIcon} />
          <View style={{ flex: 1 }}>
            <Text style={styles.rowValue}>Signed in on this phone</Text>
            <Text style={styles.meta}>Since {formatWhen(loginTime)}</Text>
            <Text style={styles.meta}>Sign in again after {formatWhen(expiresAt)}</Text>
          </View>
        </View>
      </Card>
    </View>
  );
}

function createStyles(scale: number) {
  const type = scaleTypography(typography, scale);
  return StyleSheet.create({
    meta: type.meta,
    content: { padding: 16, paddingBottom: 40, gap: 24 },

    // Profile
    profile: { alignItems: 'center', paddingTop: 4 },
    avatarPress: { marginBottom: 12 },
    avatar: {
      width: 96,
      height: 96,
      borderRadius: 48,
      backgroundColor: colors.primaryLight,
      alignItems: 'center',
      justifyContent: 'center',
      overflow: 'hidden',
    },
    avatarImage: { width: 96, height: 96, resizeMode: 'cover' },
    initials: { fontFamily: fontFamily.bold, fontSize: scaleFont(32, scale), color: colors.primary },
    avatarBusy: {
      position: 'absolute', top: 0, right: 0, bottom: 0, left: 0,
      backgroundColor: 'rgba(26, 26, 26, 0.45)',
      alignItems: 'center',
      justifyContent: 'center',
    },
    cameraBadge: {
      position: 'absolute',
      right: -2,
      bottom: -2,
      width: 32,
      height: 32,
      borderRadius: 16,
      backgroundColor: colors.primary,
      borderWidth: 3,
      borderColor: colors.background,
      alignItems: 'center',
      justifyContent: 'center',
    },
    name: { fontFamily: fontFamily.bold, fontSize: scaleFont(20, scale), color: colors.textPrimary, textAlign: 'center' },
    verifiedPill: {
      marginTop: 8,
      paddingHorizontal: 10,
      paddingVertical: 3,
      borderRadius: 999,
      backgroundColor: colors.successLight,
    },
    verifiedPillText: { fontFamily: fontFamily.semibold, fontSize: scaleFont(12, scale), color: colors.successText },
    photoHint: { marginTop: 10, textAlign: 'center', maxWidth: 280 },
    photoError: { alignSelf: 'stretch', marginTop: 12 },

    offlineNote: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 8,
      padding: 12,
      borderRadius: 12,
      backgroundColor: colors.inactiveBg,
    },

    // Sections
    section: { gap: 8 },
    sectionHead: { flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between' },
    sectionTitle: { ...type.h2, paddingHorizontal: 4 },
    linkBtn: { flexDirection: 'row', alignItems: 'center', gap: 4, minHeight: 32, paddingHorizontal: 4 },
    linkLabel: { fontFamily: fontFamily.semibold, fontSize: scaleFont(14, scale), color: colors.primary },

    listCard: { paddingVertical: 0, paddingHorizontal: 0 },
    row: { flexDirection: 'row', alignItems: 'center', gap: 12, paddingVertical: 14, paddingHorizontal: 16 },
    rowDivider: { borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: colors.border },
    rowPressed: { backgroundColor: colors.inactiveBg },
    rowIcon: { width: 22 },
    rowValue: { fontFamily: fontFamily.medium, fontSize: scaleFont(15, scale), color: colors.textPrimary, marginTop: 1 },
    rowNote: { fontSize: scaleFont(12, scale), marginTop: 2 },

    help: { marginTop: -6, marginBottom: 8, paddingHorizontal: 2 },
    fieldError: {
      fontFamily: fontFamily.medium,
      fontSize: scaleFont(13, scale),
      color: colors.primary,
      marginTop: -6,
      marginBottom: 8,
      paddingHorizontal: 2,
    },
    formError: { marginBottom: 12 },
    formButtons: { flexDirection: 'row', gap: 10, marginTop: 4 },
    passwordForm: { padding: 16 },
    savedNote: { flexDirection: 'row', alignItems: 'center', gap: 6, paddingHorizontal: 4 },
    savedNoteText: { flexShrink: 1 },

    // Display: text size. Segment "A" and labels use fixed sizes so each option
    // previews its own size whatever is selected now.
    segments: { flexDirection: 'row', gap: 8, marginTop: 12 },
    segment: {
      flex: 1,
      alignItems: 'center',
      justifyContent: 'flex-end',
      gap: 2,
      paddingVertical: 10,
      paddingHorizontal: 4,
      borderRadius: 10,
      backgroundColor: colors.inactiveBg,
    },
    segmentActive: { backgroundColor: colors.primary },
    segmentPressed: { backgroundColor: colors.border },
    segmentGlyph: { fontFamily: fontFamily.semibold, lineHeight: 26, color: colors.textPrimary },
    segmentLabel: { fontFamily: fontFamily.medium, fontSize: 11, color: colors.textPrimary, textAlign: 'center' },
    segmentTextActive: { color: colors.textOnPrimary },
    preview: { ...typography.body, marginTop: 14 },

    // Footer
    footer: { gap: 12, alignItems: 'center' },
    logout: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'center',
      gap: 8,
      alignSelf: 'stretch',
      paddingVertical: 15,
      borderRadius: 12,
      borderWidth: 1,
      borderColor: colors.border,
      backgroundColor: colors.surface,
    },
    logoutLabel: { fontFamily: fontFamily.semibold, fontSize: scaleFont(16, scale), color: colors.primary },
    version: { fontSize: scaleFont(12, scale) },
  });
}
