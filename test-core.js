'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const { performance } = require('node:perf_hooks');
const core = require('./game-core');
const {
  Game, MODES, SCORING, idx, coordsOf, sizeOf, createBoard, rotateCells, allOrientations3D,
  fullPlanes, layerFillCounts, nearFullPlanes, cellsOfPlanes, canPlace, fitsAnywhere, previewPlacement,
  placeAndClear, somePlaceable, allPlaceable, makeRng, planeScore, streakMultiplier
} = core;

const axes = ['x', 'y', 'z'];
const byName = name => MODES.advanced.shapes.find(shape => shape.name === name);
const single = byName('Single');
let passed = 0;
function test(name, fn) {
  fn();
  passed++;
  console.log('ok - ' + name);
}

function piece(shape, color = 4, pose = shape.orientations[0]) {
  const { cells, w, h, d, key } = pose;
  return { shape, color, cells, w, h, d, rotKey: key };
}

function boardFrom(n, colorAt) {
  return createBoard(n).map((_, i) => colorAt(...coordsOf(i, n)));
}

function sorted(indices) {
  return [...indices].sort((a, b) => a - b);
}

test('CommonJS and browser global exports load without a DOM', () => {
  assert.equal(globalThis.TBCore, core);
  const browser = {};
  vm.runInNewContext(fs.readFileSync(require.resolve('./game-core'), 'utf8'), browser);
  assert.equal(new browser.TBCore.Game().board.length, 64);
});

test('coordinates round-trip every voxel, x first, then z, then y', () => {
  for (const n of [1, 2, 4, 5, 6]) {
    const board = createBoard(n);
    assert.deepEqual(board, Array(n ** 3).fill(0));
    assert.equal(sizeOf(board), n);
    for (let i = 0; i < board.length; i++) assert.equal(idx(...coordsOf(i, n), n), i);
    assert.equal(idx(n - 1, n - 1, n - 1, n), n ** 3 - 1);
  }
  assert.equal(idx(2, 1, 3, 5), 42);
  assert.equal(core.COLORS, 7);
});

test('signed quarter turns have the specified direction, bounds and canonical order', () => {
  const cells = [[0,0,0], [1,2,3], [3,0,1]];
  const keys = {
    x: '1,0,2;3,2,0;0,3,0',
    y: '1,0,0;0,0,3;3,2,2',
    z: '2,0,0;0,1,3;2,3,1'
  };
  const zero = rotateCells(cells, 'x', 0);
  for (const axis of axes) {
    const once = rotateCells(cells, axis);
    assert.equal(once.key, keys[axis]);
    assert.deepEqual(rotateCells(once.cells, axis, -1), zero);
    assert.deepEqual(rotateCells(cells, axis, -3), once);
    assert.deepEqual(rotateCells(cells, axis, 5), once);
    let pose = zero;
    for (let i = 0; i < 4; i++) pose = rotateCells(pose.cells, axis);
    assert.deepEqual(pose, zero);
    assert.equal(once.w, Math.max(...once.cells.map(c => c[0])) + 1);
    assert.equal(once.h, Math.max(...once.cells.map(c => c[1])) + 1);
    assert.equal(once.d, Math.max(...once.cells.map(c => c[2])) + 1);
  }
  assert.deepEqual(cells, [[0,0,0], [1,2,3], [3,0,1]]);
  assert.throws(() => rotateCells(cells, 'w'), RangeError);
});

test('polycubes are connected, distinct under physical rotations, and include a chiral pair', () => {
  const families = new Set();
  for (const shape of MODES.advanced.shapes) {
    const { orientations, cells } = shape;
    const set = new Set(orientations.map(p => p.key));
    assert.equal(set.size, orientations.length);
    assert.ok(set.size <= 24 && 24 % set.size === 0);
    const family = [...set].sort()[0];
    assert.ok(!families.has(family), shape.name);
    families.add(family);
    for (const pose of orientations) {
      for (const turn of axes) assert.ok(set.has(rotateCells(pose.cells, turn).key));
    }
    const reachable = new Set([cells[0]]);
    for (const cell of reachable) {
      for (const other of cells) {
        const distance = cell.reduce((d, v, i) => d + Math.abs(v - other[i]), 0);
        if (distance === 1) reachable.add(other);
      }
    }
    assert.equal(reachable.size, cells.length);
    assert.equal(new Set(cells.map(c => c.join(','))).size, cells.length);
  }
  assert.equal(byName('Mini Cube').orientations.length, 1);
  assert.equal(byName('Domino').orientations.length, 3);
  assert.equal(byName('Corner Tripod').orientations.length, 8);
  assert.equal(byName('Branch').orientations.length, 24);
  const right = byName('Right Twist'), left = byName('Left Twist');
  const rightKeys = new Set(right.orientations.map(p => p.key));
  assert.equal(rightKeys.size, 12);
  for (const p of left.orientations) assert.ok(!rightKeys.has(p.key));
  const reflected = allOrientations3D(right.cells.map(([x, y, z]) => [-x, y, z]));
  assert.deepEqual(new Set(reflected.map(p => p.key)), new Set(left.orientations.map(p => p.key)));
});

test('every axis clears independently and intersecting planes share one clear per voxel', () => {
  for (const n of [4, 5]) {
    for (const mask of [0, 1, 2, 4, 3, 5, 6, 7]) {
      const expected = { x: mask & 1 ? [0, 2] : [], y: mask & 2 ? [1] : [], z: mask & 4 ? [n - 1] : [] };
      const board = boardFrom(n, (x, y, z) => expected.x.includes(x) || expected.y.includes(y) || expected.z.includes(z) ? 6 : 0);
      assert.deepEqual(fullPlanes(board), expected);
      const occupied = board.flatMap((v, i) => v ? [i] : []);
      assert.deepEqual(sorted(cellsOfPlanes(expected, n)), occupied);
      const counts = layerFillCounts(board);
      for (const [j, axis] of axes.entries())
        for (let p = 0; p < n; p++)
          assert.equal(counts[axis][p], occupied.filter(i => coordsOf(i, n)[j] === p).length);
    }
  }
});

test('near-full planes report exact holes on all three axes, closest to completion first', () => {
  for (const n of [4, 5]) {
    const board = boardFrom(n, (x, y, z) => x === 3 || y === 1 || z === 2 ? 4 : 0);
    for (const cell of [[3, 1, 0], [3, 2, 2], [0, 0, 2]]) board[idx(...cell, n)] = 0;
    const total = n * n;
    const expected = [
      { axis: 'y', index: 1, total, filled: total - 1, missing: 1, missingCells: [[3, 1, 0]] },
      { axis: 'x', index: 3, total, filled: total - 2, missing: 2, missingCells: [[3, 1, 0], [3, 2, 2]] },
      { axis: 'z', index: 2, total, filled: total - 2, missing: 2, missingCells: [[0, 0, 2], [3, 2, 2]] }
    ];
    assert.deepEqual(nearFullPlanes(board, n), expected);
    assert.deepEqual(nearFullPlanes(board, n, 1), expected.slice(0, 1));
    assert.deepEqual(nearFullPlanes(board, n, 0), []);
    assert.deepEqual(nearFullPlanes(board.fill(1), n), []);
  }
});

