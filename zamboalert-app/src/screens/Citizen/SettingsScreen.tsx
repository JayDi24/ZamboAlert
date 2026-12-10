// src/screens/Citizen/SettingsScreen.tsx
//
// Citizen account settings: profile photo, name and mobile number (saved to
// the backend, so rescuers see and call the right person), password change,
// and when this phone's sign-in runs out. The session token and IP address
// are deliberately not shown.
import React, { useEffect, useState } from 'react';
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
import Header from '../../components/Header';
import Card from '../../components/Card';
import { PrimaryButton, SecondaryButton } from '../../components/Button';
import PasswordStrength from '../../components/PasswordStrength';
import { InputField, ErrorBox } from '../auth/components/AuthComponents';
import { useAuth, checkPasswordPolicy, MIN_PASSWORD_SCORE } from '../../context/AuthContext';
import {
  fetchProfile,
  saveProfile,
  uploadPhoto,
  removePhoto,
  photoSource,
  preparePhoto,
} from '../../services/citizenProfile';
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

export default function SettingsScreen() {
  const { user, session, logout, applyProfile } = useAuth();
  const [photo, setPhoto] = useState<PhotoState>({ hasPhoto: false, photoAt: null, localUri: null });
  const [offline, setOffline] = useState(false);

  // Server copy of the profile: photo state, plus any name/number edited on another phone.
  useEffect(() => {
    if (!session?.token) return;
    let alive = true;
    fetchProfile(session.token)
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
  }, [session?.token]);

  function confirmLogout() {
    Alert.alert('Log out?', 'You will need your email and password to sign in again.', [
      { text: 'Cancel', style: 'cancel' },
      { text: 'Log out', style: 'destructive', onPress: () => logout() },
    ]);
  }

  if (!user || !session) return null;

  return (
    <View style={styles.screen}>
      <Header statusLine={null} />

      <ScrollView
        contentContainerStyle={styles.content}
        keyboardShouldPersistTaps="handled"
        automaticallyAdjustKeyboardInsets
      >
        <ProfilePhoto token={session.token} photo={photo} setPhoto={setPhoto} />

        {offline ? (
          <View style={styles.offlineNote}>
            <Ionicons name="cloud-offline-outline" size={16} color={colors.textSecondary} />
            <Text style={[typography.meta, { flex: 1 }]}>
              No connection. Showing the details saved on this phone; changes need signal.
            </Text>
          </View>
        ) : null}

        <PersonalSection token={session.token} />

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
          <Text style={[typography.meta, styles.version]}>ZamboAlert Citizen · v1.0.0</Text>
        </View>
      </ScrollView>
    </View>
  );
}

// ── Profile photo ──────────────────────────────────────────────────────────
function ProfilePhoto({
  token,
  photo,
  setPhoto,
}: {
  token: string;
  photo: PhotoState;
  setPhoto: React.Dispatch<React.SetStateAction<PhotoState>>;
}) {
  const { user } = useAuth();
  const [menuOpen, setMenuOpen] = useState(false);
  const [busy, setBusy] = useState<null | 'upload' | 'remove'>(null);
  const [error, setError] = useState('');
  const [broken, setBroken] = useState(false);

  if (!user) return null;

  const source = photo.localUri
    ? { uri: photo.localUri }
    : photo.hasPhoto && !broken
      ? photoSource(token, photo.photoAt)
      : null;

  async function pick(from: 'camera' | 'library') {
    setMenuOpen(false);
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
      const saved = await uploadPhoto(token, prepared.base64);
      setBroken(false);
      setPhoto({ hasPhoto: true, photoAt: saved.photoAt, localUri: prepared.uri });
    } catch (e) {
      setError(e instanceof Error && e.message ? e.message : 'Could not save the photo. Try again.');
    } finally {
      setBusy(null);
    }
  }

  async function remove() {
    setMenuOpen(false);
    setError('');
    setBusy('remove');
    try {
      await removePhoto(token);
      setPhoto({ hasPhoto: false, photoAt: null, localUri: null });
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not remove the photo.');
    } finally {
      setBusy(null);
    }
  }

  const hasAny = !!source;

  return (
    <View style={styles.profile}>
      <Pressable
        onPress={() => setMenuOpen((o) => !o)}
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
      <Text style={typography.meta}>{user.email}</Text>

      {menuOpen ? (
        <View style={styles.photoActions}>
          <PhotoAction icon="camera-outline" label="Take photo" onPress={() => pick('camera')} />
          <PhotoAction icon="images-outline" label="Choose photo" onPress={() => pick('library')} />
          {hasAny ? <PhotoAction icon="trash-outline" label="Remove" danger onPress={remove} /> : null}
        </View>
      ) : !hasAny && !busy ? (
        <Text style={[typography.meta, styles.photoHint]}>
          Add a clear photo of your face so rescuers can recognize you.
        </Text>
      ) : null}

      {busy === 'upload' ? <Text style={[typography.meta, styles.photoHint]}>Saving photo…</Text> : null}
      {error ? <View style={styles.photoError}><ErrorBox message={error} /></View> : null}
    </View>
  );
}

