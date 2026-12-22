# AGENTS.md

Notes for agents picking up work in this repo. Project overview, commands and deploy: see `CLAUDE.md`.

## /live "Simplified view" (TV mode) — status: in progress, kept as is for now

### Why
The office TV runs `/live?mode=today&fly=auto` on weak hardware with an unoptimized browser. It lagged badly:
camera flights between far-apart events (Germany → Brazil → Germany) loaded tiles at every zoom level,
tiles popped in late, zoom levels kept changing. Goal: keep the flying, make it cheap and still look good.

### How to use
- Settings gear → "Simplified view" ON/OFF. Toggling reloads the page (some map options are init-only).
- Or URL param `simple=1`; it turns the setting on and persists it (localStorage `heatbrothers-map-settings.simplifiedView`).
- TV URL: `/live?mode=today&fly=auto&loop=1&simple=1`
- While on, the View (2D/3D), Camera (AUTO/FREE) and Lite mode rows are hidden.

### What simplified view does (all in `apps/web/src/pages/LivePage.tsx` + `LivePage.css`)
Rendering cost:
- Flat mercator map instead of globe (`applyStylePostLoad(..., simplified)`), lite mode forced on (hides roads/buildings/POIs, no sky/atmosphere, no backdrop blur).
- Map init: `pixelRatio: 1` (4K TVs otherwise draw 4x pixels), `fadeDuration: 0`, `renderWorldCopies: false`, `maxTileCacheSize: 300`.
- Vector tiles capped at zoom 5 via `setStyle(url, { transformStyle: capTileZoom })`; deeper zoom overzooms z5 tiles.
  A flight touches only z0..5, and revisited regions come from the tile cache (no pop-in on later loops).
  The theme switch also passes `capTileZoom`.
- No idle globe spin (it called `setCenter` every frame).
- Trail dots drawn as a MapLibre circle layer (`addSimpleLayers`, source `simple-trail`) instead of the
  `EventTrail` component, which reprojects every point in JS on every frame. `EventTrail` is not rendered in simplified view, so there are no hover cards.
- Infinite CSS animations off (LIVE pulse, TODAY glow, hint arrow, scrub arrow).

Camera:
- Flights via shared `flyToEvent()` (also used by the normal view, which behaves as before).
- Simplified: target zoom 5, duration `min(5000, 1500 + dist*30) / speed`, `easeTo` under 10°, otherwise `flyTo` with the default curve.
- **Do not pass `minZoom` to `flyTo`.** A forced peak deeper than the hop needs makes MapLibre's path overshoot sideways and swing back
  (measured: Peru → São Paulo went lng −76 → −16 → −50). That was the "VERY erratic" bug.
- Timeline scrubbing: `jumpTo` the event at zoom 5.
- Start / LIVE mode: framed to `WORLD_BOUNDS` once.

Juice (all transform/opacity, or drawn by the map itself):
- Dashed flight-path line (layer `simple-route`) from the camera position to the next event: fades in when the flight starts,
  out on arrival (`line-opacity-transition`). Straight line on the flat map, not the camera's real arc. Under review: user said "let's see".
- Arrival: filled dot + two staggered expanding rings (`simple-ring`).
- Label pill "🇩🇪 City · date time" pops in with a bounce (`simple-label`); `showBlink()` takes a `place` argument.

General change (all views): the deck.gl `MapboxOverlay` is created lazily, only once a zone or polygon layer exists.
An idle overlay redrew on every map frame.

Setting: `simplifiedView: boolean` in `apps/web/src/hooks/usePersistedSettings.ts`.

### Verification so far
- Typecheck and web build pass.
- Headless Chrome probe (Playwright, 1920×1080, 60s of today's data): 0 sideways camera swings, worst frame 83ms, p95 17ms.
  Tile loads by zoom: z1 12, z2 36, z3 154, z4 393, z5 278.
- **Not yet verified on the actual TV.** Desktop numbers say nothing about TV frame rate.
- Probe script was in the session scratchpad (not in the repo). To re-run, temporarily expose the map in dev
  (`window.__liveMap = map.current`), sample `getCenter()/getZoom()` per rAF, and count `dataloading` tile events by z.

### Open / next
- Test on the TV: smooth in the first loop? In the second (cached tiles)? Light theme look?
- Decide whether to keep the flight-path line.
- If still laggy on the TV: lower the tile cap to z4, shorten flights, or drop the label pill bounce.
- Branch `lauer-safenow/optimize-live-tv-view`, open as a PR (not merged).

### Local run notes
- This worktree uses `.env`, `data/heatbrothers.db` and `data/.hasura-token.json` copied from the main checkout (all gitignored).
- `.env` sets `PORT=3000`, so the dev server is at http://localhost:3000, not 3001.
