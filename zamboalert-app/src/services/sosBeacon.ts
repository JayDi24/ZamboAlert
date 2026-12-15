// The ZamboAlert SOS payload a citizen phone puts in its BLE beacon, so pods and
// rescuers can tell WHO is calling, WHICH SOS button they pressed and WHERE they
// are, offline. No React Native imports, so it can be tested with `node --test`.
//
// Manufacturer data (company ID 0xFFFF, "no company"). Version 2, sent while the
// phone has a GPS fix (11-19 bytes after the company ID):
//   [0xFF 0xFF]  company ID, little-endian (added by the advertiser library)
//   [meta]       high nibble = payload version (2), low nibble = disaster code
//   [session]    0x80-0xFF, always present: a random number picked for each SOS press
//   [lat x4]     latitude, int32 little-endian, degrees x 1e6 (rounded)
//   [lng x4]     longitude, int32 little-endian, degrees x 1e6 (rounded)
//   [accuracy]   uint8: 1-254 = metres (rounded up), 255 = 255 m or worse, 0 = unknown
//   [name...]    account name, 0-8 ASCII letters/digits
// A v2 advertisement carries only the manufacturer data; the SOS service UUID
// goes in the scan response (pods active-scan, so they get both).
//
// Version 1, sent while there is no fix (and as the fallback if v2 is refused):
//   [meta]       high nibble = payload version (1), low nibble = disaster code
//   [session]    optional, 0x80-0xFF
//   [name...]    account name, up to 8 ASCII letters/digits
// with the SOS service UUID in the advertisement itself. Readers accept both.
// Must match readSosPayload() in firmware/zamboalert-pod/src/main.cpp. Readers
// that predate the session byte skip it, as they skip any non-letter byte.

export type BeaconDisasterType = 'earthquake' | 'flood' | 'landslide';

export const SOS_PAYLOAD_VERSION = 1;
/** Payload version that carries the GPS position. */
export const SOS_PAYLOAD_VERSION_GPS = 2;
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

/** A position to put in the beacon (accuracy in metres, when known). */
export interface BeaconFix {
  lat: number;
  lng: number;
  accuracy?: number | null;
}

/** True when the fix can go in a beacon: finite, in range, and not 0,0. */
export function isValidBeaconFix(fix: BeaconFix | null | undefined): fix is BeaconFix {
  if (!fix) return false;
  const { lat, lng } = fix;
  if (typeof lat !== 'number' || typeof lng !== 'number') return false;
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) return false;
  if (Math.abs(lat) > 90 || Math.abs(lng) > 180) return false;
  return !(lat === 0 && lng === 0);
}

/** The accuracy byte: metres rounded up (min 1), 255 = 255 m or worse, 0 = unknown. */
export function encodeBeaconAccuracy(accuracy: number | null | undefined): number {
  if (typeof accuracy !== 'number' || !Number.isFinite(accuracy) || accuracy < 0) return 0;
  return Math.min(255, Math.max(1, Math.ceil(accuracy)));
}

function int32Le(value: number): number[] {
  return [value & 0xff, (value >> 8) & 0xff, (value >> 16) & 0xff, (value >> 24) & 0xff];
}

function readInt32Le(data: ArrayLike<number>, at: number): number {
  return (data[at] | (data[at + 1] << 8) | (data[at + 2] << 16) | (data[at + 3] << 24)) >> 0;
}

/**
 * Payload variants to try, largest first. Android refuses an advertisement that
 * does not fit in 31 bytes, so the caller falls back to a smaller one.
 *
 * With a valid `fix` and a session byte, the GPS (v2) variants come first: the
 * name cut to 8, then 4 characters, then no name. Each needs the service UUID in
 * the scan response (see beaconNeedsScanResponse). Then come the v1 variants:
 * the name cut to 8, 7, then 4 characters, then no name, then the plain beacon.
 * Each v1 variant but the last carries the session byte when one is given.
 */
export function sosBeaconPayloads(
  name: string,
  type: string | null | undefined,
  session?: number | null,
  fix?: BeaconFix | null,
): number[][] {
  const code = DISASTER_CODES[(type || '').toLowerCase() as BeaconDisasterType] ?? 0;
  const clean = beaconName(name);
  const bytes = (s: string) => Array.from(s, (c) => c.charCodeAt(0));
  const variants: number[][] = [];
  const addNamed = (head: number[], lengths: number[]) => {
    for (const length of lengths) {
      const cut = clean.slice(0, length);
      if (cut && !variants.some((v) => v[0] === head[0] && v.length === head.length + cut.length)) {
        variants.push([...head, ...bytes(cut)]);
      }
    }
    variants.push(head);
  };

  if (isBeaconSession(session) && isValidBeaconFix(fix)) {
    addNamed([
      (SOS_PAYLOAD_VERSION_GPS << 4) | code,
      session,
      ...int32Le(Math.round(fix.lat * 1e6)),
      ...int32Le(Math.round(fix.lng * 1e6)),
      encodeBeaconAccuracy(fix.accuracy),
    ], [SOS_NAME_MAX, 4]);
  }

  const head = [(SOS_PAYLOAD_VERSION << 4) | code];
  if (isBeaconSession(session)) head.push(session);
  addNamed(head, [SOS_NAME_MAX, 7, 4]);
  variants.push([]);
  return variants;
}

