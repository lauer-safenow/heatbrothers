import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useNavigate, useSearchParams } from "react-router-dom";
import * as maplibregl from "../utils/maplibre";
import "maplibre-gl/dist/maplibre-gl.css";
import DatePicker from "react-datepicker";
import "react-datepicker/dist/react-datepicker.css";
import "../datepicker-dark.css";
import { MapLibreOverlay } from "@deck.gl/maplibre";
import { HeatmapLayer, PolygonLayer, PathLayer, ScatterplotLayer, TextLayer, type Layer } from "deck.gl";
import { pointInPolygon, multiPolygonContains, geojsonToParts, largestPart, bboxParts } from "../utils/pointInPolygon";
import { areaBorderUrl, parseAreaRef, formatAreaRef, splitAreaRefs, searchRegions, regionCountryNames, REGIONS, type AreaKind } from "@heatbrothers/shared";
import { geohashEncode, geohashNeighbors, geohashToPolygon, jitterOrganic, JITTER_STYLES, JITTER_STYLE_HINTS, type JitterStyle, geohashPrecisionForType } from "../utils/geohash";
import { TimeHistogram } from "../components/TimeHistogram";
import { HideUIButton } from "../components/HideUIButton";
import { HomeLogo } from "../components/HomeLogo";
import { usePersistedSettings, DEFAULT_OVERRIDE_COLORS, HEATMAP_STYLES, type HeatmapStyle } from "../hooks/usePersistedSettings";
import { useCurrentUser } from "../hooks/useCurrentUser";
import "./MapPage.css";

const DARK_STYLE = "https://basemaps.cartocdn.com/gl/dark-matter-gl-style/style.json";
const LIGHT_STYLE = "https://basemaps.cartocdn.com/gl/voyager-gl-style/style.json";
const OSM_STYLE: maplibregl.StyleSpecification = {
  version: 8,
  name: "OpenStreetMap",
  sources: {
    "osm-raster": {
      type: "raster",
      tiles: ["https://tile.openstreetmap.org/{z}/{x}/{y}.png"],
      tileSize: 256,
      attribution: "&copy; OpenStreetMap contributors",
    },
  },
  layers: [{ id: "osm-raster-layer", type: "raster", source: "osm-raster" }],
};

type EventTuple = [number, number, number]; // [lng, lat, unixSeconds]
type LngLat = [number, number];
type AreaHit = { ref: string; name: string; detail: string }; // Areas tool search result
// country/city/region picked in the Areas tool. `members` holds one border
// per country (a region has several, a country/city exactly one), each a
// MultiPolygon (part = [outer, ...holes]); `parts` is all of them flattened.
// `mainland` keeps only each member's largest part, `bbox` swaps the border
// for its bounding rectangle. mainRing is the first member's mainland outer
// ring (used as the regular polygon's vertices while areas are active).
type PickedArea = { ref: string; kind: AreaKind; name: string; members: LngLat[][][][]; parts: LngLat[][][]; mainland: boolean; bbox: boolean; mainRing: LngLat[] };

/** Parts actually used for an Areas tool pick: optionally mainland only, optionally as bounding box. */
function effectiveAreaParts(a: Pick<PickedArea, "members" | "parts" | "mainland" | "bbox">): LngLat[][][] {
  const kept = a.mainland ? a.members.map(largestPart) : a.parts;
  return a.bbox ? bboxParts(kept) : kept;
}
const areaUrlParam = (areas: PickedArea[]) => areas.map((a) => formatAreaRef(a.ref, a.mainland, a.bbox)).join(",");
/** Tooltip for an area ref: the member countries for a region, else the given fallback. */
function areaTooltip(ref: string, fallback: string): string {
  const parsed = parseAreaRef(ref);
  if (parsed?.kind !== "region") return fallback;
  const names = regionCountryNames(parsed.id);
  return `${REGIONS[parsed.id].name} (${names.length} countries):\n${names.join(", ")}`;
}
type DrawingState = "idle" | "drawing" | "complete";

const ZONE_AUTO_ZOOM = 13; // zoom level at which zones auto-appear in the viewport

interface EventType {
  event_type: string;
  count: number;
}

const DISPLAY_NAMES: Record<string, string> = {
  DETAILED_ALARM_STARTED_PRIVATE_GROUP: "Alarm private",
  DETAILED_ATTENTION_STARTED_PRIVATE_GROUP: "Attention",
  app_opening_ZONE: "Opening Zone",
  FIRST_TIME_PHONE_STATUS_SENT: "Installs",
  DETAILED_ALARM_STARTED_ZONE: "Alarm zone",
};

function displayName(eventType: string): string {
  return DISPLAY_NAMES[eventType] ?? eventType;
}