test('preview, placement and simulation agree on all three intersecting planes and preserve color', () => {
  const game = new Game(makeRng(1));
  const n = game.size, move = [2, 1, 3];
  game.board = boardFrom(n, (x, y, z) => x === 2 || y === 1 || z === 3 ? 5 : 0);
  const hole = idx(...move, n);
  game.board[hole] = 0;
  game.tray[0] = piece(single, 7);
  const before = game.board.slice();
  const preview = previewPlacement(game.board, game.tray[0], ...move);
  assert.deepEqual([preview.x, preview.y, preview.z], [[2], [1], [3]]);
  assert.equal(preview.cells.length, 3 * n ** 2 - 3 * n + 1);
  assert.equal(preview.planeCount, 3);
  assert.equal(preview.axisCount, 3);
  assert.deepEqual(preview.placedCells, [hole]);
  const after = placeAndClear(game.board, game.tray[0], ...move);
  assert.deepEqual(game.board, before);
  const result = game.place(0, ...move);
  assert.deepEqual(result.planes, { x: [2], y: [1], z: [3] });
  assert.equal(result.shape, single);
  assert.deepEqual(result.cells, single.cells);
  assert.deepEqual([result.slot, result.ox, result.oy, result.oz], [0, ...move]);
  assert.deepEqual([result.w, result.h, result.d, result.color], [1, 1, 1, 7]);
  assert.deepEqual(result.placed, [hole]);
  assert.deepEqual(result.cleared.map(c => c.index), preview.cells);
  for (const c of result.cleared) {
    assert.deepEqual([c.x, c.y, c.z], coordsOf(c.index, n));
    assert.equal(c.color, c.index === hole ? 7 : 5);
  }
  assert.deepEqual(game.board, after);
  assert.deepEqual(after, createBoard(n));
  assert.equal(result.planeBonus, 12 * 16 * 9);
  assert.equal(result.crossBonus, 800);
  assert.equal(result.boardCleared, true);
  assert.equal(result.clearBonus, 1000);
  assert.equal(result.placePoints, 2);
  assert.equal(result.points, 3530);
  assert.equal(game.score, result.points);
  assert.equal(game.moves, 1);
});

test('invalid moves are atomic and bare cells, base shapes and dock poses all place', () => {
  const game = new Game(makeRng(2));
  const shape = byName('Three Bar');
  const dock = piece(shape, 7);
  game.tray[0] = dock;
  const snapshot = JSON.stringify(game);
  for (const args of [[-1,0,0], [2,0,0], [0,0,4], [0,4,0], [0,1.5,0], [0,NaN,0], [0,0]]) {
    assert.equal(previewPlacement(game.board, dock, ...args), null);
    assert.equal(game.place(0, ...args), null);
  }
  assert.equal(game.place(42, 0, 0, 0), null);
  assert.equal(game.rotateTrayPiece('map', 'x'), null);
  assert.equal(JSON.stringify(game), snapshot);
  for (const p of [dock, shape, { cells: shape.cells }]) {
    assert.ok(canPlace(game.board, p, 1, 2, 3));
    assert.ok(!canPlace(game.board, p, 2, 2, 3));
  }
  const after = placeAndClear(game.board, dock, 1, 2, 3);
  const result = game.place(0, 1, 2, 3);
  assert.deepEqual(game.board, after);
  assert.equal(result.points, 6);
  assert.ok(result.placed.every(i => game.board[i] === 7));
  assert.equal(result.boardCleared, false);
  assert.deepEqual(result.dealtSlots, []);
  assert.equal(previewPlacement(game.board, dock, 1, 2, 3), null);
  assert.equal(placeAndClear(game.board, dock, 1, 2, 3), null);
  assert.equal(game.place(0, 0, 0, 0), null);
});

test('all rotations participate in hints, fit checks and bounded order-sensitive searches', () => {
  const game = new Game(makeRng(3));
  const bar = byName('Four Bar'), n = game.size;
  game.board = boardFrom(n, (x, y, z) => x === 1 && z === 2 ? 0 : 1);
  game.tray[0] = piece(bar);
  assert.ok(game.pieceFits(0));
  assert.ok(!game.pieceFitsCurrent(0));
  assert.ok(!fitsAnywhere(game.board, bar, n, false));
  const hint = game.findAnyPlacement(0);
  assert.deepEqual([hint.ox, hint.oy, hint.oz], [1, 0, 2]);
  assert.ok(canPlace(game.board, hint.orientation, hint.ox, hint.oy, hint.oz));
  assert.ok(allPlaceable(game.board, [bar]));
  assert.ok(allPlaceable(game.board, [{ cells: bar.cells }]));
  const rotated = game.rotateTrayPiece(0, 'z');
  assert.equal(rotated.rotKey, hint.orientation.key);
  assert.deepEqual([rotated.w, rotated.h, rotated.d], [1, 4, 1]);
  assert.ok(game.pieceFitsCurrent(0));
  assert.equal(game.rotateTrayPiece(99, 'x'), null);
  assert.equal(game.pieceFits(99), false);
  assert.equal(game.findAnyPlacement(99), null);

  // The singleton must fill the last hole and clear planes before the cube can fit.
  const board = createBoard(2).fill(1);
  board[0] = 0;
  const before = board.slice();
  const cube = byName('Mini Cube');
  assert.ok(allPlaceable(board, [cube, single]));
  assert.ok(somePlaceable(board, [cube, single, cube], 2));
  assert.ok(!allPlaceable(board, [cube, single], 0));
  assert.ok(!allPlaceable(board, [cube]));
  assert.ok(somePlaceable(board, [cube], 0));
  assert.ok(allPlaceable(board, []));
  assert.deepEqual(board, before);
});

test('plane score scales with area, simultaneous clears and combo grace', () => {
  assert.deepEqual([0, 1, 2, 3, 4].map(streakMultiplier), [1, 1, 1.5, 2, 2.5]);
  assert.equal(planeScore(1, 0, 5), 300);
  const game = new Game(makeRng(4), { mode: 'advanced' });
  const n = game.size;
  function play(xWall, floor) {
    game.board = boardFrom(n, (x, y, z) => (xWall && x === 0) || (floor && y === 0) || (x === 3 && y === 3 && z === 3) ? 1 : 0);
    game.board[0] = 0;
    const slot = game.tray.findIndex(p => p);
    game.tray[slot] = piece(single);
    return game.place(slot, 0, 0, 0);
  }
  function checkStreak(result, prev, current, lost, multiplier, grace) {
    assert.deepEqual([result.prevStreak, result.streak, result.streakLost, result.multiplier, result.graceLeft],
      [prev, current, lost, multiplier, grace]);
  }
  checkStreak(play(false, false), 0, 0, false, 1, 0);
  const first = play(true, false);
  assert.deepEqual([first.streak, first.planeBonus, first.crossBonus, first.clearBonus], [1, 300, 0, 0]);
  checkStreak(first, 0, 1, false, 1, 3);
  checkStreak(play(false, false), 1, 1, false, 1, 2);
  checkStreak(play(false, false), 1, 1, false, 1, 1);
  const combo = play(true, true);
  assert.deepEqual([combo.streak, combo.planeBonus, combo.crossBonus, combo.clearBonus], [2, 1800, 500, 0]);
  checkStreak(combo, 1, 2, false, 1.5, SCORING.comboGrace);
  checkStreak(play(false, false), 2, 2, false, 1.5, 2);
  checkStreak(play(false, false), 2, 2, false, 1.5, 1);
  checkStreak(play(false, false), 2, 0, true, 1, 0);
  checkStreak(play(false, false), 0, 0, false, 1, 0);
  checkStreak(play(false, true), 0, 1, false, 1, 3);
});

