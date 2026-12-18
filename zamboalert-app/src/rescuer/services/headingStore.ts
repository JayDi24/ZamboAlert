// Which way the rescuer faces, many times a second (the phone's compass),
// passed straight to the map's facing cone. Kept out of React state on
// purpose: the rescuer screen re-renders on GPS fixes (about once a second),
// not on every compass reading. No React Native imports, so it can be tested
// with plain `node --test`.

export interface HeadingSnapshot {
  /** Degrees clockwise from north (0 to <360), or null while unknown. */
  heading: number | null;
  /** The phone says its compass is too rough to trust: ask for a figure 8. */
  needsCalibration: boolean;
}

type Listener = (snapshot: HeadingSnapshot) => void;

export function createHeadingStore() {
  let snapshot: HeadingSnapshot = { heading: null, needsCalibration: false };
  const listeners = new Set<Listener>();

  function emit(next: HeadingSnapshot) {
    if (next.heading === snapshot.heading && next.needsCalibration === snapshot.needsCalibration) return;
    snapshot = next;
    for (const listener of listeners) listener(snapshot);
  }

  return {
    get: (): HeadingSnapshot => snapshot,
    setHeading: (heading: number | null) => emit({ ...snapshot, heading }),
    setNeedsCalibration: (needsCalibration: boolean) => emit({ ...snapshot, needsCalibration }),
    /** GPS off or signed out: nothing is known. */
    reset: () => emit({ heading: null, needsCalibration: false }),
    /** Returns the function that stops listening. */
    subscribe(listener: Listener): () => void {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}

export type HeadingStore = ReturnType<typeof createHeadingStore>;

/** The one rescuer on this phone. */
export const rescuerHeading: HeadingStore = createHeadingStore();
