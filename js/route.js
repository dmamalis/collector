// Route planning: distance matrix (OSRM road network, straight-line fallback),
// an exact/heuristic route solver, route geometry and exports.

const EPS = 1e-9;
const FALLBACK_DETOUR = 1.3;     // straight line -> street distance factor
const FALLBACK_SPEED_MS = 25 / 3.6; // 25 km/h average in town

export function haversine(a, b) {
  const R = 6371000, rad = Math.PI / 180;
  const dLat = (b.lat - a.lat) * rad, dLng = (b.lng - a.lng) * rad;
  const h = Math.sin(dLat / 2) ** 2 +
    Math.cos(a.lat * rad) * Math.cos(b.lat * rad) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
}

const coordString = (points) =>
  points.map((p) => `${p.lng.toFixed(6)},${p.lat.toFixed(6)}`).join(';');

async function fetchJson(url, timeoutMs = 15000) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(url, { signal: ctrl.signal });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return await res.json();
  } finally {
    clearTimeout(t);
  }
}

function straightLineMatrix(points) {
  const distances = points.map((a) => points.map((b) => haversine(a, b) * FALLBACK_DETOUR));
  const durations = distances.map((row) => row.map((d) => d / FALLBACK_SPEED_MS));
  return { distances, durations, source: 'straight-line' };
}

/**
 * Travel matrix between all points. Uses the OSRM table service (real streets,
 * one-way aware) and falls back to straight-line estimates if it is unreachable.
 */
export async function buildMatrix(points, osrmUrl) {
  const fallback = straightLineMatrix(points);
  if (!osrmUrl || points.length > 100) return fallback;
  try {
    const j = await fetchJson(
      `${osrmUrl}/table/v1/driving/${coordString(points)}?annotations=duration,distance`);
    if (j.code !== 'Ok' || !j.durations || !j.distances) throw new Error(j.message || j.code);
    // OSRM returns null for unroutable pairs; patch those with the estimate.
    const patch = (m, fb) => m.map((row, i) => row.map((v, k) => (v == null ? fb[i][k] : v)));
    return {
      durations: patch(j.durations, fallback.durations),
      distances: patch(j.distances, fallback.distances),
      source: 'osrm',
    };
  } catch (err) {
    console.warn('OSRM table failed, using straight-line estimates:', err);
    return fallback;
  }
}

export function pathCost(path, M) {
  let c = 0;
  for (let i = 0; i < path.length - 1; i++) c += M[path[i]][path[i + 1]];
  return c;
}

/**
 * Best visiting order. M is a (possibly asymmetric) cost matrix. The path starts
 * at `start` and ends at `end` (end === start means a round trip).
 * Returns node indices, including start and end.
 * Up to 13 stops it is exact (Held-Karp); beyond that it uses nearest-neighbour +
 * 2-opt/or-opt local search with iterated perturbation for `timeBudgetMs`.
 */
export function solveRoute(M, start = 0, end = 0, { timeBudgetMs = 500 } = {}) {
  const stops = [];
  for (let i = 0; i < M.length; i++) if (i !== start && i !== end) stops.push(i);
  if (stops.length <= 1) return [start, ...stops, end];
  if (stops.length <= 13) return heldKarp(M, start, end, stops);

  let best = localSearch(nearestNeighbour(M, start, end, stops), M);
  let bestCost = pathCost(best, M);
  let cur = best, curCost = bestCost;
  const t0 = performance.now();
  while (performance.now() - t0 < timeBudgetMs) {
    const cand = localSearch(doubleBridge(cur), M);
    const c = pathCost(cand, M);
    if (c < curCost - EPS) {
      cur = cand; curCost = c;
      if (c < bestCost) { best = cand; bestCost = c; }
    }
  }
  return best;
}

function heldKarp(M, start, end, nodes) {
  const k = nodes.length, FULL = 1 << k;
  const dp = new Float64Array(FULL * k).fill(Infinity);
  const parent = new Int8Array(FULL * k).fill(-1);
  for (let j = 0; j < k; j++) dp[(1 << j) * k + j] = M[start][nodes[j]];
  for (let mask = 1; mask < FULL; mask++) {
    for (let j = 0; j < k; j++) {
      if (!(mask & (1 << j))) continue;
      const cur = dp[mask * k + j];
      if (cur === Infinity) continue;
      for (let nx = 0; nx < k; nx++) {
        if (mask & (1 << nx)) continue;
        const idx = (mask | (1 << nx)) * k + nx;
        const v = cur + M[nodes[j]][nodes[nx]];
        if (v < dp[idx]) { dp[idx] = v; parent[idx] = j; }
      }
    }
  }
  const fm = FULL - 1;
  let bestJ = 0, best = Infinity;
  for (let j = 0; j < k; j++) {
    const v = dp[fm * k + j] + M[nodes[j]][end];
    if (v < best) { best = v; bestJ = j; }
  }
  const seq = [];
  for (let mask = fm, j = bestJ; j !== -1;) {
    seq.push(nodes[j]);
    const p = parent[mask * k + j];
    mask &= ~(1 << j);
    j = p;
  }
  return [start, ...seq.reverse(), end];
}

function nearestNeighbour(M, start, end, stops) {
  const left = new Set(stops), path = [start];
  let cur = start;
  while (left.size) {
    let bestN = -1, bestC = Infinity;
    for (const n of left) if (M[cur][n] < bestC) { bestC = M[cur][n]; bestN = n; }
    path.push(bestN); left.delete(bestN); cur = bestN;
  }
  path.push(end);
  return path;
}