test('mode rules, randomized opening poses, replay, all/keep refills and reset', () => {
  const modes = [['normal', 4, 3, 'all', 3], ['advanced', 5, 4, 'all', 4], ['hard', 5, 4, 'keep', 3]];
  for (const [mode, n, slots, refill, turns] of modes) {
    const game = new Game(makeRng(999), { mode });
    assert.deepEqual(game.tray, new Game(makeRng(999), { mode }).tray);
    assert.deepEqual([game.size, game.traySize, game.refill, game.perRound], [n, slots, refill, turns]);
    let varied = false;
    for (let i = 0; i < 16; i++) {
      const tray = game.deal();
      assert.equal(new Set(tray.map(p => p.color)).size, slots);
      assert.ok(somePlaceable(game.board, tray, turns));
      for (const p of tray) {
        assert.ok(p.color >= 1 && p.color <= core.COLORS);
        assert.ok(p.shape.orientations.some(o => o.key === p.rotKey && o.cells === p.cells));
        if (p.rotKey !== p.shape.key) varied = true;
      }
    }
    assert.ok(varied);
    const kept = game.tray[slots - 1];
    game.rotateTrayPiece(slots - 1, 'y');
    const key = kept.rotKey;
    let result;
    for (let i = 0; i < turns; i++) {
      game.tray[i] = piece(single);
      result = game.place(i, i, 0, 0);
      assert.equal(result.dealt, i === turns - 1);
      if (!result.dealt) assert.equal(game.tray[i], null);
    }
    if (refill === 'keep') {
      assert.equal(game.tray[0], kept);
      assert.equal(game.tray[0].rotKey, key);
      assert.deepEqual(result.keptMoves, [{ from: 3, to: 0 }]);
      assert.deepEqual(result.dealtSlots, [1, 2, 3]);
    } else {
      assert.deepEqual(result.keptMoves, []);
      assert.deepEqual(result.dealtSlots, Array.from({ length: slots }, (_, i) => i));
    }
    assert.equal(new Set(game.tray.map(p => p.color)).size, slots);
    assert.equal(game.placedThisRound, 0);
    game.reset();
    assert.deepEqual(game.board, createBoard(n));
    assert.deepEqual([game.score, game.moves, game.streak, game.movesSinceClear, game.over], [0, 0, 0, 0, false]);
    assert.equal(game.tray.length, slots);
  }
});

test('hard snapshot resumes a partly used tray, its streak, and its next keep refill', () => {
  const game = new Game(makeRng(531), { mode: 'hard' });
  game.board = boardFrom(game.size, (x, y, z) => y === 0 && (x !== 0 || z !== 0) ? 5 : 0);
  // Four five-bars and two dominoes can build this floor in two full rounds.
  game.moves = game.movesSinceClear = 6;
  game.score = 24 * SCORING.perCell;
  game.tray[0] = piece(single, game.tray[0].color);
  assert.equal(game.place(0, 0, 0, 0).planeCount, 1);
  game.rotateAllTrayPieces('z', -1);
  assert.ok(game.place(2, 0, 0, 0));
  const snap = JSON.parse(JSON.stringify(game.exportState()));
  assert.equal(snap.v, 1);
  assert.deepEqual(snap.tray.map(p => p === null), [true, false, true, false]);
  assert.deepEqual([snap.moves, snap.placedThisRound, snap.streak, snap.movesSinceClear], [8, 2, 1, 1]);

  const restored = new Game(makeRng(90), { mode: 'hard' });
  assert.equal(restored.importState(snap), true);
  assert.deepEqual(restored.exportState(), snap);
  assert.deepEqual(restored.tray, game.tray);
  const kept = restored.tray[3];
  const exported = restored.exportState();
  for (const copy of [snap, exported]) {
    copy.board.fill(7);
    copy.tray[1].rotKey = 'changed';
    copy.tray[3] = null;
  }
  assert.deepEqual(restored.exportState(), game.exportState());
  const hint = restored.findAnyPlacement(1);
  assert.equal(hint.orientation.key, restored.tray[1].rotKey);
  const result = restored.place(1, hint.ox, hint.oy, hint.oz);
  assert.deepEqual(result.keptMoves, [{ from: 3, to: 0 }]);
  assert.equal(restored.tray[0], kept);
  assert.equal(restored.placedThisRound, 0);
});

test('fixed snapshot preserves exact poses and derives game over using the restored rotation setting', () => {
  const fixed = new Game(makeRng(605), { mode: 'fixed' });
  const bar = fixed.shapes.find(shape => shape.name === 'Three Bar');
  const vertical = bar.orientations.find(p => p.h === 3);
  const horizontal = bar.orientations.find(p => p.w === 3);
  fixed.board = boardFrom(fixed.size, (x, y, z) => x === 0 && z === 0 ? 0 : (x + y + z) % 2);
  fixed.tray = [piece(bar, 7, vertical), piece(bar, 2, horizontal), null];
  const filled = fixed.board.filter(Boolean).length;
  fixed.moves = fixed.movesSinceClear = 10;
  fixed.placedThisRound = 1;
  fixed.score = filled * SCORING.perCell;
  const snap = JSON.parse(JSON.stringify(fixed.exportState()));
  const restored = new Game(makeRng(30), { mode: 'fixed', allowRotate: true });
  assert.equal(restored.importState({ ...snap, over: true }), true);
  assert.deepEqual(restored.exportState(), snap);
  assert.equal(restored.tray[0].cells, vertical.cells);
  assert.equal(restored.tray[1].cells, horizontal.cells);
  assert.deepEqual(restored.rotateAllTrayPieces('x', -1), []);
  assert.equal(restored.pieceFits(0), true);
  assert.equal(restored.pieceFits(1), false);

  snap.tray[0] = null;
  snap.moves = snap.movesSinceClear = 11;
  snap.board[idx(2, 0, 0, fixed.size)] = 2;
  snap.placedThisRound = 2;
  snap.score = (filled + 1) * SCORING.perCell;
  assert.equal(restored.importState(snap), true);
  assert.equal(restored.over, true);
  assert.equal(restored.importState({ ...snap, allowRotate: true }), true);
  assert.equal(restored.over, false);
});

test('invalid snapshots leave every field and existing tray piece untouched', () => {
  const live = new Game(makeRng(703));
  const before = live.exportState();
  const fields = { ...live }, pieces = live.tray.slice();
  const snap = new Game(makeRng(1703)).exportState();
  snap.moves = live.perRound * 2;
  snap.movesSinceClear = snap.moves;
  snap.board.fill(4, 0, snap.moves);
  snap.score = snap.moves * SCORING.perCell;
  assert.ok(new Game(makeRng(1703)).importState(snap));
  function reject(candidate) {
    assert.equal(live.importState(candidate), false);
    assert.deepEqual(live.exportState(), before);
    for (const key of Object.keys(fields)) assert.equal(live[key], fields[key], key);
    pieces.forEach((p, i) => assert.equal(live.tray[i], p));
  }
  for (const bad of [null, false, [], {}, { ...snap, v: 2 }, { ...snap, mode: 'fixed' },
    { ...snap, size: 5 }, { ...snap, allowRotate: 1 }, { ...snap, over: undefined },
    { ...snap, board: {} }, { ...snap, board: snap.board.slice(1) },
    { ...snap, tray: {} }, { ...snap, tray: snap.tray.slice(1) }]) reject(bad);
  for (const key of ['score', 'streak', 'movesSinceClear', 'moves', 'placedThisRound']) {
    for (const bad of [NaN, Infinity, 1e100, -1, 1.5, '2', undefined]) reject({ ...snap, [key]: bad });
  }
  reject({ ...snap, placedThisRound: 99 });
  reject({ ...snap, placedThisRound: 2 });
  reject({ ...snap, tray: [null, null, snap.tray[2]] });
  reject({ ...snap, placedThisRound: live.perRound, tray: snap.tray.map(() => null) });
  for (const movesSinceClear of [SCORING.comboGrace, SCORING.comboGrace + 1]) {
    reject({ ...snap, streak: 1, movesSinceClear });
  }
  for (const bad of [-1, core.COLORS + 1, 1.5, '1', null, NaN]) {
    reject({ ...snap, board: [...snap.board.slice(0, -1), bad] });
  }
  const item = snap.tray[2];
  for (const bad of [undefined, false, [], {}, { ...item, shapeId: byName('Five Bar').id },
    { ...item, rotKey: 'unknown' }, { ...item, color: 0 }, { ...item, color: core.COLORS + 1 },
    { ...item, color: 1.5 }, { ...item, color: '1' }]) {
    reject({ ...snap, tray: [snap.tray[0], snap.tray[1], bad] });
  }
  const sparseBoard = snap.board.slice(), sparseTray = snap.tray.slice();
  delete sparseBoard[1];
  delete sparseTray[2];
  reject({ ...snap, board: sparseBoard });
  reject({ ...snap, tray: sparseTray });

  const game = new Game(makeRng(1704));
  game.tray[0] = piece(byName('Four Bar'));
  const { placed } = game.place(0, 0, 0, 0);
  const oneMove = game.exportState();
  assert.deepEqual([oneMove.moves, oneMove.movesSinceClear, oneMove.score], [1, 1, 8]);
  assert.ok(game.importState(oneMove));
  for (const missing of [1, 4]) {
    const board = oneMove.board.slice();
    for (const i of placed.slice(0, missing)) board[i] = 0;
    reject({ ...oneMove, board });
  }
  for (const axis of axes) {
    const board = oneMove.board.slice();
    const planes = { x: [], y: [], z: [] };
    planes[axis].push(1);
    for (const index of cellsOfPlanes(planes, game.size)) board[index] = 1;
    reject({ ...oneMove, board });
  }
  reject({ ...oneMove, score: 0 });
  reject({ ...oneMove, streak: 1, movesSinceClear: 1 });
});