/**
 * True for a payload (from sosBeaconPayloads, no company ID) that must be sent
 * with the service UUID in the scan response: the GPS (v2) payloads, which
 * fill the advertisement on their own.
 */
export function beaconNeedsScanResponse(payload: ArrayLike<number>): boolean {
  return payload.length > 0 && payload[0] >> 4 === SOS_PAYLOAD_VERSION_GPS;
}

export interface SosBeaconInfo {
  name: string;
  disasterType: BeaconDisasterType | null;
  /** Which SOS press this is (0x80-0xFF), or null from an app that sends none. */
  session: number | null;
  /** The citizen's GPS position (v2 beacons), else null. */
  lat: number | null;
  lng: number | null;
  /** Accuracy radius in metres (255 = 255 m or worse), or null when unknown. */
  accuracy: number | null;
}

// Bytes of a v2 payload before the name, company ID included.
const V2_NAME_AT = 2 + 11;

/**
 * Reads the payload from a beacon's manufacturer data bytes (company ID first,
 * as BLE scanners report it). Null when it is not a ZamboAlert payload. A v1
 * payload, or a v2 one with an impossible position, gives a null position.
 */
export function parseSosBeaconPayload(data: Uint8Array | number[] | null | undefined): SosBeaconInfo | null {
  if (!data || data.length < 3) return null;
  if (data[0] !== 0xff || data[1] !== 0xff) return null;
  const meta = data[2];
  const version = meta >> 4;
  let lat: number | null = null;
  let lng: number | null = null;
  let accuracy: number | null = null;
  let nameAt: number;
  let session: number | null;
  if (version === SOS_PAYLOAD_VERSION) {
    session = isBeaconSession(data[3]) ? data[3] : null;
    nameAt = session === null ? 3 : 4;
  } else if (version === SOS_PAYLOAD_VERSION_GPS) {
    if (data.length < V2_NAME_AT) return null;
    session = isBeaconSession(data[3]) ? data[3] : null;
    const fix = { lat: readInt32Le(data, 4) / 1e6, lng: readInt32Le(data, 8) / 1e6 };
    if (isValidBeaconFix(fix)) {
      lat = fix.lat;
      lng = fix.lng;
      accuracy = data[12] === 0 ? null : data[12];
    }
    nameAt = V2_NAME_AT;
  } else {
    return null;
  }
  let name = '';
  for (let i = nameAt; i < data.length && name.length < SOS_NAME_MAX; i++) {
    const c = String.fromCharCode(data[i]);
    if (/[A-Za-z0-9]/.test(c)) name += c;
  }
  return { name, disasterType: disasterFromCode(meta & 0x0f), session, lat, lng, accuracy };
}

/** Metres between two positions (haversine). */
export function beaconDistanceM(a: { lat: number; lng: number }, b: { lat: number; lng: number }): number {
  const rad = Math.PI / 180;
  const dLat = (b.lat - a.lat) * rad;
  const dLng = (b.lng - a.lng) * rad;
  const h = Math.sin(dLat / 2) ** 2
    + Math.cos(a.lat * rad) * Math.cos(b.lat * rad) * Math.sin(dLng / 2) ** 2;
  return 2 * 6_371_000 * Math.asin(Math.min(1, Math.sqrt(h)));
}

/** A beacon restart for a new position happens at most this often. */
export const BEACON_REFRESH_MIN_MS = 15_000;
/** Moving this far from the broadcast position calls for a new beacon. */
export const BEACON_REFRESH_MOVE_M = 10;

/**
 * Whether to restart the beacon with the position `next`. `broadcast` is the
 * position the beacon carries now (null: none), `lastRefreshAt` when the beacon
 * was last started or restarted. Yes when the beacon has no position and `next`
 * is one, when `next` is 10 m or more from it, or when its accuracy is at most
 * half the broadcast one; never within 15 s of the last start.
 */
export function shouldRefreshBeaconFix(
  broadcast: BeaconFix | null,
  next: BeaconFix | null,
  lastRefreshAt: number,
  now: number,
): boolean {
  if (!isValidBeaconFix(next)) return false;
  if (now - lastRefreshAt < BEACON_REFRESH_MIN_MS) return false;
  if (!isValidBeaconFix(broadcast)) return true;
  if (beaconDistanceM(broadcast, next) >= BEACON_REFRESH_MOVE_M) return true;
  const was = broadcast.accuracy;
  const is = next.accuracy;
  return typeof was === 'number' && was > 0 && typeof is === 'number' && is >= 0 && is <= was / 2;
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