function PhotoAction({
  icon,
  label,
  onPress,
  danger,
}: {
  icon: keyof typeof Ionicons.glyphMap;
  label: string;
  onPress: () => void;
  danger?: boolean;
}) {
  const tint = danger ? colors.primary : colors.textPrimary;
  return (
    <Pressable
      onPress={onPress}
      accessibilityRole="button"
      style={({ pressed }) => [styles.photoAction, pressed && { backgroundColor: colors.border }]}
    >
      <Ionicons name={icon} size={17} color={tint} />
      <Text style={[styles.photoActionLabel, { color: tint }]}>{label}</Text>
    </Pressable>
  );
}

// ── Personal information ───────────────────────────────────────────────────
function PersonalSection({ token }: { token: string }) {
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
      const saved = await saveProfile(token, {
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
            <Text style={[typography.meta, styles.help]}>Rescuers call this number after you send an SOS.</Text>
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
          <Text style={typography.meta}>Saved. Your next SOS will use these details.</Text>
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
  return (
    <View style={[styles.row, !last && styles.rowDivider]}>
      <Ionicons name={icon} size={19} color={colors.textSecondary} style={styles.rowIcon} />
      <View style={{ flex: 1 }}>
        <Text style={typography.meta}>{label}</Text>
        <Text style={[styles.rowValue, missing && { color: colors.warning }]} selectable>
          {value}
        </Text>
        {note ? <Text style={[typography.meta, styles.rowNote]}>{note}</Text> : null}
      </View>
    </View>
  );
}

function FieldError({ text }: { text?: string }) {
  if (!text) return null;
  return <Text style={styles.fieldError}>{text}</Text>;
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
            {done ? <Text style={[typography.meta, { color: colors.success }]}>{done}</Text> : null}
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
            <Text style={typography.meta}>Since {formatWhen(loginTime)}</Text>
            <Text style={typography.meta}>Sign in again after {formatWhen(expiresAt)}</Text>
          </View>
        </View>
      </Card>
    </View>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1, backgroundColor: colors.background },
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
  initials: { fontFamily: fontFamily.bold, fontSize: 32, color: colors.primary },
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
  name: { fontFamily: fontFamily.bold, fontSize: 20, color: colors.textPrimary, textAlign: 'center' },
  photoHint: { marginTop: 10, textAlign: 'center', maxWidth: 280 },
  photoActions: { flexDirection: 'row', flexWrap: 'wrap', justifyContent: 'center', gap: 8, marginTop: 14 },
  photoAction: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    minHeight: 40,
    paddingHorizontal: 14,
    borderRadius: 20,
    backgroundColor: colors.surface,
    borderWidth: 1,
    borderColor: colors.border,
  },
  photoActionLabel: { fontFamily: fontFamily.semibold, fontSize: 14 },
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
  sectionHead: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' },
  sectionTitle: { ...typography.h2, paddingHorizontal: 4 },
  linkBtn: { flexDirection: 'row', alignItems: 'center', gap: 4, minHeight: 32, paddingHorizontal: 4 },
  linkLabel: { fontFamily: fontFamily.semibold, fontSize: 14, color: colors.primary },

  listCard: { paddingVertical: 0, paddingHorizontal: 0 },
  row: { flexDirection: 'row', alignItems: 'center', gap: 12, paddingVertical: 14, paddingHorizontal: 16 },
  rowDivider: { borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: colors.border },
  rowPressed: { backgroundColor: colors.inactiveBg },
  rowIcon: { width: 22 },
  rowValue: { fontFamily: fontFamily.medium, fontSize: 15, color: colors.textPrimary, marginTop: 1 },
  rowNote: { fontSize: 12, marginTop: 2 },

  help: { marginTop: -6, marginBottom: 8, paddingHorizontal: 2 },
  fieldError: {
    fontFamily: fontFamily.medium,
    fontSize: 13,
    color: colors.primary,
    marginTop: -6,
    marginBottom: 8,
    paddingHorizontal: 2,
  },
  formError: { marginBottom: 12 },
  formButtons: { flexDirection: 'row', gap: 10, marginTop: 4 },
  passwordForm: { padding: 16 },
  savedNote: { flexDirection: 'row', alignItems: 'center', gap: 6, paddingHorizontal: 4 },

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
  logoutLabel: { fontFamily: fontFamily.semibold, fontSize: 16, color: colors.primary },
  version: { fontSize: 12 },
});