test('a claimed clear needs enough cells by the clear move and at least one plane bonus', () => {
  const game = new Game(makeRng(1705), { mode: 'fixed' });
  const opening = game.exportState();
  for (const [moves, score, streak, movesSinceClear] of [
    [1, 8, 1, 0], [1, 1000, 1, 0], [2, 16, 1, 0],
    [4, 1000, 0, 3], [5, 16, 0, 3]
  ]) {
    const placedThisRound = moves % game.perRound;
    const tray = opening.tray.map((p, i) => i < placedThisRound ? null : p);
    assert.equal(game.importState({ ...opening, tray, moves, placedThisRound, score, streak, movesSinceClear }), false);
    assert.deepEqual(game.exportState(), opening);
  }

  const hard = new Game(makeRng(1706), { mode: 'hard' });
  const hardOpening = hard.exportState();
  // Two 12-cell pieces still cannot fill a 25-cell plane, even if the score covers its bonus.
  assert.equal(hard.importState({ ...hardOpening, moves: 3, score: 1000, streak: 1, movesSinceClear: 1 }), false);
  assert.deepEqual(hard.exportState(), hardOpening);
});

test('four Fixed Squares clear one plane and earn the empty-board bonus', () => {
  const game = new Game(makeRng(1707), { mode: 'fixed' });
  const square = byName('Square');
  for (const [x, z] of [[0, 0], [2, 0], [0, 2], [2, 2]]) {
    const slot = game.moves % game.perRound;
    game.tray[slot] = piece(square);
    assert.ok(game.place(slot, x, 0, z));
  }
  const snap = game.exportState();
  assert.deepEqual([snap.moves, snap.score, snap.streak, snap.movesSinceClear], [4, 1224, 1, 0]);
  assert.ok(snap.board.every(color => color === 0));
  assert.ok(game.importState(snap));
  assert.equal(game.importState({ ...snap, score: 224 }), false);
  assert.equal(game.importState({ ...snap, score: 1226 }), false);
  assert.equal(game.importState({ ...snap, score: 2074 }), false); // Two perpendicular planes (28 cells) cannot be covered by 4 contained Fixed pieces (max 20 cells).
  assert.equal(game.importState({ ...snap, score: Number.MAX_SAFE_INTEGER }), false);
  assert.equal(game.importState({ ...snap, streak: 0 }), false);
  assert.equal(game.importState({ ...snap, streak: 2 }), false);
  const tray = [null, null, snap.tray[2]];
  assert.equal(game.importState({ ...snap, moves: 2, placedThisRound: 2, tray }), false);
  assert.deepEqual(game.exportState(), snap);

  game.tray[1] = piece(single);
  assert.ok(game.place(1, 0, 0, 0));
  const later = game.exportState();
  assert.equal(later.score, 1226);
  assert.ok(game.importState(later));
  assert.equal(game.importState({ ...later, score: 226 }), false); // Post-clear Single proves prior clear emptied board (+1000).
  assert.equal(game.importState({ ...later, score: 1227 }), false); // Legal scores below MAX_SAFE_INTEGER are always even.
  assert.equal(game.importState({ ...later, score: 1228 }), false); // Exact single-clear score for 16 cleared + 1 placed is 1226.
  assert.equal(game.importState({ ...later, board: snap.board }), false); // Post-clear move must leave at least minCells occupied.
  assert.equal(game.importState({ ...later, streak: 0 }), false);
  assert.deepEqual(game.exportState(), later);

  // Two consecutive plane clears (streak 2, empty board) require at least 32 placed cells (64 pts) + 192 + 288 + 1000 = 1544.
  const twoClears = new Game(makeRng(1708), { mode: 'fixed' });
  const cube2 = byName('Mini Cube');
  const sq = byName('Square');
  const movesSeq = [
    [cube2, 0, 0, 0], [cube2, 2, 0, 0], [cube2, 0, 0, 2],
    [sq, 2, 0, 2], [sq, 2, 1, 2]
  ];
  for (const [sh, ox, oy, oz] of movesSeq) {
    const slot = twoClears.moves % twoClears.perRound;
    twoClears.tray[slot] = piece(sh);
    assert.ok(twoClears.place(slot, ox, oy, oz));
  }
  const streak2Snap = twoClears.exportState();
  assert.deepEqual([streak2Snap.moves, streak2Snap.streak, streak2Snap.score], [5, 2, 1544]);
  assert.ok(twoClears.importState(streak2Snap));
  assert.equal(twoClears.importState({ ...streak2Snap, score: 1512 }), false);
  assert.equal(twoClears.importState({ ...streak2Snap, score: 1546 }), false);
  assert.equal(twoClears.importState({ ...streak2Snap, score: Number.MAX_SAFE_INTEGER }), false);
  // 5 moves, streak 1, empty board (3 Squares + 2 Dominoes) must be exactly 1224, not 1226.
  assert.ok(twoClears.importState({ ...streak2Snap, streak: 1, score: 1224 }));
  assert.equal(twoClears.importState({ ...streak2Snap, streak: 1, score: 1226 }), false);
  assert.ok(twoClears.importState(streak2Snap));
  // 7 moves (placedThisRound = 1, 1 empty tray slot) can place at most 56 cells, so 4 clears (64 cells) are impossible.
  const filledSlot = streak2Snap.tray.find(Boolean);
  const filledB = { ...filledSlot, color: (filledSlot.color % core.COLORS) + 1 };
  const filledC = { ...filledSlot, color: ((filledSlot.color + 1) % core.COLORS) + 1 };
  assert.equal(twoClears.importState({ ...streak2Snap, moves: 7, placedThisRound: 1, tray: [null, filledSlot, filledB], streak: 4, score: 5000 }), false);
  // 7 moves, streak 1, empty board (1 Square + 6 Dominoes) still cannot have a prior reset clear: 1224 valid, 1226 rejected.
  assert.ok(twoClears.importState({ ...streak2Snap, moves: 7, placedThisRound: 1, tray: [null, filledSlot, filledB], streak: 1, score: 1224 }));
  assert.equal(twoClears.importState({ ...streak2Snap, moves: 7, placedThisRound: 1, tray: [null, filledSlot, filledB], streak: 1, score: 1226 }), false);
  // 8 moves, streak 1, empty board (8 Dominoes): 1224 valid, 1226 rejected; two reset clears (moves 4 & 8): 1448 & 2448 valid, 1450 & 2450 rejected.
  assert.ok(twoClears.importState({ ...streak2Snap, moves: 8, placedThisRound: 2, tray: [null, null, filledSlot], streak: 1, score: 1224 }));
  assert.equal(twoClears.importState({ ...streak2Snap, moves: 8, placedThisRound: 2, tray: [null, null, filledSlot], streak: 1, score: 1226 }), false);
  assert.ok(twoClears.importState({ ...streak2Snap, moves: 8, placedThisRound: 2, tray: [null, null, filledSlot], streak: 1, score: 1448 }));
  assert.equal(twoClears.importState({ ...streak2Snap, moves: 8, placedThisRound: 2, tray: [null, null, filledSlot], streak: 1, score: 1450 }), false);
  assert.ok(twoClears.importState({ ...streak2Snap, moves: 8, placedThisRound: 2, tray: [null, null, filledSlot], streak: 1, score: 2448 }));
  assert.equal(twoClears.importState({ ...streak2Snap, moves: 8, placedThisRound: 2, tray: [null, null, filledSlot], streak: 1, score: 2450 }), false);
  // 9 moves, streak 1, empty board (moves 4 & 9): 2448 valid, 2450 and 50000 rejected.
  assert.ok(twoClears.importState({ ...streak2Snap, moves: 9, placedThisRound: 0, tray: [filledSlot, filledB, filledC], streak: 1, score: 2448 }));
  assert.equal(twoClears.importState({ ...streak2Snap, moves: 9, placedThisRound: 0, tray: [filledSlot, filledB, filledC], streak: 1, score: 2450 }), false);
  assert.equal(twoClears.importState({ ...streak2Snap, moves: 9, placedThisRound: 0, tray: [filledSlot, filledB, filledC], streak: 1, score: 50000 }), false);
  // 10 moves, streak 1, empty board (moves 4 & 10): 2448 valid, 2450 rejected.
  assert.ok(twoClears.importState({ ...streak2Snap, moves: 10, placedThisRound: 1, tray: [null, filledSlot, filledB], streak: 1, score: 2448 }));
  assert.equal(twoClears.importState({ ...streak2Snap, moves: 10, placedThisRound: 1, tray: [null, filledSlot, filledB], streak: 1, score: 2450 }), false);
  // 8 moves, streak 2, empty board (8 Squares clearing moves 7 & 8): 1544 valid, 2544 rejected (cannot empty board on clear #1 and keep streak).
  assert.ok(twoClears.importState({ ...streak2Snap, moves: 8, placedThisRound: 2, tray: [null, null, filledSlot], streak: 2, score: 1544 }));
  assert.equal(twoClears.importState({ ...streak2Snap, moves: 8, placedThisRound: 2, tray: [null, null, filledSlot], streak: 2, score: 2544 }), false);
  // 8-move two-board-clear (8 Squares -> 2,448) rejects impossible 4,200 (full-cube 4 parallel planes),
  // 5,188 (62 placed cells), 3,048 (needs 8 Mini Cubes + 3-plane trigger), and 11,328 (60 cells with 5-cell trigger leaves 55 in 7 moves).
  assert.ok(twoClears.importState({ ...streak2Snap, moves: 8, placedThisRound: 2, tray: [null, null, filledSlot], streak: 1, score: 2448 }));
  assert.equal(twoClears.importState({ ...streak2Snap, moves: 8, placedThisRound: 2, tray: [null, null, filledSlot], streak: 1, score: 4200 }), false);
  assert.equal(twoClears.importState({ ...streak2Snap, moves: 8, placedThisRound: 2, tray: [null, null, filledSlot], streak: 1, score: 5188 }), false);
  assert.equal(twoClears.importState({ ...streak2Snap, moves: 8, placedThisRound: 2, tray: [null, null, filledSlot], streak: 1, score: 3048 }), false);
  assert.equal(twoClears.importState({ ...streak2Snap, moves: 8, placedThisRound: 2, tray: [null, null, filledSlot], streak: 1, score: 11328 }), false);
  // 14-move empty board (1,448 valid, 1,450 rejected), 16-move (4,896 valid, 4,902 rejected), and 21-move (2,448 valid, 2,450 rejected).
  assert.ok(twoClears.importState({ ...streak2Snap, moves: 14, placedThisRound: 2, tray: [null, null, filledSlot], streak: 1, score: 1448 }));
  assert.equal(twoClears.importState({ ...streak2Snap, moves: 14, placedThisRound: 2, tray: [null, null, filledSlot], streak: 1, score: 1450 }), false);
  assert.ok(twoClears.importState({ ...streak2Snap, moves: 16, placedThisRound: 1, tray: [null, filledSlot, filledB], streak: 1, score: 4896 }));
  assert.equal(twoClears.importState({ ...streak2Snap, moves: 16, placedThisRound: 1, tray: [null, filledSlot, filledB], streak: 1, score: 4902 }), false);
  assert.ok(twoClears.importState({ ...streak2Snap, moves: 21, placedThisRound: 0, tray: [filledSlot, filledB, filledC], streak: 1, score: 2448 }));
  assert.equal(twoClears.importState({ ...streak2Snap, moves: 21, placedThisRound: 0, tray: [filledSlot, filledB, filledC], streak: 1, score: 2450 }), false);
  // 33 Single placements without a clear must round-trip cleanly in every mode (exact sum checker beyond 32 moves).
  for (const modeId of Object.keys(TBCore.MODES)) {
    const g33 = new Game(makeRng(2101), { mode: modeId });
    const single = TBCore.MODES[modeId].shapes.find(s => s.name === 'Single');
    let placed = 0;
    for (let y = 0; y < g33.size && placed < 33; y++) {
      for (let z = 0; z < g33.size && placed < 33; z++) {
        for (let x = 0; x < g33.size && placed < 33; x++) {
          if ((x + y + z) % g33.size === 0) continue; // keep every plane incomplete
          const slot = g33.tray.findIndex(Boolean);
          g33.tray[slot] = piece(single);
          assert.ok(g33.place(slot, x, y, z));
          placed++;
        }
      }
    }
    const snap33 = g33.exportState();
    assert.equal(snap33.moves, 33);
    assert.equal(snap33.score, 66);
    assert.ok(new Game(makeRng(2102), { mode: modeId }).importState(snap33), `${modeId}: 33-Single snapshot must import`);
  }
  // 5-move Fixed snapshot with 4 occupied cells and movesSinceClear = 1 rejects 840 (clearing 32 cells non-emptily
  // by move 4 requires >= 33 cells in 4 moves, but 4 pieces supply at most 32).
  const board4 = streak2Snap.board.slice();
  board4[0] = board4[1] = board4[4] = board4[5] = 1;
  assert.equal(twoClears.importState({ ...streak2Snap, board: board4, moves: 5, placedThisRound: 2,
    tray: [null, null, filledSlot], streak: 1, movesSinceClear: 1, score: 840 }), false);
  for (const mode of Object.values(TBCore.MODES)) {
    const fullCube = mode.size ** 3;
    for (const cfg of mode.singleClearConfigs) {
      assert.ok(cfg.cleared < fullCube, `${mode.id}: impossible full-cube single clear config`);
      assert.ok(cfg.maxTriggerOverlap > 0, `${mode.id}: non-triggerable clear config`);
    }
  }
  assert.ok(twoClears.importState(streak2Snap));
  assert.deepEqual(twoClears.exportState(), streak2Snap);

  // 7-move Fixed cross-axis streak-2 clear awards 250 * 2 = 500 cross-axis bonus (total 1,948), not 1,698.
  const crossGame = new Game(makeRng(1709), { mode: 'fixed' });
  const bar4 = byName('Four Bar');
  const zBar = bar4.orientations.find(o => o.d === 4);
  const crossMoves = [
    [cube2, null, 2, 0, 0], [cube2, null, 2, 0, 2], [cube2, null, 0, 1, 0], [cube2, null, 0, 1, 2],
    [bar4, zBar, 0, 3, 0], [cube2, null, 0, 0, 0], [cube2, null, 0, 0, 2]
  ];
  for (const [sh, pose, ox, oy, oz] of crossMoves) {
    const slot = crossGame.moves % crossGame.perRound;
    crossGame.tray[slot] = pose ? piece(sh, 1, pose) : piece(sh);
    assert.ok(crossGame.place(slot, ox, oy, oz));
  }
  const crossSnap = crossGame.exportState();
  assert.deepEqual([crossSnap.moves, crossSnap.streak, crossSnap.score], [7, 2, 1948]);
  assert.ok(crossGame.importState(crossSnap));
  assert.equal(crossGame.importState({ ...crossSnap, score: 1698 }), false);
  assert.deepEqual(crossGame.exportState(), crossSnap);
});

