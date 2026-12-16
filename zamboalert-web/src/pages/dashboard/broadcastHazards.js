// Disaster types of a broadcast (`hazard` on /api/broadcasts). null is a
// general message. Kept free of browser imports so `npm test` can run it.

export const BROADCAST_HAZARDS = [
  { value: null, label: "None" },
  { value: "earthquake", label: "Earthquake" },
  { value: "flood", label: "Flood" },
  { value: "landslide", label: "Landslide" },
  { value: "typhoon", label: "Typhoon" },
  { value: "tsunami", label: "Tsunami" },
  { value: "fire", label: "Fire" },
];

/** Text for the Broadcast Log's Type column; "--" for a general message. */
export function hazardLabel(hazard) {
  if (hazard === null || hazard === undefined || hazard === "") return "--";
  return BROADCAST_HAZARDS.find((h) => h.value === hazard)?.label || String(hazard);
}
