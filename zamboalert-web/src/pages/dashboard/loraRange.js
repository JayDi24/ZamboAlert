// LoRa coverage radii for the range rings on the map.
//
// The pod's packet doesn't carry its radio settings, so POD_RADIO mirrors
// firmware/zamboalert-pod/include/config.h. Change both together.
export const POD_RADIO = {
  freqHz: 433e6,      // LORA_FREQ_HZ
  txPowerDbm: 17,     // LORA_TX_POWER_DBM
  spreadingFactor: 9, // LORA_SF
  bandwidthHz: 125e3, // LORA_BW_HZ
};

// Pod range: about 80 m between pods (stock antennas near the ground).
export const POD_RANGE_M = 80;

// Gateway range: about 80 m, the same as a pod (same radios and stock antennas).
// The ring is drawn at this radius; a pod farther away is "Beyond range".
export const GATEWAY_RANGE_M = 80;
export const GATEWAY_RANGE_MAX_M = GATEWAY_RANGE_M;
export const GATEWAY_RANGE_LABEL = `${GATEWAY_RANGE_M} m`;

// Great-circle distance in meters.
export function distanceM(lat1, lng1, lat2, lng2) {
  const toRad = (deg) => (deg * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLng = toRad(lng2 - lng1);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) ** 2;
  return 2 * 6371008.8 * Math.asin(Math.sqrt(a));
}

export function formatRange(meters) {
  return meters >= 1000 ? `${(meters / 1000).toFixed(1)} km` : `${Math.round(meters)} m`;
}

// e.g. "SF9 · 125 kHz · 17 dBm"
export function radioSummary(radio = POD_RADIO) {
  return `SF${radio.spreadingFactor} · ${radio.bandwidthHz / 1e3} kHz · ${radio.txPowerDbm} dBm`;
}
