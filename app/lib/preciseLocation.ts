"use client";

export type GpsFix = {
  latitude: number;
  longitude: number;
  /** Radius of uncertainty in metres reported by the device. */
  accuracy: number;
  timestamp: number;
};

/** Accuracy (metres) above which a reading is treated as approximate (Wi-Fi / IP based). */
export const APPROXIMATE_ACCURACY_M = 500;

/**
 * Reads the device position, watching for up to `maxWaitMs` and keeping the most accurate
 * reading (GPS often starts with a rough fix and improves within a few seconds).
 * Resolves early once accuracy is better than `goodEnoughM`.
 */
export function getPrecisePosition({
  maxWaitMs = 12000,
  goodEnoughM = 40,
}: { maxWaitMs?: number; goodEnoughM?: number } = {}): Promise<GpsFix> {
  return new Promise((resolve, reject) => {
    if (typeof navigator === "undefined" || !navigator.geolocation) {
      reject(new Error("This browser does not support location access."));
      return;
    }

    let best: GpsFix | null = null;
    let done = false;
    let watchId = 0;

    const finish = (error?: Error) => {
      if (done) return;
      done = true;
      navigator.geolocation.clearWatch(watchId);
      window.clearTimeout(timer);
      if (best) resolve(best);
      else reject(error ?? new Error("Could not get your location in time. Try again near a window or on your phone."));
    };

    const timer = window.setTimeout(() => finish(), maxWaitMs);

    const onPosition = (position: GeolocationPosition) => {
      const fix: GpsFix = {
        latitude: position.coords.latitude,
        longitude: position.coords.longitude,
        accuracy: position.coords.accuracy,
        timestamp: position.timestamp,
      };
      if (!best || fix.accuracy < best.accuracy) best = fix;
      if (fix.accuracy <= goodEnoughM) finish();
    };

    // One-shot request in parallel with the watch: some browsers only answer one of them.
    navigator.geolocation.getCurrentPosition(onPosition, () => undefined, {
      enableHighAccuracy: true,
      maximumAge: 15000,
      timeout: maxWaitMs,
    });

    watchId = navigator.geolocation.watchPosition(
      onPosition,
      (error) => {
        const message =
          error.code === error.PERMISSION_DENIED
            ? "Location permission is blocked. Allow location for this site in the browser's address bar, then try again."
            : error.code === error.POSITION_UNAVAILABLE
              ? "Your device could not determine its location. Turn on Location / GPS and try again."
              : "Getting your location took too long. Try again.";
        if (!best || error.code === error.PERMISSION_DENIED) finish(new Error(message));
      },
      { enableHighAccuracy: true, maximumAge: 0, timeout: maxWaitMs }
    );
  });
}

export function formatAccuracy(meters: number) {
  return meters >= 1000 ? `±${(meters / 1000).toFixed(1)} km` : `±${Math.round(meters)} m`;
}