test('keep snapshots honor the refill and streak grace boundaries', () => {
  const game = new Game(makeRng(704), { mode: 'hard' });
  const snap = game.exportState();
  for (const placedThisRound of [game.perRound - 1, game.perRound]) {
    const tray = snap.tray.map((p, i) => i < placedThisRound ? null : p);
    const before = game.exportState();
    const board = snap.board.slice();
    board.fill(3, 0, placedThisRound);
    const score = placedThisRound * SCORING.perCell;
    const candidate = { ...snap, tray, board, placedThisRound, moves: placedThisRound, movesSinceClear: placedThisRound, score };
    assert.equal(game.importState(candidate), placedThisRound < game.perRound);
    if (placedThisRound === game.perRound) assert.deepEqual(game.exportState(), before);
  }
  const moves = game.perRound * 3;
  for (const [streak, movesSinceClear] of [[1, SCORING.comboGrace - 1], [0, SCORING.comboGrace + 1]]) {
    const board = snap.board.slice();
    board.fill(3, 0, movesSinceClear);
    const score = (game.size ** 2 + movesSinceClear) * SCORING.perCell + planeScore(1, 1, game.size) + SCORING.boardClear;
    assert.ok(game.importState({ ...snap, board, moves, score, streak, movesSinceClear }));
  }
});

