# Collector — street appliance pickup

A static web app (works on GitHub Pages) for reporting appliances left on the street
for municipal collection, and planning the truck's daily pickup route.

- **Report** — a resident takes a photo of the appliance. The photo is tagged with
  their name, the time and the GPS location. These are stored with the report and
  also stamped visibly on the image. The pin can be dragged if GPS is off.
- **Map** — all reports, filterable (waiting / today / mine / all).
- **Route** — for a given day (reports up to the cut-off time, plus anything still
  waiting from earlier days), computes the fastest truck route from the depot through
  every stop to the finish point (depot or recycling facility). Uses real road travel
  times from OpenStreetMap (OSRM) and exports to Google Maps or GPX, or prints it.
  Operators mark each stop *Collected* / *Not found*.

No build step: plain HTML/CSS/ES modules, with Leaflet and supabase-js loaded from a CDN.

## Try it locally

```sh
python3 -m http.server 8000   # then open http://localhost:8000
npm test                      # route solver tests (Node 20+)
```

Without Supabase configured, the app runs in **demo mode**: reports are kept in the
browser's IndexedDB, and everyone can use the operator functions.
Camera and GPS need HTTPS or `localhost`.

## Deploy to GitHub Pages

1. Push this folder to a public repository.
2. In the repository, go to **Settings → Pages → Build and deployment**, set
   *Deploy from a branch*, choose `main` and `/ (root)`.
3. The app will be at `https://<user>.github.io/<repo>/`.

## Connect a shared backend (Supabase, free tier)

GitHub Pages only serves static files, so the shared database and photo storage
live in Supabase.

1. Create a project at <https://supabase.com>.
2. **SQL Editor** → paste and run `supabase/schema.sql`. This creates the tables,
   the security rules and the `photos` bucket.
3. **Authentication → Sign In / Providers** → enable **Anonymous sign-ins**.
   Residents get an automatic anonymous account and only type a display name.
4. Create operator accounts (the truck crew): **Authentication → Users → Add user**
   (email + password). Then in the SQL editor:
   ```sql
   insert into public.operators (user_id)
   select id from auth.users where email = 'crew@example.org';
   ```
5. Copy **Project URL** and the **anon public key** (Settings → API) into
   `js/config.js`. The anon key is meant to be public; the security rules protect
   the data. **Never** put the `service_role` key in this app.
6. Set `depot`, `dropOff`, `defaultCenter` and `dayCutoff` in `js/config.js` for
   your municipality.

### Who can do what

| | Residents (anonymous) | Operators |
|---|---|---|
| Create report with photo | ✓ (own folder only, JPEG ≤ 5 MB) | ✓ |
| See reports on map / route | ✓ | ✓ |
| Delete own still-pending report | ✓ (API only, no UI yet) | — |
| Mark collected / not found | — | ✓ |

## How the route is computed

1. Load every `pending` report created up to the cut-off on the chosen day (optionally
   only the ones since the previous day's cut-off).
2. Build the travel-time matrix with the OSRM `table` service. It accounts for
   one-way streets, so the matrix is asymmetric. If OSRM is unreachable, the app
   falls back to straight-line distance × 1.3 at 25 km/h.
3. Solve the route with a fixed start and finish (`js/route.js`):
   - ≤ 13 stops: **exact** (Held–Karp dynamic programming).
   - more stops: nearest-neighbour start, then 2-opt + or-opt local search with
     iterated double-bridge perturbation (0.5 s budget). This is typically within a
     few percent of optimal.
4. Draw the street geometry with the OSRM `route` service.

## Production notes

- **Routing server:** `router.project-osrm.org` is a free demo server with a fair-use
  policy and a 100-point table limit. Above 98 stops the app uses estimates. For real
  use, self-host OSRM (Docker, with a regional OpenStreetMap extract), or swap in
  OpenRouteService, GraphHopper or Mapbox in `js/route.js`, then set `osrmUrl`.
- **Map tiles:** OpenStreetMap's tile servers are for light use only. For heavy
  traffic, use a tile provider (MapTiler, Stadia, Thunderforest, …).
- **Abuse:** anonymous reporting is open to spam. Supabase supports CAPTCHA
  (Turnstile/hCaptcha) on anonymous sign-in and rate limits under Auth settings.
- **Privacy:** photos are in a public bucket (readable by URL). Ask residents not to
  photograph people or licence plates. Re-encoding strips EXIF data from the upload.
- **Bigger fleets:** the solver plans one truck with no capacity limit. More trucks
  or capacity limits mean a vehicle routing problem (e.g. OR-Tools or VROOM).
- **Fully automatic daily route:** a scheduled GitHub Action or Supabase cron job
  could compute the route at the cut-off and email it. Today the operator opens
  the Route tab.

## Files

```
index.html            shell + tabs
css/style.css         mobile-first styles (light/dark)
js/config.js          settings (Supabase keys, depot, cut-off, categories)
js/app.js             views: report, map, route
js/store.js           data layer: Supabase or local demo (IndexedDB)
js/photo.js           photo decode, resize, visible tag stamp
js/route.js           distance matrix, route solver, Google Maps/GPX export
supabase/schema.sql   tables, security rules, storage bucket
tests/                solver tests (node --test)
```
