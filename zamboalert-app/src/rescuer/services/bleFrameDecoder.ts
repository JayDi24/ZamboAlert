import type { PodTelemetry } from './telemetry';
import { disasterFromCode } from '../../services/sosBeacon';

export const SOS_SERVICE_UUID = 'fef10001-7b82-4b93-b2c2-0f81ea3300a1';
export const POD_GATT_SERVICE_UUID = 'fef10002-7b82-4b93-b2c2-0f81ea3300a1';
export const POD_GATT_CHAR_UUID = 'fef10003-7b82-4b93-b2c2-0f81ea3300a1';

const ZA_MAGIC = 0xaa;
// 37-byte MeshPacket (with disasterType) + loraRssi + loraSnr + isLocal.
const BLE_FRAME_SIZE = 41;
// Pods flashed before disasterType was added send 40 bytes (36-byte packet).
const OLD_BLE_FRAME_SIZE = 40;
const B64_CHARS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

/** Decodes a base64 string into bytes without relying on Node's Buffer or browser atob. */
export function decodeBase64Bytes(base64: string): Uint8Array {
  const clean = base64.replace(/[^A-Za-z0-9+/=]/g, '');
  const len = clean.length;
  if (len === 0) return new Uint8Array(0);
  const padding = clean.endsWith('==') ? 2 : clean.endsWith('=') ? 1 : 0;
  const out = new Uint8Array((len * 3) / 4 - padding);
  let outIdx = 0;

  for (let i = 0; i < len; i += 4) {
    const c0 = B64_CHARS.indexOf(clean[i]);
    const c1 = B64_CHARS.indexOf(clean[i + 1]);
    const c2 = clean[i + 2] === '=' ? 0 : B64_CHARS.indexOf(clean[i + 2]);
    const c3 = clean[i + 3] === '=' ? 0 : B64_CHARS.indexOf(clean[i + 3]);
    if (c0 < 0 || c1 < 0 || c2 < 0 || c3 < 0) return new Uint8Array(0);

    const n = (c0 << 18) | (c1 << 12) | (c2 << 6) | c3;
    if (outIdx < out.length) out[outIdx++] = (n >> 16) & 0xff;
    if (outIdx < out.length) out[outIdx++] = (n >> 8) & 0xff;
    if (outIdx < out.length) out[outIdx++] = n & 0xff;
  }
  return out;
}

/**
 * Decodes the 41-byte BleTelemetryFrame emitted by the pod firmware's GATT
 * characteristic (or the older 40-byte one) into a PodTelemetry record usable
 * by the rescuer UI.
 */
export function decodeBleTelemetryFrame(
  base64Value: string,
  nowIso: string = new Date().toISOString(),
): PodTelemetry | null {
  const bytes = decodeBase64Bytes(base64Value);
  if (bytes.length < OLD_BLE_FRAME_SIZE) return null;
  const hasDisaster = bytes.length >= BLE_FRAME_SIZE;
  const tail = hasDisaster ? 37 : 36; // where loraRssi starts

  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (view.getUint8(0) !== ZA_MAGIC) return null;

  const msgType = view.getUint8(1);
  const nodeIdNum = view.getUint32(2, true);
  const seq = view.getUint32(6, true);
  const latE6 = view.getInt32(10, true);
  const lngE6 = view.getInt32(14, true);
  const sats = view.getUint8(18);
  const fix = view.getUint8(19) !== 0;
  const bleVictims = view.getUint8(20);
  const nearestRssi = view.getInt8(21);

  let nearestVictimId = '';
  for (let i = 22; i < 30; i++) {
    const ch = view.getUint8(i);
    if (ch === 0) break;
    if (ch >= 32 && ch <= 126) nearestVictimId += String.fromCharCode(ch);
  }

  const victimStatus = view.getUint8(30);
  const hopCount = view.getUint8(31);
  const disasterType = hasDisaster ? disasterFromCode(view.getUint8(36)) : null;
  const loraRssi = view.getInt16(tail, true);
  const loraSnr = view.getInt8(tail + 2);
  const isLocal = view.getUint8(tail + 3) !== 0;

  return {
    nodeId: nodeIdNum.toString(16).toUpperCase().padStart(8, '0'),
    gatewayId: isLocal ? 'BLE-POD-LOCAL' : 'BLE-POD-LORA',
    seq,
    msgType,
    fix,
    lat: fix ? latE6 / 1e6 : null,
    lng: fix ? lngE6 / 1e6 : null,
    gatewayLat: 0,
    gatewayLng: 0,
    sats,
    bleVictims,
    nearestRssi,
    nearestVictimId,
    victimStatus,
    hopCount,
    loraRssi,
    loraSnr,
    disasterType,
    receivedAt: nowIso,
  };
}