test('snapshot counters agree with total moves in all and keep refill modes', () => {
  for (const mode of ['normal', 'hard']) {
    const game = new Game(makeRng(705), { mode });
    const opening = game.exportState();
    assert.ok(game.importState(opening));
    const usedTray = opening.tray.slice();
    usedTray[0] = null;
    for (const changes of [
      { placedThisRound: 1, tray: usedTray },
      { streak: 17 },
      { moves: game.perRound, score: game.perRound * SCORING.perCell, movesSinceClear: game.perRound + 1 },
      { moves: 5, score: 5 * SCORING.perCell, placedThisRound: 0 },
      { score: 1 },
      { board: [1, ...opening.board.slice(1)] }
    ]) {
      assert.equal(game.importState({ ...opening, ...changes }), false);
      assert.deepEqual(game.exportState(), opening);
    }
  }
});

test('placement scores and the import minimum saturate at the maximum safe integer in every mode', () => {
  const max = Number.MAX_SAFE_INTEGER;
  for (const mode of Object.keys(MODES)) {
    const game = new Game(makeRng(706), { mode });
    assert.ok(game.place(0, 0, 0, 0));
    // A long run with prior clears can legally sit one point below the safe-integer ceiling.
    const longMoves = 1e12 - (1e12 - game.moves) % game.perRound;
    const snap = { ...game.exportState(), moves: longMoves, streak: 1 };
    assert.equal(game.importState({ ...snap, score: max + 1 }), false);
    assert.ok(game.importState({ ...snap, score: max - 1 }));

    const { ox, oy, oz } = game.findAnyPlacement(1);
    assert.ok(game.place(1, ox, oy, oz));
    const after = game.exportState();
    assert.equal(after.score, max);
    const restored = new Game(makeRng(707), { mode });
    assert.ok(restored.importState(after));
    assert.deepEqual(restored.exportState(), after);

    // Keep the tray in the same round position while putting the placement minimum above max.
    const moves = max - (max - after.moves) % game.perRound;
    const saturated = { ...after, moves };
    assert.equal(restored.importState({ ...saturated, score: max - 1 }), false);
    assert.ok(restored.importState(saturated));
    assert.deepEqual(restored.exportState(), saturated);
  }
});

test('snapshot import bounds occupied cells and terminates cleanly at the maximum safe move count', () => {
  const normal = new Game(makeRng(708), { mode: 'normal' });
  const base = normal.exportState();
  const oneUsed = base.tray.slice();
  oneUsed[0] = null;
  const checkerboard = boardFrom(4, (x, y, z) => (x + y + z) % 2);
  // 32 cells cannot be placed in 1 move (max Normal piece is 8 cells) nor for 2 points.
  assert.equal(normal.importState({ ...base, moves: 1, placedThisRound: 1, tray: oneUsed, score: 2, board: checkerboard }), false);
  assert.equal(normal.importState({ ...base, moves: 1, placedThisRound: 1, tray: oneUsed, score: 64, board: checkerboard }), false);
  assert.deepEqual(normal.exportState(), base);

  // Maximum representable move count is terminal; advancing from max-1 ends the game cleanly and re-imports.
  const max = Number.MAX_SAFE_INTEGER; // 9007199254740991: max % 3 === 1, (max - 1) % 3 === 0
  const nearMax = { ...base, moves: max - 1, placedThisRound: 0, score: max, streak: 1 };
  assert.ok(normal.importState(nearMax));
  assert.equal(normal.over, false);
  const pos = normal.findAnyPlacement(0);
  const res = normal.place(0, pos.ox, pos.oy, pos.oz);
  assert.ok(res);
  assert.equal(normal.moves, max);
  assert.equal(normal.over, true);
  assert.equal(normal.place(1, 0, 0, 0), null);
  const exported = normal.exportState();
  const reimported = new Game(makeRng(709), { mode: 'normal' });
  assert.ok(reimported.importState(exported));
  assert.equal(reimported.over, true);
  assert.equal(reimported.place(1, 0, 0, 0), null);
});

test('game ends mid-round when no remaining orientation fits', () => {
  const game = new Game(makeRng(8));
  game.board = boardFrom(4, (x, y, z) => (x + y + z) % 2);
  game.tray = [piece(single), piece(byName('Domino')), piece(byName('Square'))];
  const result = game.place(0, 0, 0, 0);
  assert.equal(result.planeCount, 0);
  assert.equal(result.over, true);
  assert.equal(game.over, true);
  assert.equal(game.place(1, 0, 0, 0), null);
});

test('a remaining piece that needs rotation keeps the game alive', () => {
  const game = new Game(makeRng(9));
  game.board = boardFrom(4, (x, y, z) => (x === 1 && z === 2) || (x === y && y === z) ? 0 : 1);
  game.board[idx(3, 0, 0, 4)] = 0;
  game.tray = [piece(single), piece(byName('Four Bar')), null];
  const result = game.place(0, 3, 0, 0);
  assert.equal(result.planeCount, 0);
  assert.equal(result.over, false);
  assert.equal(game.pieceFitsCurrent(1), false);
  assert.equal(game.pieceFits(1), true);
});

