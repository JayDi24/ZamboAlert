import { useEffect, useRef, useState } from 'react';
import { loadJson, saveJson } from '../../services/localStore';
import { parsePins, type SosPin } from '../services/sosQueueState';

/**
 * The rescuer's "Rescue first" pins, kept on the phone per rescuer (the same
 * way as the closed-SOS and status marks in MainTabNavigator), so they work
 * offline and survive the app being closed. Pruning is done by the caller
 * (`prunePins`).
 */
export function useSosPins(key: string | null) {
  const [pins, setPins] = useState<SosPin[]>([]);
  const loadedRef = useRef<string | null>(null);
  useEffect(() => {
    loadedRef.current = null;
    setPins([]);
    if (!key) return;
    let active = true;
    void loadJson<unknown>(key).then((raw) => {
      if (!active) return;
      const saved = parsePins(raw);
      // Pins made while loading stay (after the saved ones).
      setPins((prev) => parsePins([...saved, ...prev]));
      loadedRef.current = key;
    });
    return () => {
      active = false;
    };
  }, [key]);
  useEffect(() => {
    if (!key || loadedRef.current !== key) return;
    void saveJson(key, pins);
  }, [pins, key]);
  return [pins, setPins] as const;
}
