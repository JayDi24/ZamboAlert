// Disaster types a citizen can report, with the icon and color used for each
// on the citizen SOS screen and on the rescuer's map, radar and alert panel.
import type { ImageSourcePropType } from 'react-native';
import { EARTHQUAKE_ICON_URI, FLOOD_ICON_URI, LANDSLIDE_ICON_URI } from './disasterIconData';

export type DisasterKey = 'earthquake' | 'flood' | 'landslide';

export type DisasterStyle = {
  /** Plain name, as shown next to a citizen's name. */
  name: string;
  color: string;
  /** Soft tint of `color` for card and badge backgrounds. */
  bg: string;
  /** White silhouette on transparent; tint it with `color` (or white on `color`). */
  image: ImageSourcePropType;
  /** Same silhouette as a data URI, for the Leaflet map in a WebView. */
  dataUri: string;
};

export const DISASTERS: Record<DisasterKey, DisasterStyle> = {
  earthquake: {
    name: 'Earthquake',
    color: '#C0792A',
    bg: 'rgba(192,121,42,0.12)',
    image: require('../assets/disasters/earthquake.png'),
    dataUri: EARTHQUAKE_ICON_URI,
  },
  flood: {
    name: 'Flood',
    color: '#2F6FED',
    bg: 'rgba(47,111,237,0.12)',
    image: require('../assets/disasters/flood.png'),
    dataUri: FLOOD_ICON_URI,
  },
  landslide: {
    name: 'Landslide',
    color: '#7C5C2E',
    bg: 'rgba(124,92,46,0.12)',
    image: require('../assets/disasters/landslide.png'),
    dataUri: LANDSLIDE_ICON_URI,
  },
};

/** The known disaster for a reported type ("FLOOD", "flood"), or null. */
export function disasterKey(type?: string | null): DisasterKey | null {
  const k = (type || '').trim().toLowerCase();
  return k === 'earthquake' || k === 'flood' || k === 'landslide' ? k : null;
}