test('crowded fair deals and simple deals both supply a move when one exists', () => {
  for (const fairDeal of [true, false]) {
    const game = new Game(makeRng(4321), { mode: 'advanced', fairDeal });
    game.board = boardFrom(5, (x, y, z) => (x + y + z) % 2);
    const fresh = game.deal();
    assert.ok(fresh.some(p => fitsAnywhere(game.board, p.shape)));
    if (fairDeal) assert.ok(allPlaceable(game.board, fresh));
    game.board.fill(3);
    assert.ok(game.deal().every(p => !fitsAnywhere(game.board, p.shape)));
  }
});

class TimedGame extends Game {
  deal(...args) {
    const start = process.cpuUsage();
    const tray = super.deal(...args);
    const delta = process.cpuUsage(start);
    this.maxDealMs = Math.max(this.maxDealMs || 0, (delta.user + delta.system) / 1000);
    return tray;
  }
}

test('deals stay below 10 ms across empty, sparse, dense and fragmented boards', () => {
  for (const mode of Object.keys(MODES)) {
    const rng = makeRng(707);
    const game = new TimedGame(rng, { mode });
    for (let i = 0; i < 128; i++) {
      const density = (i % 8) / 8;
      game.board = boardFrom(game.size, (x, y, z) => i % 8 === 7 ? (x + y + z) % 2 : Number(rng() < density));
      assert.equal(game.deal().length, game.traySize);
    }
    console.log('  ' + mode + ' stress maximum ' + game.maxDealMs.toFixed(2) + ' ms');
    assert.ok(game.maxDealMs < 10, mode + ' deal took ' + game.maxDealMs.toFixed(2) + ' ms');
  }
});

// The bot compares the current pose and single quarter-turns first. It looks
// further only when necessary. It aims to fill busy slices and prefers corners.
// It sees the current tray and board; it never consults the dealer or future RNG.
const turnsByShape = new WeakMap();
const trayControls = [['y', 1], ['x', 1], ['x', -1], ['z', 1], ['z', -1]];
function turnsFor(shape) {
  if (turnsByShape.has(shape)) return turnsByShape.get(shape);
  const poses = new Map(shape.orientations.map(p => [p.key, p]));
  const turns = new Map();
  for (const pose of poses.values()) {
    turns.set(pose, trayControls.map(([axis, steps]) => ({
      axis, steps, next: poses.get(rotateCells(pose.cells, axis, steps).key)
    })));
  }
  turnsByShape.set(shape, turns);
  return turns;
}

function rotateTrayTo(game, slot, target) {
  const p = game.tray[slot];
  if (p.rotKey === target.key) return;
  const start = p.shape.orientations.find(o => o.key === p.rotKey);
  const turns = turnsFor(p.shape);
  const paths = new Map([[start, []]]);
  for (const [pose, path] of paths) {
    if (pose === target) {
      for (const { axis, steps } of path) game.rotateAllTrayPieces(axis, steps);
      assert.equal(game.tray[slot].rotKey, target.key);
      return;
    }
    for (const turn of turns.get(pose)) {
      if (!paths.has(turn.next)) paths.set(turn.next, path.concat(turn));
    }
  }
  assert.fail('No physical rotation reaches the chosen orientation');
}

const slicesByPose = new WeakMap();
function slicesFor(pose) {
  if (!slicesByPose.has(pose)) {
    const slices = [Array(pose.w).fill(0), Array(pose.h).fill(0), Array(pose.d).fill(0)];
    for (const cell of pose.cells) cell.forEach((v, axis) => slices[axis][v]++);
    slicesByPose.set(pose, slices);
  }
  return slicesByPose.get(pose);
}

function greedyMove(game) {
  const n = game.size, area = n * n;
  const counts = layerFillCounts(game.board);
  let best = null, bestScore = -Infinity;
  function consider(slot, pose) {
    // All anchors with the same coordinate see the same potential on that axis.
    const scores = slicesFor(pose).map((layers, a) => {
      const values = [];
      for (let origin = 0; origin <= n - layers.length; origin++) {
        let value = 0;
        for (let i = 0; i < layers.length; i++) {
          const added = layers[i];
          if (!added) continue;
          const before = counts[axes[a]][origin + i], after = before + added;
          if (after === area) value += 1000;
          value += (after ** 3 - before ** 3) / (area * pose.cells.length);
          if (origin + i === 0 || origin + i === n - 1) value += added / pose.cells.length;
        }
        values.push(value);
      }
      return values;
    });
    for (let oy = 0; oy <= n - pose.h; oy++)
      for (let oz = 0; oz <= n - pose.d; oz++)
        for (let ox = 0; ox <= n - pose.w; ox++) {
          const score = scores[0][ox] + scores[1][oy] + scores[2][oz] + 0.1 * pose.cells.length;
          if (score > bestScore && canPlace(game.board, pose, ox, oy, oz, n)) {
            bestScore = score;
            best = { slot, pose, ox, oy, oz };
          }
        }
  }
  const remaining = [];
  game.tray.forEach((p, slot) => {
    if (!p) return;
    const pose = p.shape.orientations.find(o => o.key === p.rotKey);
    if (!game.allowRotate) {
      consider(slot, pose);
      return;
    }
    const easy = new Set([pose, ...turnsFor(p.shape).get(pose).map(turn => turn.next)]);
    for (const candidate of easy) consider(slot, candidate);
    remaining.push([slot, p.shape.orientations.filter(o => !easy.has(o))]);
  });
  if (!best && game.allowRotate) {
    for (const [slot, poses] of remaining)
      for (const pose of poses) consider(slot, pose);
  }
  return best;
}

test('fixed mode blocks rotation and checks exact pose fit', () => {
  const fixedGame = new Game(makeRng(77), { mode: 'fixed' });
  assert.strictEqual(fixedGame.allowRotate, false);
  const beforeKeys = fixedGame.tray.map(p => p.rotKey);
  assert.strictEqual(fixedGame.rotateTrayPiece(0, 'y', 1), null);
  assert.deepStrictEqual(fixedGame.rotateAllTrayPieces('y', 1), []);
  assert.deepStrictEqual(fixedGame.tray.map(p => p.rotKey), beforeKeys);

  // Piece that only fits rotated does NOT fit in fixed mode!
  const bar3 = MODES.normal.shapes.find(s => s.cells.length === 3 && Math.max(s.w, s.h, s.d) === 3);
  const horizPose = bar3.orientations.find(o => o.w === 3);
  const vertPose = bar3.orientations.find(o => o.h === 3);
  assert.ok(horizPose && vertPose);
  fixedGame.board.fill(1);
  // Carve only a vertical 1x3x1 slot at (0,0..2,0)
  fixedGame.board[idx(0, 0, 0, 4)] = 0;
  fixedGame.board[idx(0, 1, 0, 4)] = 0;
  fixedGame.board[idx(0, 2, 0, 4)] = 0;
  fixedGame.tray[0] = { shape: bar3, color: 1, cells: horizPose.cells, w: horizPose.w, h: horizPose.h, d: horizPose.d, rotKey: horizPose.key };
  assert.strictEqual(fixedGame.pieceFits(0), false);
  assert.strictEqual(fixedGame.findAnyPlacement(0), null);
  fixedGame.tray[0] = { shape: bar3, color: 1, cells: vertPose.cells, w: vertPose.w, h: vertPose.h, d: vertPose.d, rotKey: vertPose.key };
  assert.strictEqual(fixedGame.pieceFits(0), true);
  assert.ok(fixedGame.findAnyPlacement(0));

});