function reverse(a, i, j) {
  for (; i < j; i++, j--) [a[i], a[j]] = [a[j], a[i]];
}

// 2-opt + or-opt; first and last elements stay fixed. Safe for asymmetric costs.
function localSearch(input, M) {
  const p = input.slice(), L = p.length;
  outer: for (;;) {
    // 2-opt: reverse p[i..j]
    for (let i = 1; i < L - 2; i++) {
      let fwd = 0, bwd = 0;
      for (let j = i + 1; j < L - 1; j++) {
        fwd += M[p[j - 1]][p[j]];
        bwd += M[p[j]][p[j - 1]];
        const oldC = M[p[i - 1]][p[i]] + fwd + M[p[j]][p[j + 1]];
        const newC = M[p[i - 1]][p[j]] + bwd + M[p[i]][p[j + 1]];
        if (newC < oldC - EPS) { reverse(p, i, j); continue outer; }
      }
    }
    // or-opt: move a segment of 1..3 stops elsewhere
    for (let s = 1; s <= 3; s++) {
      for (let i = 1; i + s - 1 <= L - 2; i++) {
        const a = p[i - 1], b = p[i], c = p[i + s - 1], d = p[i + s];
        const gain = M[a][b] + M[c][d] - M[a][d];
        for (let q = 0; q < L - 1; q++) {
          if (q >= i - 1 && q <= i + s - 1) continue;
          const x = p[q], y = p[q + 1];
          if (M[x][b] + M[c][y] - M[x][y] - gain < -EPS) {
            const seg = p.splice(i, s);
            p.splice(q > i ? q - s + 1 : q + 1, 0, ...seg);
            continue outer;
          }
        }
      }
    }
    return p;
  }
}

function doubleBridge(path) {
  const inner = path.slice(1, -1), m = inner.length;
  if (m < 8) return path.slice();
  const cuts = new Set();
  while (cuts.size < 3) cuts.add(1 + Math.floor(Math.random() * (m - 1)));
  const [a, b, c] = [...cuts].sort((x, y) => x - y);
  return [path[0], ...inner.slice(0, a), ...inner.slice(b, c), ...inner.slice(a, b),
    ...inner.slice(c), path[path.length - 1]];
}

/** Street-following polyline for an ordered list of points (OSRM route service). */
export async function fetchRouteGeometry(points, osrmUrl) {
  const straight = { line: points.map((p) => [p.lat, p.lng]), source: 'straight-line' };
  if (!osrmUrl || points.length < 2) return straight;
  try {
    const line = [];
    for (let s = 0; s < points.length - 1; s += 24) {
      const chunk = points.slice(s, s + 25);
      const j = await fetchJson(
        `${osrmUrl}/route/v1/driving/${coordString(chunk)}?overview=full&geometries=geojson`);
      if (j.code !== 'Ok') throw new Error(j.message || j.code);
      const seg = j.routes[0].geometry.coordinates.map(([lng, lat]) => [lat, lng]);
      line.push(...(line.length ? seg.slice(1) : seg));
    }
    return { line, source: 'osrm' };
  } catch (err) {
    console.warn('OSRM route failed, drawing straight lines:', err);
    return straight;
  }
}

/** Google Maps direction links, split into legs (Maps allows ~9 waypoints per link). */
export function googleMapsLinks(points, perLink = 11) {
  const ll = (p) => `${p.lat.toFixed(6)},${p.lng.toFixed(6)}`;
  const links = [];
  for (let s = 0; s < points.length - 1; s += perLink - 1) {
    const chunk = points.slice(s, s + perLink);
    if (chunk.length < 2) break;
    const params = new URLSearchParams({
      api: '1', travelmode: 'driving',
      origin: ll(chunk[0]), destination: ll(chunk[chunk.length - 1]),
    });
    const way = chunk.slice(1, -1).map(ll).join('|');
    if (way) params.set('waypoints', way);
    links.push({ from: s, to: s + chunk.length - 1, url: `https://www.google.com/maps/dir/?${params}` });
  }
  return links;
}

const xml = (s) => String(s ?? '').replace(/[<>&"']/g,
  (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;', "'": '&apos;' }[c]));

/** GPX 1.1 with the stops as a route and the street geometry as a track. */
export function toGpx(name, stops, line) {
  const pt = (tag, p, label, desc) =>
    `  <${tag} lat="${p.lat.toFixed(6)}" lon="${p.lng.toFixed(6)}"><name>${xml(label)}</name>` +
    (desc ? `<desc>${xml(desc)}</desc>` : '') + `</${tag}>`;
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<gpx version="1.1" creator="Collector" xmlns="http://www.topografix.com/GPX/1/1">',
    ...stops.map((s) => pt('wpt', s, s.label, s.desc)),
    `<rte><name>${xml(name)}</name>`,
    ...stops.map((s) => pt('rtept', s, s.label, s.desc)),
    '</rte>',
    `<trk><name>${xml(name)}</name><trkseg>`,
    ...line.map(([lat, lng]) => `  <trkpt lat="${lat.toFixed(6)}" lon="${lng.toFixed(6)}"/>`),
    '</trkseg></trk>',
    '</gpx>',
  ].join('\n');
}
