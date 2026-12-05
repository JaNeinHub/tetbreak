/* TetBreak 3D Enhanced. The renderer and Node tests share these game rules. */
(function (root) {
  'use strict';

  const SIZE = 4;
  const COLORS = 7;
  const SCORING = {
    perCell: 2, perPlaneCell: 12, comboStep: 0.5, comboGrace: 3,
    crossAxisBonus: [0, 0, 250, 800], boardClear: 1000
  };

  function idx(x, y, z, n) {
    return (y * n + z) * n + x;
  }

  function coordsOf(index, n) {
    return [index % n, (index / (n * n)) | 0, ((index / n) | 0) % n];
  }

  function sizeOf(board) {
    return Math.round(Math.cbrt(board.length));
  }

  function createBoard(n = SIZE) {
    return new Array(n * n * n).fill(0);
  }

  function normalize(cells) {
    const minX = Math.min(...cells.map(c => c[0]));
    const minY = Math.min(...cells.map(c => c[1]));
    const minZ = Math.min(...cells.map(c => c[2]));
    const sorted = cells.map(([x, y, z]) => [x - minX, y - minY, z - minZ]);
    sorted.sort((a, b) => a[1] - b[1] || a[2] - b[2] || a[0] - b[0]);
    return {
      cells: sorted,
      w: Math.max(...sorted.map(c => c[0])) + 1,
      h: Math.max(...sorted.map(c => c[1])) + 1,
      d: Math.max(...sorted.map(c => c[2])) + 1,
      key: sorted.map(c => c.join(',')).join(';')
    };
  }

  function rotateCells(cells, axis, steps = 1) {
    if (!['x', 'y', 'z'].includes(axis) || !Number.isInteger(steps)) {
      throw new RangeError('Rotation needs an x, y or z axis and an integer number of quarter turns');
    }
    const turns = ((steps % 4) + 4) % 4;
    for (let i = 0; i < turns; i++) {
      if (axis === 'x') cells = cells.map(([x, y, z]) => [x, -z, y]);
      if (axis === 'y') cells = cells.map(([x, y, z]) => [z, y, -x]);
      if (axis === 'z') cells = cells.map(([x, y, z]) => [-y, x, z]);
    }
    return normalize(cells);
  }

  function allOrientations3D(cells) {
    const orientations = [normalize(cells)];
    const seen = new Set([orientations[0].key]);
    // Quarter turns about x and y generate the entire rotation group of the cube.
    for (let i = 0; i < orientations.length; i++) {
      for (const axis of ['x', 'y']) {
        const next = rotateCells(orientations[i].cells, axis);
        if (!seen.has(next.key)) {
          seen.add(next.key);
          orientations.push(next);
        }
      }
    }
    return orientations;
  }

  function block(w, h, d) {
    const cells = [];
    for (let y = 0; y < h; y++)
      for (let z = 0; z < d; z++)
        for (let x = 0; x < w; x++) cells.push([x, y, z]);
    return cells;
  }

  // Each entry has one weight per mode. Frequency belongs to the polycube as a whole,
  // so an asymmetric piece with 24 orientations gets the same odds in every pose.
  const rightTwist = [[0,0,0], [1,0,0], [1,1,0], [1,1,1]];
  const normalDefs = [
    ['Single',         [8, 4, 1.5], block(1,1,1)],
    ['Domino',         [11, 6, 2],  block(2,1,1)],
    ['Three Bar',      [8, 5, 2],   block(3,1,1)],
    ['Four Bar',       [4, 4, 2],   block(4,1,1)],
    ['Square',         [7, 5, 3],   block(2,1,2)],
    ['Little Elbow',   [10, 6, 3],  [[0,0,0], [1,0,0], [0,0,1]]],
    ['Long Elbow',     [5, 4, 3],   [[0,0,0], [1,0,0], [2,0,0], [0,0,1]]],
    ['Tee',            [5, 4, 3],   [[0,0,0], [1,0,0], [2,0,0], [1,0,1]]],
    ['Zigzag',         [4, 4, 3],   [[0,0,0], [1,0,0], [1,0,1], [2,0,1]]],
    ['Corner Tripod',  [8, 6, 5],   [[0,0,0], [1,0,0], [0,1,0], [0,0,1]]],
    ['Right Twist',    [5, 5, 7],   rightTwist],
    ['Left Twist',     [5, 5, 7],   rightTwist.map(([x,y,z]) => [x,y,-z])],
    ['Branch',         [3, 4, 5],   [[0,0,0], [1,0,0], [1,0,1], [0,1,0], [0,0,1]]],
    ['Staircase',      [3, 4, 5],   [[0,0,0], [1,0,0], [1,1,0], [2,1,0], [2,1,1]]],
    ['Mini Cube',      [1, 2, 2.5], block(2,2,2)],
    ['T-Pillar',       [3, 4, 5],   [[1,0,0], [0,1,0], [1,1,0], [2,1,0], [1,1,1]]]
  ];
  const advancedDefs = [
    ['Five Bar',       [0, 3, 3],   block(5,1,1)],
    ['Slab',           [0, 4, 4],   block(3,1,2)],
    ['Cross',          [0, 3, 4],   [[1,0,0], [0,0,1], [1,0,1], [2,0,1], [1,0,2]]],
    ['Jack',           [0, 1, 4],   [[1,0,1], [1,1,1], [1,2,1], [0,1,1], [2,1,1], [1,1,0], [1,1,2]]],
    ['Spiral Stairs',  [0, 3, 6],   [[0,0,0], [1,0,0], [1,1,0], [1,1,1], [1,2,1], [0,2,1]]],
    ['Chair',          [0, 4, 5],   [[0,0,0], [0,1,0], [1,1,0], [0,1,1], [1,1,1], [0,2,1]]],
    ['U-Cradle',       [0, 3, 5],   [[0,0,0], [1,0,0], [2,0,0], [0,1,0], [2,1,0], [1,0,1]]],
    ['Big Corner',     [0, 2, 5],   [[0,0,0], [1,0,0], [2,0,0], [0,1,0], [0,2,0], [0,0,1], [0,0,2]]],
    ['Raised Arch',    [0, 3, 5],   [[0,0,0], [0,1,0], [1,1,0], [2,1,0], [2,0,0], [2,0,1]]],
    ['Double Block',   [0, 0.6, 1], block(2,2,3)]
  ];

  const definitions = normalDefs.concat(advancedDefs);
  const library = definitions.map(([name, , cells], id) => {
    const orientations = allOrientations3D(cells);
    return { id, name, ...orientations[0], orientations };
  });

  function maxCellsInOnePlane(shapes) {
    let maximum = 0;
    for (const shape of shapes) {
      for (const pose of shape.orientations) {
        for (let axis = 0; axis < 3; axis++) {
          const counts = [];
          for (const cell of pose.cells) {
            const plane = cell[axis];
            counts[plane] = (counts[plane] || 0) + 1;
            maximum = Math.max(maximum, counts[plane]);
          }
        }
      }
    }
    return maximum;
  }

  function planeUnionStats(shapes, size) {
    const masksByCount = Array.from({ length: size + 1 }, () => []);
    for (let mask = 0; mask < (1 << size); mask++) {
      let bits = 0;
      for (let m = mask; m; m &= m - 1) bits++;
      masksByCount[bits].push(mask);
    }
    const poses = [];
    for (const shape of shapes) {
      for (const pose of shape.orientations) poses.push(pose);
    }
    const configs = [];
    for (let a = 0; a <= size; a++) {
      for (let b = a; b <= size; b++) {
        for (let c = b; c <= size; c++) {
          const p = a + b + c;
          if (p < 1) continue;
          // Filling all `size` parallel planes fills the entire cube and completes all 3 * size planes.
          if (c === size && (a < size || b < size)) continue;
          const cleared = size ** 3 - (size - a) * (size - b) * (size - c);
          const axes = (a > 0 ? 1 : 0) + (b > 0 ? 1 : 0) + (c > 0 ? 1 : 0);
          let maxOverlap = 0, maxContained = 0, maxTriggerOverlap = 0, maxTriggerContained = 0;
          const triggerSizeSet = new Set(), triggerContainedSet = new Set();
          for (const pose of poses) {
            const len = pose.cells.length;
            const canTrigger = pose.w >= a && pose.h >= b && pose.d >= c;
            if (!canTrigger && len <= maxContained && len <= maxOverlap) continue;
            let best = 0;
            if (a >= pose.w || b >= pose.h || c >= pose.d) {
              best = len;
            } else {
              const xMasks = masksByCount[a].filter(m => (m & ((1 << pose.w) - 1)) === m);
              const yMasks = masksByCount[b].filter(m => (m & ((1 << pose.h) - 1)) === m);
              const zMasks = masksByCount[c].filter(m => (m & ((1 << pose.d) - 1)) === m);
              for (const mx of xMasks) {
                for (const my of yMasks) {
                  for (const mz of zMasks) {
                    let hit = 0;
                    for (const [x, y, z] of pose.cells) {
                      if (((mx >> x) & 1) || ((my >> y) & 1) || ((mz >> z) & 1)) hit++;
                    }
                    if (hit > best) best = hit;
                    if (best === len) break;
                  }
                  if (best === len) break;
                }
                if (best === len) break;
              }
            }
            if (best > maxOverlap) maxOverlap = best;
            if (best === len && len > maxContained) maxContained = len;
            if (canTrigger) {
              triggerSizeSet.add(len);
              if (best > maxTriggerOverlap) maxTriggerOverlap = best;
              if (best === len) {
                triggerContainedSet.add(len);
                if (len > maxTriggerContained) maxTriggerContained = len;
              }
            }
          }
          if (maxTriggerOverlap === 0) continue;
          const triggerSizes = [...triggerSizeSet].sort((x, y) => x - y);
          const triggerContainedSizes = [...triggerContainedSet].sort((x, y) => x - y);
          const maxTriggerSize = triggerSizes[triggerSizes.length - 1];
          configs.push({ p, axes, cleared, maxOverlap, maxContained, maxTriggerOverlap, maxTriggerContained,
            maxTriggerSize, triggerSizes, triggerContainedSizes });
        }
      }
    }
    return configs;
  }

  function buildCellSumChecker(sizes) {
    const unique = [...new Set(sizes)].sort((a, b) => a - b);
    const minCells = unique[0], maxCells = unique[unique.length - 1];
    const limit = 32;
    const sumMasks = [1n];
    for (let m = 1; m <= limit; m++) {
      let next = 0n;
      const prev = sumMasks[m - 1];
      for (const sz of unique) next |= prev << BigInt(sz);
      sumMasks.push(next);
    }
    const deficits = unique.map(sz => maxCells - sz);
    let deficitMask = 1n;
    const deficitLimit = maxCells * 2;
    const deficitCapMask = (1n << BigInt(deficitLimit + 1)) - 1n;
    for (let m = 0; m < limit; m++) {
      let next = 0n;
      for (const d of deficits) next |= deficitMask << BigInt(d);
      deficitMask = next & deficitCapMask;
    }
    return function canPlaceExactCells(moves, cells) {
      if (!Number.isSafeInteger(moves) || !Number.isSafeInteger(cells) || moves < 0 || cells < 0) return false;
      if (moves === 0) return cells === 0;
      if (moves > Math.floor(cells / minCells)) return false;
      if (moves <= limit) {
        if (cells > moves * maxCells) return false;
        return ((sumMasks[moves] >> BigInt(cells)) & 1n) === 1n;
      }
      if (moves > Math.floor(Number.MAX_SAFE_INTEGER / maxCells)) return true;
      const maxTotal = moves * maxCells;
      if (cells > maxTotal) return false;
      const deficit = maxTotal - cells;
      return deficit > deficitLimit || ((deficitMask >> BigInt(deficit)) & 1n) === 1n;
    };
  }

  function makeMode(id, size, tray, refill, perRound, modeIndex, allowRotate = true) {
    const shapes = library.map(shape => ({ ...shape, weight: definitions[shape.id][1][modeIndex] }))
      .filter(shape => shape.weight > 0);
    const sizes = shapes.map(shape => shape.cells.length);
    const singleClearConfigs = planeUnionStats(shapes, size);
    const maxPlanesPerMove = singleClearConfigs.reduce((m, cfg) => Math.max(m, cfg.p), 0);
    const minCellsForPlanes = new Array(3 * size + 1).fill(Infinity);
    for (const cfg of singleClearConfigs) {
      if (cfg.cleared < minCellsForPlanes[cfg.p]) minCellsForPlanes[cfg.p] = cfg.cleared;
    }
    const validOrientationKeys = new Set();
    for (const shape of shapes) {
      for (const pose of shape.orientations) validOrientationKeys.add(pose.key);
    }
    return { id, size, tray, refill, perRound, allowRotate, shapes, weights: shapes.map(s => s.weight),
      minCells: Math.min(...sizes), maxCells: Math.max(...sizes), maxPlaneCells: maxCellsInOnePlane(shapes),
      maxPlanesPerMove, minCellsForPlanes, singleClearConfigs, validOrientationKeys,
      canPlaceExactCells: buildCellSumChecker(sizes) };
  }

  const MODES = {
    normal: makeMode('normal', SIZE, 3, 'all', 3, 0, true),
    fixed: makeMode('fixed', SIZE, 3, 'all', 3, 0, false),
    advanced: makeMode('advanced', 5, 4, 'all', 4, 1, true),
    hard: makeMode('hard', 5, 4, 'keep', 3, 2, true)
  };
  const SHAPES = MODES.normal.shapes;
  const WEIGHTS = MODES.normal.weights;

  function makeRng(seed) {
    let a = seed >>> 0;
    return function () {
      a = (a + 0x6D2B79F5) >>> 0;
      let t = Math.imul(a ^ (a >>> 15), a | 1);
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  function randomShape(rng, weights = WEIGHTS, shapes = SHAPES) {
    let total = 0;
    for (const s of shapes) total += weights[s.id];
    let r = rng() * total;
    for (const s of shapes) {
      r -= weights[s.id];
      if (r < 0) return s;
    }
    return shapes[shapes.length - 1];
  }

  function canPlace(board, shape, ox, oy, oz, n = sizeOf(board)) {
    if (!shape || !Number.isInteger(ox) || !Number.isInteger(oy) || !Number.isInteger(oz)) return false;
    for (const [x, y, z] of shape.cells) {
      const bx = ox + x, by = oy + y, bz = oz + z;
      if (bx < 0 || by < 0 || bz < 0 || bx >= n || by >= n || bz >= n || board[idx(bx, by, bz, n)]) return false;
    }
    return true;
  }

  // Search only visits in-bounds anchors. Cache the small geometric tables for the
  // fixed library; custom orientations also work without modifying their objects.
  const geometryByCells = new WeakMap();

  function compileGeometry(cells, n) {
    const minX = Math.min(...cells.map(c => c[0])), maxX = Math.max(...cells.map(c => c[0]));
    const minY = Math.min(...cells.map(c => c[1])), maxY = Math.max(...cells.map(c => c[1]));
    const minZ = Math.min(...cells.map(c => c[2])), maxZ = Math.max(...cells.map(c => c[2]));
    const anchors = [];
    for (let y = 0; y < n - maxY + minY; y++)
      for (let z = 0; z < n - maxZ + minZ; z++)
        for (let x = 0; x < n - maxX + minX; x++) anchors.push(idx(x, y, z, n));
    const offsets = cells.map(([x, y, z]) => idx(x - minX, y - minY, z - minZ, n));
    return { anchors, offsets, minX, minY, minZ };
  }

  function geometry(cells, n) {
    const cache = geometryByCells.get(cells);
    if (!cache) return compileGeometry(cells, n);
    if (!cache.has(n)) cache.set(n, compileGeometry(cells, n));
    return cache.get(n);
  }

  for (const shape of library) {
    for (const pose of shape.orientations) {
      geometryByCells.set(pose.cells, new Map());
      geometry(pose.cells, 5);
      if (shape.id < SHAPES.length) geometry(pose.cells, SIZE);
    }
  }

  function fitsAt(board, offsets, anchor) {
    for (const offset of offsets) if (board[anchor + offset]) return false;
    return true;
  }

  function firstPlacement(board, orientations, n) {
    for (const orientation of orientations) {
      const plan = geometry(orientation.cells, n);
      for (const anchor of plan.anchors) {
        if (fitsAt(board, plan.offsets, anchor)) {
          const [x, y, z] = coordsOf(anchor, n);
          return { ox: x - plan.minX, oy: y - plan.minY, oz: z - plan.minZ, orientation };
        }
      }
    }
    return null;
  }

  function fitsAnywhere(board, shape, n = sizeOf(board), allowRotate = true) {
    const poses = allowRotate && shape.orientations ? shape.orientations : [shape];
    return !!firstPlacement(board, poses, n);
  }

  function layerFillCounts(board, n = sizeOf(board)) {
    const counts = { x: Array(n).fill(0), y: Array(n).fill(0), z: Array(n).fill(0) };
    let i = 0;
    for (let y = 0; y < n; y++)
      for (let z = 0; z < n; z++)
        for (let x = 0; x < n; x++, i++) {
          if (board[i]) { counts.x[x]++; counts.y[y]++; counts.z[z]++; }
        }
    return counts;
  }

  const AXES = ['x', 'y', 'z'];

  function nearFullPlanes(board, n = sizeOf(board), maxMissing = 2) {
    const counts = layerFillCounts(board, n);
    const total = n * n;
    const planes = [];
    for (const axis of AXES) {
      for (let index = 0; index < n; index++) {
        const filled = counts[axis][index];
        const missing = total - filled;
        if (missing < 1 || missing > maxMissing) continue;
        const missingCells = [];
        for (let row = 0; row < n; row++) {
          for (let col = 0; col < n; col++) {
            const x = axis === 'x' ? index : col;
            const y = axis === 'y' ? index : row;
            const z = axis === 'z' ? index : (axis === 'x' ? col : row);
            if (!board[idx(x, y, z, n)]) missingCells.push([x, y, z]);
          }
        }
        planes.push({ axis, index, filled, total, missing, missingCells });
      }
    }
    return planes.sort((a, b) => a.missing - b.missing);
  }

  function fullPlanes(board, n = sizeOf(board)) {
    const counts = layerFillCounts(board, n);
    const planes = { x: [], y: [], z: [] };
    for (const axis of AXES)
      for (let i = 0; i < n; i++)
        if (counts[axis][i] === n * n) planes[axis].push(i);
    return planes;
  }

  function cellsOfPlanes(planes, n = SIZE) {
    const cells = new Set();
    for (const x of planes.x)
      for (let y = 0; y < n; y++)
        for (let z = 0; z < n; z++) cells.add(idx(x, y, z, n));
    for (const y of planes.y)
      for (let z = 0; z < n; z++)
        for (let x = 0; x < n; x++) cells.add(idx(x, y, z, n));
    for (const z of planes.z)
      for (let y = 0; y < n; y++)
        for (let x = 0; x < n; x++) cells.add(idx(x, y, z, n));
    return Array.from(cells);
  }

  function previewPlacement(board, shape, ox, oy, oz) {
    const n = sizeOf(board);
    if (!canPlace(board, shape, ox, oy, oz, n)) return null;
    const placedCells = shape.cells.map(([x, y, z]) => idx(ox + x, oy + y, oz + z, n));
    const occupied = board.slice();
    for (const i of placedCells) occupied[i] = 1;
    const planes = fullPlanes(occupied, n);
    const planeCount = planes.x.length + planes.y.length + planes.z.length;
    const axisCount = AXES.filter(axis => planes[axis].length).length;
    return { ...planes, planeCount, axisCount, cells: cellsOfPlanes(planes, n), placedCells };
  }

  function placeAndClear(board, shape, ox, oy, oz, n = sizeOf(board)) {
    if (!canPlace(board, shape, ox, oy, oz, n)) return null;
    const next = board.slice();
    for (const [x, y, z] of shape.cells) next[idx(x + ox, y + oy, z + oz, n)] = shape.color || 1;
    for (const i of cellsOfPlanes(fullPlanes(next, n), n)) next[i] = 0;
    return next;
  }

  // The entire search shares one probe budget across orientations, subsets and
  // move orders. Counting failed collisions also bounds the cost on crowded boards.
  function somePlaceable(board, shapes, k, budget = 2500, allowRotate = true) {
    if (k <= 0 || !shapes.length) return true;
    const n = sizeOf(board);
    const posesFor = new Map();
    const pieces = allowRotate ? shapes.map(s => s.shape || s) : shapes.slice();
    for (const item of pieces) {
      if (!posesFor.has(item)) {
        posesFor.set(
          item,
          allowRotate ? (item.orientations || allOrientations3D(item.cells)) : [item]
        );
      }
    }
    function search(current, remaining, need) {
      const seen = new Set();
      for (let i = 0; i < remaining.length; i++) {
        const item = remaining[i];
        const dedupKey = allowRotate ? item : (item.rotKey || item.key || item);
        if (seen.has(dedupKey)) continue;
        seen.add(dedupKey);
        const others = remaining.slice(0, i).concat(remaining.slice(i + 1));
        for (const pose of posesFor.get(item)) {
          const { anchors, offsets } = geometry(pose.cells, n);
          for (const anchor of anchors) {
            if (--budget < 0) return false;
            if (!fitsAt(current, offsets, anchor)) continue;
            if (need === 1) return true;
            const next = current.slice();
            for (const offset of offsets) next[anchor + offset] = 1;
            for (const cell of cellsOfPlanes(fullPlanes(next, n), n)) next[cell] = 0;
            if (search(next, others, need - 1)) return true;
            if (budget <= 0) return false;
          }
        }
      }
      return false;
    }
    return search(board, pieces, Math.min(k, pieces.length));
  }

  function allPlaceable(board, shapes, budget, allowRotate = true) {
    return somePlaceable(board, shapes, shapes.length, budget, allowRotate);
  }

  function streakMultiplier(streak) {
    return streak >= 1 ? 1 + SCORING.comboStep * (streak - 1) : 1;
  }

  function planeScore(planeCount, streak, n = SIZE) {
    const base = SCORING.perPlaneCell * n * n * planeCount * planeCount;
    return Math.round(base * streakMultiplier(streak));
  }

  function trayPiece(shape, color, pose) {
    return { shape, color, cells: pose.cells, w: pose.w, h: pose.h, d: pose.d, rotKey: pose.key };
  }

  class Game {
    constructor(rng, opts = {}) {
      const mode = MODES[opts.mode] || MODES.normal;
      this.rng = rng || Math.random;
      this.mode = mode.id;
      this.size = mode.size;
      this.traySize = mode.tray;
      this.refill = mode.refill;
      this.perRound = mode.perRound;
      this.allowRotate = opts.allowRotate !== undefined ? !!opts.allowRotate : mode.allowRotate !== false;
      this.shapes = mode.shapes;
      this.weights = opts.weights || mode.weights;
      this.fairDeal = opts.fairDeal !== false;
      this.reset();
    }

    reset() {
      this.board = createBoard(this.size);
      this.score = 0;
      this.streak = 0;
      this.movesSinceClear = 0;
      this.moves = 0;
      this.over = false;
      this.placedThisRound = 0;
      this.tray = this.deal();
    }

    exportState() {
      return {
        v: 1, mode: this.mode, size: this.size, allowRotate: this.allowRotate,
        board: this.board.slice(), score: this.score, streak: this.streak,
        movesSinceClear: this.movesSinceClear, moves: this.moves, over: this.over,
        placedThisRound: this.placedThisRound,
        tray: this.tray.map(p => p ? { shapeId: p.shape.id, color: p.color, rotKey: p.rotKey } : null)
      };
    }

    importState(snap) {
      if (!snap || typeof snap !== 'object' || Array.isArray(snap) || snap.v !== 1 ||
          snap.mode !== this.mode || snap.size !== this.size ||
          typeof snap.allowRotate !== 'boolean' || typeof snap.over !== 'boolean') return false;
      if (!Array.isArray(snap.board) || snap.board.length !== this.size ** 3 ||
          !Array.isArray(snap.tray) || snap.tray.length !== this.traySize) return false;
      const { score, streak, movesSinceClear, moves, placedThisRound, allowRotate } = snap;
      for (const value of [score, streak, movesSinceClear, moves, placedThisRound]) {
        if (!Number.isSafeInteger(value) || value < 0) return false;
      }
      if (score < Number.MAX_SAFE_INTEGER && score % 2 !== 0) return false;
      if (streak > moves - movesSinceClear) return false;
      if (streak > 0 && movesSinceClear >= SCORING.comboGrace) return false;
      const { minCells, maxCells, maxPlaneCells, maxPlanesPerMove, minCellsForPlanes,
        singleClearConfigs, canPlaceExactCells } = MODES[this.mode];
      const minScore = Math.min(Number.MAX_SAFE_INTEGER, moves * minCells * SCORING.perCell);
      if (score < minScore) return false;
      if (moves === 0 && score !== 0) return false;
      const emptySlots = snap.tray.filter(p => p === null).length;
      if (placedThisRound !== emptySlots || placedThisRound !== moves % this.perRound) return false;
      let occupied = 0;
      for (const color of snap.board) {
        if (!Number.isInteger(color) || color < 0 || color > COLORS) return false;
        if (moves === 0 && color !== 0) return false;
        if (color) occupied++;
      }
      const maxPlaceable = Math.min(Number.MAX_SAFE_INTEGER, moves * maxCells);
      const occupiedPoints = occupied * SCORING.perCell;
      const minPostClearCells = Math.min(Number.MAX_SAFE_INTEGER, movesSinceClear * minCells);
      if (occupied > maxPlaceable || occupied < minPostClearCells || occupiedPoints > score) return false;
      const modeCfg = MODES[this.mode];
      const reachCache = (modeCfg.scoreReachCache ||= new Map());
      const reachKey = `${moves}|${score}|${streak}|${movesSinceClear}|${occupied}`;
      let scoreReachable = reachCache.get(reachKey);
      if (scoreReachable === undefined) {
        scoreReachable = (() => {
          if (movesSinceClear < moves) {
            if (movesSinceClear < SCORING.comboGrace && streak === 0) return false;
            const clearMove = moves - movesSinceClear;
            const planeCells = this.size * this.size;
            const firstClearMoves = Math.ceil(planeCells / maxPlaneCells);
            const minClearMove = streak > 0 ? firstClearMoves + streak - 1 : firstClearMoves;
            if (clearMove < minClearMove) return false;
            const clears = Math.max(1, streak);
            const minStreakCleared = clears > Math.floor(Number.MAX_SAFE_INTEGER / planeCells)
              ? Number.MAX_SAFE_INTEGER : clears * planeCells;
            const minMoveCleared = moves > Math.floor(Number.MAX_SAFE_INTEGER / minCells)
              ? Number.MAX_SAFE_INTEGER : Math.max(0, moves * minCells - occupied);
            const minClearedCells = Math.max(minStreakCleared, minMoveCleared);
            const maxClearPlaceable = clearMove > Math.floor(Number.MAX_SAFE_INTEGER / maxCells)
              ? Number.MAX_SAFE_INTEGER : clearMove * maxCells;
            const minPlacedCells = Math.min(Number.MAX_SAFE_INTEGER,
              Math.max(moves * minCells, occupied + minClearedCells));
            if (minClearedCells > maxClearPlaceable || minPlacedCells > maxPlaceable) return false;
            const emptyBonus = occupied === minPostClearCells ? SCORING.boardClear : 0;
            const extraCleared = Math.max(0, minClearedCells - minStreakCleared);
            const extraPlaneBonus = extraCleared > Math.floor(Number.MAX_SAFE_INTEGER / SCORING.perPlaneCell)
              ? Number.MAX_SAFE_INTEGER : extraCleared * SCORING.perPlaneCell;
            const minPlaneBonus = Math.min(Number.MAX_SAFE_INTEGER,
              3 * planeCells * clears * (clears + 3) + extraPlaneBonus);
            const minClearScore = Math.min(Number.MAX_SAFE_INTEGER,
              minPlacedCells * SCORING.perCell + minPlaneBonus + emptyBonus);
            if (score < minClearScore) return false;
            const maxPostClearCells = movesSinceClear > Math.floor(Number.MAX_SAFE_INTEGER / maxCells)
              ? Number.MAX_SAFE_INTEGER : movesSinceClear * maxCells;
            const canBeEmpty = canPlaceExactCells(movesSinceClear, occupied);
            const mustBeEmpty = occupied === minPostClearCells;
            const shiftMaskBySizes = (mask, sizes) => {
              let out = 0n;
              for (const sz of sizes) out |= mask << BigInt(sz);
              return out;
            };
            const canMatchTriggerMask = (remMoves, targetCells, trigMask) => {
              if (remMoves < 0 || targetCells < 0) return false;
              for (let t = 0, m = trigMask; m > 0n && t <= targetCells; t++, m >>= 1n) {
                if ((m & 1n) && canPlaceExactCells(remMoves, targetCells - t)) return true;
              }
              return false;
            };
            const canSplitNonEmptyTrig = (totalCleared, clearCount, trigMask) => {
              if (mustBeEmpty) return false;
              const remMoves = clearMove - clearCount;
              if (remMoves < 0) return false;
              const minLeft = Math.max(1, occupied - maxPostClearCells);
              const maxLeft = occupied - minPostClearCells;
              for (let leftover = minLeft; leftover <= maxLeft; leftover++) {
                if (canPlaceExactCells(movesSinceClear, occupied - leftover) &&
                    canMatchTriggerMask(remMoves, totalCleared + leftover, trigMask)) {
                  return true;
                }
              }
              return false;
            };
            const minTwoClearPlaced = Math.min(Number.MAX_SAFE_INTEGER,
              Math.max(moves * minCells, occupied + 2 * planeCells));
            const minTwoClearScore = Math.min(Number.MAX_SAFE_INTEGER,
              minTwoClearPlaced * SCORING.perCell + 2 * planeScore(1, 1, this.size) + emptyBonus);
            const minMovesNonEmpty = cfg => 1 + Math.ceil(Math.max(0, cfg.cleared - cfg.maxTriggerOverlap) / cfg.maxOverlap);
            const minMovesEmpty = cfg => cfg.maxTriggerContained > 0
              ? 1 + Math.ceil(Math.max(0, cfg.cleared - cfg.maxTriggerContained) / cfg.maxContained)
              : Infinity;
            const matchesOneClear = () => {
              if (streak > 1) return false;
              for (const cfg of singleClearConfigs) {
                if (cfg.cleared > maxClearPlaceable) continue;
                const placed = occupied + cfg.cleared;
                if (placed < moves * minCells || placed > maxPlaceable) continue;
                const base = placed * SCORING.perCell + planeScore(cfg.p, 1, this.size) + SCORING.crossAxisBonus[cfg.axes];
                const emptyOk = canBeEmpty && minMovesEmpty(cfg) <= clearMove &&
                  cfg.triggerContainedSizes.some(t => canPlaceExactCells(clearMove - 1, cfg.cleared - t)) &&
                  score === Math.min(Number.MAX_SAFE_INTEGER, base + SCORING.boardClear);
                const nonEmptyOk = minMovesNonEmpty(cfg) <= clearMove &&
                  canSplitNonEmptyTrig(cfg.cleared, 1, shiftMaskBySizes(1n, cfg.triggerSizes)) &&
                  score === Math.min(Number.MAX_SAFE_INTEGER, base);
                if (emptyOk || nonEmptyOk) return true;
              }
              return false;
            };
            const minRequiredBonus = mustBeEmpty ? SCORING.boardClear : 0;
            const effectiveMaxClear = score < Number.MAX_SAFE_INTEGER
              ? Math.min(maxClearPlaceable,
                  Math.floor(Math.max(0, score - occupiedPoints - minRequiredBonus) / (SCORING.perCell + SCORING.perPlaneCell)))
              : maxClearPlaceable;
            const minMoreScore = planeCells * SCORING.perCell + planeScore(1, 1, this.size);
            const canSplitNonEmptyPlain = totalCleared => {
              if (mustBeEmpty) return false;
              const minLeft = Math.max(1, occupied - maxPostClearCells);
              const maxLeft = occupied - minPostClearCells;
              for (let leftover = minLeft; leftover <= maxLeft; leftover++) {
                if (canPlaceExactCells(clearMove, totalCleared + leftover) &&
                    canPlaceExactCells(movesSinceClear, occupied - leftover)) {
                  return true;
                }
              }
              return false;
            };
            const isExactClearScoreReachable = useTriggerMask => {
              const failed = new Map();
              const minTotalPlaced = moves * minCells;
              let visited = 0;
              const MAX_NODES = 60000;
              let exhausted = false;
              const search = (minMove, clearedSoFar, prevStreak, prevEmpty, bonusSoFar, clearCount, trigMask) => {
                if (minMove > clearMove || clearedSoFar > effectiveMaxClear) return false;
                if (Math.min(Number.MAX_SAFE_INTEGER, (occupied + clearedSoFar) * SCORING.perCell + bonusSoFar) > score) return false;
                const key = useTriggerMask
                  ? `${clearedSoFar}|${prevStreak}|${prevEmpty ? 1 : 0}|${bonusSoFar}|${clearCount}|${trigMask}`
                  : `${clearedSoFar}|${prevStreak}|${prevEmpty ? 1 : 0}|${bonusSoFar}`;
                if ((failed.get(key) ?? Infinity) <= minMove) return false;
                if (++visited > MAX_NODES) { exhausted = true; return false; }

                const nextStreaks = prevStreak === 0 ? [1]
                  : prevEmpty ? [1]
                  : [prevStreak + 1, 1];

                for (const s of nextStreaks) {
                  const isReset = prevStreak > 0 && s === 1;
                  for (const cfg of singleClearConfigs) {
                    const nextCleared = clearedSoFar + cfg.cleared;
                    if (nextCleared > effectiveMaxClear) continue;
                    let stepMinMove;
                    if (prevStreak === 0) {
                      stepMinMove = Math.max(firstClearMoves, minMovesNonEmpty(cfg));
                    } else if (isReset) {
                      stepMinMove = minMove + (prevEmpty
                        ? Math.max(firstClearMoves, SCORING.comboGrace + 1, minMovesNonEmpty(cfg))
                        : SCORING.comboGrace + 1);
                    } else {
                      stepMinMove = minMove + 1;
                    }
                    if (stepMinMove > clearMove) continue;
                    const nextCount = clearCount + 1;
                    const nonEmptyTrig = useTriggerMask ? shiftMaskBySizes(trigMask, cfg.triggerSizes) : 0n;
                    const emptyTrig = useTriggerMask && cfg.triggerContainedSizes.length
                      ? shiftMaskBySizes(trigMask, cfg.triggerContainedSizes) : 0n;
                    const moveBonus = planeScore(cfg.p, s, this.size) + SCORING.crossAxisBonus[cfg.axes] * s;
                    const baseBonus = bonusSoFar + moveBonus;
                    const placed = occupied + nextCleared;
                    const baseScore = Math.min(Number.MAX_SAFE_INTEGER, placed * SCORING.perCell + baseBonus);
                    if (baseScore > score) continue;
                    const finalStreakOk = streak === 0 || s === streak;
                    if (finalStreakOk && placed >= minTotalPlaced && placed <= maxPlaceable) {
                      const nonEmptyOk = useTriggerMask
                        ? canSplitNonEmptyTrig(nextCleared, nextCount, nonEmptyTrig)
                        : canSplitNonEmptyPlain(nextCleared);
                      if (nonEmptyOk && score === baseScore) return true;
                      const emptyCapOk = useTriggerMask
                        ? (emptyTrig > 0n && canMatchTriggerMask(clearMove - nextCount, nextCleared, emptyTrig))
                        : (cfg.maxTriggerContained > 0 && canPlaceExactCells(clearMove, nextCleared));
                      if (canBeEmpty && emptyCapOk) {
                        const emptyPossible = prevStreak === 0
                          ? minMovesEmpty(cfg) <= clearMove
                          : (!prevEmpty || minMovesEmpty(cfg) <= clearMove - minMove);
                        if (emptyPossible && score === Math.min(Number.MAX_SAFE_INTEGER, baseScore + SCORING.boardClear)) return true;
                      }
                    }
                    if (nextCleared + planeCells <= effectiveMaxClear) {
                      const tryNonEmpty = () => {
                        if (score < Number.MAX_SAFE_INTEGER && baseScore + minMoreScore + minRequiredBonus > score) return false;
                        const nonEmptyMinMove = Math.max(stepMinMove, Math.ceil((nextCleared + 1) / maxCells));
                        return nonEmptyMinMove + 1 <= clearMove &&
                          search(nonEmptyMinMove, nextCleared, s, false, baseBonus, nextCount, nonEmptyTrig);
                      };
                      const tryEmpty = () => {
                        if (cfg.maxTriggerContained <= 0 || (useTriggerMask && emptyTrig === 0n)) return false;
                        if (score < Number.MAX_SAFE_INTEGER && baseScore + SCORING.boardClear + minMoreScore + minRequiredBonus > score) return false;
                        let emptyMinMove = prevStreak === 0
                          ? Math.max(firstClearMoves, minMovesEmpty(cfg))
                          : (prevEmpty ? Math.max(stepMinMove, minMove + minMovesEmpty(cfg)) : stepMinMove);
                        while (emptyMinMove <= clearMove && (useTriggerMask
                          ? !canMatchTriggerMask(emptyMinMove - nextCount, nextCleared, emptyTrig)
                          : !canPlaceExactCells(emptyMinMove, nextCleared))) emptyMinMove++;
                        return emptyMinMove + Math.max(firstClearMoves, SCORING.comboGrace + 1) <= clearMove &&
                          search(emptyMinMove, nextCleared, s, true, baseBonus + SCORING.boardClear, nextCount, emptyTrig);
                      };
                      if (mustBeEmpty) {
                        if (tryEmpty()) return true;
                        if (exhausted) return false;
                        if (tryNonEmpty()) return true;
                        if (exhausted) return false;
                      } else {
                        if (tryNonEmpty()) return true;
                        if (exhausted) return false;
                        if (tryEmpty()) return true;
                        if (exhausted) return false;
                      }
                    }
                  }
                }
                failed.set(key, minMove);
                return false;
              };
              const found = search(0, 0, 0, false, 0, 0, 1n);
              return found ? true : exhausted ? null : false;
            };
            let exactVerdict = null;
            if (clearMove === firstClearMoves ||
                (streak === 1 && clearMove <= firstClearMoves + SCORING.comboGrace) ||
                (streak <= 1 && score < minTwoClearScore)) {
              if (!matchesOneClear()) return false;
              exactVerdict = true;
            } else if (effectiveMaxClear <= 512) {
              exactVerdict = isExactClearScoreReachable(false);
              if (exactVerdict === false) return false;
              if (exactVerdict === true && clearMove <= 14) {
                const trigVerdict = isExactClearScoreReachable(true);
                if (trigVerdict === false) return false;
              }
            }
            if (exactVerdict === null) {
              const maxClears = Math.min(clearMove - firstClearMoves + 1, Math.floor(maxClearPlaceable / planeCells));
              let maxClearScore;
              if (maxClearPlaceable <= 240 && maxClears <= 15) {
                const dp = new Array(maxClearPlaceable + 1).fill(0);
                for (let s = 1; s <= maxClears; s++) {
                  for (let cap = maxClearPlaceable; cap >= planeCells; cap--) {
                    let best = dp[cap];
                    for (const cfg of singleClearConfigs) {
                      if (cfg.cleared > cap) continue;
                      const gain = planeScore(cfg.p, s, this.size) + SCORING.crossAxisBonus[cfg.axes] * s + SCORING.boardClear;
                      const cand = dp[cap - cfg.cleared] + gain;
                      if (cand > best) best = cand;
                    }
                    dp[cap] = best;
                  }
                }
                maxClearScore = Math.min(Number.MAX_SAFE_INTEGER, maxPlaceable * SCORING.perCell + dp[maxClearPlaceable]);
              } else {
                let pMax = 1;
                for (let p = 2; p <= maxPlanesPerMove; p++) {
                  if (minCellsForPlanes[p] <= maxClearPlaceable) pMax = p;
                }
                const maxPlaneTotal = 3 * planeCells * pMax * pMax * maxClears * (maxClears + 3);
                const maxCrossTotal = SCORING.crossAxisBonus[Math.min(3, pMax)] * (maxClears * (maxClears + 1) / 2);
                const maxExtras = maxCrossTotal + maxClears * SCORING.boardClear;
                maxClearScore = Math.min(Number.MAX_SAFE_INTEGER,
                  maxPlaceable * SCORING.perCell + maxPlaneTotal + maxExtras);
              }
              if (score > maxClearScore) return false;
            }
          } else if (score !== occupiedPoints || !canPlaceExactCells(moves, occupied)) return false;
          return true;
        })();
        if (reachCache.size >= 512) reachCache.delete(reachCache.keys().next().value);
        reachCache.set(reachKey, scoreReachable);
      }
      if (!scoreReachable) return false;
      const fp = fullPlanes(snap.board, this.size);
      if (fp.x.length || fp.y.length || fp.z.length) return false;

      const tray = [];
      const seenColors = new Set();
      for (const item of snap.tray) {
        if (item === null) {
          tray.push(null);
          continue;
        }
        if (!item || typeof item !== 'object' || Array.isArray(item) ||
            !Number.isInteger(item.color) || item.color < 1 || item.color > COLORS ||
            seenColors.has(item.color)) return false;
        seenColors.add(item.color);
        const shape = this.shapes.find(s => s.id === item.shapeId);
        const pose = shape && shape.orientations.find(o => o.key === item.rotKey);
        if (!pose) return false;
        tray.push(trayPiece(shape, item.color, pose));
      }
      if (moves === 1) {
        const n = this.size;
        let boardColor = 0, minX = n, minY = n, minZ = n;
        const occCoords = [];
        for (let i = 0; i < snap.board.length; i++) {
          const c = snap.board[i];
          if (!c) continue;
          if (!boardColor) boardColor = c;
          else if (c !== boardColor) return false;
          const coord = coordsOf(i, n);
          occCoords.push(coord);
          if (coord[0] < minX) minX = coord[0];
          if (coord[1] < minY) minY = coord[1];
          if (coord[2] < minZ) minZ = coord[2];
        }
        if (!occCoords.length || seenColors.has(boardColor)) return false;
        const boardKey = occCoords.map(([x, y, z]) => `${x - minX},${y - minY},${z - minZ}`).join(';');
        if (!modeCfg.validOrientationKeys.has(boardKey)) return false;
      }

      Object.assign(this, { board: snap.board.slice(), tray, score, streak, movesSinceClear, moves, placedThisRound, allowRotate });
      this.over = this.moves >= Number.MAX_SAFE_INTEGER || !this.tray.some((_, slot) => this.pieceFits(slot));
      return true;
    }

    deal(count = this.traySize, kept = []) {
      const need = Math.min(this.perRound, count + kept.length);
      const colors = Array.from({ length: COLORS }, (_, i) => i + 1)
        .filter(c => !kept.some(p => p.color === c));
      const pickColor = () => colors.splice(Math.floor(this.rng() * colors.length), 1)[0];

      if (!this.allowRotate) {
        const pickPose = shape => shape.orientations[Math.floor(this.rng() * shape.orientations.length)];
        const rollFixed = pool => Array.from({ length: count }, () => {
          const shape = randomShape(this.rng, this.weights, pool);
          const pose = pickPose(shape);
          return { shape, pose, cells: pose.cells, w: pose.w, h: pose.h, d: pose.d, rotKey: pose.key };
        });
        const fitsFixed = item => fitsAnywhere(this.board, item, this.size, false);
        const fairFixed = fresh => somePlaceable(this.board, kept.concat(fresh), need, 1400, false);

        let fresh = rollFixed(this.shapes);
        let accepted = false;
        if (this.fairDeal) {
          for (let attempt = 0; attempt < 6; attempt++) {
            if (attempt) fresh = rollFixed(this.shapes);
            if (fairFixed(fresh)) { accepted = true; break; }
          }
        } else {
          accepted = kept.some(fitsFixed) || fresh.some(fitsFixed);
        }
        if (!accepted) {
          const fittingShapes = this.shapes.filter(shape => fitsAnywhere(this.board, shape, this.size, true));
          const pickFittingItem = shape => {
            const good = shape.orientations.filter(pose => fitsAnywhere(this.board, pose, this.size, false));
            const pose = good[Math.floor(this.rng() * good.length)];
            return { shape, pose, cells: pose.cells, w: pose.w, h: pose.h, d: pose.d, rotKey: pose.key };
          };
          if (fittingShapes.length) {
            fresh = Array.from({ length: count }, () => pickFittingItem(randomShape(this.rng, this.weights, fittingShapes)));
            if (this.fairDeal && !fairFixed(fresh)) {
              const smallest = fittingShapes.reduce((a, b) => a.cells.length <= b.cells.length ? a : b);
              for (let i = fresh.length - 1; i >= 0; i--) {
                fresh[i] = pickFittingItem(smallest);
                if (fairFixed(fresh)) break;
              }
            }
          }
        }
        return fresh.map(item => trayPiece(item.shape, pickColor(), item.pose));
      }

      const roll = pool => Array.from({ length: count }, () => randomShape(this.rng, this.weights, pool));
      const keptShapes = kept.map(p => p.shape);
      const fair = fresh => somePlaceable(this.board, keptShapes.concat(fresh), need, 1400, true);
      const fits = shape => fitsAnywhere(this.board, shape, this.size, true);
      let fresh = roll(this.shapes);
      let accepted = false;
      if (this.fairDeal) {
        for (let attempt = 0; attempt < 3; attempt++) {
          if (attempt) fresh = roll(this.shapes);
          if (fair(fresh)) { accepted = true; break; }
        }
      } else {
        accepted = keptShapes.some(fits) || fresh.some(fits);
      }
      if (!accepted) {
        const fitting = this.shapes.filter(fits);
        if (fitting.length) {
          fresh = roll(fitting);
          if (this.fairDeal && !fair(fresh)) {
            // Replace one piece at a time: smaller companions can fill gaps or
            // complete a plane that opens space for the other pieces.
            const smallest = fitting.reduce((a, b) => a.cells.length <= b.cells.length ? a : b);
            for (let i = fresh.length - 1; i >= 0; i--) {
              fresh[i] = smallest;
              if (fair(fresh)) break;
            }
          }
        }
      }
      return fresh.map(shape => {
        const pose = shape.orientations[Math.floor(this.rng() * shape.orientations.length)];
        return trayPiece(shape, pickColor(), pose);
      });
    }

    pieceAt(slot) {
      return Number.isInteger(slot) ? this.tray[slot] || null : null;
    }

    rotateTrayPiece(slot, axis, steps = 1) {
      if (!this.allowRotate) return null;
      const piece = this.pieceAt(slot);
      if (!piece) return null;
      const next = rotateCells(piece.cells, axis, steps);
      const pose = piece.shape.orientations.find(o => o.key === next.key);
      Object.assign(piece, trayPiece(piece.shape, piece.color, pose));
      return piece;
    }

    rotateAllTrayPieces(axis, steps = 1) {
      if (!this.allowRotate) return [];
      const rotatedSlots = [];
      for (let i = 0; i < this.tray.length; i++) {
        if (this.tray[i] && this.rotateTrayPiece(i, axis, steps)) {
          rotatedSlots.push(i);
        }
      }
      return rotatedSlots;
    }

    pieceFits(slot) {
      const piece = this.pieceAt(slot);
      if (!piece) return false;
      return fitsAnywhere(this.board, this.allowRotate ? piece.shape : piece, this.size, this.allowRotate);
    }

    pieceFitsCurrent(slot) {
      const piece = this.pieceAt(slot);
      return !!piece && fitsAnywhere(this.board, piece, this.size, false);
    }

    findAnyPlacement(slot) {
      const piece = this.pieceAt(slot);
      if (!piece) return null;
      const poses = piece.shape.orientations;
      const current = poses.find(o => o.key === piece.rotKey);
      if (!this.allowRotate) return firstPlacement(this.board, [current], this.size);
      return firstPlacement(this.board, [current, ...poses.filter(o => o !== current)], this.size);
    }

    place(slot, ox, oy, oz) {
      const piece = this.pieceAt(slot);
      if (this.over || this.moves >= Number.MAX_SAFE_INTEGER || !piece) return null;
      const preview = previewPlacement(this.board, piece, ox, oy, oz);
      if (!preview) return null;

      const { x, y, z, planeCount, axisCount, placedCells: placed } = preview;
      for (const i of placed) this.board[i] = piece.color;
      const cleared = preview.cells.map(index => {
        const [x, y, z] = coordsOf(index, this.size);
        const color = this.board[index];
        this.board[index] = 0;
        return { index, x, y, z, color };
      });

      const prevStreak = this.streak;
      if (planeCount) {
        this.streak++;
        this.movesSinceClear = 0;
      } else if (++this.movesSinceClear >= SCORING.comboGrace) {
        this.streak = 0;
      }
      const boardCleared = planeCount > 0 && this.board.every(v => !v);
      const placePoints = SCORING.perCell * placed.length;
      const planeBonus = planeScore(planeCount, this.streak, this.size);
      const crossBonus = SCORING.crossAxisBonus[axisCount] * this.streak;
      const clearBonus = boardCleared ? SCORING.boardClear : 0;
      const points = placePoints + planeBonus + crossBonus + clearBonus;
      this.score = Math.min(Number.MAX_SAFE_INTEGER, this.score + points);
      this.moves++;
      this.tray[slot] = null;
      this.placedThisRound++;

      const dealt = this.tray.every(p => !p) || (this.refill === 'keep' && this.placedThisRound >= this.perRound);
      const dealtSlots = [], keptMoves = [];
      if (dealt) {
        const kept = [];
        this.tray.forEach((p, from) => {
          if (p) { keptMoves.push({ from, to: kept.length }); kept.push(p); }
        });
        this.tray = kept.concat(this.deal(this.traySize - kept.length, kept));
        for (let i = kept.length; i < this.traySize; i++) dealtSlots.push(i);
        this.placedThisRound = 0;
      }
      this.over = this.moves >= Number.MAX_SAFE_INTEGER || !this.tray.some((_, slot) => this.pieceFits(slot));
      const { shape, color, cells, w, h, d } = piece;
      return {
        slot, ox, oy, oz, color, shape, cells, w, h, d, placed, planes: { x, y, z },
        planeCount, axisCount, cleared, points, placePoints, planeBonus, crossBonus, clearBonus,
        streak: this.streak, prevStreak, streakLost: prevStreak > 0 && this.streak === 0,
        multiplier: streakMultiplier(this.streak),
        graceLeft: this.streak > 0 ? Math.max(0, SCORING.comboGrace - this.movesSinceClear) : 0,
        boardCleared, dealt, dealtSlots, keptMoves, over: this.over
      };
    }
  }

  const api = {
    SIZE, COLORS, SCORING, SHAPES, WEIGHTS, MODES, Game, makeRng, randomShape, idx, coordsOf,
    sizeOf, createBoard, rotateCells, allOrientations3D, canPlace, fitsAnywhere, fullPlanes,
    cellsOfPlanes, layerFillCounts, nearFullPlanes, previewPlacement, placeAndClear,
    somePlaceable, allPlaceable, planeScore, streakMultiplier
  };
  root.TBCore = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof globalThis !== 'undefined' ? globalThis : this);
