// maplibre-gl 6 is ESM-only and needs its worker URL set once when bundled.
// Import maplibre from here, not from "maplibre-gl", so the worker is always configured.
import { setWorkerUrl } from "maplibre-gl";
import workerUrl from "maplibre-gl/dist/maplibre-gl-worker.mjs?worker&url";

setWorkerUrl(workerUrl);

export * from "maplibre-gl";
