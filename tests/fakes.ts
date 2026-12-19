// The recording half of a fake FlightsCache for suites that only replay
// years: an empty route list, and every recording load refused as unknown.

import type { FlightsCache } from "../src/flights/cache.js";

type RecordingMethods = Pick<
  FlightsCache,
  | "listRecordings"
  | "loadRecording"
  | "getOrLoadRecording"
  | "getCachedRecording"
  | "hasRecording"
  | "cachedRecordings"
>;

export function noRecordings(): RecordingMethods {
  const unknown = (routeId: number) => {
    const err = new Error(`unknown recording ${routeId}`) as Error & { code: string };
    err.code = "unknown_recording";
    return Promise.reject(err);
  };
  return {
    async listRecordings() {
      return [];
    },
    loadRecording: unknown,
    getOrLoadRecording: unknown,
    getCachedRecording: () => undefined,
    async hasRecording() {
      return false;
    },
    cachedRecordings: () => [],
  };
}