test('single and batch tray rotations use signed X, Y and Z turns and cycle after four', () => {
  const game = new Game(makeRng(88));
  const branch = byName('Branch');
  game.tray = [piece(branch), null, piece(branch, 5, branch.orientations[3])];
  const keys = () => game.tray.map(p => p && p.rotKey);
  const original = keys();
  for (const axis of axes) {
    for (const steps of [1, -1]) {
      const expected = rotateCells(game.tray[0].cells, axis, steps);
      assert.equal(game.rotateTrayPiece(0, axis, steps).rotKey, expected.key);
      assert.equal(game.tray[2].rotKey, original[2]);
      assert.equal(game.rotateTrayPiece(0, axis, -steps).rotKey, original[0]);
      for (let turn = 1; turn <= 4; turn++) {
        const nextKeys = game.tray.map(p => p && rotateCells(p.cells, axis, steps).key);
        assert.deepEqual(game.rotateAllTrayPieces(axis, steps), [0, 2]);
        assert.deepEqual(keys(), nextKeys);
      }
      assert.deepEqual(keys(), original);
    }
  }
});

test('high-move empty-board scores reject impossible deltas and memoize repeated imports', () => {
  for (const mode of ['fixed', 'normal']) {
    const g = new Game(makeRng(42), { mode });
    const base = g.exportState();
    const ok36 = { ...base, moves: 36, movesSinceClear: 0, streak: 1, score: 3672, placedThisRound: 0 };
    const bad36 = { ...ok36, score: 3676 };
    assert.equal(g.importState(ok36), true, mode + ' move-36 3672 must be accepted');
    assert.equal(g.importState(bad36), false, mode + ' move-36 3676 must be rejected');

    const ok48 = { ...base, moves: 48, movesSinceClear: 0, streak: 1, score: 4896, placedThisRound: 0 };
    const bad48 = { ...ok48, score: 4906 };
    assert.equal(g.importState(ok48), true, mode + ' move-48 4896 must be accepted');
    assert.equal(g.importState(bad48), false, mode + ' move-48 4906 must be rejected');

    // Minimum cleared-cell score bound: 600 moves empty board requires >= 600*14 + 1000 = 9400
    const bad600 = { ...base, moves: 600, movesSinceClear: 0, streak: 1, score: 9000, placedThisRound: 0 };
    const ok600 = { ...bad600, score: 9400 };
    assert.equal(g.importState(bad600), false, mode + ' move-600 empty 9000 must be rejected');
    assert.equal(g.importState(ok600), true, mode + ' move-600 empty 9400 must be accepted');

    // Dealer draws distinct tray colors; duplicate colors in occupied tray slots must be rejected
    const dupTray = base.tray.map((item, idx) => idx < 2 ? { ...item, color: 2 } : { ...item, color: 3 });
    assert.equal(g.importState({ ...base, tray: dupTray }), false, mode + ' duplicate tray colors must be rejected');

    // A one-move board must match a single monochrome legal polycube distinct from remaining round-1 tray colors
    const usedColors = new Set(base.tray.slice(1).map(p => p.color));
    const freshColor = [1, 2, 3, 4, 5, 6, 7].find(c => !usedColors.has(c));
    const oneMoveTray = [null, ...base.tray.slice(1)];
    const n = g.size;
    const goodDominoBoard = createBoard(n);
    goodDominoBoard[0] = goodDominoBoard[1] = freshColor;
    const discDominoBoard = createBoard(n);
    discDominoBoard[0] = discDominoBoard[n ** 3 - 1] = freshColor;
    const mixedDominoBoard = createBoard(n);
    mixedDominoBoard[0] = freshColor;
    mixedDominoBoard[1] = base.tray[1].color;
    assert.equal(g.importState({ ...base, board: goodDominoBoard, tray: oneMoveTray, moves: 1, movesSinceClear: 1, placedThisRound: 1, score: 4 }), true, mode + ' legal 1-move Domino must be accepted');
    assert.equal(g.importState({ ...base, board: discDominoBoard, tray: oneMoveTray, moves: 1, movesSinceClear: 1, placedThisRound: 1, score: 4 }), false, mode + ' disconnected 1-move Domino must be rejected');
    assert.equal(g.importState({ ...base, board: mixedDominoBoard, tray: oneMoveTray, moves: 1, movesSinceClear: 1, placedThisRound: 1, score: 4 }), false, mode + ' mixed-color 1-move Domino must be rejected');
  }

  // Repeated tray-rotation imports on a move-41 Normal save should stay sub-millisecond.
  const sim = new Game(makeRng(777), { mode: 'normal' });
  while (!sim.over && sim.moves < 41) {
    const move = greedyMove(sim);
    assert.ok(move);
    rotateTrayTo(sim, move.slot, move.pose);
    assert.ok(sim.place(move.slot, move.ox, move.oy, move.oz));
  }
  assert.equal(sim.moves, 41);
  const validator = new Game(makeRng(99), { mode: 'normal' });
  const initialSnap = sim.exportState();
  assert.equal(validator.importState(initialSnap), true);
  sim.rotateAllTrayPieces('y', -1);
  const rotatedSnap = sim.exportState();
  const t0 = performance.now();
  for (let i = 0; i < 20; i++) assert.equal(validator.importState(rotatedSnap), true);
  const perImportMs = (performance.now() - t0) / 20;
  assert.ok(perImportMs < 1, 'cached move-41 rotation import took ' + perImportMs.toFixed(3) + ' ms');
});

function simulate(mode, games, cap) {
  let totalMoves = 0, totalPlanes = 0, totalScore = 0, maxDealMs = 0, capped = 0;
  const moves = [], firstClears = [];
  const restored = new Game(makeRng(708), { mode });
  for (let i = 0; i < games; i++) {
    const game = new TimedGame(makeRng(991 + 7919 * i), { mode });
    let firstClear = 0;
    while (!game.over && game.moves < cap) {
      const move = greedyMove(game);
      assert.ok(move, 'Live game must have at least one reachable placement');
      if (game.allowRotate) rotateTrayTo(game, move.slot, move.pose);
      const result = game.place(move.slot, move.ox, move.oy, move.oz);
      assert.ok(result);
      const snap = game.exportState();
      assert.ok(restored.importState(snap), mode + ' snapshot at move ' + game.moves);
      assert.deepEqual(restored.exportState(), snap);
      totalPlanes += result.planeCount;
      if (!firstClear && result.planeCount) firstClear = game.moves;
    }
    if (firstClear) firstClears.push(firstClear);
    moves.push(game.moves);
    if (!game.over) capped++;
    maxDealMs = Math.max(maxDealMs, game.maxDealMs);
    totalMoves += game.moves;
    totalScore += game.score;
  }
  assert.ok(maxDealMs < 10, mode + ' simulation deal took ' + maxDealMs.toFixed(2) + ' ms');
  moves.sort((a, b) => a - b);
  const medianMoves = (moves[Math.floor((games - 1) / 2)] + moves[Math.floor(games / 2)]) / 2;
  const firstClearMean = firstClears.length ? firstClears.reduce((sum, move) => sum + move, 0) / firstClears.length : null;
  return {
    mode, shapes: MODES[mode].shapes.length, games, capped,
    'mean moves': +(totalMoves / games).toFixed(1), 'median moves': medianMoves,
    'first clear': firstClearMean === null ? '—' : +firstClearMean.toFixed(1), 'zero clears': games - firstClears.length,
    'avg planes': +(totalPlanes / games).toFixed(1),
    'avg score': Math.round(totalScore / games), 'max deal (ms)': +maxDealMs.toFixed(2)
  };
}

const games = 32, cap = 2000;
console.log('\nSeeded greedy simulation, ' + games + ' games per mode, ' + cap + '-move limit.');
console.log('First clear is the mean move of the first clear among games that cleared a plane. Zero clears counts games.');
console.table(Object.keys(MODES).map(mode => simulate(mode, games, cap)));
console.log(passed + ' test groups and all seeded simulations passed.');
