import { useState, useCallback } from "react";
import type { JitterStyle } from "../utils/geohash";

/**
 * How events are drawn on /map:
 * - classic: original heatmap (linear density, radius grows when zoomed out)
 * - combo:   log density, borders & place names above the heat, area totals when zoomed out
 * - labels:  log density, borders & place names above the heat
 * - faint:   log density, sparse areas fade out instead of covering the map
 * - rank:    colour = rank of the area among all areas (max contrast, not proportional)
 * - dots:    one dot per event, no smoothing
 */
export const HEATMAP_STYLES = ["classic", "combo", "labels", "faint", "rank", "dots"] as const;
export type HeatmapStyle = (typeof HEATMAP_STYLES)[number];

export const DEFAULT_OVERRIDE_COLORS = ["#f58ca0", "#f0506e", "#f0093f", "#dc0750", "#cc0560", "#960046"];

export interface MapSettings {
  mapTheme: "dark" | "light";
  osmStyle: boolean;
  geohashEnabled: boolean;
  geohashPrecision: 5 | 6;
  zoneAutoDiscover: boolean;
  showZoomControls: boolean;
  colorOverride: boolean;
  heatmapColors: string[];
  showActiveZones: boolean;
  jitterEnabled: boolean;
  jitterStyle: JitterStyle;
  hideUI: boolean;
  settingsOpen: boolean;
  savedViewsOpen: boolean;
  bottomPanel: "zones" | "areas" | "date" | null;
  cinematicMode: boolean;
  liteMode: boolean;
  simplifiedView: boolean;
  heatmapStyle: HeatmapStyle;
}

const DEFAULTS: MapSettings = {
  mapTheme: "light",
  osmStyle: false,
  geohashEnabled: false,
  geohashPrecision: 5,
  zoneAutoDiscover: true,
  showZoomControls: true,
  colorOverride: false,
  heatmapColors: DEFAULT_OVERRIDE_COLORS,
  showActiveZones: false,
  jitterEnabled: true,
  jitterStyle: "cell",
  hideUI: false,
  settingsOpen: false,
  savedViewsOpen: false,
  bottomPanel: null,
  cinematicMode: false,
  liteMode: false,
  simplifiedView: false,
  heatmapStyle: "combo",
};

const STORAGE_KEY = "heatbrothers-map-settings";

function loadSettings(): MapSettings {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return DEFAULTS;
    return { ...DEFAULTS, ...JSON.parse(raw) };
  } catch {
    return DEFAULTS;
  }
}

export function usePersistedSettings(): [MapSettings, (patch: Partial<MapSettings>) => void] {
  const [settings, setSettings] = useState<MapSettings>(loadSettings);

  const update = useCallback((patch: Partial<MapSettings>) => {
    setSettings((prev) => {
      const next = { ...prev, ...patch };
      localStorage.setItem(STORAGE_KEY, JSON.stringify(next));
      return next;
    });
  }, []);

  return [settings, update];
}
