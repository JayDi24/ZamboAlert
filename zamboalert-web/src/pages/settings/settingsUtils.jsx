export const SETTINGS_TABS = [
  { id: "account", label: "Account & System" },
  { id: "activity", label: "Admin Activity Logs" },
  { id: "rescuers", label: "Rescuer Logs" },
  { id: "officials", label: "Officials" },
  { id: "location", label: "Location & Geofence" },
  { id: "gateway", label: "Gateway Setup" },
];

export const getInitials = (name = "") =>
  name
    .split(" ")
    .filter(Boolean)
    .slice(0, 2)
    .map((part) => part[0])
    .join("")
    .toUpperCase();

export const getGeofenceAreaKm2 = (radius) => {
  const value = Number(radius) || 1200;
  return ((Math.PI * value * value) / 1000000).toFixed(2);
};
