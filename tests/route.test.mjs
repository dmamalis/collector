// Run with: node --test tests/
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { solveRoute, pathCost, haversine, googleMapsLinks, toGpx } from '../js/route.js';

function randomMatrix(n, seed, asymmetric = false) {
  let s = seed;
  const rnd = () => ((s = (s * 1103515245 + 12345) % 2147483648) / 2147483648);
  const pts = Array.from({ length: n }, () => ({ lat: 40 + rnd() * 0.05, lng: 22 + rnd() * 0.05 }));
  return pts.map((a, i) => pts.map((b, k) =>
    i === k ? 0 : haversine(a, b) * (asymmetric ? 1 + 0.5 * rnd() : 1)));
}

function bruteForce(M, start, end) {
  const stops = [...M.keys()].filter((i) => i !== start && i !== end);
  let best = Infinity;
  const perm = (arr, l) => {
    if (l === arr.length) { best = Math.min(best, pathCost([start, ...arr, end], M)); return; }
    for (let i = l; i < arr.length; i++) {
      [arr[l], arr[i]] = [arr[i], arr[l]]; perm(arr, l + 1); [arr[l], arr[i]] = [arr[i], arr[l]];
    }
  };
  perm(stops, 0);
  return best;
}

const isValid = (path, n, start, end) => {
  assert.equal(path[0], start);
  assert.equal(path[path.length - 1], end);
  const inner = path.slice(1, -1).sort((a, b) => a - b);
  const expected = [...Array(n).keys()].filter((i) => i !== start && i !== end);
  assert.deepEqual(inner, expected);
};

test('exact solver matches brute force (round trip and fixed end, asymmetric)', () => {
  for (const seed of [1, 2, 3, 4, 5]) {
    for (const asym of [false, true]) {
      const M = randomMatrix(8, seed, asym);
      const round = solveRoute(M, 0, 0);
      isValid(round, 8, 0, 0);
      assert.ok(Math.abs(pathCost(round, M) - bruteForce(M, 0, 0)) < 1e-6);
      const open = solveRoute(M, 0, 7);
      isValid(open, 8, 0, 7);
      assert.ok(Math.abs(pathCost(open, M) - bruteForce(M, 0, 7)) < 1e-6);
    }
  }
});

test('trivial inputs', () => {
  assert.deepEqual(solveRoute([[0]], 0, 0), [0, 0]);
  assert.deepEqual(solveRoute([[0, 5], [5, 0]], 0, 0), [0, 1, 0]);
  assert.deepEqual(solveRoute([[0, 5], [5, 0]], 0, 1), [0, 1]);
});

test('heuristic solver on 80 stops is valid and far better than naive order', () => {
  const n = 80;
  const M = randomMatrix(n, 42, true);
  const t0 = performance.now();
  const path = solveRoute(M, 0, 0, { timeBudgetMs: 300 });
  const ms = performance.now() - t0;
  isValid(path, n, 0, 0);
  // Must beat plain identity order by a wide margin.
  const naive = pathCost([...Array(n).keys(), 0], M);
  assert.ok(pathCost(path, M) < naive * 0.4, `cost ${pathCost(path, M)} vs naive ${naive}`);
  assert.ok(ms < 3000, `took ${ms} ms`);
});

test('google maps links cover every stop with overlapping legs', () => {
  const pts = Array.from({ length: 25 }, (_, i) => ({ lat: 40 + i / 1000, lng: 22 }));
  const links = googleMapsLinks(pts);
  assert.equal(links[0].from, 0);
  assert.equal(links.at(-1).to, 24);
  for (let i = 1; i < links.length; i++) assert.equal(links[i].from, links[i - 1].to);
});

test('gpx escapes text', () => {
  const g = toGpx('Route <1>', [{ lat: 1, lng: 2, label: 'A & B' }], [[1, 2]]);
  assert.match(g, /A &amp; B/);
  assert.match(g, /Route &lt;1&gt;/);
});
