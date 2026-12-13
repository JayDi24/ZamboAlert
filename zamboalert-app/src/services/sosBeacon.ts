// The ZamboAlert SOS payload a citizen phone puts in its BLE beacon, so pods and
// rescuers can tell WHO is calling and WHICH SOS button they pressed, offline.
// No React Native imports, so it can be tested with plain `node --test`.
//
// Manufacturer data (company ID 0xFFFF, "no company"):
//   [0xFF 0xFF]  company ID, little-endian (added by the advertiser library)
//   [meta]       high nibble = payload version (1), low nibble = disaster code
//   [session]    optional, 0x80-0xFF: a random number picked for each SOS press
//   [name...]    account name, up to 8 ASCII letters/digits
// Must match readSosPayload() in firmware/zamboalert-pod/src/main.cpp. Readers
// that predate the session byte skip it, as they skip any non-letter byte.

export type BeaconDisasterType = 'earthquake' | 'flood' | 'landslide';

export const SOS_PAYLOAD_VERSION = 1;
export const SOS_COMPANY_ID = 0xffff;
export const SOS_NAME_MAX = 8;
/** Session bytes are 0x80-0xFF, so they never read as a name letter. */
export const SOS_SESSION_MIN = 0x80;

/** True when `value` can be a beacon session byte. */
export function isBeaconSession(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= SOS_SESSION_MIN && value <= 0xff;
}

/**
 * A session byte for a new SOS, never the same as `previous` (the last SOS
 * this phone sent), so a citizen who cancels and sends again is a new SOS.
 */
export function newBeaconSession(previous?: number | null, random: () => number = Math.random): number {
  const span = 0x100 - SOS_SESSION_MIN;
  let value = SOS_SESSION_MIN + Math.floor(random() * span);
  if (!isBeaconSession(value)) value = SOS_SESSION_MIN;
  if (value === previous) value = SOS_SESSION_MIN + ((value - SOS_SESSION_MIN + 1) % span);
  return value;
}

/** Codes shared with the firmware (ZA_DISASTER_* in mesh_packet.h). */
export const DISASTER_CODES: Record<BeaconDisasterType, number> = {
  earthquake: 1,
  flood: 2,
  landslide: 3,
};

export function disasterFromCode(code: number | null | undefined): BeaconDisasterType | null {
  switch (code) {
    case 1: return 'earthquake';
    case 2: return 'flood';
    case 3: return 'landslide';
    default: return null;
  }
}

/**
 * The name as it fits in the beacon: letters and digits only (accents dropped,
 * so "Peña" becomes "Pena"), at most 8 characters. Empty if nothing usable.
 */
export function beaconName(name: string | null | undefined): string {
  if (!name) return '';
  return name
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/[^A-Za-z0-9]/g, '')
    .slice(0, SOS_NAME_MAX);
}

/** The name to broadcast: the first name, else the full name. */
export function beaconNameForUser(user: { firstName?: string; name?: string } | null | undefined): string {
  return beaconName(user?.firstName) || beaconName(user?.name);
}

/**
 * Payload variants to try, largest first. Android refuses an advertisement that
 * does not fit in 31 bytes, so the caller falls back to a smaller one: the name
 * cut to 7, then 4 characters, then no name, then the plain beacon. Each but the
 * last carries the session byte when one is given.
 */
export function sosBeaconPayloads(
  name: string,
  type: string | null | undefined,
  session?: number | null,
): number[][] {
  const code = DISASTER_CODES[(type || '').toLowerCase() as BeaconDisasterType] ?? 0;
  const head = [(SOS_PAYLOAD_VERSION << 4) | code];
  if (isBeaconSession(session)) head.push(session);
  const clean = beaconName(name);
  const bytes = (s: string) => Array.from(s, (c) => c.charCodeAt(0));
  const variants: number[][] = [];
  for (const length of [SOS_NAME_MAX, 7, 4]) {
    const cut = clean.slice(0, length);
    if (cut && !variants.some((v) => v.length === head.length + cut.length)) {
      variants.push([...head, ...bytes(cut)]);
    }
  }
  variants.push(head);
  variants.push([]);
  return variants;
}

export interface SosBeaconInfo {
  name: string;
  disasterType: BeaconDisasterType | null;
  /** Which SOS press this is (0x80-0xFF), or null from an app that sends none. */
  session: number | null;
}

/**
 * Reads the payload from a beacon's manufacturer data bytes (company ID first,
 * as BLE scanners report it). Null when it is not a ZamboAlert payload.
 */
export function parseSosBeaconPayload(data: Uint8Array | number[] | null | undefined): SosBeaconInfo | null {
  if (!data || data.length < 3) return null;
  if (data[0] !== 0xff || data[1] !== 0xff) return null;
  const meta = data[2];
  if (meta >> 4 !== SOS_PAYLOAD_VERSION) return null;
  const session = isBeaconSession(data[3]) ? data[3] : null;
  let name = '';
  for (let i = session === null ? 3 : 4; i < data.length && name.length < SOS_NAME_MAX; i++) {
    const c = String.fromCharCode(data[i]);
    if (/[A-Za-z0-9]/.test(c)) name += c;
  }
  return { name, disasterType: disasterFromCode(meta & 0x0f), session };
}

/**
 * True when two SOS reports look like the same citizen: one name starts the
 * other once both are cut to beacon form (a beacon carries at most 8 letters,
 * sometimes 4), and the SOS types agree when both are known. Reports without a
 * name never match. Two citizens with the same first name and SOS type would
 * be taken as one.
 */
export function sameSosCitizen(
  nameA: string | null | undefined,
  typeA: string | null | undefined,
  nameB: string | null | undefined,
  typeB: string | null | undefined,
): boolean {
  const a = beaconName(nameA).toLowerCase();
  const b = beaconName(nameB).toLowerCase();
  if (!a || !b) return false;
  if (!a.startsWith(b) && !b.startsWith(a)) return false;
  const ta = (typeA || '').toLowerCase();
  const tb = (typeB || '').toLowerCase();
  return !ta || !tb || ta === tb;
}

/** "Jp · FLOOD", "Jp", "FLOOD", or '' — for labels. */
export function describeSosBeacon(name: string | null | undefined, type: string | null | undefined): string {
  const parts: string[] = [];
  if (name) parts.push(name);
  if (type) parts.push(type.toUpperCase());
  return parts.join(' · ');
}