/* ── Custom event-type dropdown (always opens downward, theme-aware) ── */
function EventDropdown({
  eventTypes,
  selected,
  onSelect,
  displayName: dn,
}: {
  eventTypes: EventType[];
  selected: string;
  onSelect: (v: string) => void;
  displayName: (t: string) => string;
}) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const handler = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener("mousedown", handler);
    return () => document.removeEventListener("mousedown", handler);
  }, [open]);

  const selectedType = eventTypes.find((t) => t.event_type === selected);

  return (
    <div className="event-dropdown" ref={ref}>
      <button className="event-dropdown-trigger" onClick={() => setOpen((o) => !o)}>
        <span className="event-dropdown-label">
          {selected ? (
            <>
              <span className="event-dropdown-name">{dn(selected)}</span>
              {" "}
              <span className="event-dropdown-count">{selectedType?.count.toLocaleString("de-DE") ?? ""}</span>
            </>
          ) : "None"}
        </span>
        <span className={`event-dropdown-chevron${open ? " open" : ""}`}>▾</span>
      </button>
      {open && (
        <div className="event-dropdown-menu">
          <div
            className={`event-dropdown-item${!selected ? " active" : ""}`}
            onClick={() => { onSelect(""); setOpen(false); }}
          >
            None
          </div>
          {eventTypes.map((t) => (
            <div
              key={t.event_type}
              className={`event-dropdown-item${t.event_type === selected ? " active" : ""}`}
              onClick={() => { onSelect(t.event_type); setOpen(false); }}
            >
              <span className="event-dropdown-name">{dn(t.event_type)}</span>{" "}<span className="event-dropdown-count">{t.count.toLocaleString("de-DE")}</span>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

interface ZoneData {
  id: string;
  name: string;
  pss_image: { s3_location: string } | null;
  area_json: unknown;
  created_at: string;
  description: string | null;
  is_active: boolean;
  is_public: boolean;
  max_number_of_members_allowed: number | null;
  modified_at: string;
  number_of_members: number;
  number_of_members_reachable: number;
  safe_spot_type: string;
  valid_until: string | null;
  about: string | null;
  person: { person_account: { display_name: string } | null } | null;
}

interface ParsedZone {
  data: ZoneData;
  polygon: LngLat[];
}

function parseAreaJson(raw: unknown): LngLat[] | null {
  let parsed = raw;
  if (typeof parsed === "string") {
    try { parsed = JSON.parse(parsed); } catch { return null; }
  }
  if (!parsed || typeof parsed !== "object") return null;

  const obj = parsed as Record<string, unknown>;
  if (obj.type === "Feature") {
    const geom = obj.geometry as Record<string, unknown>;
    return (geom.coordinates as number[][][])[0] as LngLat[];
  }
  if (obj.type === "Polygon") {
    return (obj.coordinates as number[][][])[0] as LngLat[];
  }
  if (Array.isArray(parsed)) {
    return parsed as LngLat[];
  }
  return null;
}

function polygonIntersectsViewport(polygon: LngLat[], bounds: maplibregl.LngLatBounds): boolean {
  const west = bounds.getWest(), east = bounds.getEast();
  const south = bounds.getSouth(), north = bounds.getNorth();
  let minLng = Infinity, maxLng = -Infinity, minLat = Infinity, maxLat = -Infinity;
  for (const [lng, lat] of polygon) {
    if (lng < minLng) minLng = lng;
    if (lng > maxLng) maxLng = lng;
    if (lat < minLat) minLat = lat;
    if (lat > maxLat) maxLat = lat;
  }
  return minLng >= west && maxLng <= east && minLat >= south && maxLat <= north;
}

function labelLeader(polygon: LngLat[]): {
  label: LngLat; path: LngLat[];
} {
  let topPoint: LngLat = polygon[0];
  let minLat = Infinity;
  for (const pt of polygon) {
    if (pt[1] > topPoint[1]) topPoint = pt;
    if (pt[1] < minLat) minLat = pt[1];
  }
  const h = topPoint[1] - minLat;
  const anchor: LngLat = topPoint;
  const label: LngLat = [topPoint[0], topPoint[1] + h * 0.5];

  return { label, path: [label, anchor] };
}

function s3Url(location: string): string {
  if (location.startsWith("http")) return location;
  return `https://${location}`;
}

function getHeatmapParams(zoom: number) {
  const REF_ZOOM = 5.5;
  const delta = REF_ZOOM - zoom; // positive = zoomed out

  const radiusPixels = Math.round(
    Math.min(100, Math.max(10, 30 * Math.pow(2, 0.4 * delta)))
  );
  const intensity = Math.min(5, Math.max(0.3, Math.pow(2, 0.5 * delta)));
  const threshold =
    delta > 0 ? Math.max(0.005, 0.05 * Math.pow(0.5, 0.6 * delta)) : 0.05;

  return { radiusPixels, intensity, threshold };
}

/** Styles that weight the heatmap by log(1 + count) of pixel bins instead of one weight per event. */
const LOG_HEAT_STYLES: ReadonlySet<HeatmapStyle> = new Set(["combo", "labels", "faint", "rank"]);
/** Styles whose heat is drawn beneath the basemap's country borders and place names. */
const UNDER_LABEL_STYLES: ReadonlySet<HeatmapStyle> = new Set(["combo", "labels"]);

/** Short mouseover explanations for the heatmap style chooser. */
const HEATMAP_STYLE_HINTS: Record<HeatmapStyle, string> = {
  classic: "Original look. The biggest hotspot sets the colours, so small areas fade when zoomed out.",
  combo: "Recommended. Readable at every zoom, borders and names stay on top, area totals when zoomed out.",
  labels: "Like combo, without the area totals.",
  faint: "Sparse areas fade out, so the map shows through.",
  rank: "Strongest contrast. Colour shows rank among areas, not counts.",
  dots: "One dot per event, no blur.",
};

/**
 * Heatmap params for the log styles: a small, nearly constant radius (14–40px)
 * and intensity 1, so zooming out no longer smears whole continents together.
 */
function getLogHeatmapParams(zoom: number) {
  const delta = 5.5 - zoom;
  const radiusPixels = Math.round(Math.min(40, Math.max(14, 24 * Math.pow(2, 0.15 * delta))));
  return { radiusPixels, intensity: 1, threshold: 0.03 };
}

function heatmapParamsFor(style: HeatmapStyle, zoom: number) {
  return LOG_HEAT_STYLES.has(style) ? getLogHeatmapParams(zoom) : getHeatmapParams(zoom);
}

/** Alpha per colour stop: "faint" lets sparse areas show the map through; "floor" keeps them visible. */
const ALPHA_FAINT = [35, 110, 170, 210, 235, 250];
const ALPHA_FLOOR = [120, 190, 225, 240, 250, 255];

type PixelBin = { pos: LngLat; count: number };

/** Mercator world-pixel coordinates at `zoom` (512px tiles, as in MapLibre). */
function toWorldPx(lng: number, lat: number, zoom: number): [number, number] {
  const world = 512 * Math.pow(2, zoom);
  const s = Math.sin((Math.max(-85, Math.min(85, lat)) * Math.PI) / 180);
  return [((lng + 180) / 360) * world, (0.5 - Math.log((1 + s) / (1 - s)) / (4 * Math.PI)) * world];
}

/** Groups events into square cells of `sizePx` screen pixels; each bin sits at the mean position of its events. */
function binByPixels(events: EventTuple[], zoom: number, sizePx: number): PixelBin[] {
  const cols = new Map<number, Map<number, { n: number; lng: number; lat: number }>>();
  for (const e of events) {
    const [x, y] = toWorldPx(e[0], e[1], zoom);
    const i = Math.floor(x / sizePx), j = Math.floor(y / sizePx);
    let col = cols.get(i);
    if (!col) cols.set(i, (col = new Map()));
    const b = col.get(j);
    if (b) { b.n++; b.lng += e[0]; b.lat += e[1]; }
    else col.set(j, { n: 1, lng: e[0], lat: e[1] });
  }
  const out: PixelBin[] = [];
  for (const col of cols.values()) for (const b of col.values()) out.push({ pos: [b.lng / b.n, b.lat / b.n], count: b.n });
  return out;
}

/** The `k` largest bins that are at least `minPx` apart on screen, so their labels don't overlap. */
function spreadLargest(bins: PixelBin[], zoom: number, minPx: number, k: number): PixelBin[] {
  const picked: { bin: PixelBin; px: [number, number] }[] = [];
  for (const bin of [...bins].sort((a, b) => b.count - a.count)) {
    const px = toWorldPx(bin.pos[0], bin.pos[1], zoom);
    if (picked.every((p) => Math.hypot(p.px[0] - px[0], p.px[1] - px[1]) >= minPx)) picked.push({ bin, px });
    if (picked.length >= k) break;
  }
  return picked.map((p) => p.bin);
}

function formatCount(n: number): string {
  if (n >= 10_000) return `${Math.round(n / 1000)}k`;
  if (n >= 1000) return `${(n / 1000).toFixed(1)}k`;
  return String(n);
}

function hexToRgb(hex: string): [number, number, number] {
  const h = hex.replace("#", "");
  return [parseInt(h.slice(0, 2), 16), parseInt(h.slice(2, 4), 16), parseInt(h.slice(4, 6), 16)];
}

function rgbToHex(rgb: [number, number, number]): string {
  return "#" + rgb.map((c) => c.toString(16).padStart(2, "0")).join("");
}

const DARK_HEATMAP_DEFAULTS = ["#ffffb2", "#fed976", "#feb24c", "#fd8d3c", "#f03b20", "#bd0026"];


// Standard heatmap gradient for light mode — #0995FF → #0869D8 → #0034E3
const LIGHT_HEATMAP_COLORS: [number, number, number][] = [
  [60, 160, 255],
  [5, 120, 230],
  [6, 88, 210],
  [4, 78, 220],
  [0, 52, 227],
  [0, 30, 160],
];

function dateToDateParam(d: Date): string {
  const pad = (n: number) => n.toString().padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

function paramToDate(s: string | null): Date | null {
  if (!s) return null;
  const d = new Date(s);
  return isNaN(d.getTime()) ? null : d;
}

function parsePolyParam(s: string | null): LngLat[] | null {
  if (!s) return null;
  const nums = s.split(",").map(Number);
  if (nums.length < 6 || nums.length % 2 !== 0 || nums.some(isNaN)) return null;
  const verts: LngLat[] = [];
  for (let i = 0; i < nums.length; i += 2) {
    verts.push([nums[i], nums[i + 1]]);
  }
  return verts;
}

export function MapPage() {
  const navigate = useNavigate();
  const currentUser = useCurrentUser();
  const mapContainer = useRef<HTMLDivElement>(null);
  const map = useRef<maplibregl.Map | null>(null);
  const overlay = useRef<MapLibreOverlay | null>(null);
  // heat/dots live in their own interleaved overlay so they can sit beneath the
  // basemap's borders and place names; everything else stays on top in `overlay`
  const heatOverlay = useRef<MapLibreOverlay | null>(null);
  // basemap layer the heat is inserted before (borders + labels stay above it)
  const [heatBeforeId, setHeatBeforeId] = useState<string | undefined>(undefined);

  // URL state persistence
  const [searchParams, setSearchParams] = useSearchParams();
  const initType = useRef<string | null>(searchParams.get("type"));
  const initFrom = useRef(paramToDate(searchParams.get("from")));
  const initTo = useRef(paramToDate(searchParams.get("to")));
  const initZones = useRef(searchParams.get("zones")?.split(",").filter(Boolean) ?? null);
  const initPoly = useRef(parsePolyParam(searchParams.get("poly")));
  const initArea = useRef(searchParams.get("area"));
  const initZoom = useRef(searchParams.get("z") ? parseFloat(searchParams.get("z")!) : null);
  const initLat = useRef(searchParams.get("lat") ? parseFloat(searchParams.get("lat")!) : null);
  const initLng = useRef(searchParams.get("lng") ? parseFloat(searchParams.get("lng")!) : null);
  const initialized = useRef(false);

  const [eventTypes, setEventTypes] = useState<EventType[]>([]);
  const [selected, setSelected] = useState("");
  const [allEvents, setAllEvents] = useState<EventTuple[]>([]);
  const [loading, setLoading] = useState(false);

  // polygon drawing
  const [drawingState, setDrawingState] = useState<DrawingState>(
    initPoly.current ? "complete" : "idle"
  );
  const [vertices, setVertices] = useState<LngLat[]>(initPoly.current ?? []);
  // countries/cities picked in the Areas tool (additive: the filter is their
  // union). The first area's mainRing is the same array reference as
  // `vertices` while areas are active.
  const [pickedAreas, setPickedAreas] = useState<PickedArea[]>([]);
  const [activeAreaRef, setActiveAreaRef] = useState<string | null>(null); // row whose shape options are shown
  const areaParts = useMemo(
    () => (pickedAreas.length ? pickedAreas.flatMap(effectiveAreaParts) : null),
    [pickedAreas],
  );
  const [polyAnchorPx, setPolyAnchorPx] = useState<{ x: number; y: number } | null>(null);

  // zoom tracking for adaptive heatmap params (quantized to 0.5 steps to reduce re-renders)
  const [zoom, setZoom] = useState(5.5);
  const mapBoundsRef = useRef<maplibregl.LngLatBounds | null>(null);
  const [boundsVersion, setBoundsVersion] = useState(0);

  // time filter
  const [timeFrom, setTimeFrom] = useState<Date | null>(initFrom.current);
  const [timeUntil, setTimeUntil] = useState<Date | null>(initTo.current);

  // zone overlays
  const [zones, setZones] = useState<ParsedZone[]>([]);
  const [zoneHover, setZoneHover] = useState<{ x: number; y: number; zone: ParsedZone } | null>(null);
  const [zoneContextMenu, setZoneContextMenu] = useState<{ x: number; y: number; zone: ParsedZone } | null>(null);
  const [selectedZoneIds, setSelectedZoneIds] = useState<Set<string>>(new Set());
  const [zoneSearch, setZoneSearch] = useState("");
  const [zoneFilterActive, setZoneFilterActive] = useState<boolean | null>(null);
  const [zoneFilterPublic, setZoneFilterPublic] = useState<boolean | null>(null);
  // persisted settings (localStorage)
  const [settings, updateSettings] = usePersistedSettings();
  const { mapTheme, osmStyle, geohashEnabled, geohashPrecision, zoneAutoDiscover, showZoomControls, colorOverride, heatmapColors, showActiveZones, jitterEnabled, hideUI, settingsOpen, savedViewsOpen, bottomPanel, cinematicMode } = settings;
  // guard against stale/unknown values in localStorage
  const jitterStyle: JitterStyle = JITTER_STYLES.includes(settings.jitterStyle) ? settings.jitterStyle : "cell";
  const heatmapStyle: HeatmapStyle = HEATMAP_STYLES.includes(settings.heatmapStyle) ? settings.heatmapStyle : "combo";
  const isLogHeat = LOG_HEAT_STYLES.has(heatmapStyle);
  const [styleTip, setStyleTip] = useState<HeatmapStyle | null>(null); // hovered/focused style button
  const cycleJitterStyle = () =>
    updateSettings({ jitterStyle: JITTER_STYLES[(JITTER_STYLES.indexOf(jitterStyle) + 1) % JITTER_STYLES.length] });

  // "j" cycles the jitter style
  useEffect(() => {
    if (!jitterEnabled) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "j" || e.metaKey || e.ctrlKey || e.altKey) return;
      if ((e.target as HTMLElement).closest("input, textarea, [contenteditable]")) return;
      cycleJitterStyle();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [jitterEnabled, jitterStyle]);

  const zoneLabelRef = useRef<HTMLDivElement>(null);

  const bottomBarRef = useRef<HTMLDivElement>(null);

  // setters that persist menu state
  const settingsRef = useRef<HTMLDivElement>(null);
  const leftPanelRef = useRef<HTMLDivElement>(null);

  // share toast
  const [showCopiedToast, setShowCopiedToast] = useState(false);

  // saved views
  const [saveDialogOpen, setSaveDialogOpen] = useState(false);
  const [saveDescription, setSaveDescription] = useState("");
  const [saving, setSaving] = useState(false);

  const [savedViews, setSavedViews] = useState<{ id: number; description: string; params: string; is_home: number; created_at: number }[]>([]);
  const [savedViewCopiedId, setSavedViewCopiedId] = useState<number | null>(null);
  const [editingViewId, setEditingViewId] = useState<number | null>(null);
  const [editingName, setEditingName] = useState("");
  const [activeViewId, setActiveViewId] = useState<string | number | null>(null);
  const [viewMenuOpenId, setViewMenuOpenId] = useState<number | null>(null);

  // cinematic mode
  const [cinematicScript, setCinematicScript] = useState(
    "5.5, 51.16, 10.45, 3\n12, 48.85, 2.35, 5\n8, 52.52, 13.40, 4",
  );
  const [cinematicPlaying, setCinematicPlaying] = useState(false);
  const [cinematicStep, setCinematicStep] = useState(0);
  const cinematicTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const cinematicActiveRef = useRef(false);
  const cinematicWaypointsRef = useRef<{ zoom: number; lat: number; lng: number; stay: number }[]>([]);

  useEffect(() => {
    return () => {
      cinematicActiveRef.current = false;
      if (cinematicTimerRef.current) clearTimeout(cinematicTimerRef.current);
    };
  }, []);

  const presetViews = [
    { id: "europe", params: "type=FIRST_TIME_PHONE_STATUS_SENT&z=3.60&lat=48.1700&lng=4.7395" },
    { id: "dach", params: "type=FIRST_TIME_PHONE_STATUS_SENT&z=5.41&lat=50.7871&lng=10.6946" },
    { id: "munich", params: "type=FIRST_TIME_PHONE_STATUS_SENT&z=9.60&lat=48.1599&lng=11.6592" },
  ];

  function detectActiveView(views: typeof savedViews) {
    const current = searchParams.toString();
    for (const p of presetViews) {
      if (current === p.params) { setActiveViewId(p.id); return; }
    }
    for (const v of views) {
      if (current === v.params) { setActiveViewId(v.id); return; }
    }
  }

  // ── Cinematic mode ──────────────────────────────────────────────────────────

  function parseCinematicScript(script: string) {
    return script
      .split("\n")
      .map((l) => l.trim())
      .filter((l) => l && !l.startsWith("#"))
      .flatMap((line) => {
        const parts = line.split(",").map((p) => parseFloat(p.trim()));
        if (parts.length < 3 || parts.some(Number.isNaN)) return [];
        return [{ zoom: parts[0], lat: parts[1], lng: parts[2], stay: parts[3] ?? 3 }];
      });
  }

  // Re-assigned each render so the setTimeout callback always sees current refs
  const advanceCinematicRef = useRef<(index: number) => void>(null!);
  advanceCinematicRef.current = (index: number) => {
    if (!cinematicActiveRef.current) return;
    const waypoints = cinematicWaypointsRef.current;
    if (index >= waypoints.length) {
      cinematicActiveRef.current = false;
      setCinematicPlaying(false);
      return;
    }
    const wp = waypoints[index];
    setCinematicStep(index);
    map.current?.easeTo({
      center: [wp.lng, wp.lat],
      zoom: wp.zoom,
      duration: 2200,
      easing: (t: number) => t, // linear — no deceleration at waypoint boundaries
    });
    cinematicTimerRef.current = setTimeout(
      () => advanceCinematicRef.current(index + 1),
      2200 + wp.stay * 1000,
    );
  };

  function startCinematic() {
    const waypoints = parseCinematicScript(cinematicScript);
    if (waypoints.length === 0) return;
    if (cinematicTimerRef.current) clearTimeout(cinematicTimerRef.current);
    cinematicWaypointsRef.current = waypoints;
    cinematicActiveRef.current = true;
    setCinematicPlaying(true);
    setCinematicStep(0);
    advanceCinematicRef.current(0);
  }

  function stopCinematic() {
    cinematicActiveRef.current = false;
    if (cinematicTimerRef.current) { clearTimeout(cinematicTimerRef.current); cinematicTimerRef.current = null; }
    map.current?.stop();
    setCinematicPlaying(false);
  }

  // ────────────────────────────────────────────────────────────────────────────

  async function loadSavedViews() {
    const res = await fetch("/api/saved-views");
    if (res.ok) {
      const data = await res.json();
      setSavedViews(data.views);
      detectActiveView(data.views);
    }
  }

  async function handleSaveView() {
    if (!saveDescription.trim()) return;
    setSaving(true);
    await fetch("/api/saved-views", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ description: saveDescription.trim(), params: searchParams.toString() }),
    });
    setSaving(false);
    setSaveDialogOpen(false);
    setSaveDescription("");
    loadSavedViews();
  }

  async function handleRename(id: number) {
    if (!editingName.trim()) return;
    await fetch(`/api/saved-views/${id}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ description: editingName.trim() }),
    });
    setEditingViewId(null);
    loadSavedViews();
  }

  async function handleToggleHome(id: number, currentlyHome: boolean) {
    if (currentlyHome) {
      await fetch(`/api/saved-views/${id}/home`, { method: "DELETE" });
    } else {
      await fetch(`/api/saved-views/${id}/home`, { method: "POST" });
    }
    loadSavedViews();
  }

  // Auto-redirect to home view if no params on /map
  const homeChecked = useRef(false);
  useEffect(() => {
    if (homeChecked.current || searchParams.size > 0) return;
    homeChecked.current = true;
    fetch("/api/saved-views/home").then((r) => r.json()).then((data) => {
      if (data.home) {
        window.location.href = `/map?${data.home.params}`;
      }
    }).catch(() => {});
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  // geohash hover
  const geohashEnabledRef = useRef(geohashEnabled);
  const geohashPrecisionRef = useRef<5 | 6>(geohashPrecision);
  const [hoveredGeohash, setHoveredGeohash] = useState<string | null>(null);
  const zoneAutoDiscoverRef = useRef(zoneAutoDiscover);

  useEffect(() => {
    geohashEnabledRef.current = geohashEnabled;
    geohashPrecisionRef.current = geohashPrecision;
    zoneAutoDiscoverRef.current = zoneAutoDiscover;
  }, [geohashEnabled, geohashPrecision, zoneAutoDiscover]);

  // close settings menu / saved views / save dialog on outside click
  useEffect(() => {
    if (!settingsOpen && !savedViewsOpen && !saveDialogOpen) return;
    const handler = (e: MouseEvent) => {
      const inSettings = settingsRef.current?.contains(e.target as Node);
      const inLeftPanel = leftPanelRef.current?.contains(e.target as Node);
      if (!inSettings && !inLeftPanel) {
        updateSettings({ settingsOpen: false, savedViewsOpen: false });
        setSaveDialogOpen(false);
      }
    };
    document.addEventListener("mousedown", handler);
    return () => document.removeEventListener("mousedown", handler);
  }, [settingsOpen, savedViewsOpen, saveDialogOpen]);

  // close bottom bar panels on outside click
  useEffect(() => {
    if (!bottomPanel) return;
    const handler = (e: MouseEvent) => {
      const inBottomBar = bottomBarRef.current?.contains(e.target as Node);
      const inLeftPanel = leftPanelRef.current?.contains(e.target as Node);
      if (!inBottomBar && !inLeftPanel) {
        updateSettings({ bottomPanel: null });
      }
    };
    document.addEventListener("mousedown", handler);
    return () => document.removeEventListener("mousedown", handler);
  }, [bottomPanel]);

  const autoZoneMode = zoneAutoDiscover && zoom >= ZONE_AUTO_ZOOM;

  const visibleZones = useMemo(() => {
    const result: ParsedZone[] = [];
    const seen = new Set<string>();

    const add = (z: ParsedZone) => {
      if (!seen.has(z.data.id)) {
        seen.add(z.data.id);
        result.push(z);
      }
    };

    // Active public zones (always visible when setting is on)
    if (showActiveZones) {
      zones.filter((z) => z.data.is_active && z.data.is_public).forEach(add);
    }

    // Auto-discovered zones in viewport
    if (autoZoneMode && mapBoundsRef.current) {
      const bounds = mapBoundsRef.current;
      zones.filter((z) => polygonIntersectsViewport(z.polygon, bounds)).forEach(add);
    }

    // Manually selected zones
    zones.filter((z) => selectedZoneIds.has(z.data.id)).forEach(add);

    return result;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [zones, autoZoneMode, boundsVersion, selectedZoneIds, showActiveZones]);

  const filteredZoneList = zones.filter((z) => {
    if (!z.data.name.toLowerCase().includes(zoneSearch.toLowerCase())) return false;
    if (zoneFilterActive !== null && z.data.is_active !== zoneFilterActive) return false;
    if (zoneFilterPublic !== null && z.data.is_public !== zoneFilterPublic) return false;
    return true;
  });

  // city search
  const [searchQuery, setSearchQuery] = useState("");

  const anyFilterActive =
    drawingState !== "idle" ||
    selectedZoneIds.size > 0 ||
    timeFrom !== null ||
    timeUntil !== null ||
    searchQuery.trim() !== "";

  const handleResetAllFilters = () => {
    setDrawingState("idle");
    setVertices([]);
    setSelectedZoneIds(new Set());
    setTimeFrom(null);
    setTimeUntil(null);
    setSearchQuery("");
    updateSettings({ bottomPanel: null });
  };

  const flyToCity = (query: string) => {
    if (!query.trim() || !map.current) return;
    fetch(
      `https://nominatim.openstreetmap.org/search?format=json&limit=1&q=${encodeURIComponent(query)}`,
    )
      .then((r) => r.json())
      .then((results: { lat: string; lon: string }[]) => {
        if (results.length === 0) return;
        map.current?.flyTo({
          center: [parseFloat(results[0].lon), parseFloat(results[0].lat)],
          zoom: 12,
          duration: 2000,
        });
      })
      .catch(() => {});
  };

  // Areas tool: fuzzy-search a country or city (Photon), use its exact border as the area polygon
  const [areaKind, setAreaKind] = useState<AreaKind>("country");
  const [areaSearch, setAreaSearch] = useState("");
  const [areaHits, setAreaHits] = useState<AreaHit[]>([]);
  const [areaStatus, setAreaStatus] = useState<string | null>(null);
  const areaSearchSeq = useRef(0);

  // search as you type (debounced); only relations have a border, so drop nodes.
  // Countries mode also matches the predefined regions (shown first, instantly).
  useEffect(() => {
    const q = areaSearch.trim();
    const seq = ++areaSearchSeq.current;
    if (q.length < 2) { setAreaHits([]); return; }
    const regionHits: AreaHit[] = areaKind === "country"
      ? searchRegions(q).map(({ key, region }) => ({ ref: `region:${key}`, name: region.name, detail: `${region.countries.length} countries` }))
      : [];
    setAreaHits(regionHits);
    const timer = setTimeout(() => {
      const tags = areaKind === "country" ? "&osm_tag=place:country" : "&osm_tag=place:city&osm_tag=place:town";
      fetch(`https://photon.komoot.io/api/?q=${encodeURIComponent(q)}&limit=10&lang=en${tags}`)
        .then((r) => r.json())
        .then((data: { features: { properties: { osm_type: string; osm_id: number; name?: string; state?: string; country?: string } }[] }) => {
          if (seq !== areaSearchSeq.current) return; // a newer search superseded this one
          const hits: AreaHit[] = [...regionHits];
          for (const { properties: p } of data.features) {
            const ref = `${areaKind}:R${p.osm_id}`;
            if (p.osm_type !== "R" || !p.name || hits.some((h) => h.ref === ref)) continue;
            hits.push({ ref, name: p.name, detail: areaKind === "city" ? [p.state, p.country].filter(Boolean).join(", ") : "" });
          }
          setAreaHits(hits);
          setAreaStatus(hits.length === 0 ? "No matches" : null);
        })
        .catch(() => { if (seq === areaSearchSeq.current && regionHits.length === 0) setAreaStatus("Search failed"); });
    }, 300);
    return () => clearTimeout(timer);
  }, [areaSearch, areaKind]);

  const fitToParts = (parts: LngLat[][][]) => {
    let w = Infinity, s = Infinity, e = -Infinity, n = -Infinity;
    for (const [outer] of parts) {
      for (const [x, y] of outer) {
        if (x < w) w = x;
        if (x > e) e = x;
        if (y < s) s = y;
        if (y > n) n = y;
      }
    }
    map.current?.fitBounds([[w, s], [e, n]], { padding: 40, duration: 1500 });
  };

  /** Adds an area to the selection (or re-selects it if already picked). Resolves when done. */
  const applyArea = (ref: string, fit = true): Promise<void> => {
    const parsed = parseAreaRef(ref);
    const url = areaBorderUrl(ref);
    if (!parsed || !url) return Promise.resolve();
    const base = `${parsed.kind}:${parsed.id}`;
    setAreaStatus(parsed.kind === "region" ? `Loading ${REGIONS[parsed.id].countries.length} borders...` : "Loading border...");
    return fetch(url)
      .then((r) => r.json())
      .then((results: { name: string; geojson?: { type: string; coordinates: unknown } }[]) => {
        // one result per OSM id: a single border for a country/city, one per country for a region
        const members = results.map((r) => geojsonToParts(r.geojson)).filter((p): p is LngLat[][][] => p !== null);
        if (members.length === 0) { setAreaStatus("No border found"); return; }
        const name = parsed.kind === "region" ? REGIONS[parsed.id].name : results[0].name;
        const parts = members.flat();
        const area: PickedArea = { ref: base, kind: parsed.kind, name, members, parts, mainland: parsed.mainland, bbox: parsed.bbox, mainRing: largestPart(members[0])[0] };
        setPickedAreas((prev) => (prev.some((a) => a.ref === base) ? prev : [...prev, area]));
        setActiveAreaRef(base);
        setAreaSearch("");
        setAreaHits([]);
        setAreaStatus(`Added ${name}`);
        if (fit) fitToParts(effectiveAreaParts(area));
      })
      .catch(() => setAreaStatus("Loading border failed"));
  };

  const removeArea = (ref: string) => {
    setPickedAreas((prev) => prev.filter((a) => a.ref !== ref));
    setActiveAreaRef((cur) => (cur === ref ? null : cur));
    setAreaStatus(null);
  };

  const clearAreas = () => {
    setPickedAreas([]);
    setActiveAreaRef(null);
    setAreaStatus(null);
  };

  const activeArea = pickedAreas.find((a) => a.ref === activeAreaRef) ?? pickedAreas[pickedAreas.length - 1] ?? null;

  const updateAreaShape = (ref: string, patch: { mainland?: boolean; bbox?: boolean }) => {
    const cur = pickedAreas.find((a) => a.ref === ref);
    if (!cur) return;
    const next = { ...cur, ...patch };
    setPickedAreas((prev) => prev.map((a) => (a.ref === ref ? next : a)));
    fitToParts(effectiveAreaParts(next));
  };

  // restore ?area=ref,ref,... from a shared link (one lookup at a time: Nominatim allows ~1 req/s)
  useEffect(() => {
    if (!initArea.current) return;
    splitAreaRefs(initArea.current).reduce((p, ref) => p.then(() => applyArea(ref, false)), Promise.resolve());
  }, []);

  // Keep the regular polygon in step with the picked areas: the first area's
  // mainRing is pushed into `vertices` (toolbar anchor etc.). Any other edit of
  // the polygon (clear, redraw, zone polygon) drops all picked areas.
  const syncedAreaRing = useRef<LngLat[] | null>(null);
  useEffect(() => {
    const ring = pickedAreas[0]?.mainRing ?? null;
    const prev = syncedAreaRing.current;
    if (ring !== prev) {
      syncedAreaRing.current = ring;
      if (ring) {
        setVertices(ring);
        setDrawingState("complete");
      } else if (prev && vertices === prev) {
        // last area removed from the list: the polygon goes with it
        setVertices([]);
        setDrawingState("idle");
      }
      return;
    }
    if (ring && (drawingState !== "complete" || vertices !== ring)) {
      setPickedAreas([]);
    }
  }, [pickedAreas, drawingState, vertices]);

  // histogram panel resize
  const [panelHeight, setPanelHeight] = useState(180);
  const dragging = useRef(false);
  const dragStartY = useRef(0);
  const dragStartH = useRef(0);


  const onDragStart = useCallback((e: React.MouseEvent) => {
    e.preventDefault();
    dragging.current = true;
    dragStartY.current = e.clientY;
    dragStartH.current = panelHeight;

    const onMove = (ev: MouseEvent) => {
      if (!dragging.current) return;
      const delta = dragStartY.current - ev.clientY;
      setPanelHeight(Math.max(100, Math.min(500, dragStartH.current + delta)));
    };
    const onUp = () => {
      dragging.current = false;
      document.removeEventListener("mousemove", onMove);
      document.removeEventListener("mouseup", onUp);
    };
    document.addEventListener("mousemove", onMove);
    document.addEventListener("mouseup", onUp);
  }, [panelHeight]);

  // ---------- filtering pipeline ----------
  const filteredEvents = useMemo(() => {
    let events = allEvents;

    // time filter
    if (timeFrom) {
      const fromTs = Math.floor(timeFrom.getTime() / 1000);
      events = events.filter((e) => e[2] >= fromTs);
    }
    if (timeUntil) {
      const untilTs = Math.floor(timeUntil.getTime() / 1000) + 86400;
      events = events.filter((e) => e[2] < untilTs);
    }

    // polygon filter
    if (drawingState === "complete" && vertices.length >= 3) {
      const inside = areaParts
        ? multiPolygonContains(areaParts)
        : (p: LngLat) => pointInPolygon(p, vertices);
      events = events.filter((e) => inside([e[0], e[1]]));
    }

    // jitter: scatter geohash-center-snapped points within their cell
    // zone events have real coords and should not be jittered (precision = null)
    if (jitterEnabled && selected) {
      const precision = geohashPrecisionForType(selected);
      if (precision !== null) {
        events = events.map((e, i): EventTuple => {
          const [jLat, jLng] = jitterOrganic(e[1], e[0], precision, i, jitterStyle);
          return [jLng, jLat, e[2]];
        });
      }
    }

    return events;
  }, [allEvents, timeFrom, timeUntil, drawingState, vertices, areaParts, jitterEnabled, selected, jitterStyle]);

  // heatmap colour stops: user override, else blue (light) / yellow→red (dark)
  const heatPalette = useMemo<[number, number, number][]>(() => {
    if (colorOverride) return heatmapColors.map(hexToRgb);
    if (mapTheme === "light") return LIGHT_HEATMAP_COLORS;
    return DARK_HEATMAP_DEFAULTS.map(hexToRgb);
  }, [colorOverride, heatmapColors, mapTheme]);

  // per-stop alpha for the log styles (null = opaque, as in classic)
  const heatAlpha = heatmapStyle === "combo" ? ALPHA_FLOOR
    : heatmapStyle === "labels" || heatmapStyle === "faint" || heatmapStyle === "rank" ? ALPHA_FAINT
    : null;

  const legendColors = useMemo(() => {
    if (heatAlpha) return heatPalette.map(([r, g, b], i) => `rgba(${r}, ${g}, ${b}, ${(heatAlpha[i] ?? 255) / 255})`);
    if (colorOverride) return heatmapColors;
    if (mapTheme === "light") return LIGHT_HEATMAP_COLORS.map(rgbToHex);
    return DARK_HEATMAP_DEFAULTS;
  }, [heatAlpha, heatPalette, colorOverride, heatmapColors, mapTheme]);

  // log styles: events pre-binned per zoom step, weight = log(1 + count) (rank: percentile of the bin)
  const heatBins = useMemo(() => {
    if (!isLogHeat || filteredEvents.length === 0) return null;
    const bins = binByPixels(filteredEvents, zoom, getLogHeatmapParams(zoom).radiusPixels / 4);
    if (heatmapStyle !== "rank") return bins.map((b) => ({ pos: b.pos, weight: Math.log1p(b.count) }));
    const sorted = bins.map((b) => b.count).sort((a, b) => a - b);
    const rankOf = (c: number) => { // share of bins with count <= c
      let lo = 0, hi = sorted.length;
      while (lo < hi) { const mid = (lo + hi) >> 1; if (sorted[mid] <= c) lo = mid + 1; else hi = mid; }
      return lo / sorted.length;
    };
    return bins.map((b) => ({ pos: b.pos, weight: rankOf(b.count) }));
  }, [isLogHeat, heatmapStyle, filteredEvents, zoom]);

  // combo: totals of the largest areas, only when zoomed out (z < 5)
  const areaTotals = useMemo(() => {
    if (heatmapStyle !== "combo" || zoom >= 5 || filteredEvents.length === 0) return [];
    return spreadLargest(binByPixels(filteredEvents, zoom, 70), zoom, 80, 8);
  }, [heatmapStyle, filteredEvents, zoom]);

  const maxCellDensity = useMemo(() => {
    void boundsVersion; // reactive dependency
    const b = mapBoundsRef.current;
    if (!b || filteredEvents.length === 0) return 0;

    const { radiusPixels } = heatmapParamsFor(heatmapStyle, zoom);
    const pxPerDeg = (256 * Math.pow(2, zoom)) / 360;
    const cellSizeDeg = radiusPixels / pxPerDeg;

    const w = b.getWest(), s = b.getSouth();
    const cells = new Map<string, number>();
    let max = 0;

    for (const ev of filteredEvents) {
      if (ev[0] < b.getWest() || ev[0] > b.getEast() || ev[1] < b.getSouth() || ev[1] > b.getNorth()) continue;
      const col = Math.floor((ev[0] - w) / cellSizeDeg);
      const row = Math.floor((ev[1] - s) / cellSizeDeg);
      const key = `${col},${row}`;
      const count = (cells.get(key) ?? 0) + 1;
      cells.set(key, count);
      if (count > max) max = count;
    }
    return max;
  }, [filteredEvents, boundsVersion, zoom, heatmapStyle]);

  // ---------- data fetching ----------
  useEffect(() => {
    fetch("/api/stats")
      .then((r) => r.json())
      .then((data: { byType: EventType[] }) => {
        setEventTypes(data.byType);
        // URL param takes priority over default
        const urlType = initType.current;
        if (urlType) {
          const found = data.byType.find((t) => t.event_type === urlType);
          if (found) {
            setSelected(found.event_type);
            initialized.current = true;
            return;
          }
        }
        const preferred = data.byType.find(
          (t) => t.event_type === "FIRST_TIME_PHONE_STATUS_SENT",
        );
        setSelected(preferred?.event_type ?? data.byType[0]?.event_type ?? "");
        initialized.current = true;
      })
      .catch(() => {});
  }, []);

  useEffect(() => {
    setAllEvents([]);
    if (!selected) return;
    setLoading(true);
    fetch(`/api/events/${encodeURIComponent(selected)}`)
      .then((r) => r.json())
      .then((data: { events: EventTuple[] }) => setAllEvents(data.events))
      .catch(() => {})
      .finally(() => setLoading(false));
  }, [selected]);

  // ---------- zone data fetching ----------
  useEffect(() => {
    fetch("/api/zones")
      .then((r) => {
        if (!r.ok) throw new Error(`${r.status}`);
        return r.json() as Promise<{ zones: ZoneData[] }>;
      })
      .then(({ zones: list }) => {
        if (!Array.isArray(list)) throw new Error("zones response is not an array");
        const parsed: ParsedZone[] = [];
        for (const data of list) {
          const polygon = parseAreaJson(data.area_json);
          if (polygon) parsed.push({ data, polygon });
        }
        setZones(parsed);
        // Restore zone selection from URL
        const urlZones = initZones.current;
        if (urlZones && urlZones.length > 0) {
          const validIds = new Set(parsed.map((z) => z.data.id));
          const restored = urlZones.filter((id) => validIds.has(id));
          if (restored.length > 0) setSelectedZoneIds(new Set(restored));
          initZones.current = null;
        }
      })
      .catch((err) => console.warn("Zones fetch failed:", err));
  }, []);

  // ---------- sync state → URL ----------
  useEffect(() => {
    if (!initialized.current) return;
    const params: Record<string, string> = {};
    if (selected) params.type = selected;
    if (timeFrom) params.from = dateToDateParam(timeFrom);
    if (timeUntil) params.to = dateToDateParam(timeUntil);
    if (selectedZoneIds.size > 0) params.zones = [...selectedZoneIds].join(",");
    if (pickedAreas.length) {
      params.area = areaUrlParam(pickedAreas);
    } else if (drawingState === "complete" && vertices.length >= 3) {
      params.poly = vertices
        .map(([lng, lat]) => `${lng.toFixed(4)},${lat.toFixed(4)}`)
        .join(",");
    }
    if (map.current) {
      const center = map.current.getCenter();
      params.z = map.current.getZoom().toFixed(2);
      params.lat = center.lat.toFixed(4);
      params.lng = center.lng.toFixed(4);
    }
    setSearchParams(params, { replace: true });
  }, [selected, timeFrom, timeUntil, selectedZoneIds, drawingState, vertices, pickedAreas, zoom, setSearchParams]);

  // ---------- map init ----------
  useEffect(() => {
    if (!mapContainer.current || map.current) return;

    map.current = new maplibregl.Map({
      container: mapContainer.current,
      style: osmStyle ? OSM_STYLE : mapTheme === "dark" ? DARK_STYLE : LIGHT_STYLE,
      center: [initLng.current ?? 10.4515, initLat.current ?? 51.1657],
      zoom: initZoom.current ?? 5.5,
      attributionControl: false,
      // preserveDrawingBuffer lets getCanvas().toDataURL() work for PDF export
      ...({ preserveDrawingBuffer: true } as {}),
    });

    map.current.addControl(new maplibregl.AttributionControl({ compact: true }), "bottom-right");
    map.current.addControl(new maplibregl.NavigationControl(), "bottom-right");

    heatOverlay.current = new MapLibreOverlay({ interleaved: true, layers: [] });
    map.current.addControl(heatOverlay.current);
    overlay.current = new MapLibreOverlay({ layers: [] });
    map.current.addControl(overlay.current);

    // Hide non-essential symbol layers, keep country + city/town labels
    // Using style.load so it re-fires after theme switches too
    map.current.on("style.load", () => {
      const keepPrefixes = ["place_country", "place_city", "place_capital", "place_town"];
      const style = map.current?.getStyle();
      if (style?.layers) {
        for (const layer of style.layers) {
          if (
            layer.type === "symbol" &&
            !keepPrefixes.some((p) => layer.id.startsWith(p))
          ) {
            map.current!.setLayoutProperty(layer.id, "visibility", "none");
          }
        }
      }
      mapBoundsRef.current = map.current?.getBounds() ?? null;
      // heat goes above water/roads but below country borders and place names;
      // fall back to the first symbol layer (or the top, e.g. OSM raster)
      const ids = style?.layers ?? [];
      setHeatBeforeId(
        ids.find((l) => l.id === "boundary_country_outline")?.id ??
        ids.find((l) => l.type === "symbol")?.id,
      );
    });

    map.current.on("moveend", () => {
      if (!map.current) return;
      const raw = map.current.getZoom();
      const quantized = Math.round(raw * 2) / 2;
      setZoom(quantized);
      mapBoundsRef.current = map.current.getBounds();
      setBoundsVersion((v) => v + 1);
    });

    map.current.on("mousemove", (e) => {
      if (!geohashEnabledRef.current) return;
      const z = map.current?.getZoom() ?? 5.5;
      if (z < 10) { setHoveredGeohash(null); return; }
      const hash = geohashEncode(e.lngLat.lat, e.lngLat.lng, geohashPrecisionRef.current);
      setHoveredGeohash((prev) => prev === hash ? prev : hash);
    });

    map.current.on("mouseout", () => {
      if (!geohashEnabledRef.current) return;
      setHoveredGeohash(null);
    });

    return () => {
      map.current?.remove();
      map.current = null;
      overlay.current = null;
      heatOverlay.current = null;
    };
  }, []);

  // ---------- polygon click handler ----------
  useEffect(() => {
    const m = map.current;
    if (!m) return;

    const handleClick = (e: maplibregl.MapMouseEvent) => {
      if (drawingState !== "drawing") return;

      const newPt: LngLat = [e.lngLat.lng, e.lngLat.lat];

      // snap to first vertex to close polygon
      if (vertices.length >= 3) {
        const firstPx = m.project(
          new maplibregl.LngLat(vertices[0][0], vertices[0][1]),
        );
        const clickPx = m.project(e.lngLat);
        const dist = Math.hypot(
          clickPx.x - firstPx.x,
          clickPx.y - firstPx.y,
        );
        if (dist < 20) {
          setDrawingState("complete");
          return;
        }
      }

      setVertices((prev) => [...prev, newPt]);
    };

    m.on("click", handleClick);
    return () => {
      m.off("click", handleClick);
    };
  }, [drawingState, vertices]);

  // escape to cancel drawing
  useEffect(() => {
    const handleKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && drawingState === "drawing") {
        setVertices([]);
        setDrawingState("idle");
      }
    };
    document.addEventListener("keydown", handleKey);
    return () => document.removeEventListener("keydown", handleKey);
  }, [drawingState]);

  // track top-rightmost vertex in screen-space for polygon action buttons
  useEffect(() => {
    const m = map.current;
    if (!m) return;

    const update = () => {
      if (drawingState !== "complete" || vertices.length < 3) {
        setPolyAnchorPx(null);
        return;
      }
      // rightmost vertex in screen-space (largest x)
      let best = m.project(vertices[0]);
      for (let i = 1; i < vertices.length; i++) {
        const pt = m.project(vertices[i]);
        if (pt.x > best.x) best = pt;
      }
      setPolyAnchorPx({ x: best.x, y: best.y });
    };

    update();
    m.on("move", update);
    return () => { m.off("move", update); };
  }, [drawingState, vertices]);

  // right-click context menu on zone polygons
  useEffect(() => {
    const m = map.current;
    if (!m) return;

    const handleContextMenu = (e: maplibregl.MapMouseEvent) => {
      const clickPt: LngLat = [e.lngLat.lng, e.lngLat.lat];
      for (const zone of visibleZones) {
        if (pointInPolygon(clickPt, zone.polygon)) {
          e.preventDefault();
          setZoneContextMenu({ x: e.point.x, y: e.point.y, zone });
          return;
        }
      }
      setZoneContextMenu(null);
    };

    const handleDismiss = () => setZoneContextMenu(null);

    m.on("contextmenu", handleContextMenu);
    m.on("click", handleDismiss);
    document.addEventListener("keydown", handleDismiss);
    return () => {
      m.off("contextmenu", handleContextMenu);
      m.off("click", handleDismiss);
      document.removeEventListener("keydown", handleDismiss);
    };
  }, [visibleZones]);

  // zone HTML labels – position via map.project() on every frame
  useEffect(() => {
    const m = map.current;
    if (!m) return;

    const update = () => {
      const container = zoneLabelRef.current;
      if (!container) return;
      const children = container.children;
      visibleZones.forEach((z, i) => {
        const el = children[i] as HTMLElement | undefined;
        if (!el) return;
        const leader = labelLeader(z.polygon);
        const pos = m.project(new maplibregl.LngLat(leader.label[0], leader.label[1]));
        el.style.left = `${pos.x}px`;
        el.style.top = `${pos.y}px`;
      });
    };

    m.on("move", update);
    update();
    return () => { m.off("move", update); };
  }, [visibleZones]);


  // cursor style
  useEffect(() => {
    if (!map.current) return;
    map.current.getCanvas().style.cursor =
      drawingState === "drawing" ? "crosshair" : "";
  }, [drawingState]);

  // ---------- deck.gl layers ----------
  useEffect(() => {
    if (!overlay.current) return;

    const layers: Layer[] = [];
    const heatLayers: Layer[] = [];

    // heat / dots (params adapt to zoom level) — skip when no data.
    // UNDER_LABEL_STYLES insert before a basemap layer; the id carries beforeId so a theme switch re-inserts it
    const beforeId = UNDER_LABEL_STYLES.has(heatmapStyle) ? heatBeforeId : undefined;
    if (heatmapStyle === "dots" && filteredEvents.length > 0) {
      const [r, g, b] = heatPalette[4];
      heatLayers.push(
        new ScatterplotLayer({
          id: "heat-dots",
          data: filteredEvents,
          getPosition: (d: EventTuple) => [d[0], d[1]],
          radiusUnits: "pixels" as const,
          getRadius: zoom < 4 ? 1.1 : zoom < 8 ? 1.6 : 2.5,
          getFillColor: [r, g, b, 90],
          updateTriggers: { getRadius: zoom, getFillColor: heatPalette },
        }),
      );
    } else if (heatBins) {
      const { radiusPixels, intensity, threshold } = getLogHeatmapParams(zoom);
      heatLayers.push(
        new HeatmapLayer({
          id: `heatmap-${heatmapStyle}-${beforeId ?? "top"}`,
          data: heatBins,
          getPosition: (d: { pos: LngLat }) => d.pos,
          getWeight: (d: { weight: number }) => d.weight,
          radiusPixels,
          intensity,
          threshold,
          colorRange: heatPalette.map(([r, g, b], i) => [r, g, b, heatAlpha?.[i] ?? 255] as [number, number, number, number]),
          ...(beforeId ? { beforeId } : {}),
        }),
      );
    } else if (heatmapStyle === "classic" && filteredEvents.length > 0) {
      const { radiusPixels, intensity, threshold } = getHeatmapParams(zoom);
      heatLayers.push(
        new HeatmapLayer({
          id: "heatmap",
          data: filteredEvents,
          getPosition: (d: EventTuple) => [d[0], d[1]],
          getWeight: () => 1,
          radiusPixels,
          intensity,
          threshold,
          ...(colorOverride
            ? { colorRange: heatmapColors.map(hexToRgb) }
            : mapTheme === "light" ? { colorRange: LIGHT_HEATMAP_COLORS } : {}),
        }),
      );
    }

    // combo: area totals. Drawn in the top overlay so water/labels never cover them
    if (areaTotals.length > 0) {
      layers.push(
        new TextLayer({
          id: "area-totals",
          data: areaTotals,
          getPosition: (d: PixelBin) => d.pos,
          getText: (d: PixelBin) => formatCount(d.count),
          getSize: 12,
          fontWeight: 700,
          getColor: mapTheme === "dark" ? [240, 240, 245] : [10, 30, 90],
          background: true,
          getBackgroundColor: mapTheme === "dark" ? [30, 30, 34, 230] : [255, 255, 255, 235],
          backgroundPadding: [6, 3],
          backgroundBorderRadius: 6,
          updateTriggers: { getColor: mapTheme, getBackgroundColor: mapTheme },
        }),
      );
    }

    // zone overlays
    for (const z of visibleZones) {
      const zId = z.data.id;
      layers.push(
        new PolygonLayer({
          id: `zone-fill-${zId}`,
          data: [{ polygon: z.polygon, zone: z }],
          getPolygon: (d: { polygon: LngLat[] }) => d.polygon,
          getFillColor: [0, 150, 255, 30],
          getLineColor: [0, 150, 255, 180],
          getLineWidth: 2,
          lineWidthUnits: "pixels" as const,
          filled: true,
          stroked: true,
          pickable: true,
          onHover: (info: { x: number; y: number; picked: boolean; object?: { zone: ParsedZone } }) => {
            setZoneHover(info.picked && info.object ? { x: info.x, y: info.y, zone: info.object.zone } : null);
          },
        }),
      );
    }

    // zone name labels with straight leader lines
    if (visibleZones.length > 0) {
      const labelData = visibleZones.map((z) => {
        const leader = labelLeader(z.polygon);
        return { ...leader, text: z.data.name };
      });

      layers.push(
        new PathLayer({
          id: "zone-leader-lines",
          data: labelData,
          getPath: (d: { path: LngLat[] }) => d.path,
          getColor: mapTheme === "dark" ? [255, 255, 255, 210] : [30, 30, 30, 200],
          getWidth: 2,
          widthUnits: "pixels" as const,
          capRounded: true,
        }),
      );

    }

    // completed polygon
    if (drawingState === "complete" && vertices.length >= 3) {
      layers.push(
        new PolygonLayer({
          id: "polygon-fill",
          // picked area: one polygon per part, rings = [outer, ...holes]
          data: areaParts ? areaParts.map((p) => ({ polygon: p })) : [{ polygon: vertices }],
          getPolygon: (d: { polygon: LngLat[] | LngLat[][] }) => d.polygon,
          getFillColor: mapTheme === "dark" ? [255, 140, 0, 35] : [120, 120, 120, 40],
          getLineColor: mapTheme === "dark" ? [255, 140, 0, 200] : [100, 100, 100, 200],
          getLineWidth: 2,
          lineWidthUnits: "pixels" as const,
          filled: true,
          stroked: true,
        }),
      );
    }

    // drawing in progress
    if (drawingState === "drawing" && vertices.length > 0) {
      layers.push(
        new PathLayer({
          id: "polygon-edges",
          data: [{ path: vertices }],
          getPath: (d: { path: LngLat[] }) => d.path,
          getColor: mapTheme === "dark" ? [255, 140, 0, 200] : [100, 100, 100, 200],
          getWidth: 2,
          widthUnits: "pixels" as const,
        }),
      );
      layers.push(
        new ScatterplotLayer({
          id: "polygon-vertices",
          data: vertices,
          getPosition: (d: LngLat) => d,
          getFillColor: (_d: LngLat, o: { index: number }) =>
            mapTheme === "dark"
              ? (o.index === 0 ? [255, 220, 50, 255] : [255, 140, 0, 255])
              : (o.index === 0 ? [80, 80, 80, 255] : [120, 120, 120, 255]),
          getRadius: (_d: LngLat, o: { index: number }) =>
            o.index === 0 ? 8 : 5,
          radiusUnits: "pixels" as const,
        }),
      );
    }

    // geohash grid on hover
    if (geohashEnabled && hoveredGeohash) {
      const allCells = geohashNeighbors(hoveredGeohash);
      const cellData = allCells.map((h) => ({
        hash: h,
        polygon: geohashToPolygon(h),
        isCenter: h === hoveredGeohash,
      }));

      layers.push(
        new PolygonLayer({
          id: "geohash-cells",
          data: cellData,
          getPolygon: (d: { polygon: LngLat[] }) => d.polygon,
          getFillColor: (d: { isCenter: boolean }) =>
            mapTheme === "dark"
              ? (d.isCenter ? [255, 255, 255, 25] : [255, 255, 255, 8])
              : (d.isCenter ? [0, 0, 0, 30] : [0, 0, 0, 10]),
          getLineColor: (d: { isCenter: boolean }) =>
            mapTheme === "dark"
              ? (d.isCenter ? [255, 255, 255, 120] : [255, 255, 255, 40])
              : (d.isCenter ? [0, 0, 0, 100] : [0, 0, 0, 35]),
          getLineWidth: (d: { isCenter: boolean }) => d.isCenter ? 2 : 1,
          lineWidthUnits: "pixels" as const,
          filled: true,
          stroked: true,
        }),
      );
    }

    overlay.current.setProps({ layers });
    heatOverlay.current?.setProps({ layers: heatLayers });
  }, [filteredEvents, drawingState, vertices, areaParts, zoom, visibleZones, geohashEnabled, hoveredGeohash, mapTheme, heatmapColors, colorOverride, heatmapStyle, heatBins, heatPalette, heatAlpha, heatBeforeId, areaTotals]);

  // resize map after mount
  useEffect(() => {
    const t = setTimeout(() => map.current?.resize(), 100);
    return () => clearTimeout(t);
  }, []);

  return (
    <div className={`map-page${showZoomControls ? "" : " hide-zoom"}${hideUI ? " hide-ui" : ""}`} data-theme={mapTheme === "light" ? "light" : undefined}>
      {hideUI && <HideUIButton hidden onToggle={(h) => updateSettings({ hideUI: h })} />}
      <div className="map-section">
        <div ref={mapContainer} className="map-container" />
        <HomeLogo />

        <div className="map-left-column" ref={leftPanelRef}>
        <div className="map-left-panel">
          <button
            className="saved-views-toggle"
            onClick={() => {
              const next = !savedViewsOpen;
              if (next) { loadSavedViews(); updateSettings({ savedViewsOpen: true, settingsOpen: false }); setSaveDialogOpen(false); }
              else { updateSettings({ savedViewsOpen: false }); }
            }}
          >
            <span>Areas to explore</span>
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" style={{ transform: savedViewsOpen ? "rotate(180deg)" : undefined, transition: "transform 0.2s" }}>
              <polyline points="6 9 12 15 18 9" />
            </svg>
          </button>
          {savedViewsOpen && (
            <div className="saved-views-left-list">
              <div className={`saved-view-item${activeViewId === "europe" ? " is-active" : ""}`}>
                <span
                  className="saved-view-desc"
                  onClick={() => { setActiveViewId("europe"); window.location.href = "/map?type=FIRST_TIME_PHONE_STATUS_SENT&z=3.60&lat=48.1700&lng=4.7395"; }}
                >
                  Europe
                </span>
              </div>
              <div className={`saved-view-item${activeViewId === "dach" ? " is-active" : ""}`}>
                <span
                  className="saved-view-desc"
                  onClick={() => { setActiveViewId("dach"); window.location.href = "/map?type=FIRST_TIME_PHONE_STATUS_SENT&z=5.41&lat=50.7871&lng=10.6946"; }}
                >
                  DACH
                </span>
              </div>
              <div className={`saved-view-item${activeViewId === "munich" ? " is-active" : ""}`}>
                <span
                  className="saved-view-desc"
                  onClick={() => { setActiveViewId("munich"); window.location.href = "/map?type=FIRST_TIME_PHONE_STATUS_SENT&z=9.60&lat=48.1599&lng=11.6592"; }}
                >
                  Munich
                </span>
              </div>
              <div className="saved-views-divider" />
              <div className="saved-views-section-label">Your Views</div>
              {savedViews.length === 0 && (
                <div className="saved-views-empty">No saved views yet</div>
              )}
              {savedViews.map((v) => (
                <div key={v.id} className={`saved-view-item${activeViewId === v.id ? " is-active" : ""}`}>
                  {editingViewId === v.id ? (
                    <input
                      className="save-view-input"
                      value={editingName}
                      onChange={(e) => setEditingName(e.target.value)}
                      maxLength={100}
                      autoFocus
                      onKeyDown={(e) => {
                        if (e.key === "Enter") handleRename(v.id);
                        if (e.key === "Escape") setEditingViewId(null);
                      }}
                      onBlur={() => handleRename(v.id)}
                    />
                  ) : (
                    <span
                      className="saved-view-desc"
                      title={v.description}
                      onClick={() => {
                        setActiveViewId(v.id);
                        window.location.href = `/map?${v.params}`;
                      }}
                      onDoubleClick={() => {
                        setEditingViewId(v.id);
                        setEditingName(v.description);
                      }}
                    >
                      {v.is_home ? (
                        <svg className="saved-view-home-icon" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                          <path d="M3 9l9-7 9 7v11a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z" />
                          <polyline points="9 22 9 12 15 12 15 22" />
                        </svg>
                      ) : null}
                      {v.description}
                    </span>
                  )}
                  <div className="saved-view-actions" style={{ position: "relative" }}>
                    <button
                      className="view-dots-btn"
                      onClick={(e) => { e.stopPropagation(); setViewMenuOpenId(viewMenuOpenId === v.id ? null : v.id); }}
                    >
                      <svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor" stroke="none">
                        <circle cx="12" cy="5" r="2" />
                        <circle cx="12" cy="12" r="2" />
                        <circle cx="12" cy="19" r="2" />
                      </svg>
                    </button>
                    {viewMenuOpenId === v.id && (
                      <div className="view-dots-menu">
                        <button onClick={() => { handleToggleHome(v.id, !!v.is_home); setViewMenuOpenId(null); }}>
                          <svg width="14" height="14" viewBox="0 0 24 24" fill={v.is_home ? "currentColor" : "none"} stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                            <path d="M3 9l9-7 9 7v11a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z" />
                            <polyline points="9 22 9 12 15 12 15 22" />
                          </svg>
                          {v.is_home ? "Unset home" : "Set as home"}
                        </button>
                        <button onClick={() => { setEditingViewId(v.id); setEditingName(v.description); setViewMenuOpenId(null); }}>
                          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                            <path d="M11 4H4a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7" />
                            <path d="M18.5 2.5a2.121 2.121 0 0 1 3 3L12 15l-4 1 1-4 9.5-9.5z" />
                          </svg>
                          Rename
                        </button>
                        <button onClick={() => {
                          const url = `${window.location.origin}/map?${v.params}`;
                          navigator.clipboard.writeText(url).then(() => {
                            setSavedViewCopiedId(v.id);
                            setTimeout(() => setSavedViewCopiedId(null), 2000);
                          });
                          setViewMenuOpenId(null);
                        }}>
                          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                            <rect x="9" y="9" width="13" height="13" rx="2" ry="2" />
                            <path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1" />
                          </svg>
                          Copy link
                        </button>
                        <button onClick={async () => {
                          await fetch(`/api/saved-views/${v.id}`, { method: "DELETE" });
                          loadSavedViews();
                          setViewMenuOpenId(null);
                        }}>
                          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                            <polyline points="3 6 5 6 21 6" />
                            <path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2" />
                          </svg>
                          Delete
                        </button>
                      </div>
                    )}
                  </div>
                </div>
              ))}
              <div className="saved-views-divider" />
              {saveDialogOpen ? (
                <div className="saved-views-save-form">
                  <input
                    className="save-view-input"
                    placeholder="Description..."
                    value={saveDescription}
                    onChange={(e) => setSaveDescription(e.target.value)}
                    maxLength={100}
                    autoFocus
                    onKeyDown={(e) => {
                      if (e.key === "Enter" && saveDescription.trim()) handleSaveView();
                      if (e.key === "Escape") setSaveDialogOpen(false);
                    }}
                  />
                  <button
                    className="save-view-submit"
                    disabled={saving || !saveDescription.trim()}
                    onClick={handleSaveView}
                  >
                    {saving ? "Saving..." : "Save"}
                  </button>
                </div>
              ) : (
                <button
                  className="saved-views-add-btn"
                  disabled={searchParams.size === 0}
                  onClick={() => setSaveDialogOpen(true)}
                >
                  + Save current view
                </button>
              )}
            </div>
          )}
        </div>

        <div className="map-left-card">
          <button
            className="saved-views-toggle"
            onClick={() => updateSettings({ bottomPanel: bottomPanel === "zones" ? null : "zones" })}
          >
            <span>Zones</span>
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" style={{ transform: bottomPanel === "zones" ? "rotate(180deg)" : undefined, transition: "transform 0.2s" }}>
              <polyline points="6 9 12 15 18 9" />
            </svg>
          </button>
          {bottomPanel === "zones" && (
            <div className="saved-views-left-list">
              <input
                className="zone-dropdown-search"
                type="text"
                placeholder="Search zones..."
                value={zoneSearch}
                onChange={(e) => setZoneSearch(e.target.value)}
                autoFocus
              />
              <div className="zone-dropdown-filters">
                <button
                  className={`zone-filter-btn${zoneFilterActive === true ? " active" : ""}`}
                  onClick={() => setZoneFilterActive((v) => v === true ? null : true)}
                >Active</button>
                <button
                  className={`zone-filter-btn${zoneFilterActive === false ? " active" : ""}`}
                  onClick={() => setZoneFilterActive((v) => v === false ? null : false)}
                >Inactive</button>
                <button
                  className={`zone-filter-btn${zoneFilterPublic === true ? " active" : ""}`}
                  onClick={() => setZoneFilterPublic((v) => v === true ? null : true)}
                >Public</button>
                <button
                  className={`zone-filter-btn${zoneFilterPublic === false ? " active" : ""}`}
                  onClick={() => setZoneFilterPublic((v) => v === false ? null : false)}
                >Not Public</button>
              </div>
              <div className="zone-dropdown-actions">
                <button onClick={() => setSelectedZoneIds(new Set(filteredZoneList.map((z) => z.data.id)))}>All</button>
                <button onClick={() => setSelectedZoneIds(new Set())}>None</button>
              </div>
              <div className="zone-dropdown-list">
                {filteredZoneList.map((z) => {
                  const checked = selectedZoneIds.has(z.data.id);
                  return (
                    <label key={z.data.id} className="zone-dropdown-item">
                      <input
                        type="checkbox"
                        checked={checked}
                        onChange={() => {
                          if (!checked && map.current) {
                            let minLng = Infinity, maxLng = -Infinity, minLat = Infinity, maxLat = -Infinity;
                            for (const [lng, lat] of z.polygon) {
                              if (lng < minLng) minLng = lng;
                              if (lng > maxLng) maxLng = lng;
                              if (lat < minLat) minLat = lat;
                              if (lat > maxLat) maxLat = lat;
                            }
                            map.current.fitBounds(
                              [[minLng, minLat], [maxLng, maxLat]],
                              { padding: 80, duration: 1500, maxZoom: 14 },
                            );
                          }
                          setSelectedZoneIds((prev) => {
                            const next = new Set(prev);
                            if (checked) next.delete(z.data.id);
                            else next.add(z.data.id);
                            return next;
                          });
                        }}
                      />
                      <span className="zone-item-name">{z.data.name}</span>
                      <span className="zone-item-badge">{z.data.is_active ? "active" : "inactive"}</span>
                    </label>
                  );
                })}
                {filteredZoneList.length === 0 && (
                  <div className="zone-dropdown-empty">No zones match</div>
                )}
              </div>
            </div>
          )}
        </div>

        <div className="map-left-card">
          <button
            className="saved-views-toggle"
            onClick={() => updateSettings({ bottomPanel: bottomPanel === "areas" ? null : "areas" })}
          >
            <span>Areas Tool</span>
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" style={{ transform: bottomPanel === "areas" ? "rotate(180deg)" : undefined, transition: "transform 0.2s" }}>
              <polyline points="6 9 12 15 18 9" />
            </svg>
          </button>
          {bottomPanel === "areas" && (
            <div className="saved-views-left-list">
              <div className="geohash-precision-toggle">
                {(["country", "city"] as const).map((k) => (
                  <button
                    key={k}
                    className={`geohash-precision-btn${areaKind === k ? " active" : ""}`}
                    onClick={() => setAreaKind(k)}
                  >
                    {k === "country" ? "Countries" : "Cities"}
                  </button>
                ))}
              </div>
              <input
                className="zone-dropdown-search"
                type="text"
                placeholder={areaKind === "country" ? "Country or region, e.g. Balkans" : "Search city, e.g. Munich"}
                value={areaSearch}
                onChange={(e) => { setAreaSearch(e.target.value); setAreaStatus(null); }}
                onKeyDown={(e) => { if (e.key === "Enter" && areaHits[0]) applyArea(areaHits[0].ref); }}
                autoFocus
              />
              {areaHits.length > 0 && (
                <div className="area-hits">
                  {areaHits.map((h) => (
                    <div key={h.ref} className="saved-view-item area-hit" title={areaTooltip(h.ref, `Add ${h.name}`)} onClick={() => applyArea(h.ref)}>
                      <svg className="area-hit-plus" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round">
                        <line x1="12" y1="5" x2="12" y2="19" />
                        <line x1="5" y1="12" x2="19" y2="12" />
                      </svg>
                      <span className="saved-view-desc">
                        {h.name}
                        {h.detail && <span className="zone-item-badge"> {h.detail}</span>}
                      </span>
                    </div>
                  ))}
                </div>
              )}
              {areaStatus && <div className="zone-dropdown-empty">{areaStatus}</div>}
              {pickedAreas.length > 0 && (
                <div className="area-picked-list">
                  <div className="saved-views-divider" />
                  <div className="area-selected-head">
                    <span className="saved-views-section-label">Selected ({pickedAreas.length})</span>
                    <button className="area-clear-btn" title="Remove all selected areas" onClick={clearAreas}>Clear</button>
                  </div>
                  {pickedAreas.map((a) => (
                    <div
                      key={a.ref}
                      className={`saved-view-item${activeArea?.ref === a.ref ? " is-active" : ""}`}
                      title={areaTooltip(a.ref, a.kind === "city" ? "City" : "Country")}
                    >
                      <span className="saved-view-desc" onClick={() => { setActiveAreaRef(a.ref); fitToParts(effectiveAreaParts(a)); }}>
                        {a.name}
                        {(a.mainland || a.bbox) && (
                          <span className="zone-item-badge"> {[a.mainland && "mainland", a.bbox && "bbox"].filter(Boolean).join(", ")}</span>
                        )}
                      </span>
                      <div className="saved-view-actions">
                        <button title={`Remove ${a.name}`} onClick={() => removeArea(a.ref)}>
                          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                            <line x1="18" y1="6" x2="6" y2="18" />
                            <line x1="6" y1="6" x2="18" y2="18" />
                          </svg>
                        </button>
                      </div>
                    </div>
                  ))}
                </div>
              )}
              {activeArea && activeArea.parts.length > activeArea.members.length && (
                <div className="geohash-precision-toggle" title={`${activeArea.name} has ${activeArea.parts.length} separate parts`}>
                  {([true, false] as const).map((m) => (
                    <button
                      key={String(m)}
                      className={`geohash-precision-btn${activeArea.mainland === m ? " active" : ""}`}
                      title={`${activeArea.name}: ${m ? `only the largest part${activeArea.kind === "region" ? " of each country" : ""} (no islands / overseas territories)` : "every part, including islands and overseas territories"}`}
                      onClick={() => updateAreaShape(activeArea.ref, { mainland: m })}
                    >
                      {m ? "Mainland" : "With islands"}
                    </button>
                  ))}
                </div>
              )}
              {activeArea?.kind === "city" && (
                <div className="geohash-precision-toggle">
                  {([false, true] as const).map((b) => (
                    <button
                      key={String(b)}
                      className={`geohash-precision-btn${activeArea.bbox === b ? " active" : ""}`}
                      title={`${activeArea.name}: ${b ? "rectangle around the city border" : "exact city border"}`}
                      onClick={() => updateAreaShape(activeArea.ref, { bbox: b })}
                    >
                      {b ? "Bounding box" : "Border"}
                    </button>
                  ))}
                </div>
              )}
            </div>
          )}
        </div>
        </div>

        <div className="map-top-right" ref={settingsRef}>
          <button
            className="screenshot-btn"
            title="Screenshot"
            onClick={async () => {
              try {
                const stream = await navigator.mediaDevices.getDisplayMedia({
                  video: { displaySurface: "browser" } as MediaTrackConstraints,
                  preferCurrentTab: true,
                } as DisplayMediaStreamOptions);
                const video = document.createElement("video");
                video.srcObject = stream;
                await video.play();
                // Wait a frame for the video to be ready
                await new Promise((r) => requestAnimationFrame(r));
                const canvas = document.createElement("canvas");
                canvas.width = video.videoWidth;
                canvas.height = video.videoHeight;
                canvas.getContext("2d")!.drawImage(video, 0, 0);
                stream.getTracks().forEach((t) => t.stop());
                const link = document.createElement("a");
                link.download = `heatbrothers-${Date.now()}.png`;
                link.href = canvas.toDataURL("image/png");
                link.click();
              } catch {
                // User cancelled the picker
              }
            }}
          >
            <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
              {/* viewfinder brackets */}
              <path d="M2 7V2h5" />
              <path d="M17 2h5v5" />
              <path d="M22 17v5h-5" />
              <path d="M7 22H2v-5" />
              {/* camera body + lens */}
              <path d="M7 9h1l1-1.5h6L16 9h1a1 1 0 0 1 1 1v6a1 1 0 0 1-1 1H7a1 1 0 0 1-1-1v-6a1 1 0 0 1 1-1z" />
              <circle cx="12" cy="13" r="2.5" />
            </svg>
          </button>
          <div style={{ position: "relative" }}>
            <button
              className="screenshot-btn"
              title="Share this view"
              disabled={searchParams.size === 0}
              onClick={() => {
                navigator.clipboard.writeText(window.location.href).then(() => {
                  setShowCopiedToast(true);
                  setTimeout(() => setShowCopiedToast(false), 2000);
                });
              }}
            >
              <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                <rect x="9" y="9" width="13" height="13" rx="2" ry="2" />
                <path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1" />
              </svg>
            </button>
            {showCopiedToast && (
              <div className="copied-toast">Copied to clipboard</div>
            )}
          </div>
          <HideUIButton hidden={false} onToggle={(h) => updateSettings({ hideUI: h })} />
          <button
            className="settings-btn"
            title="Settings"
            onClick={() => { updateSettings({ settingsOpen: !settingsOpen, savedViewsOpen: false }); setSaveDialogOpen(false); }}
          >
            <img src="/gear.svg" alt="Settings" width="18" height="18" />
          </button>
          {settingsOpen && (
            <div className="settings-menu">
              <div className="settings-row">
                <span className="settings-label">
                  {mapTheme === "dark" ? "Dark" : "Light"} Mode
                </span>
                <button
                  className="settings-theme-btn"
                  onClick={() => {
                    const next = mapTheme === "dark" ? "light" : "dark";
                    updateSettings({ mapTheme: next, osmStyle: false });
                    map.current?.setStyle(next === "dark" ? DARK_STYLE : LIGHT_STYLE);
                  }}
                >
                  {mapTheme === "dark" ? (
                    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                      <path d="M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79z" />
                    </svg>
                  ) : (
                    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                      <circle cx="12" cy="12" r="5" />
                      <line x1="12" y1="1" x2="12" y2="3" />
                      <line x1="12" y1="21" x2="12" y2="23" />
                      <line x1="4.22" y1="4.22" x2="5.64" y2="5.64" />
                      <line x1="18.36" y1="18.36" x2="19.78" y2="19.78" />
                      <line x1="1" y1="12" x2="3" y2="12" />
                      <line x1="21" y1="12" x2="23" y2="12" />
                      <line x1="4.22" y1="19.78" x2="5.64" y2="18.36" />
                      <line x1="18.36" y1="5.64" x2="19.78" y2="4.22" />
                    </svg>
                  )}
                </button>
              </div>
              <div className="settings-row">
                <span className="settings-label">OSM Style</span>
                <img
                  className="settings-toggle"
                  src={osmStyle ? "/on.svg" : "/off.svg"}
                  alt={osmStyle ? "On" : "Off"}
                  onClick={() => {
                    const next = !osmStyle;
                    if (next) {
                      updateSettings({ osmStyle: true, mapTheme: "light" });
                      map.current?.setStyle(OSM_STYLE);
                    } else {
                      updateSettings({ osmStyle: false });
                      map.current?.setStyle(mapTheme === "dark" ? DARK_STYLE : LIGHT_STYLE);
                    }
                  }}
                />
              </div>
              <div className="settings-row">
                <span className="settings-label">Geohashes</span>
                <div className="settings-row-right">
                  {geohashEnabled && (
                    <div className="geohash-precision-toggle">
                      {([5, 6] as const).map((p) => (
                        <button
                          key={p}
                          className={`geohash-precision-btn${geohashPrecision === p ? " active" : ""}`}
                          onClick={() => {
                            updateSettings({ geohashPrecision: p });
                            setHoveredGeohash(null);
                          }}
                        >
                          {p}
                        </button>
                      ))}
                    </div>
                  )}
                  <img
                    className="settings-toggle"
                    src={geohashEnabled ? "/on.svg" : "/off.svg"}
                    alt={geohashEnabled ? "On" : "Off"}
                    onClick={() => {
                      updateSettings({ geohashEnabled: !geohashEnabled });
                    }}
                  />
                </div>
              </div>
              <div className="settings-row">
                <span className="settings-label">Discover Zones</span>
                <img
                  className="settings-toggle"
                  src={zoneAutoDiscover ? "/on.svg" : "/off.svg"}
                  alt={zoneAutoDiscover ? "On" : "Off"}
                  onClick={() => {
                    const next = !zoneAutoDiscover;
                    updateSettings({ zoneAutoDiscover: next });
                    if (next && map.current && map.current.getZoom() >= ZONE_AUTO_ZOOM) {
                      setBoundsVersion((v) => v + 1);
                    }
                  }}
                />
              </div>
              <div className="settings-row">
                <span className="settings-label">Active Zones</span>
                <img
                  className="settings-toggle"
                  src={showActiveZones ? "/on.svg" : "/off.svg"}
                  alt={showActiveZones ? "On" : "Off"}
                  onClick={() => updateSettings({ showActiveZones: !showActiveZones })}
                />
              </div>
              <div className="settings-row">
                <span className="settings-label">Zoom Controls</span>
                <img
                  className="settings-toggle"
                  src={showZoomControls ? "/on.svg" : "/off.svg"}
                  alt={showZoomControls ? "On" : "Off"}
                  onClick={() => updateSettings({ showZoomControls: !showZoomControls })}
                />
              </div>
              <div className="settings-row">
                <span className="settings-label">Jitter</span>
                <img
                  className="settings-toggle"
                  src={jitterEnabled ? "/on.svg" : "/off.svg"}
                  alt={jitterEnabled ? "On" : "Off"}
                  onClick={() => updateSettings({ jitterEnabled: !jitterEnabled })}
                />
              </div>
              {jitterEnabled && (
                <div className="settings-row">
                  <span className="settings-label" title="Press j to cycle">Jitter style</span>
                  <div className="geohash-precision-toggle">
                    {JITTER_STYLES.map((s) => (
                      <button
                        key={s}
                        className={`geohash-precision-btn${jitterStyle === s ? " active" : ""}`}
                        title={`${JITTER_STYLE_HINTS[s]}\n\nPress j to cycle.`}
                        onClick={() => updateSettings({ jitterStyle: s })}
                      >
                        {s}
                      </button>
                    ))}
                  </div>
                </div>
              )}
              <div className="settings-row">
                <span className="settings-label">Cinematic</span>
                <img
                  className="settings-toggle"
                  src={cinematicMode ? "/on.svg" : "/off.svg"}
                  alt={cinematicMode ? "On" : "Off"}
                  onClick={() => {
                    if (cinematicMode) stopCinematic();
                    updateSettings({ cinematicMode: !cinematicMode });
                  }}
                />
              </div>
              <div className="settings-divider" />
              <div className="settings-row settings-row-stack">
                <span className="settings-label">Heatmap style</span>
                <div className="geohash-precision-toggle heatmap-style-toggle" onMouseLeave={() => setStyleTip(null)}>
                  {HEATMAP_STYLES.map((s) => (
                    <button
                      key={s}
                      className={`geohash-precision-btn${heatmapStyle === s ? " active" : ""}`}
                      aria-describedby={styleTip === s ? "heatmap-style-tip" : undefined}
                      onMouseEnter={() => setStyleTip(s)}
                      onFocus={() => setStyleTip(s)}
                      onBlur={() => setStyleTip(null)}
                      onClick={() => updateSettings({ heatmapStyle: s })}
                    >
                      {s}
                    </button>
                  ))}
                  {styleTip && (
                    <div id="heatmap-style-tip" role="tooltip" className="heatmap-style-tip">
                      <strong>{styleTip}</strong> {HEATMAP_STYLE_HINTS[styleTip]}
                    </div>
                  )}
                </div>
              </div>
              <div className="settings-row">
                <span className="settings-label">Heatmap Colors</span>
                <img
                  className="settings-toggle"
                  src={colorOverride ? "/on.svg" : "/off.svg"}
                  alt={colorOverride ? "On" : "Off"}
                  onClick={() => updateSettings({ colorOverride: !colorOverride })}
                />
              </div>
              {colorOverride && (
                <div className="settings-colors">
                  {heatmapColors.map((c, i) => {
                    const labels = [
                      "Lightest Tint / Low Density",
                      "Light Tint / Low-Mid Density",
                      "Mid-Light / Mid Density",
                      "Mid-Dark / Mid-High Density",
                      "Dark Tint / High Density",
                      "Darkest Tint / Peak Density",
                    ];
                    return (
                      <div key={i} className="map-heatmap-stop">
                        <input
                          type="color"
                          className="map-heatmap-color"
                          title={`Stop ${i + 1} — ${labels[i]}`}
                          value={c}
                          onChange={(e) => {
                            const next = [...heatmapColors];
                            next[i] = e.target.value;
                            updateSettings({ heatmapColors: next });
                          }}
                        />
                        <span className="map-heatmap-label">{labels[i]}</span>
                      </div>
                    );
                  })}
                  <div className="settings-color-actions">
                    <button
                      className="map-color-export"
                      title="Copy gradient to clipboard"
                      onClick={() => {
                        const rgbs = heatmapColors.map(hexToRgb);
                        const hexes = heatmapColors.map(h => h.toUpperCase());
                        const lines = rgbs.map(([r, g, b], i) => {
                          const label = i === 0 ? "low density" : i === rgbs.length - 1 ? "high density" : `stop ${i + 1}`;
                          return `  [${r}, ${g}, ${b}],${" ".repeat(Math.max(1, 18 - `${r}, ${g}, ${b}`.length))}// ${hexes[i]} - ${label}`;
                        });
                        const code = `// Heatmap gradient — ${hexes[0]} → ${hexes[Math.floor(hexes.length / 2)]} → ${hexes[hexes.length - 1]}\nconst HEATMAP_COLORS: [number, number, number][] = [\n${lines.join("\n")}\n];`;
                        navigator.clipboard.writeText(code);
                      }}
                    >
                      <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                        <rect x="9" y="9" width="13" height="13" rx="2" ry="2" />
                        <path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1" />
                      </svg>
                    </button>
                    <button
                      className="map-color-export"
                      title="Reset to default colors"
                      onClick={() => updateSettings({ heatmapColors: [...DEFAULT_OVERRIDE_COLORS] })}
                    >
                      <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                        <polyline points="1 4 1 10 7 10" />
                        <path d="M3.51 15a9 9 0 1 0 2.13-9.36L1 10" />
                      </svg>
                    </button>
                  </div>
                </div>
              )}
            </div>
          )}
        </div>

        {cinematicMode && !hideUI && (
          <div className="cinematic-panel">
            <div className="cinematic-header">
              <span className="cinematic-title">Cinematic</span>
              {cinematicPlaying && (
                <span className="cinematic-progress">
                  {cinematicStep + 1} / {cinematicWaypointsRef.current.length}
                </span>
              )}
              <button
                className={`cinematic-play${cinematicPlaying ? " cinematic-play--stop" : ""}`}
                onClick={cinematicPlaying ? stopCinematic : startCinematic}
                title={cinematicPlaying ? "Stop" : "Play"}
              >
                {cinematicPlaying ? "■ Stop" : "▶ Play"}
              </button>
            </div>
            <textarea
              className="cinematic-script"
              value={cinematicScript}
              onChange={(e) => setCinematicScript(e.target.value)}
              placeholder={"zoom, lat, lng, seconds\n5.5, 51.16, 10.45, 3\n12, 48.85, 2.35, 5"}
              rows={6}
              spellCheck={false}
            />
            <div className="cinematic-hint">zoom, lat, lng, stay-seconds — one waypoint per line</div>
          </div>
        )}

        <div ref={zoneLabelRef} className="zone-label-container">
          {visibleZones.map((z) => (
            <div
              key={z.data.id}
              className="zone-html-label"
              onMouseEnter={(e) => {
                const rect = (e.currentTarget.closest(".map-section") as HTMLElement)?.getBoundingClientRect();
                if (rect) setZoneHover({ x: e.clientX - rect.left, y: e.clientY - rect.top, zone: z });
              }}
              onMouseLeave={() => setZoneHover(null)}
              onClick={() => {
                if (!map.current) return;
                let minLng = Infinity, maxLng = -Infinity, minLat = Infinity, maxLat = -Infinity;
                for (const [lng, lat] of z.polygon) {
                  if (lng < minLng) minLng = lng;
                  if (lng > maxLng) maxLng = lng;
                  if (lat < minLat) minLat = lat;
                  if (lat > maxLat) maxLat = lat;
                }
                map.current.fitBounds(
                  [[minLng, minLat], [maxLng, maxLat]],
                  { padding: 80, duration: 1500, maxZoom: 14 },
                );
              }}
            >
              {z.data.name}
            </div>
          ))}
        </div>

        {geohashEnabled && hoveredGeohash && drawingState !== "drawing" && (
          <div className="geohash-label">
            {hoveredGeohash}
          </div>
        )}

        {zoneHover && (() => {
          const z = zoneHover.zone.data;
          return (
            <div
              className="zone-tooltip"
              style={{ left: zoneHover.x + 12, top: zoneHover.y - 12 }}
              ref={(el) => {
                if (!el) return;
                const parent = el.offsetParent as HTMLElement;
                if (!parent) return;
                const pw = parent.clientWidth, ph = parent.clientHeight;
                const r = el.getBoundingClientRect();
                let left = zoneHover.x + 12, top = zoneHover.y - 12;
                if (left + r.width > pw) left = Math.max(0, zoneHover.x - r.width - 12);
                if (top + r.height > ph) top = Math.max(0, ph - r.height - 8);
                if (top < 0) top = 8;
                if (el.style.left !== `${left}px` || el.style.top !== `${top}px`) {
                  el.style.left = `${left}px`;
                  el.style.top = `${top}px`;
                }
              }}
            >
              <div className="zone-tooltip-name">{z.name}</div>
              {z.pss_image?.s3_location && (
                <img
                  className="zone-tooltip-img"
                  src={s3Url(z.pss_image.s3_location)}
                  alt={z.name}
                  onError={(e) => {
                    (e.target as HTMLImageElement).style.display = "none";
                  }}
                />
              )}
              <div className="zone-tooltip-meta">
                <div className="zt-row"><span className="zt-label">ID</span> {z.id}</div>
                {z.person?.person_account?.display_name && <div className="zt-row"><span className="zt-label">Owner</span> {z.person.person_account.display_name}</div>}
                {z.description && <div className="zt-row"><span className="zt-label">Description</span> {z.description}</div>}
                {z.about && <div className="zt-row"><span className="zt-label">About</span> {z.about}</div>}
                <div className="zt-row"><span className="zt-label">Members</span> {z.number_of_members}{z.max_number_of_members_allowed ? ` / ${z.max_number_of_members_allowed}` : ""}</div>
                <div className="zt-row"><span className="zt-label">Reachable</span> {z.number_of_members_reachable}</div>
                <div className="zt-row"><span className="zt-label">Active</span> {z.is_active ? "Yes" : "No"}</div>
                <div className="zt-row"><span className="zt-label">Public</span> {z.is_public ? "Yes" : "No"}</div>
                <div className="zt-row"><span className="zt-label">Type</span> {z.safe_spot_type}</div>
                <div className="zt-row"><span className="zt-label">Created</span> {new Date(z.created_at).toLocaleDateString()}</div>
                <div className="zt-row"><span className="zt-label">Modified</span> {new Date(z.modified_at).toLocaleDateString()}</div>
                {z.valid_until && <div className="zt-row"><span className="zt-label">Valid until</span> {new Date(z.valid_until).toLocaleDateString()}</div>}
              </div>
            </div>
          );
        })()}

        {zoneContextMenu && (
          <div
            className="zone-context-menu"
            style={{ left: zoneContextMenu.x, top: zoneContextMenu.y }}
          >
            <div className="zone-context-menu-title">{zoneContextMenu.zone.data.name}</div>
            <button
              className="zone-context-menu-item"
              onClick={() => {
                setVertices(zoneContextMenu.zone.polygon);
                setDrawingState("complete");
                setZoneContextMenu(null);
              }}
            >
              Draw polygon
            </button>
            <button
              className="zone-context-menu-item"
              onClick={() => {
                navigator.clipboard.writeText(zoneContextMenu.zone.data.id);
                setZoneContextMenu(null);
              }}
            >
              Copy ID
            </button>
          </div>
        )}

        <div className="map-controls">
          <EventDropdown
            eventTypes={eventTypes}
            selected={selected}
            onSelect={setSelected}
            displayName={displayName}
          />
          {loading && <span className="loading-badge">Loading...</span>}
        </div>

        <div className="event-count-badge" style={drawingState === "complete" ? { bottom: panelHeight + 10 } : undefined}>
          {filteredEvents.length.toLocaleString()} events
        </div>

        {filteredEvents.length > 0 && heatmapStyle !== "dots" && (
          <div className="heatmap-legend" style={drawingState === "complete" ? { bottom: panelHeight + 38 } : undefined}>
            <div
              className="heatmap-legend-bar"
              style={{
                background: `linear-gradient(to right, ${legendColors.join(", ")})`,
              }}
            />
            <div className="heatmap-legend-labels">
              {legendColors.map((_, i) => {
                const t = i / (legendColors.length - 1);
                if (heatmapStyle === "rank") return <span key={i}>{`${Math.round(t * 100)}%`}</span>;
                // log styles: stops are log-spaced between 0 and the densest cell
                const value = isLogHeat
                  ? Math.round(Math.pow(maxCellDensity + 1, t) - 1)
                  : Math.round(maxCellDensity * t);
                return <span key={i}>{value.toLocaleString()}</span>;
              })}
            </div>
          </div>
        )}


        {/* ── polygon action buttons anchored to top-right vertex ── */}
        {drawingState === "complete" && polyAnchorPx && (
          <div
            className="poly-overlay-actions"
            style={{
              position: "absolute",
              left: polyAnchorPx.x + 12,
              top: polyAnchorPx.y,
              transform: "translateY(-50%)",
              zIndex: 5,
              display: "flex",
              gap: 4,
              pointerEvents: "auto",
            }}
          >
            <button
              className="poly-overlay-btn"
              title="Clear polygon"
              onClick={() => { setVertices([]); setDrawingState("idle"); }}
            >
              <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                <polyline points="3 6 5 6 21 6" />
                <path d="M19 6l-1.5 14a2 2 0 0 1-2 2H8.5a2 2 0 0 1-2-2L5 6" />
                <path d="M10 11v6" />
                <path d="M14 11v6" />
                <path d="M9 6V4a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v2" />
              </svg>
            </button>
            <button
              className="poly-overlay-btn"
              title="Redraw polygon"
              onClick={() => { setVertices([]); setDrawingState("drawing"); }}
            >
              <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                <polyline points="1 4 1 10 7 10" />
                <path d="M3.51 15a9 9 0 1 0 2.13-9.36L1 10" />
              </svg>
            </button>
            <button
              className="poly-overlay-btn"
              title="Export CSV"
              onClick={() => {
                const params = new URLSearchParams();
                if (selected) params.set("type", selected);
                if (timeFrom) params.set("from", String(Math.floor(timeFrom.getTime() / 1000)));
                if (timeUntil) params.set("to", String(Math.floor(timeUntil.getTime() / 1000) + 86400));
                if (pickedAreas.length) params.set("area", areaUrlParam(pickedAreas));
                else params.set("poly", JSON.stringify(vertices));
                const a = document.createElement("a");
                a.href = `/api/events/export?${params.toString()}`;
                a.download = "";
                a.click();
              }}
            >
              <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" />
                <polyline points="7 10 12 15 17 10" />
                <line x1="12" y1="15" x2="12" y2="3" />
              </svg>
            </button>
          </div>
        )}

        {/* ── bottom search bar ── */}
        <div className="bottom-search-bar" ref={bottomBarRef} style={drawingState === "complete" ? { bottom: panelHeight + 12 } : undefined}>
          {/* date panel opens upward */}
          {bottomPanel === "date" && (
            <div className="bottom-bar-panel bottom-bar-date-panel">
              <div className="date-filters">
                <label>
                  FROM
                  <DatePicker
                    selected={timeFrom}
                    onChange={(d: Date | null) => setTimeFrom(d)}
                    dateFormat="dd.MM.yyyy"
                    isClearable
                    placeholderText="Select date"
                    popperPlacement="top-start"
                    fixedHeight // always 6 week rows, so the month arrows don't jump (popup opens upward)
                  />
                </label>
                <label>
                  UNTIL
                  <DatePicker
                    selected={timeUntil}
                    onChange={(d: Date | null) => setTimeUntil(d)}
                    dateFormat="dd.MM.yyyy"
                    isClearable
                    placeholderText="Select date"
                    popperPlacement="top-end"
                    fixedHeight
                  />
                </label>
                {(timeFrom || timeUntil) && (
                  <button
                    className="time-reset-btn"
                    onClick={() => {
                      setTimeFrom(null);
                      setTimeUntil(null);
                    }}
                  >
                    Reset
                  </button>
                )}
              </div>
            </div>
          )}

          {/* main bar */}
          <div className="bottom-bar-main">
            <div className="bottom-bar-search-wrap">
              <svg className="bottom-bar-search-icon" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                <circle cx="11" cy="11" r="8" />
                <line x1="21" y1="21" x2="16.65" y2="16.65" />
              </svg>
              <input
                className="bottom-bar-search-input"
                type="text"
                placeholder="City Search ..."
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter") {
                    flyToCity(searchQuery);
                    setSearchQuery("");
                  }
                }}
              />
            </div>
            <div className="bottom-bar-divider" />
            <div className="bottom-bar-btn-wrapper">
              {drawingState === "complete" && <span className="filter-dot" />}
              <button
                className={`bottom-bar-btn${drawingState === "drawing" ? " active" : ""}`}
                onClick={() => {
                  if (drawingState === "idle") {
                    setVertices([]);
                    setDrawingState("drawing");
                  } else if (drawingState === "drawing") {
                    setVertices([]);
                    setDrawingState("idle");
                  }
                }}
              >
                <img src="/area.svg" alt="Area" width="16" height="16" className="bottom-bar-btn-icon" />
                Area
              </button>
            </div>
            <div
              className="bottom-bar-btn-wrapper"
              data-tooltip={timeFrom || timeUntil ? `${timeFrom ? timeFrom.toLocaleDateString("de-DE") : "…"} – ${timeUntil ? timeUntil.toLocaleDateString("de-DE") : "…"}` : undefined}
            >
              {(timeFrom !== null || timeUntil !== null) && <span className="filter-dot" />}
              <button
                className={`bottom-bar-btn${bottomPanel === "date" ? " active" : ""}`}
                onClick={() => updateSettings({ bottomPanel: bottomPanel === "date" ? null : "date" })}
              >
                <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                  <rect x="3" y="4" width="18" height="18" rx="2" ry="2" />
                  <line x1="16" y1="2" x2="16" y2="6" />
                  <line x1="8" y1="2" x2="8" y2="6" />
                  <line x1="3" y1="10" x2="21" y2="10" />
                </svg>
                Date
              </button>
            </div>
            {anyFilterActive && (
              <>
                <div className="bottom-bar-divider" />
                <button className="bottom-bar-reset-btn" onClick={handleResetAllFilters} title="Reset all filters">
                  <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round">
                    <line x1="18" y1="6" x2="6" y2="18" />
                    <line x1="6" y1="6" x2="18" y2="18" />
                  </svg>
                  Reset
                </button>
              </>
            )}
          </div>
        </div>

        {drawingState === "complete" && (
          <div className="bottom-panel" style={{ height: panelHeight }}>
            <div className="panel-drag-handle" onMouseDown={onDragStart} />
            <TimeHistogram
              events={allEvents}
              filteredEvents={filteredEvents}
              onTimeRangeSelect={(from, until) => {
                setTimeFrom(new Date(from));
                setTimeUntil(new Date(until));
              }}
              onClose={() => {
                setVertices([]);
                setDrawingState("idle");
              }}
            />
          </div>
        )}
      </div>
    </div>
  );
}
