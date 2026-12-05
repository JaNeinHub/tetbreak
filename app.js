/* TetBreak 3D Enhanced – main controller, 3D input, HUD, audio & 2D callouts. */
(function () {
  'use strict';

  const { Game, MODES, SCORING, layerFillCounts } = TBCore;
  const Audio = window.TBAudio;

  // ---------------------------------------------------------------- storage
  const BEST_KEY = {
    normal: 'tetbreak3d.best.normal',
    fixed: 'tetbreak3d.best.fixed',
    advanced: 'tetbreak3d.best.advanced',
    hard: 'tetbreak3d.best.hard'
  };
  const LEGACY_BEST_KEY = {
    normal: 'tetbreak.best',
    advanced: 'tetbreak.best.advanced',
    hard: 'tetbreak.best.hard'
  };
  const MODE_NAME = { normal: 'Normal', fixed: 'Fix', advanced: 'Fortgeschritten', hard: 'Schwer' };
  const MODE_LEVEL = { normal: 1, fixed: 3, advanced: 2, hard: 3 };
  const MODE_KEY = 'tetbreak3d.mode';
  const LEGACY_MODE_KEY = 'tetbreak.mode';

  const safeScore = (v, allowOdd = true) => Number.isSafeInteger(v) && v >= 0 &&
    (allowOdd || v === Number.MAX_SAFE_INTEGER || v % 2 === 0) ? v : 0;
  const safeModeBest = (mode, v) => safeScore(v, mode !== 'fixed');
  const parseBest = (raw, mode = null) => typeof raw === 'string' && /^\d+$/.test(raw.trim())
    ? safeModeBest(mode, Number(raw.trim())) : 0;

  const Store = {
    getBest(mode) {
      let localVal = 0, legacyVal = 0, nativeVal = 0;
      try { localVal = parseBest(localStorage.getItem(BEST_KEY[mode]), mode); } catch (_) {}
      try {
        if (LEGACY_BEST_KEY[mode]) legacyVal = parseBest(localStorage.getItem(LEGACY_BEST_KEY[mode]), mode);
      } catch (_) {}
      // The legacy native bridge stores the Normal record only.
      try {
        if (mode === 'normal') nativeVal = parseBest(String(window.TetBreakNative?.getHighScore?.() ?? ''), mode);
      } catch (_) {}
      return Math.max(0, localVal, legacyVal, nativeVal);
    },
    setBest(mode, v) {
      let nativeVal = 0;
      try {
        if (mode === 'normal') nativeVal = parseBest(String(window.TetBreakNative?.getHighScore?.() ?? ''), mode);
      } catch (_) {}
      const next = Math.max(Store.getBest(mode), safeModeBest(mode, v));
      try { localStorage.setItem(BEST_KEY[mode], String(next)); } catch (_) {}
      try {
        if (mode === 'normal' && next > nativeVal) window.TetBreakNative?.setHighScore?.(String(next));
      } catch (_) {}
      return next;
    },
    read(key) {
      try { return JSON.parse(localStorage.getItem(key)); } catch (_) { return null; }
    },
    write(key, value) {
      try {
        if (value === null) localStorage.removeItem(key);
        else localStorage.setItem(key, JSON.stringify(value));
        return true;
      } catch (_) { return false; }
    },
    getMode() {
      const isReload = performance.getEntriesByType('navigation')[0]?.type === 'reload';
      let chosen = null;
      if (isReload) {
        try {
          const tabMode = sessionStorage.getItem(MODE_KEY);
          if (Object.hasOwn(MODES, tabMode)) chosen = tabMode;
        } catch (_) {}
      }
      if (!chosen) {
        try {
          const m = localStorage.getItem(MODE_KEY);
          if (Object.hasOwn(MODES, m)) chosen = m;
        } catch (_) {}
      }
      if (!chosen) {
        try {
          const legacyMode = localStorage.getItem(LEGACY_MODE_KEY);
          if (Object.hasOwn(MODES, legacyMode)) chosen = legacyMode;
        } catch (_) {}
      }
      chosen ||= 'normal';
      try { sessionStorage.setItem(MODE_KEY, chosen); } catch (_) { /* ignore */ }
      return chosen;
    },
    setMode(m) {
      try { sessionStorage.setItem(MODE_KEY, m); } catch (_) { /* ignore */ }
      try { localStorage.setItem(MODE_KEY, m); } catch (_) { /* ignore */ }
    }
  };

  const count = v => Number.isSafeInteger(v) && v >= 0 ? v : 0;
  const uniqueId = () => crypto.randomUUID?.() ||
    Array.from(crypto.getRandomValues(new Uint32Array(4)), word => word.toString(16).padStart(8, '0')).join('');
  const localRecords = new Map();
  // A reload continues this tab's session. A new tab (even one with a copied
  // sessionStorage from its opener) plays on its own branch.
  const branchesKey = 'tetbreak3d.branches';
  const tabBranches = (() => {
    try {
      if (performance.getEntriesByType('navigation')[0]?.type === 'reload') {
        const saved = JSON.parse(sessionStorage.getItem(branchesKey));
        if (saved?.default) return saved;
        const legacy = sessionStorage.getItem('tetbreak3d.branch');
        if (legacy) return { default: legacy };
      }
    } catch (_) {}
    return { default: uniqueId() };
  })();

  function migrateRun(run, parentCommitId = null) {
    if (!isPlainRecord(run)) return null;
    if (run.commitId) return run;
    run.runId ??= uniqueId();
    run.rev ??= 1;
    run.branchId = run.runId;
    run.commitId = run.changeId || run.runId;
    run.parentCommitId = parentCommitId;
    return run;
  }

  function recordHistory(rec, run, kind = 'place') {
    if (!rec || !run?.commitId || !isPlainRecord(run.snap)) return;
    if (rec.activeRunId && run.runId !== rec.activeRunId) return;
    rec.history = isPlainRecord(rec.history) ? rec.history : {};
    const prevEntry = rec.history[run.commitId];
    rec.history[run.commitId] = {
      runId: run.runId, snap: structuredClone(run.snap), kind, branchId: run.branchId || null,
      parentCommitId: run.parentCommitId || null,
      rev: count(run.rev),
      totalPlanes: count(run.totalPlanes), maxStreak: count(run.maxStreak),
      bestAtStart: count(run.bestAtStart), celebratedRecord: !!run.celebratedRecord,
      seq: count(rec.storeSeq),
      pinned: !!prevEntry?.pinned
    };
    // Pin cross-branch fork points so a sibling tab's moves or rotations can never evict a shared parent.
    if (run.parentCommitId && isPlainRecord(rec.history[run.parentCommitId]) &&
        rec.history[run.parentCommitId].branchId !== (run.branchId || null)) {
      rec.history[run.parentCommitId].pinned = true;
    }
    const places = [], rotates = [], pinned = [];
    const branchHeads = new Map();
    for (const [id, entry] of Object.entries(rec.history)) {
      if (entry?.branchId) {
        const cur = branchHeads.get(entry.branchId);
        if (!cur || count(entry.seq) >= count(cur[1]?.seq)) branchHeads.set(entry.branchId, [id, entry]);
      }
      if (entry?.pinned) pinned.push([id, entry]);
      else (entry?.kind === 'rotate' ? rotates : places).push([id, entry]);
    }
    if (places.length > 48 || rotates.length > 24 || pinned.length > 64) {
      places.sort((a, b) => count(b[1]?.seq) - count(a[1]?.seq));
      rotates.sort((a, b) => count(b[1]?.seq) - count(a[1]?.seq));
      pinned.sort((a, b) => count(b[1]?.seq) - count(a[1]?.seq));
      const keep = new Set([
        ...places.slice(0, 48).map(([id]) => id),
        ...rotates.slice(0, 24).map(([id]) => id),
        ...pinned.slice(0, 64).map(([id]) => id),
        ...[...branchHeads.values()].map(([id]) => id)
      ]);
      if (rec.run?.commitId) keep.add(rec.run.commitId);
      for (const [id, entry] of Object.entries(rec.history)) {
        if (entry?.snap?.over === true) keep.add(id);
      }
      // Path-compress parentCommitId across evicted interior nodes so ancestor chains never break.
      for (const id of keep) {
        const entry = rec.history[id];
        if (!entry) continue;
        let p = entry.parentCommitId;
        const seen = new Set([id]);
        while (p && !keep.has(p) && !seen.has(p) && isPlainRecord(rec.history[p])) {
          seen.add(p);
          p = rec.history[p].parentCommitId;
        }
        entry.parentCommitId = p || null;
      }
      for (const id of Object.keys(rec.history)) if (!keep.has(id)) delete rec.history[id];
    }
  }

  function sameBoardAndTrayKinds(a, b) {
    if (!isPlainRecord(a) || !isPlainRecord(b)) return false;
    if (a.score !== b.score || a.moves !== b.moves || a.streak !== b.streak ||
        a.movesSinceClear !== b.movesSinceClear || a.placedThisRound !== b.placedThisRound) return false;
    if (!Array.isArray(a.board) || !Array.isArray(b.board) || a.board.length !== b.board.length) return false;
    for (let i = 0; i < a.board.length; i++) if (a.board[i] !== b.board[i]) return false;
    if (!Array.isArray(a.tray) || !Array.isArray(b.tray) || a.tray.length !== b.tray.length) return false;
    for (let i = 0; i < a.tray.length; i++) {
      const pa = a.tray[i], pb = b.tray[i];
      if ((pa === null) !== (pb === null)) return false;
      if (pa && (pa.shapeId !== pb.shapeId || pa.color !== pb.color)) return false;
    }
    return true;
  }

  function sameSnap(a, b) {
    if (a === b) return true;
    if (!isPlainRecord(a) || !isPlainRecord(b)) return false;
    if (a.mode !== b.mode || a.score !== b.score || a.moves !== b.moves || a.streak !== b.streak ||
        a.movesSinceClear !== b.movesSinceClear || a.placedThisRound !== b.placedThisRound ||
        a.over !== b.over || a.allowRotate !== b.allowRotate) return false;
    if (!Array.isArray(a.board) || !Array.isArray(b.board) || a.board.length !== b.board.length) return false;
    for (let i = 0; i < a.board.length; i++) if (a.board[i] !== b.board[i]) return false;
    if (!Array.isArray(a.tray) || !Array.isArray(b.tray) || a.tray.length !== b.tray.length) return false;
    for (let i = 0; i < a.tray.length; i++) if (!sameTrayItem(a.tray[i], b.tray[i])) return false;
    return true;
  }

  function isValidRunCounters(m, run) {
    if (!isPlainRecord(run) || !isPlainRecord(run.snap)) return false;
    const modeCfg = MODES[m];
    if (!modeCfg) return true;
    const snap = run.snap;
    const hasTp = Object.hasOwn(run, 'totalPlanes');
    const hasMs = Object.hasOwn(run, 'maxStreak');
    const tp = hasTp ? run.totalPlanes : 0;
    const ms = hasMs ? run.maxStreak : 0;
    if (hasTp && (!Number.isSafeInteger(tp) || tp < 0)) return false;
    if (hasMs && (!Number.isSafeInteger(ms) || ms < snap.streak)) return false;
    if (ms > tp) return false;
    if ((snap.streak > 0 || (snap.moves > 0 && snap.movesSinceClear === 0)) && tp < Math.max(snap.streak, 1)) return false;
    const firstClearMoves = Math.ceil((modeCfg.size * modeCfg.size) / modeCfg.maxPlaneCells);
    const maxPossibleClears = Math.max(0, snap.moves - firstClearMoves + 1);
    if (ms > maxPossibleClears) return false;
    if (tp > 0) {
      if (snap.moves < firstClearMoves) return false;
      if (tp > maxPossibleClears * modeCfg.maxPlanesPerMove) return false;
      if (snap.score < Number.MAX_SAFE_INTEGER) {
        const k = Math.min(tp, maxPossibleClears);
        const q = Math.floor(tp / k), r = tp % k;
        const minPlaneBonus = r * TBCore.planeScore(q + 1, 1, modeCfg.size) +
          (k - r) * TBCore.planeScore(q, 1, modeCfg.size);
        const boardEmpty = snap.moves > 0 && snap.movesSinceClear === 0 && Array.isArray(snap.board) && snap.board.every(c => c === 0);
        const minCellPts = Math.min(Number.MAX_SAFE_INTEGER, snap.moves * modeCfg.minCells * SCORING.perCell);
        const minScore = Math.min(Number.MAX_SAFE_INTEGER,
          minPlaneBonus + (boardEmpty ? SCORING.boardClear : 0) + minCellPts);
        if (snap.score < minScore) return false;
      }
    }
    return true;
  }

  function runMatchesParent(m, rec, run) {
    if (!run?.parentCommitId || !isPlainRecord(rec?.history?.[run.parentCommitId])) return true;
    const p = rec.history[run.parentCommitId];
    if (!isPlainRecord(p.snap) || (m && !isValidModeSnap(m, p.snap))) return true;
    if (m && !isValidRunCounters(m, p)) return true;
    const dp = count(run.totalPlanes) - count(p.totalPlanes);
    if (dp < 0 || count(run.maxStreak) < count(p.maxStreak)) return false;
    if (sameBoardAndTrayKinds(p.snap, run.snap)) {
      return dp === 0 && count(run.maxStreak) === count(p.maxStreak);
    }
    if (run.snap.moves === p.snap.moves + 1) {
      if (count(run.maxStreak) !== Math.max(count(p.maxStreak), run.snap.streak)) return false;
      if (run.snap.movesSinceClear > 0) return dp === 0;
      const modeCfg = MODES[m];
      if (!modeCfg) return dp >= 1;
      if (dp < 1 || dp > modeCfg.maxPlanesPerMove) return false;
      if (!run.snap.allowRotate) return isValidPlaceDelta(p.snap, run.snap, dp);
      if (run.snap.score < Number.MAX_SAFE_INTEGER) {
        const earned = run.snap.score - p.snap.score;
        const boardEmpty = Array.isArray(run.snap.board) && run.snap.board.every(c => c === 0);
        const pBonus = TBCore.planeScore(dp, run.snap.streak, modeCfg.size);
        const emptyBonus = boardEmpty ? SCORING.boardClear : 0;
        const minEarned = modeCfg.minCells * SCORING.perCell + pBonus + emptyBonus;
        const maxEarned = modeCfg.maxCells * SCORING.perCell + pBonus +
          SCORING.crossAxisBonus[Math.min(3, dp)] * run.snap.streak + emptyBonus;
        if (earned < minEarned || earned > maxEarned) return false;
      }
    }
    return true;
  }

  function fitsParentExact(parent, snap, kind) {
    if (!isPlainRecord(parent?.snap) || !isPlainRecord(snap)) return false;
    if (kind === 'rotate') return sameBoardAndTrayKinds(parent.snap, snap);
    if (kind === 'place') return snap.moves === parent.snap.moves + 1 && snap.score >= parent.snap.score;
    return false;
  }

  function runMatchesHistory(m, rec, run) {
    if (!run?.commitId || !isPlainRecord(rec?.history?.[run.commitId])) return true;
    const h = rec.history[run.commitId];
    if (sameSnap(run.snap, h.snap)) {
      return count(run.totalPlanes) === count(h.totalPlanes) && count(run.maxStreak) === count(h.maxStreak);
    }
    return !isValidModeSnap(m, h.snap);
  }

  function stepCost(entry, parent) {
    if (!entry || !parent) return 1;
    const dealt = entry.kind === 'place' && entry.snap?.placedThisRound === 0 &&
      (count(parent.snap?.placedThisRound) > 0 ||
        (Array.isArray(parent.snap?.tray) && parent.snap.tray.filter(Boolean).length === 1));
    return dealt ? 2 : 1;
  }

  function baseCommitId(rec, commit) {
    if (!commit) return null;
    let curId = commit.commitId || null;
    let cur = commit;
    const seen = new Set(curId ? [curId] : []);
    while (cur?.parentCommitId && !seen.has(cur.parentCommitId)) {
      const pId = cur.parentCommitId;
      const p = rec?.history?.[pId];
      if (!isPlainRecord(p) || !sameBoardAndTrayKinds(commit.snap, p.snap)) break;
      seen.add(pId);
      curId = pId;
      cur = p;
    }
    return curId;
  }

  function inferCommitKind(rec, run) {
    if (!run?.snap) return 'place';
    const pEntry = run.parentCommitId && rec?.history?.[run.parentCommitId];
    if (pEntry) return sameBoardAndTrayKinds(run.snap, pEntry.snap) ? 'rotate' : 'place';
    if (isPlainRecord(rec?.history) &&
        Object.values(rec.history).some(e => e?.runId === run.runId && sameBoardAndTrayKinds(run.snap, e.snap))) {
      return 'rotate';
    }
    return 'place';
  }

  function repairLegacyHistory(rec, droppedSteps = null) {
    if (!isPlainRecord(rec?.history)) return;
    const entries = Object.entries(rec.history).sort((a, b) =>
      count(a[1]?.seq) - count(b[1]?.seq) || count(a[1]?.snap?.moves) - count(b[1]?.snap?.moves)
    );
    // Pre-pass: heal corrupted root rev (> 1 on open/start) and detach mislinked place-on-rotate backfills.
    let minUnpinnedRotateSeq = Infinity;
    const branches = new Set();
    for (const [, entry] of entries) {
      if (entry.branchId) branches.add(entry.branchId);
      if (entry.kind === 'rotate' && !entry.pinned) {
        const s = count(entry.seq);
        if (s < minUnpinnedRotateSeq) minUnpinnedRotateSeq = s;
      }
    }
    const singleBranchHistory = branches.size <= 1;
    const loweredFrom = new Map();
    for (const [id, entry] of entries) {
      if ((entry.kind === 'open' || entry.kind === 'start') && !entry.parentCommitId && count(entry.rev) > 1) {
        loweredFrom.set(id, count(entry.rev));
        entry.rev = 1;
        if (rec.run?.commitId === id) rec.run.rev = 1;
      } else if (entry.parentCommitId && loweredFrom.has(entry.parentCommitId)) {
        const p = rec.history[entry.parentCommitId];
        const pOldRev = loweredFrom.get(entry.parentCommitId);
        const step = stepCost(entry, p);
        if (count(entry.rev) === pOldRev + step) {
          const pSeq = count(p.seq), eSeq = count(entry.seq);
          const provablyDirect = (p.kind === 'rotate' && !p.pinned) ||
            (minUnpinnedRotateSeq < Infinity && pSeq >= minUnpinnedRotateSeq) ||
            eSeq === pSeq + 1;
          let between = 0, hasOtherBranchInWindow = false;
          if (!provablyDirect) {
            for (const [, other] of entries) {
              const oSeq = count(other.seq);
              if (oSeq > pSeq && oSeq < eSeq) {
                between++;
                if (other.branchId !== entry.branchId) hasOtherBranchInWindow = true;
              }
            }
          }
          let gap = -1;
          if (provablyDirect) {
            gap = 0;
          } else if (singleBranchHistory && !p.pinned && p.branchId === entry.branchId && !hasOtherBranchInWindow) {
            gap = Math.max(0, (eSeq - pSeq - 1) - between);
          } else if (entry.kind === 'place' && entry.snap?.moves === count(p.snap?.moves) + 1) {
            gap = 0;
          } else if (entry.kind === 'rotate' && hasOtherBranchInWindow &&
              minUnpinnedRotateSeq < Infinity && eSeq > minUnpinnedRotateSeq) {
            gap = 0;
          }
          if (gap >= 0) {
            const nextRev = count(p.rev) + gap + step;
            if (nextRev < count(entry.rev)) {
              loweredFrom.set(id, count(entry.rev));
              entry.rev = nextRev;
              if (rec.run?.commitId === id) rec.run.rev = nextRev;
            }
          }
        }
      }
      if (entry.kind === 'place' && entry.parentCommitId && rec.history[entry.parentCommitId]) {
        const p = rec.history[entry.parentCommitId];
        if (p.kind === 'rotate' && sameBoardAndTrayKinds(entry.snap, p.snap)) {
          entry.kind = 'rotate';
          entry.parentCommitId = '__relink__';
          entry.rev = 0;
          if (rec.run?.commitId === id) rec.run.rev = 0;
        }
      }
    }
    // Pigeonhole pass: when >= 2 branches cross the eviction boundary and their combined claimed
    // evicted rotations exceed the missing seq slots before minUnpinnedRotateSeq, lower the
    // over-claiming (larger-excess / later-seq) victim and cascade down its surviving chain.
    if (minUnpinnedRotateSeq < Infinity && !singleBranchHistory) {
      const jumps = [];
      for (const [id, entry] of entries) {
        if (entry.kind !== 'rotate' || !entry.parentCommitId || !rec.history[entry.parentCommitId]) continue;
        const p = rec.history[entry.parentCommitId];
        const pSeq = count(p.seq), eSeq = count(entry.seq);
        const step = stepCost(entry, p);
        const excess = count(entry.rev) - count(p.rev) - step;
        if (excess > 0 && pSeq < minUnpinnedRotateSeq && eSeq >= minUnpinnedRotateSeq) {
          jumps.push({ id, entry, p, pSeq, eSeq, step, excess });
        }
      }
      if (jumps.length >= 2) {
        jumps.sort((a, b) => a.excess - b.excess || a.eSeq - b.eSeq);
        const trusted = [];
        const phLowered = new Map();
        for (const j of jumps) {
          let betweenBeforeMin = 0;
          for (const [, other] of entries) {
            const oSeq = count(other.seq);
            if (oSeq > j.pSeq && oSeq < minUnpinnedRotateSeq) betweenBeforeMin++;
          }
          const totalMissingBeforeMin = Math.max(0, (minUnpinnedRotateSeq - j.pSeq - 1) - betweenBeforeMin);
          let claimedByTrusted = 0;
          for (const t of trusted) {
            if (t.entry.branchId === j.entry.branchId) continue;
            if (t.pSeq >= j.pSeq) {
              claimedByTrusted += t.excess;
            } else {
              let entriesBeforeP = 0;
              for (const [, mid] of entries) {
                const mSeq = count(mid.seq);
                if (mSeq > t.pSeq && mSeq < j.pSeq) entriesBeforeP++;
              }
              const missingBeforeP = Math.max(0, (j.pSeq - t.pSeq - 1) - entriesBeforeP);
              claimedByTrusted += Math.max(0, t.excess - missingBeforeP);
            }
          }
          const remaining = Math.max(0, totalMissingBeforeMin - claimedByTrusted);
          if (j.excess > remaining) {
            const nextRev = count(j.p.rev) + remaining + j.step;
            if (nextRev < count(j.entry.rev)) {
              phLowered.set(j.id, count(j.entry.rev));
              j.entry.rev = nextRev;
              j.excess = remaining;
              if (rec.run?.commitId === j.id) rec.run.rev = nextRev;
            }
          }
          trusted.push(j);
        }
        if (phLowered.size) {
          for (const [id, entry] of entries) {
            if (!entry.parentCommitId || !phLowered.has(entry.parentCommitId)) continue;
            const p = rec.history[entry.parentCommitId];
            const pOldRev = phLowered.get(entry.parentCommitId);
            const step = stepCost(entry, p);
            if (count(entry.rev) === pOldRev + step && count(p.seq) >= minUnpinnedRotateSeq) {
              const nextRev = count(p.rev) + step;
              if (nextRev < count(entry.rev)) {
                phLowered.set(id, count(entry.rev));
                entry.rev = nextRev;
                if (rec.run?.commitId === id) rec.run.rev = nextRev;
              }
            }
          }
        }
      }
    }
    const repairedOrphanGaps = new Map();
    // Pass 1: reconnect any legacy pruned orphan whose parentCommitId was evicted by an older build.
    for (const [id, entry] of entries) {
      if (!entry.parentCommitId || rec.history[entry.parentCommitId]) continue;
      const eSeq = count(entry.seq);
      const eRev = count(entry.rev);
      let bestId = null, bestCand = null, bestRank = -1;
      for (const [candId, cand] of entries) {
        if (candId === id || cand.runId !== entry.runId || cand.snap?.over !== false) continue;
        const cSeq = count(cand.seq);
        if (cSeq >= eSeq) continue;
        if (eRev > 0 && count(cand.rev) >= eRev) continue;
        if (!sameBoardAndTrayKinds(cand.snap, entry.snap)) continue;
        // Prefer same branch, then the base non-rotate commit (place/open) over sibling rotations, then pinned.
        const rank = (cand.branchId === entry.branchId ? 8 : 0) + (cand.kind !== 'rotate' ? 4 : 0) + (cand.pinned ? 2 : 0);
        if (rank > bestRank || (rank === bestRank && cSeq > count(bestCand?.seq))) {
          bestId = candId;
          bestCand = cand;
          bestRank = rank;
        }
      }
      if (!bestCand && entry.kind === 'place') {
        for (const [candId, cand] of entries) {
          if (candId === id || cand.runId !== entry.runId || cand.snap?.over !== false) continue;
          const cSeq = count(cand.seq);
          if (cSeq >= eSeq) continue;
          if (eRev > 0 && count(cand.rev) >= eRev) continue;
          if (count(cand.snap?.moves) >= count(entry.snap?.moves) || count(cand.snap?.score) > count(entry.snap?.score)) continue;
          const rank = (cand.branchId === entry.branchId ? 8 : 0) + (cand.kind !== 'rotate' ? 4 : 0) + (cand.pinned ? 2 : 0);
          if (rank > bestRank || (rank === bestRank &&
              (count(cand.snap?.moves) > count(bestCand?.snap?.moves) ||
                (count(cand.snap?.moves) === count(bestCand?.snap?.moves) && cSeq > count(bestCand?.seq))))) {
            bestId = candId;
            bestCand = cand;
            bestRank = rank;
          }
        }
      }
      if (bestId && bestCand) {
        entry.parentCommitId = bestId;
        // When bestCand was never pinned (no read-only open ever landed on it or any evicted child),
        // every unaccounted storeSeq tick on the same branch is provably an evicted rotation.
        if (!bestCand.pinned && bestCand.branchId === entry.branchId) {
          const cSeq = count(bestCand.seq);
          let between = 0;
          for (const [, other] of entries) {
            const oSeq = count(other.seq);
            if (oSeq > cSeq && oSeq < eSeq) between++;
          }
          repairedOrphanGaps.set(id, Math.max(1, (eSeq - cSeq - 1) - between));
        } else {
          repairedOrphanGaps.set(id, 1);
        }
      }
    }
    // Pass 2: enforce monotonic lower-bound rev along every parent chain (fixing missing or downgraded legacy revs).
    const hadRev = new Set();
    for (const [id, entry] of entries) {
      if (Number.isSafeInteger(entry.rev) && entry.rev > 0) hadRev.add(id);
    }
    for (const [id, entry] of entries) {
      let minRev;
      if (entry.kind === 'open' || entry.kind === 'start') {
        minRev = 1;
      } else if (entry.parentCommitId && rec.history[entry.parentCommitId]) {
        const p = rec.history[entry.parentCommitId];
        const pRev = count(p.rev) || Math.max(1, count(p.snap?.moves) + 1);
        let evictedGap = 0;
        const pSeq = count(p.seq), eSeq = count(entry.seq);
        if (singleBranchHistory && !repairedOrphanGaps.has(id) && !p.pinned && p.branchId === entry.branchId &&
            minUnpinnedRotateSeq < Infinity && pSeq < minUnpinnedRotateSeq && eSeq > pSeq + 1) {
          let between = 0;
          for (const [, other] of entries) {
            const oSeq = count(other.seq);
            if (oSeq > pSeq && oSeq < eSeq) between++;
          }
          evictedGap = Math.max(0, (eSeq - pSeq - 1) - between);
        }
        const skipped = (droppedSteps?.get(id) || 0) + (repairedOrphanGaps.get(id) || 0) + evictedGap;
        minRev = pRev + skipped + stepCost(entry, p);
      } else {
        minRev = Math.max(1, count(entry.snap?.moves) + 1);
      }
      if (!Number.isSafeInteger(entry.rev) || entry.rev < minRev) entry.rev = minRev;
    }
    // Pass 3: anchor backwards from rec.run ONLY across legacy entries that lacked a stored rev (never across
    // already-numbered or path-compressed pruning links).
    if (rec.run?.commitId && rec.history[rec.run.commitId]) {
      const head = rec.history[rec.run.commitId];
      const hRev = count(head.rev);
      const rRev = count(rec.run.rev);
      if (rRev > hRev) head.rev = rRev;
      else if (hRev > rRev) rec.run.rev = hRev;
      if (count(head.rev) > 0) {
        let curId = rec.run.commitId;
        const seen = new Set([curId]);
        while (curId && !repairedOrphanGaps.has(curId) && !(droppedSteps?.get(curId) > 0)) {
          const cur = rec.history[curId];
          const pId = cur?.parentCommitId;
          if (!pId || seen.has(pId) || !rec.history[pId] || hadRev.has(pId)) break;
          seen.add(pId);
          const parent = rec.history[pId];
          if (parent.kind === 'open' || parent.kind === 'start') break;
          const wantParentRev = count(cur.rev) - stepCost(cur, parent);
          if (wantParentRev > count(parent.rev)) parent.rev = wantParentRev;
          curId = pId;
        }
      }
    }
  }

  function migrateRecord(rec, modeFallback) {
    if (!isPlainRecord(rec)) rec = {};
    if (modeFallback) rec.mode = modeFallback;
    rec.best = safeModeBest(rec.mode, rec.best);
    rec.storeSeq = count(rec.storeSeq);
    const st = isPlainRecord(rec.stats) ? rec.stats : {};
    rec.stats = { planes: count(st.planes), bestStreak: count(st.bestStreak), runs: count(st.runs) };
    rec.run = migrateRun(rec.run);
    if (!isPlainRecord(rec.lastFinished)) rec.lastFinished = null;
    if (rec.receipts !== undefined && !isPlainRecord(rec.receipts)) delete rec.receipts;
    rec.activeRunId ??= rec.run?.runId ?? rec.lastFinished?.runId ?? null;
    if (rec.activeRunId && rec.run && rec.run.runId !== rec.activeRunId) rec.run = null;
    rec.bestOwnerRunId ??= rec.bestOwner || null;
    rec.bestOwnerBranchId ??= rec.bestOwner || null;
    delete rec.bestOwner;
    const rawHist = isPlainRecord(rec.history) ? rec.history : null;
    const cleanHist = {};
    const invalidHistIds = new Set();
    const droppedSteps = new Map();
    if (rawHist) {
      for (const [id, entry] of Object.entries(rawHist)) {
        if (isPlainRecord(entry) && isPlainRecord(entry.snap) && (!rec.activeRunId || entry.runId === rec.activeRunId)) {
          if (entry.snap.over === true && rec.mode && !isValidModeSnap(rec.mode, entry.snap)) {
            invalidHistIds.add(id);
            continue;
          }
          if (rec.run && entry.snap === rec.run.snap) entry.snap = structuredClone(entry.snap);
          cleanHist[id] = entry;
        }
      }
      if (invalidHistIds.size) {
        for (const [id, entry] of Object.entries(cleanHist)) {
          let p = entry.parentCommitId;
          const seen = new Set([id]);
          let skipped = 0;
          while (p && invalidHistIds.has(p) && !seen.has(p) && isPlainRecord(rawHist[p])) {
            seen.add(p);
            const dropped = rawHist[p];
            const droppedParent = dropped.parentCommitId && isPlainRecord(rawHist[dropped.parentCommitId])
              ? rawHist[dropped.parentCommitId] : null;
            skipped += stepCost(dropped, droppedParent);
            p = dropped.parentCommitId;
          }
          entry.parentCommitId = p || null;
          if (skipped > 0) droppedSteps.set(id, skipped);
        }
      }
    }
    if (rec.run?.commitId && isPlainRecord(rec.run.snap) && cleanHist[rec.run.commitId]) {
      const entry = cleanHist[rec.run.commitId];
      const m = rec.mode;
      const rawMirror = m ? Store.read('tetbreak3d.run.' + m) : null;
      if (!sameSnap(rec.run.snap, entry.snap)) {
        const runValid = !m || isValidModeSnap(m, rec.run.snap);
        const histValid = !m || isValidModeSnap(m, entry.snap);
        const mirrorMatchesRun = !!(rawMirror?.commitId === rec.run.commitId && sameSnap(rec.run.snap, rawMirror.snap));
        const mirrorMatchesHist = !!(rawMirror?.commitId === rec.run.commitId && sameSnap(entry.snap, rawMirror.snap));
        const pEntry = entry.parentCommitId && cleanHist[entry.parentCommitId];
        const runScore = (runValid ? 8 : 0) + (mirrorMatchesRun ? 4 : 0) +
          (fitsParentExact(pEntry, rec.run.snap, entry.kind) ? 2 : 0);
        const histScore = (histValid ? 8 : 0) + (mirrorMatchesHist ? 4 : 0) +
          (fitsParentExact(pEntry, entry.snap, entry.kind) ? 2 : 0);
        if (runValid && runScore > histScore) {
          entry.snap = structuredClone(rec.run.snap);
        }
      } else if (count(rec.run.totalPlanes) !== count(entry.totalPlanes) ||
          count(rec.run.maxStreak) !== count(entry.maxStreak)) {
        const runCntOk = !m || (isValidRunCounters(m, rec.run) && runMatchesParent(m, { history: cleanHist }, rec.run));
        const histCntOk = !m || (isValidRunCounters(m, entry) && runMatchesParent(m, { history: cleanHist }, entry));
        const mirSame = rawMirror?.commitId === rec.run.commitId && sameSnap(rec.run.snap, rawMirror.snap);
        const mirMatchesRun = mirSame && count(rawMirror.totalPlanes) === count(rec.run.totalPlanes) &&
          count(rawMirror.maxStreak) === count(rec.run.maxStreak);
        const mirMatchesHist = mirSame && count(rawMirror.totalPlanes) === count(entry.totalPlanes) &&
          count(rawMirror.maxStreak) === count(entry.maxStreak);
        if (runCntOk && ((!histCntOk) || (mirMatchesRun && !mirMatchesHist))) {
          entry.totalPlanes = count(rec.run.totalPlanes);
          entry.maxStreak = count(rec.run.maxStreak);
        }
      }
    }
    const sanitizeFinish = fin => {
      if (!isPlainRecord(fin) || fin.runId !== rec.activeRunId) return null;
      if (fin.commitId && invalidHistIds.has(fin.commitId)) return null;
      const branchId = fin.branchId || fin.runId;
      if (fin.commitId && isPlainRecord(cleanHist[fin.commitId])) {
        const h = cleanHist[fin.commitId];
        if (h.snap.over !== true) return null;
        return {
          runId: h.runId, branchId: h.branchId || branchId, commitId: fin.commitId,
          score: count(h.snap.score), moves: count(h.snap.moves)
        };
      }
      const s = fin.score;
      const mv = count(fin.moves);
      const modeCfg = MODES[rec.mode];
      const validEven = Number.isSafeInteger(s) && s >= 0 && (s === Number.MAX_SAFE_INTEGER || s % 2 === 0);
      if (!validEven) return null;
      if (modeCfg && s > 0 && mv > 0 && s < mv * modeCfg.minCells * SCORING.perCell) return null;
      if (modeCfg && rec.stats.planes === 0 && mv > 0 && s > mv * modeCfg.maxCells * SCORING.perCell) return null;
      return { ...fin, branchId, score: s, moves: mv };
    };
    rec.lastFinished = sanitizeFinish(rec.lastFinished);
    const cleanFinished = {};
    if (isPlainRecord(rec.finishedBranches)) {
      for (const [bId, rawFb] of Object.entries(rec.finishedBranches)) {
        const fb = sanitizeFinish(isPlainRecord(rawFb) ? { ...rawFb, branchId: rawFb.branchId || bId } : null);
        if (fb) cleanFinished[fb.branchId || bId] = fb;
      }
    }
    rec.finishedBranches = cleanFinished;
    if (rec.lastFinished) {
      const bId = rec.lastFinished.branchId || rec.lastFinished.runId;
      const prev = bId ? rec.finishedBranches[bId] : null;
      if (bId && prev) {
        const sameCommit = (prev.commitId && rec.lastFinished.commitId && prev.commitId === rec.lastFinished.commitId) ||
          (prev.runId === rec.lastFinished.runId && prev.moves === rec.lastFinished.moves);
        if (sameCommit && prev.score !== rec.lastFinished.score) {
          const refBest = Math.max(rec.best, rec.mode ? Store.getBest(rec.mode) : 0);
          const prevOk = prev.score <= refBest;
          const lastOk = rec.lastFinished.score <= refBest;
          const winner = (prevOk && !lastOk) ? prev
            : (lastOk && !prevOk) ? rec.lastFinished
            : (prev.score < rec.lastFinished.score ? prev : rec.lastFinished);
          rec.finishedBranches[bId] = winner;
          rec.lastFinished = winner;
        } else if (!stronger(prev, rec.lastFinished)) {
          rec.finishedBranches[bId] = rec.lastFinished;
        }
      } else if (bId) {
        rec.finishedBranches[bId] = rec.lastFinished;
      }
    }
    for (const [id, entry] of Object.entries(cleanHist)) {
      if (entry.snap.over === true) {
        rememberFinish(rec, {
          runId: entry.runId, branchId: entry.branchId || entry.runId, commitId: id,
          score: count(entry.snap.score), moves: count(entry.snap.moves)
        });
      }
    }
    for (const fb of Object.values(rec.finishedBranches)) {
      rec.best = Math.max(rec.best, safeScore(count(fb?.score), false));
    }
    rec.history = cleanHist;
    if (rec.run?.commitId && isPlainRecord(rec.run.snap)) {
      const existing = rec.history[rec.run.commitId];
      if (!existing) {
        if (!rec.mode || (isValidModeSnap(rec.mode, rec.run.snap) &&
            isValidRunCounters(rec.mode, rec.run) && runMatchesParent(rec.mode, rec, rec.run))) {
          recordHistory(rec, rec.run, inferCommitKind(rec, rec.run));
        }
      } else {
        if (existing.snap === rec.run.snap) existing.snap = structuredClone(existing.snap);
        if (sameSnap(rec.run.snap, existing.snap)) {
          if (rec.run.celebratedRecord === true) existing.celebratedRecord = true;
          if (!Object.hasOwn(existing, 'bestAtStart') && Number.isSafeInteger(rec.run.bestAtStart)) {
            existing.bestAtStart = count(rec.run.bestAtStart);
          }
        }
      }
    }
    repairLegacyHistory(rec, droppedSteps);
    // Drop any already-finished run reopened by an older build.
    if (rec.run && isPlainRecord(rec.run.snap) && isBranchFinished(rec, rec.run)) {
      rec.run = null;
    }
    // Heal any legacy rollback where rec.run trails a valid live descendant (or higher rev on the same branch/board) in history.
    if (rec.run?.commitId && isPlainRecord(rec.run.snap) && rec.run.snap.over === false &&
        (!rec.mode || runMatchesHistory(rec.mode, rec, rec.run))) {
      let bestDesc = null;
      let anc = null;
      const runSeq = count(rec.history[rec.run.commitId]?.seq);
      for (const [id, entry] of Object.entries(rec.history)) {
        if (id === rec.run.commitId || entry.runId !== rec.run.runId || entry.snap?.over !== false) continue;
        const isDesc = isDescendantCommit(rec, { commitId: id, parentCommitId: entry.parentCommitId }, rec.run);
        const sameBranchAhead = !isDesc && entry.branchId === rec.run.branchId &&
          count(entry.rev) > count(rec.run.rev) && sameBoardAndTrayKinds(rec.run.snap, entry.snap);
        const earlierHigherRev = !isDesc && !sameBranchAhead && runSeq > count(entry.seq) &&
          entry.snap.score === rec.run.snap.score && entry.snap.moves === rec.run.snap.moves &&
          count(entry.rev) > count(rec.run.rev);
        if (!isDesc && !sameBranchAhead && !earlierHigherRev) continue;
        if (rec.mode && !isValidModeSnap(rec.mode, entry.snap)) continue;
        anc ??= finishedAncestorSet(rec);
        const cand = historyEntryToRun(rec, id, entry);
        if (entry.branchId === rec.run.branchId && rec.run.celebratedRecord) cand.celebratedRecord = true;
        if (isBranchFinished(rec, cand, anc)) continue;
        bestDesc = pickBetterCandidate(bestDesc, cand, rec);
      }
      if (bestDesc) rec.run = bestDesc;
    }
    return rec;
  }

  function isPlainRecord(v) {
    return !!v && typeof v === 'object' && !Array.isArray(v);
  }
  function isValidCounter(v) {
    return Number.isSafeInteger(v) && v >= 0;
  }
  function isValidStats(s) {
    return isPlainRecord(s) && isValidCounter(s.planes) && isValidCounter(s.bestStreak) && isValidCounter(s.runs);
  }

  function finishedAncestorSet(rec) {
    const ancestors = new Set();
    if (!isPlainRecord(rec?.history)) return ancestors;
    const queue = [];
    const addSeed = id => { if (typeof id === 'string' && id && !ancestors.has(id)) { ancestors.add(id); queue.push(id); } };
    addSeed(rec.lastFinished?.commitId);
    if (isPlainRecord(rec.finishedBranches)) {
      for (const fb of Object.values(rec.finishedBranches)) addSeed(fb?.commitId);
    }
    for (const [id, entry] of Object.entries(rec.history)) {
      if (entry?.snap?.over === true && (!rec.mode || isValidModeSnap(rec.mode, entry.snap))) addSeed(id);
    }
    while (queue.length) {
      const id = queue.pop();
      const parentId = rec.history[id]?.parentCommitId;
      if (parentId && !ancestors.has(parentId)) {
        ancestors.add(parentId);
        queue.push(parentId);
      }
    }
    return ancestors;
  }

  function isPostFinishReopened(rec, commitId, entry, anc) {
    if (!entry || !isPlainRecord(entry.snap) || !isPlainRecord(rec?.history)) return false;
    const bId = entry.branchId || entry.runId;
    const base = baseCommitId(rec, { commitId, ...entry });
    for (const [id, y] of Object.entries(rec.history)) {
      if (id === commitId || !anc.has(id) || !isPlainRecord(y?.snap)) continue;
      if (y.runId !== entry.runId || (y.branchId || y.runId) !== bId) continue;
      if (!sameBoardAndTrayKinds(entry.snap, y.snap)) continue;
      if (base !== baseCommitId(rec, { commitId: id, ...y })) continue;
      if (count(entry.rev) <= count(y.rev) && count(entry.seq) > count(y.seq)) return true;
    }
    return false;
  }

  function isBranchFinished(rec, run, ancestors = null) {
    if (!rec || !run?.snap) return false;
    const { score, moves } = run.snap;
    const bId = run.branchId || run.runId;
    const anc = ancestors || finishedAncestorSet(rec);
    if (run.commitId && anc.has(run.commitId)) return true;
    const inHistory = !!(run.commitId && isPlainRecord(rec.history?.[run.commitId]));
    const matchesFinish = fin => {
      if (!fin || run.runId !== fin.runId || bId !== (fin.branchId || fin.runId)) return false;
      if (inHistory && fin.commitId && isPlainRecord(rec.history?.[fin.commitId])) return false;
      return score <= count(fin.score) && moves <= count(fin.moves);
    };
    if (matchesFinish(rec.lastFinished)) return true;
    if (bId && matchesFinish(rec.finishedBranches?.[bId])) return true;
    if (isPlainRecord(rec.history)) {
      const runBase = inHistory ? baseCommitId(rec, run) : null;
      for (const [id, entry] of Object.entries(rec.history)) {
        if (!isPlainRecord(entry) || !isPlainRecord(entry.snap)) continue;
        if (entry.runId !== run.runId || (entry.branchId || entry.runId) !== bId) continue;
        if (anc.has(id) && sameBoardAndTrayKinds(run.snap, entry.snap) && count(run.rev) <= count(entry.rev)) {
          if (!inHistory || runBase === baseCommitId(rec, { commitId: id, ...entry })) return true;
        }
        if (!inHistory && entry.snap.over === true && (!rec.mode || isValidModeSnap(rec.mode, entry.snap)) &&
            score <= count(entry.snap.score) && moves <= count(entry.snap.moves)) {
          return true;
        }
      }
      // Reject any descendant created on top of a stale rotation reopened after completion by an older build.
      let pId = run.parentCommitId;
      const seen = new Set(run.commitId ? [run.commitId] : []);
      while (pId && !seen.has(pId) && isPlainRecord(rec.history[pId])) {
        seen.add(pId);
        if (isPostFinishReopened(rec, pId, rec.history[pId], anc)) return true;
        pId = rec.history[pId].parentCommitId;
      }
    }
    return false;
  }

  function readSessionPending(key) {
    try { return JSON.parse(sessionStorage.getItem(key)); } catch (_) { return null; }
  }
  function writeSessionPending(key, value) {
    try {
      if (value === null) sessionStorage.removeItem(key);
      else sessionStorage.setItem(key, JSON.stringify(value));
      return true;
    } catch (_) { return false; }
  }

  function isPendingCommit(m, commitId) {
    if (!commitId) return false;
    return memoryJournal.has(commitId) || !!Store.read(pendingPrefix(m) + commitId) ||
      !!readSessionPending(pendingPrefix(m) + commitId);
  }

  function isDescendantCommit(rec, desc, anc) {
    if (!desc || !anc || !anc.commitId) return false;
    let cur = desc.parentCommitId;
    const seen = new Set([desc.commitId]);
    while (cur && !seen.has(cur)) {
      if (cur === anc.commitId) return true;
      seen.add(cur);
      cur = rec?.history?.[cur]?.parentCommitId || null;
    }
    return false;
  }

  function compareCandidates(a, b, rec = null) {
    if (!a) return 1;
    if (!b) return -1;
    if (stronger(b.snap, a.snap)) return 1;
    if (stronger(a.snap, b.snap)) return -1;
    if (isDescendantCommit(rec, b, a)) return 1;
    if (isDescendantCommit(rec, a, b)) return -1;
    if (count(b.rev) !== count(a.rev)) return count(b.rev) - count(a.rev);
    return 0;
  }

  function pickBetterCandidate(mirrorCand, histCand, rec = null) {
    if (!mirrorCand) return histCand;
    if (!histCand) return mirrorCand;
    return compareCandidates(mirrorCand, histCand, rec) >= 0 ? histCand : mirrorCand;
  }

  function historyEntryToRun(rec, id, entry, baseRun = null) {
    return {
      ...(isPlainRecord(baseRun) ? baseRun : { updatedAt: Date.now() }),
      rev: Math.max(count(entry.rev), count(baseRun?.rev), count(entry.snap?.moves) + 1),
      runId: entry.runId,
      branchId: entry.branchId || baseRun?.branchId || entry.runId,
      commitId: id,
      parentCommitId: entry.parentCommitId ?? baseRun?.parentCommitId ?? null,
      snap: structuredClone(entry.snap),
      totalPlanes: count(entry.totalPlanes),
      maxStreak: count(entry.maxStreak),
      bestAtStart: count(entry.bestAtStart ?? baseRun?.bestAtStart),
      celebratedRecord: entry.celebratedRecord === true || baseRun?.celebratedRecord === true
    };
  }

  function recoverHistoryRun(m, rec, brokenRun) {
    const commitId = brokenRun?.commitId;
    const entry = commitId && isPlainRecord(rec?.history?.[commitId]) ? rec.history[commitId] : null;
    if (!entry || !isValidModeSnap(m, entry.snap) || !isValidRunCounters(m, entry) || entry.snap.over !== false) return null;
    if (rec.activeRunId && entry.runId !== rec.activeRunId) return null;
    const candidate = historyEntryToRun(rec, commitId, entry, brokenRun);
    return canSaveLiveRun(rec, candidate) ? candidate : null;
  }

  function recoverLatestLiveHistoryRun(m, rec) {
    if (!isPlainRecord(rec?.history)) return null;
    const ancestors = finishedAncestorSet(rec);
    let bestCand = null, bestSeq = -1;
    for (const [id, entry] of Object.entries(rec.history)) {
      if (!isPlainRecord(entry) || !isPlainRecord(entry.snap) || entry.snap.over !== false) continue;
      if (rec.activeRunId && entry.runId !== rec.activeRunId) continue;
      if (rec.lastFinished && (entry.kind === 'open' || entry.kind === 'start')) continue;
      if (!isValidModeSnap(m, entry.snap) || !isValidRunCounters(m, entry)) continue;
      const cand = historyEntryToRun(rec, id, entry);
      if (isBranchFinished(rec, cand, ancestors)) continue;
      const seq = count(entry.seq);
      const cmp = compareCandidates(bestCand, cand, rec);
      if (cmp > 0 || (cmp === 0 && seq > bestSeq)) {
        bestCand = cand;
        bestSeq = seq;
      }
    }
    return bestCand;
  }

  function peekModeBest(m) {
    let b = Store.getBest(m);
    const rawDisk = Store.read('tetbreak3d.record.' + m);
    const rawMem = localRecords.get(m);
    const disk = isPlainRecord(rawDisk) ? rawDisk : null;
    const mem = isPlainRecord(rawMem) ? rawMem : null;
    const saved = !disk || (mem && count(mem.storeSeq) > count(disk.storeSeq)) ? mem : disk;
    if (saved) b = Math.max(b, migrateRecord(structuredClone(saved), m).best);
    return b;
  }

  function readLocalMode(m) {
    const key = 'tetbreak3d.record.' + m;
    const rawDisk = Store.read(key);
    const disk = isPlainRecord(rawDisk) ? rawDisk : null;
    const rawMemory = localRecords.get(m);
    const memory = isPlainRecord(rawMemory) ? rawMemory : null;
    const saved = !disk || (memory && count(memory.storeSeq) > count(disk.storeSeq)) ? memory : disk;
    if (saved) {
      const rec = migrateRecord(structuredClone(saved), m);
      const hasRawRun = saved.run !== undefined && saved.run !== null;
      const rawRunWrongId = hasRawRun && isPlainRecord(saved.run) && !!saved.activeRunId && saved.run.runId !== saved.activeRunId;
      const brokenRun = isPlainRecord(rec.run) ? rec.run : null;
      const runBroken = hasRawRun && (rawRunWrongId || (!rec.run && !isPlainRecord(saved.run)) ||
        (rec.run && (!isValidModeSnap(m, rec.run.snap) || !isValidRunCounters(m, rec.run) ||
          !runMatchesParent(m, rec, rec.run) || !runMatchesHistory(m, rec, rec.run))));
      const statsDamaged = !isValidStats(saved.stats);
      if (runBroken) rec.run = null;
      const missingActiveRun = !rec.run;
      if (runBroken || missingActiveRun) {
        const histRun = runBroken ? recoverHistoryRun(m, rec, brokenRun) : null;
        const rawMirror = Store.read('tetbreak3d.run.' + m);
        const mirrorRun = isPlainRecord(rawMirror) ? migrateRun(structuredClone(rawMirror)) : null;
        if (mirrorRun?.commitId && isPlainRecord(rec.history?.[mirrorRun.commitId]) &&
            sameSnap(mirrorRun.snap, rec.history[mirrorRun.commitId].snap)) {
          mirrorRun.rev = count(rec.history[mirrorRun.commitId].rev);
        }
        const validMirror = mirrorRun && isValidModeSnap(m, mirrorRun.snap) &&
          isValidRunCounters(m, mirrorRun) && runMatchesParent(m, rec, mirrorRun) &&
          mirrorRun.snap.over === false &&
          !isPendingCommit(m, mirrorRun.commitId) &&
          canSaveLiveRun(rec, mirrorRun) &&
          (!rec.activeRunId || rec.activeRunId === mirrorRun.runId) ? mirrorRun : null;
        const liveHistRun = recoverLatestLiveHistoryRun(m, rec);
        const chosen = pickBetterCandidate(validMirror, pickBetterCandidate(histRun, liveHistRun, rec), rec);
        if (chosen) {
          rec.run = chosen;
          rec.activeRunId = chosen.runId;
          if (chosen === validMirror) {
            rec.best = Math.max(rec.best, Store.getBest(m));
            const ownsBest = chosen.bestAtStart === 0 && chosen.snap.score === rec.best && rec.best > 0;
            if (ownsBest) {
              rec.bestOwnerRunId = chosen.runId;
              rec.bestOwnerBranchId = chosen.branchId;
            }
          }
        }
      }
      if (runBroken || statsDamaged || missingActiveRun) {
        if (runBroken || statsDamaged) {
          const rawStats = Store.read('tetbreak3d.stats.' + m);
          const diskStats = isPlainRecord(rawStats) ? rawStats : null;
          rec.stats.planes = Math.max(rec.stats.planes, count(diskStats?.planes));
          rec.stats.bestStreak = Math.max(rec.stats.bestStreak, count(diskStats?.bestStreak));
          rec.stats.runs = Math.max(rec.stats.runs, count(diskStats?.runs));
        }
        rec.stats.planes = Math.max(rec.stats.planes, count(rec.run?.totalPlanes));
        rec.stats.bestStreak = Math.max(rec.stats.bestStreak, count(rec.run?.maxStreak));
      }
      rec.best = Math.max(rec.best, Store.getBest(m));
      return rec;
    }
    const rawStats = Store.read('tetbreak3d.stats.' + m);
    const stats = isPlainRecord(rawStats) ? rawStats : null;
    const rawRun = Store.read('tetbreak3d.run.' + m);
    const run = isPlainRecord(rawRun) ? migrateRun(rawRun) : null;
    const rec = { mode: m, best: Store.getBest(m), stats: { planes: count(stats?.planes),
      bestStreak: count(stats?.bestStreak), runs: count(stats?.runs) }, run, activeRunId: run?.runId ?? null, storeSeq: 0 };
    const ownsBest = run?.bestAtStart === 0 && run.snap?.score === rec.best;
    rec.bestOwnerRunId = ownsBest ? run.runId : null;
    rec.bestOwnerBranchId = ownsBest ? run.branchId : null;
    // Freeze the migration baseline before writing any provisional run to the legacy key.
    Store.write(key, rec);
    localRecords.set(m, rec);
    return structuredClone(rec);
  }

  const syncChannel = (() => {
    try { return typeof BroadcastChannel === 'function' ? new BroadcastChannel('tetbreak3d.sync') : null; }
    catch (_) { return null; }
  })();

  function mirrorCommitted(rec) {
    if (!Object.hasOwn(MODES, rec?.mode)) return;
    try { syncChannel?.postMessage({ type: 'record', mode: rec.mode, best: count(rec.best) }); } catch (_) {}
    const current = readLocalMode(rec.mode);
    if (current.storeSeq > rec.storeSeq) return;
    localRecords.set(rec.mode, rec);
    Store.write('tetbreak3d.record.' + rec.mode, rec);
    Store.write('tetbreak3d.stats.' + rec.mode, rec.stats);
    if (!pendingChanges(rec.mode).length) Store.write('tetbreak3d.run.' + rec.mode, rec.run);
    Store.setBest(rec.mode, rec.best);
  }

  let database = null;
  let usingFallback = false;
  const dbReady = new Promise(resolve => {
    try {
      const request = indexedDB.open('tetbreak3d-db', 1);
      request.onupgradeneeded = () => request.result.createObjectStore('modes', { keyPath: 'mode' });
      request.onsuccess = () => {
        if (usingFallback) { request.result.close(); return; }
        database = request.result;
        database.onversionchange = () => { database.close(); database = null; usingFallback = true; };
        resolve();
      };
      request.onerror = request.onblocked = () => { usingFallback = true; resolve(); };
    } catch (_) { usingFallback = true; resolve(); }
  });

  function syncPoint(rec, id) {
    return { id, seq: rec.storeSeq, planes: rec.stats.planes, runs: rec.stats.runs,
      commitId: rec.run?.commitId, activeRunId: rec.activeRunId };
  }

  function stronger(candidate, current) {
    return candidate.score > count(current?.score) ||
      (candidate.score === count(current?.score) && candidate.moves > count(current?.moves));
  }

  function rememberFinish(rec, finished) {
    if (!finished) return;
    if (!rec.lastFinished || !stronger(rec.lastFinished, finished)) rec.lastFinished = finished;
    rec.finishedBranches = isPlainRecord(rec.finishedBranches) ? rec.finishedBranches : {};
    const bId = finished.branchId || finished.runId;
    if (bId) {
      const prev = rec.finishedBranches[bId];
      if (!prev || !stronger(prev, finished)) rec.finishedBranches[bId] = finished;
    }
  }

  function canSaveLiveRun(rec, run) {
    if (isBranchFinished(rec, run)) return false;
    const saved = rec.run;
    if (!saved) return true;
    return (!!run.parentCommitId && run.parentCommitId === saved.commitId) || stronger(run.snap, saved.snap);
  }

  function reconcileFallback(stored, local) {
    const base = local.unsynced;
    if (!stored) {
      if (base) local.lastSync = syncPoint(local, base.id);
      delete local.unsynced;
      return local;
    }
    const hasRawRun = stored.run !== undefined && stored.run !== null;
    const rawRunWrongId = hasRawRun && isPlainRecord(stored.run) && !!stored.activeRunId && stored.run.runId !== stored.activeRunId;
    const rawRunBroken = hasRawRun && (rawRunWrongId || !isPlainRecord(stored.run) ||
      !isValidModeSnap(local.mode, stored.run.snap) || !isValidRunCounters(local.mode, stored.run));
    const rawStatsBroken = !isValidStats(stored.stats);
    migrateRecord(stored, local.mode);
    if (local.activeRunId && local.activeRunId === stored.activeRunId) {
      if (local.lastFinished?.runId === stored.activeRunId) rememberFinish(stored, local.lastFinished);
      if (isPlainRecord(local.finishedBranches)) {
        for (const fb of Object.values(local.finishedBranches)) {
          if (fb?.runId === stored.activeRunId) rememberFinish(stored, fb);
        }
      }
      if (stored.run && isBranchFinished(stored, stored.run)) stored.run = null;
    }
    const brokenStored = isPlainRecord(stored.run) ? stored.run : null;
    const localRunValid = local.run && isValidModeSnap(local.mode, local.run.snap) &&
      isValidRunCounters(local.mode, local.run) && local.run.snap.over === false;
    if (localRunValid && local.run.commitId && isPlainRecord(stored.history?.[local.run.commitId]) &&
        sameSnap(local.run.snap, stored.history[local.run.commitId].snap)) {
      local.run.rev = count(stored.history[local.run.commitId].rev);
    }
    const storedRunBroken = rawRunBroken || (stored.run && (!isValidModeSnap(local.mode, stored.run.snap) ||
      !isValidRunCounters(local.mode, stored.run) || !runMatchesParent(local.mode, stored, stored.run) ||
      !runMatchesHistory(local.mode, stored, stored.run)));
    if (storedRunBroken) stored.run = null;
    const missingActiveRun = !stored.run;
    if (storedRunBroken || missingActiveRun) {
      const histRun = storedRunBroken ? recoverHistoryRun(local.mode, stored, brokenStored) : null;
      const validLocal = localRunValid && runMatchesParent(local.mode, stored, local.run) &&
        !isPendingCommit(local.mode, local.run.commitId) &&
        canSaveLiveRun(stored, local.run) &&
        (!stored.activeRunId || stored.activeRunId === local.run.runId) ? local.run : null;
      const liveHistRun = recoverLatestLiveHistoryRun(local.mode, stored);
      const chosen = pickBetterCandidate(validLocal, pickBetterCandidate(histRun, liveHistRun, stored), stored);
      if (chosen) {
        stored.run = chosen === validLocal ? structuredClone(local.run) : chosen;
        stored.activeRunId = stored.run.runId;
        if (chosen === validLocal && !base) {
          stored.stats.planes = Math.max(stored.stats.planes, local.stats.planes, count(local.run.totalPlanes));
          stored.stats.bestStreak = Math.max(stored.stats.bestStreak, local.stats.bestStreak, count(local.run.maxStreak));
          stored.best = Math.max(stored.best, local.best);
        }
      }
    }
    if (rawStatsBroken && !base) {
      stored.stats.planes = Math.max(stored.stats.planes, local.stats.planes, count(stored.run?.totalPlanes));
      stored.stats.bestStreak = Math.max(stored.stats.bestStreak, local.stats.bestStreak, count(stored.run?.maxStreak));
      stored.stats.runs = Math.max(stored.stats.runs, local.stats.runs);
    }
    if (!base) {
      stored.stats.planes = Math.max(stored.stats.planes, count(stored.run?.totalPlanes));
      stored.stats.bestStreak = Math.max(stored.stats.bestStreak, count(stored.run?.maxStreak));
      return stored;
    }
    // Import only the lifetime deltas accrued while IDB was unavailable.
    // The watermark also covers a reload after IDB commits but before the mirror updates.
    const previous = stored.lastSync?.id === base.id ? stored.lastSync : base;
    if (rawStatsBroken) {
      const seedPlanes = previous.seq >= local.storeSeq ? local.stats.planes : count(previous.planes);
      const seedRuns = previous.seq >= local.storeSeq ? local.stats.runs : count(previous.runs);
      stored.stats.planes = Math.max(stored.stats.planes, seedPlanes);
      stored.stats.runs = Math.max(stored.stats.runs, seedRuns);
      stored.stats.bestStreak = Math.max(stored.stats.bestStreak, local.stats.bestStreak);
    }
    if (previous.seq >= local.storeSeq) {
      stored.stats.planes = Math.max(stored.stats.planes, count(stored.run?.totalPlanes));
      stored.stats.bestStreak = Math.max(stored.stats.bestStreak, count(stored.run?.maxStreak));
      return stored;
    }
    stored.stats.planes += Math.max(0, local.stats.planes - previous.planes);
    stored.stats.runs += Math.max(0, local.stats.runs - previous.runs);
    stored.stats.bestStreak = Math.max(stored.stats.bestStreak, local.stats.bestStreak);
    if (local.best > stored.best) {
      stored.best = local.best;
      stored.bestOwnerRunId = local.bestOwnerRunId;
      stored.bestOwnerBranchId = local.bestOwnerBranchId;
    }
    const sameBase = (!Object.hasOwn(previous, 'activeRunId') || previous.activeRunId === stored.activeRunId) &&
      (previous.commitId ?? previous.changeId) === stored.run?.commitId &&
      (stored.run || previous.seq === stored.storeSeq);
    const sameRun = local.activeRunId === stored.activeRunId;
    const restartedLocally = !sameRun && previous.activeRunId === stored.activeRunId;
    if (sameBase || restartedLocally || (sameRun && local.run && canSaveLiveRun(stored, local.run))) {
      stored.run = local.run;
      stored.activeRunId = local.activeRunId;
      if (!sameRun) {
        stored.lastFinished = null;
        stored.finishedBranches = {};
      }
    }
    if (local.lastFinished?.runId === stored.activeRunId) rememberFinish(stored, local.lastFinished);
    if (isPlainRecord(local.finishedBranches)) {
      for (const fb of Object.values(local.finishedBranches)) {
        if (fb?.runId === stored.activeRunId) rememberFinish(stored, fb);
      }
    }
    stored.storeSeq = Math.max(stored.storeSeq, local.storeSeq);
    stored.receipts = { ...stored.receipts, ...local.receipts };
    if (isPlainRecord(local.history)) {
      for (const [id, entry] of Object.entries(local.history)) {
        if (isPlainRecord(entry) && entry.runId === stored.activeRunId) {
          if (!stored.history[id]) stored.history[id] = entry;
          else if (entry.pinned) stored.history[id].pinned = true;
        }
      }
    }
    stored.lastSync = syncPoint(local, base.id);
    stored.stats.planes = Math.max(stored.stats.planes, count(stored.run?.totalPlanes));
    stored.stats.bestStreak = Math.max(stored.stats.bestStreak, count(stored.run?.maxStreak));
    return stored;
  }

  let locksUsable = !!navigator.locks;
  function commitModeTx(m, mutator) {
    if (!database && !usingFallback) return dbReady.then(() => commitModeTx(m, mutator));
    // Include the mirror write in the lock so an IDB tab and a fallback tab
    // cannot both import the same journal before either sees the other's receipt.
    const commit = () => commitMode(m, mutator);
    if (!locksUsable) return commit();
    let ran = false;
    const runOnce = () => { ran = true; return commit(); };
    try {
      return navigator.locks.request('tetbreak3d.mode.' + m, runOnce).catch(err => {
        if (ran) throw err;
        locksUsable = false;
        return commit();
      });
    } catch (_) {
      locksUsable = false;
      return commit();
    }
  }

  function commitMode(m, mutator) {
    function localCommit() {
      const rec = readLocalMode(m);
      rec.unsynced ??= syncPoint(rec, uniqueId());
      const result = mutator(rec);
      mirrorCommitted(rec);
      return { rec, result };
    }
    if (!database) return Promise.resolve(localCommit());
    return new Promise((resolve, reject) => {
      const tx = database.transaction('modes', 'readwrite');
      const store = tx.objectStore('modes');
      const get = store.get(m);
      let rec, result;
      get.onsuccess = () => {
        rec = reconcileFallback(get.result, readLocalMode(m));
        result = mutator(rec);
        store.put(rec);
      };
      tx.oncomplete = () => { mirrorCommitted(rec); resolve({ rec, result }); };
      tx.onabort = () => reject(tx.error);
    }).catch(() => {
      database?.close();
      database = null;
      usingFallback = true;
      return localCommit();
    });
  }

  // A journal entry survives navigation before IDB completes. Receipts make replay
  // idempotent even if the page disappears between commit and journal removal.
  const pendingPrefix = m => 'tetbreak3d.pending.' + m + '.';
  const memoryJournal = new Map();
  const purgedInvalidCommits = new Map();
  const PENDING_KINDS = new Set(['open', 'start', 'place', 'rotate']);
  function markPurgedInvalid(m, id) {
    if (typeof id !== 'string' || !id.length) return;
    let set = purgedInvalidCommits.get(m);
    if (!set) purgedInvalidCommits.set(m, set = new Set());
    set.add(id);
  }
  function isValidModeSnap(m, snap) {
    if (!Object.hasOwn(MODES, m) || !isPlainRecord(snap)) return false;
    const cache = (isValidModeSnap.cache ||= {});
    const g = cache[m] ||= new Game(() => 0.5, { mode: m });
    return snap.allowRotate === g.allowRotate && g.importState(snap) && snap.over === g.over;
  }
  function isValidPendingChange(change, m) {
    if (!isPlainRecord(change) ||
        typeof change.id !== 'string' || !change.id.length ||
        !Number.isFinite(change.order) ||
        !PENDING_KINDS.has(change.kind) ||
        !isPlainRecord(change.run) ||
        !isPlainRecord(change.run.snap) ||
        change.run.snap.mode !== m ||
        (change.kind === 'place' && (!Number.isSafeInteger(change.planes) || change.planes < 0))) {
      return false;
    }
    if ((change.kind === 'open' || change.kind === 'start') && change.run.snap.over !== false) return false;
    if (change.kind === 'start' && (change.run.snap.moves !== 0 || change.run.snap.score !== 0)) return false;
    if (change.kind === 'place') {
      const snap = change.run.snap;
      const cleared = change.planes > 0;
      const modeCfg = MODES[m];
      if (Object.hasOwn(change.run, 'maxStreak')) {
        const ms = change.run.maxStreak;
        const firstClearMoves = Math.ceil((modeCfg.size * modeCfg.size) / modeCfg.maxPlaneCells);
        if (!Number.isSafeInteger(ms) || ms < snap.streak) return false;
        if (Object.hasOwn(change.run, 'totalPlanes') && ms > count(change.run.totalPlanes)) return false;
        if (ms > Math.max(0, snap.moves - firstClearMoves + 1)) return false;
      }
      if (cleared) {
        if (change.planes > modeCfg.maxPlanesPerMove || snap.moves < 1 ||
            snap.movesSinceClear !== 0 || snap.streak < 1) return false;
        if (Object.hasOwn(change.run, 'totalPlanes') && change.planes > count(change.run.totalPlanes)) return false;
        const n = modeCfg.size, planeCells = n * n;
        let occupied = 0;
        if (Array.isArray(snap.board)) for (const c of snap.board) if (c) occupied++;
        const lastMinCells = modeCfg.minCellsForPlanes[change.planes] || planeCells;
        const priorClears = Math.max(0, snap.streak - 1);
        const minCellsTotal = Math.max(snap.moves * modeCfg.minCells, occupied + lastMinCells + priorClears * planeCells);
        const priorBonus = priorClears ? 3 * planeCells * priorClears * (priorClears + 3) : 0;
        const lastBonus = TBCore.planeScore(change.planes, snap.streak, n);
        const emptyBonus = occupied === 0 ? SCORING.boardClear : 0;
        const minScoreForMove = Math.min(Number.MAX_SAFE_INTEGER,
          minCellsTotal * SCORING.perCell + priorBonus + lastBonus + emptyBonus);
        if (snap.score < minScoreForMove) return false;
      } else if (snap.movesSinceClear === 0) return false;
    }
    return isValidModeSnap(m, change.run.snap);
  }
  function pendingChanges(m) {
    const changes = [];
    const seenIds = new Set();
    for (const [id, ev] of memoryJournal.entries()) {
      if (isValidPendingChange(ev, m)) {
        if (!seenIds.has(ev.id)) { seenIds.add(ev.id); changes.push(ev); }
      } else if (ev?.run?.snap?.mode === m) {
        markPurgedInvalid(m, ev?.id || ev?.run?.commitId || id);
        memoryJournal.delete(id);
      }
    }
    const prefix = pendingPrefix(m);
    const invalidKeys = [];
    try {
      for (let i = 0; i < localStorage.length; i++) {
        const key = localStorage.key(i);
        if (!key?.startsWith(prefix)) continue;
        const change = Store.read(key);
        if (isValidPendingChange(change, m)) {
          if (!seenIds.has(change.id)) { seenIds.add(change.id); changes.push(change); }
        } else {
          markPurgedInvalid(m, change?.id || change?.run?.commitId || key.slice(prefix.length));
          invalidKeys.push(key);
        }
      }
      for (const key of invalidKeys) Store.write(key, null);
    } catch (_) {}
    const invalidSessionKeys = [];
    try {
      for (let i = 0; i < sessionStorage.length; i++) {
        const key = sessionStorage.key(i);
        if (!key?.startsWith(prefix)) continue;
        const change = readSessionPending(key);
        if (isValidPendingChange(change, m)) {
          if (!seenIds.has(change.id)) { seenIds.add(change.id); changes.push(change); }
        } else {
          markPurgedInvalid(m, change?.id || change?.run?.commitId || key.slice(prefix.length));
          invalidSessionKeys.push(key);
        }
      }
      for (const key of invalidSessionKeys) writeSessionPending(key, null);
    } catch (_) {}
    return changes.sort((a, b) => a.order - b.order || a.id.localeCompare(b.id));
  }

  function projectedMode(m, changes = pendingChanges(m)) {
    const rec = readLocalMode(m);
    rec.receipts ??= {};
    const invalidCommits = new Set(purgedInvalidCommits.get(m) || []);
    const validCommits = new Set();
    for (const [id, r] of Object.entries(rec.receipts)) {
      if (r?.invalid) invalidCommits.add(id);
      else if (r) validCommits.add(id);
    }
    for (const change of changes) {
      rec.receipts[change.id] ??= applyChange(rec, change, invalidCommits, validCommits);
      if (rec.receipts[change.id]?.invalid) invalidCommits.add(change.id);
      else validCommits.add(change.id);
    }
    return rec;
  }

  function sameTrayItem(a, b) {
    if (a === null || b === null) return a === b;
    return !!a && !!b && a.shapeId === b.shapeId && a.color === b.color && a.rotKey === b.rotKey;
  }

  function poseForTrayItem(modeCfg, item) {
    if (!item) return null;
    const shape = modeCfg.shapes.find(sh => sh.id === item.shapeId);
    return shape?.orientations.find(o => o.key === item.rotKey) || null;
  }

  function isValidPlaceDelta(prevSnap, nextSnap, planes) {
    const modeCfg = MODES[nextSnap?.mode];
    if (!modeCfg || !prevSnap || prevSnap.mode !== nextSnap.mode) return true;
    if (prevSnap.over !== false || prevSnap.allowRotate !== nextSnap.allowRotate) return false;
    if (nextSnap.moves !== prevSnap.moves + 1) return false;
    if (planes === 0) {
      if (nextSnap.movesSinceClear !== prevSnap.movesSinceClear + 1) return false;
      const expectedStreak = nextSnap.movesSinceClear >= SCORING.comboGrace ? 0 : prevSnap.streak;
      if (nextSnap.streak !== expectedStreak) return false;
    } else {
      if (nextSnap.movesSinceClear !== 0 || nextSnap.streak !== prevSnap.streak + 1) return false;
    }
    const n = modeCfg.size;
    const pb = prevSnap.board, nb = nextSnap.board;
    const prevTray = prevSnap.tray, nextTray = nextSnap.tray;
    if (!Array.isArray(pb) || !Array.isArray(nb) || pb.length !== n ** 3 || nb.length !== pb.length) return false;
    if (!Array.isArray(prevTray) || !Array.isArray(nextTray) ||
        prevTray.length !== modeCfg.tray || nextTray.length !== modeCfg.tray) return false;

    const prevNonNull = prevTray.filter(Boolean).length;
    if (prevNonNull < 1) return false;
    const dealt = prevNonNull === 1 || (modeCfg.refill === 'keep' && prevSnap.placedThisRound + 1 >= modeCfg.perRound);
    const candSlots = [];
    if (!dealt) {
      if (nextSnap.placedThisRound !== prevSnap.placedThisRound + 1) return false;
      let usedSlot = -1;
      for (let i = 0; i < prevTray.length; i++) {
        if (prevTray[i] !== null && nextTray[i] === null) {
          if (usedSlot >= 0) return false;
          usedSlot = i;
        } else if (!sameTrayItem(prevTray[i], nextTray[i])) {
          return false;
        }
      }
      if (usedSlot < 0) return false;
      candSlots.push(usedSlot);
    } else {
      if (nextSnap.placedThisRound !== 0 || !nextTray.every(Boolean)) return false;
      if (modeCfg.refill === 'keep' && prevNonNull > 1) {
        for (let s = 0; s < prevTray.length; s++) {
          if (!prevTray[s]) continue;
          const kept = prevTray.filter((p, i) => p && i !== s);
          if (kept.every((k, idx) => sameTrayItem(k, nextTray[idx]))) candSlots.push(s);
        }
      } else {
        for (let s = 0; s < prevTray.length; s++) if (prevTray[s]) candSlots.push(s);
      }
    }
    if (!candSlots.length) return false;

    const added = [];
    let removed = 0, changed = 0, nextEmpty = true;
    for (let i = 0; i < pb.length; i++) {
      if (nb[i]) nextEmpty = false;
      if (pb[i] === 0 && nb[i] !== 0) added.push(i);
      else if (pb[i] !== 0 && nb[i] === 0) removed++;
      else if (pb[i] !== 0 && nb[i] !== pb[i]) changed++;
    }
    if (changed > 0) return false;

    if (planes === 0) {
      if (removed > 0 || !added.length) return false;
      const color = nb[added[0]];
      let minX = n, minY = n, minZ = n;
      const coords = [];
      for (const i of added) {
        if (nb[i] !== color) return false;
        const c = TBCore.coordsOf(i, n);
        coords.push(c);
        if (c[0] < minX) minX = c[0];
        if (c[1] < minY) minY = c[1];
        if (c[2] < minZ) minZ = c[2];
      }
      const addedKey = coords.map(([x, y, z]) => `${x - minX},${y - minY},${z - minZ}`).join(';');
      for (const slot of candSlots) {
        const item = prevTray[slot];
        if (item.color !== color) continue;
        const pose = poseForTrayItem(modeCfg, item);
        if (!pose || pose.cells.length !== added.length || pose.key !== addedKey) continue;
        if (nextSnap.score !== Math.min(Number.MAX_SAFE_INTEGER, prevSnap.score + pose.cells.length * SCORING.perCell)) continue;
        const pv = TBCore.previewPlacement(pb, pose, minX, minY, minZ);
        if (pv && pv.planeCount === 0) return true;
      }
      return false;
    }

    const emptyBonus = nextEmpty ? SCORING.boardClear : 0;
    const pBonus = TBCore.planeScore(planes, nextSnap.streak, n);
    for (const slot of candSlots) {
      const item = prevTray[slot];
      if (added.length && added.some(i => nb[i] !== item.color)) continue;
      const pose = poseForTrayItem(modeCfg, item);
      if (!pose) continue;
      const origins = [];
      if (added.length) {
        const [fx, fy, fz] = TBCore.coordsOf(added[0], n);
        for (const [cx, cy, cz] of pose.cells) {
          const ox = fx - cx, oy = fy - cy, oz = fz - cz;
          if (ox >= 0 && oy >= 0 && oz >= 0 && ox + pose.w <= n && oy + pose.h <= n && oz + pose.d <= n) {
            origins.push([ox, oy, oz]);
          }
        }
      } else {
        for (let oy = 0; oy <= n - pose.h; oy++)
          for (let oz = 0; oz <= n - pose.d; oz++)
            for (let ox = 0; ox <= n - pose.w; ox++) origins.push([ox, oy, oz]);
      }
      for (const [ox, oy, oz] of origins) {
        const pv = TBCore.previewPlacement(pb, pose, ox, oy, oz);
        if (!pv || pv.planeCount !== planes) continue;
        const earned = pv.placedCells.length * SCORING.perCell + pBonus +
          SCORING.crossAxisBonus[pv.axisCount] * nextSnap.streak + emptyBonus;
        if (nextSnap.score !== Math.min(Number.MAX_SAFE_INTEGER, prevSnap.score + earned)) continue;
        const clearedSet = new Set(pv.cells);
        const placedSet = new Set(pv.placedCells);
        let boardOk = true;
        for (let i = 0; i < pb.length; i++) {
          const expected = clearedSet.has(i) ? 0 : placedSet.has(i) ? item.color : pb[i];
          if (nb[i] !== expected) { boardOk = false; break; }
        }
        if (boardOk) return true;
      }
    }
    return false;
  }

  function isValidRotateDelta(prevRun, nextRun) {
    const a = prevRun?.snap, b = nextRun?.snap;
    const modeCfg = MODES[b?.mode];
    if (!modeCfg || !a || !b || a.mode !== b.mode || !a.allowRotate || !b.allowRotate) return false;
    if (a.score !== b.score || a.moves !== b.moves || a.streak !== b.streak ||
        a.movesSinceClear !== b.movesSinceClear || a.placedThisRound !== b.placedThisRound ||
        a.over !== b.over) return false;
    if (Object.hasOwn(nextRun, 'totalPlanes') && count(nextRun.totalPlanes) !== count(prevRun.totalPlanes)) return false;
    if (Object.hasOwn(nextRun, 'maxStreak') && count(nextRun.maxStreak) !== count(prevRun.maxStreak)) return false;
    if (!Array.isArray(a.board) || !Array.isArray(b.board) || a.board.length !== b.board.length) return false;
    for (let i = 0; i < a.board.length; i++) if (a.board[i] !== b.board[i]) return false;
    if (!Array.isArray(a.tray) || !Array.isArray(b.tray) || a.tray.length !== b.tray.length) return false;
    for (let i = 0; i < a.tray.length; i++) {
      if ((a.tray[i] === null) !== (b.tray[i] === null)) return false;
      if (a.tray[i] && (a.tray[i].shapeId !== b.tray[i].shapeId || a.tray[i].color !== b.tray[i].color)) return false;
    }
    // Every non-null tray piece must rotate together under one valid axis turn.
    for (const axis of ['x', 'y', 'z']) {
      for (const dir of [1, -1, 2]) {
        let ok = true;
        for (let i = 0; i < a.tray.length; i++) {
          if (!a.tray[i]) continue;
          const pose = poseForTrayItem(modeCfg, a.tray[i]);
          if (!pose || TBCore.rotateCells(pose.cells, axis, dir).key !== b.tray[i].rotKey) {
            ok = false;
            break;
          }
        }
        if (ok) return true;
      }
    }
    return false;
  }

  function applyChange(rec, change, invalidCommits = null) {
    if (!isPlainRecord(change)) return { accepted: false, celebrated: false, invalid: true };
    const { kind } = change;
    const run = migrateRun(change.run, change.parentId);
    if (!run || !isPlainRecord(run.snap)) return { accepted: false, celebrated: false, invalid: true };
    const saved = rec.run;
    const followsSaved = !!run.parentCommitId && saved?.commitId === run.parentCommitId;
    if (run.parentCommitId && invalidCommits?.has(run.parentCommitId)) {
      return { accepted: false, celebrated: false, invalid: true };
    }
    if ((kind === 'place' || kind === 'rotate') && saved &&
        run.runId === saved.runId && run.branchId === saved.branchId &&
        run.parentCommitId && !followsSaved) {
      return { accepted: false, celebrated: false, invalid: true };
    }
    const parent = followsSaved
      ? saved
      : (run.parentCommitId && isPlainRecord(rec.history?.[run.parentCommitId]) &&
          rec.history[run.parentCommitId].runId === run.runId ? rec.history[run.parentCommitId] : null);
    if (kind === 'rotate' && parent) {
      if (!isValidRotateDelta(parent, run)) {
        return { accepted: false, celebrated: false, invalid: true };
      }
      run.totalPlanes = count(parent.totalPlanes);
      run.maxStreak = Math.max(count(run.maxStreak), count(parent.maxStreak));
    }
    const baseline = followsSaved ? saved.bestAtStart : run.bestAtStart;
    const prevBest = Math.max(count(rec.best), count(baseline));
    const score = run.snap.score;
    let celebrated = run.celebratedRecord || (followsSaved && saved.branchId === run.branchId && saved.celebratedRecord) || false;
    if (kind === 'place') {
      if (parent && !isValidPlaceDelta(parent.snap, run.snap, change.planes)) {
        return { accepted: false, celebrated: false, invalid: true };
      }
      if (parent && Object.hasOwn(run, 'totalPlanes') &&
          count(run.totalPlanes) !== count(parent.totalPlanes) + change.planes) {
        return { accepted: false, celebrated: false, invalid: true };
      }
      if (parent && Object.hasOwn(run, 'maxStreak') &&
          count(run.maxStreak) > Math.max(count(parent.maxStreak), run.snap.streak)) {
        return { accepted: false, celebrated: false, invalid: true };
      }
      run.totalPlanes = parent
        ? count(parent.totalPlanes) + change.planes
        : Math.max(count(run.totalPlanes), change.planes);
      rec.stats.planes += change.planes;
      rec.stats.runs += Number(run.snap.over);
      const effectiveMaxStreak = Math.max(count(run.maxStreak), run.snap.streak, parent ? count(parent.maxStreak) : 0);
      run.maxStreak = effectiveMaxStreak;
      rec.stats.bestStreak = Math.max(rec.stats.bestStreak, effectiveMaxStreak);
      const needsFirstClear = prevBest === 0 || (baseline === 0 && !celebrated &&
        rec.bestOwnerBranchId === run.branchId && rec.bestOwnerRunId === run.runId);
      if (score > prevBest && (!needsFirstClear || change.planes > 0 || run.snap.over)) {
        rec.best = score;
        rec.bestOwnerBranchId = run.branchId;
        rec.bestOwnerRunId = run.runId;
        celebrated = true;
      }
    }
    const next = { ...run, bestAtStart: baseline, celebratedRecord: celebrated };
    if (kind === 'open' || kind === 'start') {
      if (kind === 'start' || !saved) {
        rec.activeRunId = run.runId;
        rec.lastFinished = null;
        rec.finishedBranches = {};
        rec.history = {};
        rec.run = { ...next, parentCommitId: null, rev: 1, bestAtStart: prevBest };
        recordHistory(rec, rec.run, kind);
      } else if (saved?.commitId) {
        // Another tab just hydrated from this saved commit; pin it so sibling moves/rotations cannot evict it.
        if (!rec.history?.[saved.commitId]) recordHistory(rec, saved, inferCommitKind(rec, saved));
        if (rec.history?.[saved.commitId]) rec.history[saved.commitId].pinned = true;
      }
    } else if (!rec.activeRunId || run.runId === rec.activeRunId) {
      rec.activeRunId ??= run.runId;
      recordHistory(rec, next, kind);
      if (run.snap.over) {
        if (followsSaved) rec.run = null;
        rememberFinish(rec, { runId: run.runId, branchId: run.branchId, commitId: run.commitId,
          score, moves: run.snap.moves });
      } else if (canSaveLiveRun(rec, run)) {
        rec.run = next;
      }
    }
    rec.storeSeq = count(rec.storeSeq) + 1;
    return { accepted: rec.run?.commitId === run.commitId ||
      (run.runId === rec.activeRunId && run.snap.over && followsSaved), celebrated };
  }

  function commitChange(m, change, validate = null) {
    // All tabs serialize pending events in the same store transaction. A reload
    // can finish a previous tab's write without replaying its score or stats.
    return commitModeTx(m, rec => {
      const pending = pendingChanges(m);
      if (!pending.some(ev => ev.id === change.id) &&
          ((!change.journaled && !change.sessionJournaled) || Store.read(pendingPrefix(m) + change.id) ||
            readSessionPending(pendingPrefix(m) + change.id))) pending.push(change);
      const receipts = rec.receipts || {};
      const nextReceipts = {};
      if (validate) {
        if (rec.run && !validate(rec.run)) rec.run = null;
        const best = Store.getBest(m);
        if (best > rec.best) {
          rec.best = best;
          rec.bestOwnerBranchId = rec.bestOwnerRunId = null;
        }
      }
      const invalidCommits = new Set(purgedInvalidCommits.get(m) || []);
      const validCommits = new Set();
      for (const [id, r] of Object.entries(receipts)) {
        if (r?.invalid) invalidCommits.add(id);
        else if (r) validCommits.add(id);
      }
      for (const event of pending) {
        nextReceipts[event.id] = Object.hasOwn(receipts, event.id)
          ? receipts[event.id] : applyChange(rec, event, invalidCommits, validCommits);
        if (nextReceipts[event.id]?.invalid) invalidCommits.add(event.id);
        else validCommits.add(event.id);
      }
      rec.receipts = nextReceipts;
      return nextReceipts[change.id] ?? receipts[change.id] ?? false;
    }).then(({ rec, result }) => {
      memoryJournal.delete(change.id);
      Store.write(pendingPrefix(m) + change.id, null);
      writeSessionPending(pendingPrefix(m) + change.id, null);
      // The writer normally acknowledges its event. A new document also cleans
      // up entries that it recovered during hydration.
      if (change.recover) {
        for (const id of change.recover) {
          if (Object.hasOwn(rec.receipts, id)) {
            Store.write(pendingPrefix(m) + id, null);
            writeSessionPending(pendingPrefix(m) + id, null);
          }
        }
      }
      Store.write('tetbreak3d.run.' + m, projectedMode(m).run);
      return { rec, receipt: result };
    });
  }

  function haptic(ms) {
    try {
      const n = window.TetBreakNative;
      if (n && n.vibrate) n.vibrate(ms);
      else if (navigator.vibrate) navigator.vibrate(ms);
    } catch (_) { /* ignore */ }
  }

  // ---------------------------------------------------------------- DOM
  const $ = id => document.getElementById(id);
  const stageCanvas = $('stage');
  const fxCanvas = $('fx2d');
  const fxCtx = fxCanvas.getContext('2d');
  const resultCard = $('gameOver').querySelector('.card');

  // ---------------------------------------------------------------- WebGL2 Renderer
  let renderer = null;
  try {
    renderer = new TBRenderer3D(stageCanvas);
  } catch (err) {
    console.error('WebGL2 init failed:', err);
  }
  if (!renderer || !renderer.ok) {
    $('webglFallback').classList.add('show');
    return;
  }

  // ---------------------------------------------------------------- state
  let mode = Store.getMode();
  let game = new Game(Math.random, { mode });
  let N = game.size;
  let best = Store.getBest(mode);
  let bestAtStart = best;
  let runId, branchId, runRev, lastCommitId, lastAcceptedOrder;
  let hydration = null;
  let lastOrder = 0;
  let celebratedRecord = false;
  let recordCuePlayed = false;
  let isRecordOwner = false;
  let shownScore = 0;
  let totalPlanes = 0;
  let maxStreak = 0;

  let lockedLayer = -1;       // -1 = Auto smart height, 0..N-1 = locked X-ray slice
  let selectedSlot = -1;      // tapped/selected dock slot for click-to-place + orbit
  let selectedKept = false;   // true when selectedSlot was tapped from an active kept survivor
  let hoverSlot = -1;         // mouse-hovered dock slot
  let selectedGhost = null;   // live ghost when moving cursor with a selected piece
  let drag = null;            // Captured tray piece, pointer position and current pick
  let orbit = null;           // { pointerId, x, y, startX, startY, moved, tapPlace }
  let selectedBlockedGhost = null;
  let isolatedPlane = null;
  let nearPlanes = [];
  let fits = [];
  let lastPointerX = 0, lastPointerY = 0, hasPointer = false;
  let wasCameraMoving = false, prevButtons = 0;
  let tiltAxis = 'x', lastYawSign = -1;
  const activePointers = new Map();
  const pinchMoved = new Set();
  let pinchDist = 0;
  let pinchZoom = 1;
  let wheelLayerAcc = 0;
  let lastWheelT = 0;
  let wheelPiece = null;
  const WHEEL_LAYER_STEP = 60;

  let rotAnims = {};          // slot -> { axis, dir, t0, duration }
  let dealT0 = performance.now();
  let dealSlots = null;
  let placeFx = [], keptAnim = null;
  let returning = [];
  let keptTagUntil = 0;
  let stoneTimer = null;
  let overT0 = 0;
  let resultInsetBottom = 0, resultInsetRight = 0;
  let resultCardOpening = false;
  let overTimer = null;
  let bumpT0 = -1e9;
  let flashAlpha = 0;
  let flashColor = '#ffffff';
  let lastSnapKey = '';
  let camPresetIdx = 0;
  const CAM_PRESETS = [
    { id: 'iso', label: 'ISO' },
    { id: 'high', label: 'HOCH' },
    { id: 'under', label: 'UNTEN' },
    { id: 'front', label: 'FRONT' }
  ];

  let texts = [];             // 2D floating callouts
  let dpr = 1;
  let viewW = window.innerWidth;
  let viewH = window.innerHeight;
  let lastFrameT = 0;
  let rafId = 0;

  const clamp01 = v => v < 0 ? 0 : v > 1 ? 1 : v;

  // ---------------------------------------------------------------- audio unlock & UI sync
  function ensureAudio(e) {
    if (e.isTrusted && Audio?.needsUnlock()) Audio.unlock().catch(() => {});
  }
  for (const type of ['pointerdown', 'pointermove', 'pointerup', 'keydown', 'keyup', 'click']) {
    window.addEventListener(type, ensureAudio, { capture: true, passive: true });
  }

  function updateAudioButtons() {
    if (!Audio) return;
    const muted = Audio.isMuted();
    const amb = Audio.isAmbienceEnabled();
    const soundBtn = $('soundBtn');
    const ambBtn = $('ambienceBtn');
    $('soundOnIcon').style.display = muted ? 'none' : '';
    $('soundOffIcon').style.display = muted ? '' : 'none';
    soundBtn.classList.toggle('off', muted);
    soundBtn.setAttribute('aria-pressed', String(!muted));
    soundBtn.setAttribute('aria-label', muted ? 'Ton einschalten' : 'Ton stummschalten');
    ambBtn.classList.toggle('off', muted || !amb);
    ambBtn.classList.toggle('active', !muted && amb);
    ambBtn.setAttribute('aria-pressed', String(!muted && amb));
    ambBtn.setAttribute('aria-label', (!muted && amb) ? 'Atmosphäre ausschalten' : 'Atmosphäre einschalten');
  }

  // ---------------------------------------------------------------- HUD & Layer Rail
  function buildLayerRail() {
    const list = $('layerList');
    list.innerHTML = '';
    for (let y = N - 1; y >= 0; y--) {
      const btn = document.createElement('button');
      btn.className = 'layer-btn';
      btn.dataset.layer = String(y);
      btn.title = `Ebene ${y + 1} sperren + Röntgenblick (${y + 1})`;
      btn.innerHTML = `<span>L${y + 1}</span><span class="layer-bar"><span class="layer-bar-fill"></span></span>`;
      btn.addEventListener('click', () => {
        setLockedLayer(lockedLayer === y ? -1 : y);
      });
      list.appendChild(btn);
    }
  }

  function setLockedLayer(layer, fromWheel = false) {
    if (game.over) return;
    if (!fromWheel) wheelLayerAcc = 0;
    const clamped = layer < 0 ? -1 : Math.max(0, Math.min(N - 1, layer));
    if (clamped === lockedLayer && !isolatedPlane) return;
    isolatedPlane = null;
    lockedLayer = clamped;
    if (lockedLayer >= 0) {
      const targetSin = Math.sin(renderer.targetPitch);
      if (Math.abs(targetSin) < 0.18) {
        const targetCos = Math.cos(renderer.targetPitch);
        const want = targetSin < 0 ? -0.36 : 0.36;
        const goalPitch = targetCos < 0 ? Math.PI - want : want;
        const dPitch = Math.atan2(Math.sin(goalPitch - renderer.targetPitch), Math.cos(goalPitch - renderer.targetPitch));
        renderer.nudgeCameraTarget(0, dPitch);
        $('camViewTag').textContent = 'FREI';
      }
    }
    if (Audio) Audio.playLayerSelect(lockedLayer, N);
    haptic(6);
    updateLayerRail();
    refreshActiveGhost();
    updateActionBar();
  }

  function stepLayer(delta, fromWheel = false) {
    if (lockedLayer < 0) {
      setLockedLayer(delta > 0 ? 0 : N - 1, fromWheel);
    } else {
      const next = lockedLayer + delta;
      if (next < 0 || next >= N) setLockedLayer(-1, fromWheel);
      else setLockedLayer(next, fromWheel);
    }
  }

  function updateLayerRail() {
    const fills = layerFillCounts(game.board, N).y;
    const cap = N * N;
    const auto = lockedLayer < 0 && !isolatedPlane;
    $('layerAutoBtn').classList.toggle('active', auto);
    $('layerAutoBtn').setAttribute('aria-pressed', String(auto));
    document.querySelectorAll('#layerList .layer-btn').forEach(btn => {
      const y = parseInt(btn.dataset.layer, 10);
      const count = fills[y] || 0;
      const pct = Math.round((count / cap) * 100);
      btn.classList.toggle('active', lockedLayer === y);
      btn.setAttribute('aria-pressed', String(lockedLayer === y));
      btn.classList.toggle('almost', count >= cap - 2 && count < cap);
      const fillEl = btn.querySelector('.layer-bar-fill');
      if (fillEl) fillEl.style.width = pct + '%';
    });
    for (const chip of $('nearChips').children) {
      const active = isolatedPlane?.axis === chip.dataset.axis && isolatedPlane.index === Number(chip.dataset.index);
      chip.setAttribute('aria-pressed', String(active));
    }
  }

  function boardChanged() {
    fits = game.tray.map((piece, i) => !!piece && game.pieceFits(i));
    nearPlanes = game.over ? [] : TBCore.nearFullPlanes(game.board, N, 2);
    updateNearChips();
    updateLayerRail();
  }

  function updateNearChips() {
    const walls = nearPlanes.filter(p => p.axis !== 'y');
    if (isolatedPlane && !walls.some(p => p.axis === isolatedPlane.axis && p.index === isolatedPlane.index)) {
      isolatedPlane = null;
    }
    const chips = walls.map(({ axis, index, filled, total }) => {
      const chip = document.createElement('button');
      chip.type = 'button';
      chip.dataset.axis = axis;
      chip.dataset.index = index;
      chip.textContent = `${axis.toUpperCase()}${index + 1} · ${filled}/${total}`;
      chip.title = `Röntgenblick für Wand ${axis.toUpperCase()}${index + 1}`;
      chip.addEventListener('click', () => toggleIsolatedPlane(axis, index));
      return chip;
    });
    const hadChips = $('nearChips').children.length > 0;
    $('nearChips').replaceChildren(...chips);
    if (hadChips !== (chips.length > 0)) layout();
  }

  function toggleIsolatedPlane(axis, index) {
    wheelLayerAcc = 0;
    const same = isolatedPlane?.axis === axis && isolatedPlane.index === index;
    lockedLayer = -1;
    isolatedPlane = same ? null : { axis, index };
    if (!same) {
      const tYaw = renderer.targetYaw, tPitch = renderer.targetPitch;
      const cy = Math.cos(tYaw), sy = Math.sin(tYaw), cp = Math.cos(tPitch), sp = Math.sin(tPitch);
      const tBack = [sy * cp, sp, cy * cp];
      const ax = axis === 'x' ? 0 : 2;
      if (Math.abs(tBack[ax]) < 0.62) {
        const baseYaw = axis === 'x' ? Math.PI / 2 : 0;
        const normalYaw = baseYaw + Math.round((tYaw - baseYaw) / Math.PI) * Math.PI;
        const goalYaw = normalYaw + (Math.sign(tYaw - normalYaw) || 1) * 0.26;
        const wantPitch = sp >= 0 ? 0.36 : -0.36;
        const goalPitch = Math.abs(cp) < 0.72 ? (cp < 0 ? Math.PI - wantPitch : wantPitch) : tPitch;
        const shortest = delta => Math.atan2(Math.sin(delta), Math.cos(delta));
        const dYaw = shortest(goalYaw - tYaw);
        const dPitch = shortest(goalPitch - tPitch);
        renderer.nudgeCameraTarget(dYaw, dPitch);
        $('camViewTag').textContent = 'FREI';
        Audio?.playCameraSnap(Math.sign(dYaw) || Math.sign(dPitch) || 1);
      }
    }
    Audio?.playLayerSelect(same ? -1 : index, N);
    updateLayerRail();
    updateActionBar();
    refreshActiveGhost();
  }

  function updateKeepDots() {
    const el = $('keepDots');
    if (game.refill !== 'keep') {
      el.classList.remove('show');
      return;
    }
    el.classList.add('show');
    if (el.children.length !== game.perRound) {
      el.innerHTML = '';
      for (let i = 0; i < game.perRound; i++) {
        const d = document.createElement('span');
        d.className = 'keep-dot';
        el.appendChild(d);
      }
    }
    Array.from(el.children).forEach((dot, i) => dot.classList.toggle('on', i < game.placedThisRound));
  }

  function updateComboHUD() {
    const pill = $('comboPill');
    const remaining = game.streak ? Math.max(0, SCORING.comboGrace - game.movesSinceClear) : 0;
    Audio?.setComboTension(game.streak, remaining);
    $('comboText').textContent = `Streak ${game.streak} · ${TBCore.streakMultiplier(game.streak)}×`;
    if (game.streak > 0) {
      pill.classList.add('show');
      pill.classList.toggle('hot', game.streak >= 4);
      const pips = $('gracePips').children;
      for (let i = 0; i < pips.length; i++) {
        pips[i].classList.toggle('on', i < remaining);
      }
    } else {
      pill.classList.remove('show', 'hot');
    }
  }

  function updateModeButton() {
    $('modeLabel').textContent = game.allowRotate ? `${N}×${N}×${N}` : `${N}×${N}×${N} Fix`;
    $('modeSubtitle').textContent = `${MODE_NAME[mode]} · ${N}×${N}×${N}${game.allowRotate ? '' : ' · Ohne Drehen'}`;
    document.querySelectorAll('#modeBtn .lvl').forEach((bar, i) => bar.classList.toggle('on', i < MODE_LEVEL[mode]));
    $('modeBtn').setAttribute('aria-label', 'Spielmodus: ' + MODE_NAME[mode]);
  }

  function updateScoreHUD() {
    $('bestVal').textContent = String(best);
    $('scoreVal').textContent = String(shownScore);
    $('goBest').textContent = String(best);
    updateRecordBadges();
  }

  function updateRecordBadges() {
    const current = celebratedRecord && isRecordOwner && game.score === best && game.score > 0;
    const tied = game.score > 0 && game.score === best && !current;
    const superseded = celebratedRecord && game.score < best;
    const liveBadge = $('liveRecordBadge');
    const wasShown = liveBadge.classList.contains('show');
    liveBadge.classList.toggle('show', current);
    const badge = $('goRecord');
    badge.classList.toggle('show', current || tied || superseded);
    badge.classList.toggle('superseded', tied || superseded);
    badge.textContent = current ? 'Neuer Rekord!' : tied ? 'Rekord eingestellt' : 'Zwischenzeitlich Rekord';
    if (wasShown !== current && texts.length) revalidateCallouts();
  }

  function syncBest(rec) {
    if (rec.best < best) return;
    best = rec.best;
    isRecordOwner = rec.bestOwnerBranchId === branchId && rec.bestOwnerRunId === runId;
  }

  function updateActionBar() {
    const armed = selectedSlot >= 0 || !!drag;
    const canRot = game.allowRotate;
    $('actionBar').classList.toggle('armed', armed);
    $('rotYawBtn').style.display = canRot ? '' : 'none';
    $('rotPitchBtn').style.display = canRot ? '' : 'none';
    $('rotLockedBadge').style.display = canRot ? 'none' : '';
    const hint = $('hintLine');
    if (drag?.moved) hint.textContent = 'Loslassen zum Ablegen';
    else if (selectedSlot >= 0) hint.textContent = 'Würfel antippen zum Ablegen · Ziehen für Kamera';
    else if (isolatedPlane) hint.textContent = `Wand ${isolatedPlane.axis.toUpperCase()}${isolatedPlane.index + 1} · AUTO für alle Ebenen`;
    else if (lockedLayer >= 0) hint.textContent = `Ebene L${lockedLayer + 1} · AUTO für automatische Höhe`;
    else hint.textContent = 'Teil ziehen oder antippen · Leeren Raum ziehen für Kamera';
  }

  // ---------------------------------------------------------------- layout
  function layout() {
    const resized = viewW !== window.innerWidth || viewH !== window.innerHeight;
    if (resized) {
      if (drag) {
        cancelDrag();
        hasPointer = false;
      }
      if (orbit?.tapPlace) {
        orbit.tapPlace = false;
        hasPointer = false;
        selectedGhost = selectedBlockedGhost = null;
        previewFeedback(null);
      }
      for (const t of texts) {
        t.orbitLocked = false;
        t.size = 0;
      }
    }
    viewW = window.innerWidth;
    viewH = window.innerHeight;
    dpr = Math.min(window.devicePixelRatio || 1, 2.5);

    const fw = Math.max(1, Math.round(viewW * dpr));
    const fh = Math.max(1, Math.round(viewH * dpr));
    if (fxCanvas.width !== fw) fxCanvas.width = fw;
    if (fxCanvas.height !== fh) fxCanvas.height = fh;
    fxCanvas.style.width = viewW + 'px';
    fxCanvas.style.height = viewH + 'px';

    // The dock controls participate in normal flow before resize measures their height.
    renderer.resize(viewW, viewH, dpr);
    const { boardRect, dockRect, isShortLandscape } = renderer.getLayoutMetrics();
    const controls = $('dockControls').style;
    controls.right = isShortLandscape ? (viewW - boardRect.x - boardRect.w) + 'px' : '';
    controls.bottom = isShortLandscape ? 'max(6px, var(--sab))' : (viewH - dockRect.y + 4) + 'px';
    if (overT0 && !document.querySelector('.overlay.show:not(#gameOver)')) {
      layoutResults();
      if (resized) renderer.snapResultInsets?.(resultInsetBottom, resultInsetRight);
    }
    updateKeptTag(performance.now());
    refreshActiveGhost();
    revalidateCallouts();
  }

  // ---------------------------------------------------------------- ghost & placement helpers
  function buildGhost(piece, hit) {
    if (!hit || !hit.pv) return null;
    const pv = hit.pv;
    return {
      ox: hit.ox,
      oy: hit.oy,
      oz: hit.oz,
      piece,
      shape: piece,
      color: piece.color,
      planes: { x: pv.x, y: pv.y, z: pv.z },
      planeCount: pv.planeCount,
      axisCount: pv.axisCount,
      lineSet: new Set(pv.cells),
      placedSet: new Set(pv.placedCells)
    };
  }

  function previewFeedback(ghost) {
    Audio?.setClearPreview(!!ghost?.planeCount, ghost?.planeCount || 0, ghost?.axisCount || 0);
    const key = ghost ? `${ghost.ox},${ghost.oy},${ghost.oz},${ghost.planeCount}` : '';
    if (key && key !== lastSnapKey) Audio?.playHoverSnap(ghost.oy, N, !!ghost.planeCount, ghost.planeCount);
    lastSnapKey = key;
  }

  function pick(piece, x, y, lift, previous) {
    const hit = renderer.screenToBoardPlacement(x, y, piece, game.board, N, lockedLayer, lift, previous, isolatedPlane);
    const ghost = buildGhost(piece, hit);
    const blockedGhost = hit?.blocked ? { ox: hit.ox, oy: hit.oy, oz: hit.oz, piece, shape: piece } : null;
    previewFeedback(ghost);
    return { ghost, blockedGhost };
  }

  function updateDragGhost() {
    if (drag?.moved) Object.assign(drag, pick(drag.piece, drag.x, drag.y, drag.touchLiftPx, drag.ghost));
  }

  function updateSelectedGhost(x, y) {
    const piece = game.tray[selectedSlot];
    if (!piece || drag || (orbit && !orbit.tapPlace) || !hasPointer) return;
    const hit = pick(piece, x, y, 0, selectedGhost);
    selectedGhost = hit.ghost;
    selectedBlockedGhost = hit.blockedGhost;
  }

  function refreshActiveGhost() {
    if (drag) updateDragGhost();
    else if (selectedSlot >= 0 && hasPointer) updateSelectedGhost(lastPointerX, lastPointerY);
  }

  function clearSelection() {
    selectedSlot = -1;
    selectedKept = false;
    selectedGhost = selectedBlockedGhost = null;
    wheelLayerAcc = 0;
    wheelPiece = null;
    previewFeedback(null);
  }

  function launchReturn(slot, piece, fromX, fromY, fromScale = 0.88, fromLift = 0, kept = false, fromSlide = false) {
    returning = returning.filter(flight => flight.slot !== slot);
    returning.push({ slot, piece, fromX, fromY, fromScale, fromLift, kept, fromSlide, t0: performance.now(), duration: 190 });
  }

  function returnPiece(slot, piece, ghost, x, y, kept = false) {
    const liveGhost = renderer.getLastRenderedGhostScreenPos?.(slot);
    const liveFloat = !liveGhost ? renderer.getLastRenderedFloatingPos?.(slot) : null;
    const fromScale = liveGhost ? 1 : liveFloat ? (liveFloat.scale ?? 0.88) : ghost ? 1 : 0.88;
    const fromLift = liveGhost ? 0 : liveFloat ? (liveFloat.lift || 0) : 0;
    const from = liveGhost || liveFloat || (ghost ? renderer.projectGridToScreen(ghost.ox + (piece.w - 1) / 2,
      ghost.oy + (piece.h - 1) / 2, ghost.oz + (piece.d - 1) / 2, N) : { x, y });
    launchReturn(slot, piece, from.x, from.y, fromScale, fromLift, kept, false);
  }

  function cancelDrag(blocked = false, origin = drag.blockedGhost || drag.ghost) {
    if (drag.moved || drag.caught) {
      const kept = !!drag.kept;
      const liveGhost = renderer.getLastRenderedGhostScreenPos?.(drag.slot);
      const liveFloat = !liveGhost ? renderer.getLastRenderedFloatingPos?.(drag.slot) : null;
      if (!drag.moved && drag.caught) {
        launchReturn(drag.slot, drag.piece, drag.caught.x, drag.caught.y, drag.caught.scale, drag.caught.lift || 0, kept, !!drag.caught.fromSlide);
      } else if (liveGhost || liveFloat) {
        returnPiece(drag.slot, drag.piece, origin, drag.x, drag.y - drag.touchLiftPx, kept);
      } else if (drag.caught) {
        launchReturn(drag.slot, drag.piece, drag.caught.x, drag.caught.y, drag.caught.scale, drag.caught.lift || 0, kept, !!drag.caught.fromSlide);
      }
    }
    drag = null;
    clearSelection();
    if (blocked) Audio?.playBlocked();
    else Audio?.playCancel();
    updateActionBar();
  }

  function updateYawDirection() {
    const sine = Math.sin(renderer.getCameraState().pitch);
    if (Math.abs(sine) >= 1e-3) {
      lastYawSign = sine < 0 ? 1 : -1;
    }
    const hint = $('yawHint');
    if (hint.textContent !== '↻') hint.textContent = '↻';
  }

  function rotateYaw() {
    updateYawDirection();
    rotateDrawerPieces('y', lastYawSign);
  }

  function rotateTilt() {
    const { right } = renderer.getCameraBasis();
    const diff = Math.abs(right[0]) - Math.abs(right[2]);
    if (diff > 0.08) tiltAxis = 'x';
    else if (diff < -0.08) tiltAxis = 'z';
    rotateDrawerPieces(tiltAxis, Math.sign(right[tiltAxis === 'x' ? 0 : 2]) || 1);
  }

  function rotateDrawerPieces(axis, dir = 1) {
    if (overT0 || hydration || !renderer.ok) return;
    if (!game.allowRotate) {
      Audio?.playLocked();
      haptic(4);
      const badge = $('rotLockedBadge');
      badge.classList.remove('shake');
      void badge.offsetWidth;
      badge.classList.add('shake');
      return;
    }
    const rotatedSlots = game.rotateAllTrayPieces(axis, dir);
    if (!rotatedSlots.length) return;
    const now = performance.now();
    for (const slot of rotatedSlots) {
      rotAnims[slot] = renderer.chainRotationAnim
        ? renderer.chainRotationAnim(rotAnims[slot], axis, dir, now, 165)
        : { axis, dir, t0: now, duration: 165 };
    }
    if (Audio) Audio.playRotate(axis);
    haptic(7);
    refreshActiveGhost();
    queueChange('rotate');
  }

  function updateKeptTag(now) {
    const tag = $('keptTag');
    let slot = -1;
    let slide = null;
    if (game.refill === 'keep') {
      const active = drag?.slot ?? selectedSlot;
      const occupied = game.tray.flatMap((p, i) => p ? [i] : []);
      const heldKept = drag?.slot === 0 && !!drag.kept;
      const retKept = returning.some(f => f.slot === 0 && f.kept);
      if (occupied.length === 1) slot = occupied[0];
      else if (occupied.length === 2 && occupied.includes(active)) slot = occupied.find(i => i !== active);
      else if ((now < keptTagUntil || heldKept || retKept) && game.tray[0]) {
        slot = 0;
        slide = keptAnim?.moves[0];
      }
    }
    const hintEl = $('hintLine');
    if (tag.hidden !== (slot < 0)) tag.hidden = slot < 0;
    if (slot < 0) {
      if (tag.style.clipPath) tag.style.clipPath = '';
      if (hintEl.style.visibility) hintEl.style.visibility = '';
      return;
    }
    if (drag?.slot === slot && drag.moved) {
      tag.hidden = true;
      if (tag.style.clipPath) tag.style.clipPath = '';
      if (hintEl.style.visibility) hintEl.style.visibility = '';
      return;
    }
    const rects = renderer.getTraySlotRects(game.traySize);
    const to = rects[slot];
    const hint = hintEl.getBoundingClientRect();
    const hintTop = hint.height ? Math.ceil(hint.bottom + 4) : 0;
    const tagH = tag.offsetHeight || 20;
    let x = to.cx, top = Math.max(to.y + 3, hintTop);
    let pieceTop = Infinity;
    const retFlight = returning.find(f => f.slot === slot);
    if (drag?.slot === slot && drag.caught) {
      x = drag.caught.x;
      const rawTop = drag.caught.y - to.h / 2 + 3;
      const pt = renderer.getPieceScreenTop?.(drag.piece, x, drag.caught.y, {
        scale: drag.caught.scale, lift: drag.caught.lift, rotation: rotAnims[slot], now
      });
      if (Number.isFinite(pt)) pieceTop = pt;
      top = Math.max(6, Number.isFinite(pt) ? Math.min(rawTop, pt - tagH - 4) : rawTop);
    } else if (retFlight) {
      const rs = renderer.getReturningState?.(retFlight, now, game.traySize);
      if (rs) {
        x = rs.x;
        const rawTop = rs.y - to.h / 2 + 3;
        const pt = renderer.getPieceScreenTop?.(retFlight.piece, x, rs.y, {
          pixels: rs.pixels, lift: rs.lift, rotation: rotAnims[slot], now
        });
        if (Number.isFinite(pt)) pieceTop = pt;
        top = Math.max(6, Number.isFinite(pt) ? Math.min(rawTop, pt - tagH - 4) : rawTop);
      }
    } else if (slide) {
      const t = clamp01((now - keptAnim.t0) / keptAnim.duration);
      const ease = t * t * (3 - 2 * t);
      x += (rects[slide.from].cx - x) * (1 - ease);
      const cy = to.cy + (rects[slide.from].cy - to.cy) * (1 - ease) - Math.sin(Math.PI * t) * Math.min(12, renderer.dockRect.h * 0.09);
      const rawTop = cy - to.h / 2 + 3;
      const pt = renderer.getPieceScreenTop?.(slide.piece || game.tray[slot], x, cy, {
        rect: to, rotation: rotAnims[slot], now
      });
      if (Number.isFinite(pt)) pieceTop = pt;
      top = Math.max(6, Number.isFinite(pt) ? Math.min(rawTop, pt - tagH - 4) : rawTop);
    } else if (game.tray[slot]) {
      const lift = renderer.getDockBob?.(slot) || 0;
      const pt = renderer.getPieceScreenTop?.(game.tray[slot], to.cx, to.cy, {
        rect: to, lift, rotation: rotAnims[slot], now
      });
      if (Number.isFinite(pt)) {
        pieceTop = pt;
        top = Math.max(6, Math.min(top, pt - tagH - 4));
      }
    }
    tag.style.left = x + 'px';
    tag.style.top = top + 'px';
    if (tag.style.clipPath) tag.style.clipPath = '';
    const tr = tag.getBoundingClientRect();
    // Clip the badge cleanly behind interactive control chrome and top HUD, and hide it
    // if clamping near the viewport top would push it onto the piece's own mesh.
    let nextClip = '';
    if (Number.isFinite(pieceTop) && tr.bottom > pieceTop - 3) {
      nextClip = 'inset(100% 0 0 0)';
    } else {
      let blockTop = Infinity, blockBottom = -Infinity;
      if (tr.width > 0 && tr.height > 0) {
        for (const el of document.querySelectorAll('.top-bar .btn-cluster, .score-hud, #actionBar, .rail-strip, #nearChips, .cam-rail, #layerRail')) {
          const r = el.getBoundingClientRect();
          if (r.width > 0 && r.height > 0 && tr.left < r.right + 1 && tr.right > r.left - 1 &&
              tr.top < r.bottom + 1 && tr.bottom > r.top - 1) {
            blockTop = Math.min(blockTop, r.top - 1);
            blockBottom = Math.max(blockBottom, r.bottom + 1);
          }
        }
      }
      if (blockTop < blockBottom) {
        if (tr.top >= blockTop && tr.bottom <= blockBottom) nextClip = 'inset(100% 0 0 0)';
        else if (tr.top < blockTop && tr.bottom <= blockBottom) {
          nextClip = blockTop - tr.top < 4 ? 'inset(100% 0 0 0)' : `inset(0 0 ${Math.ceil(tr.bottom - blockTop)}px 0)`;
        } else if (tr.top >= blockTop && tr.bottom > blockBottom) {
          nextClip = tr.bottom - blockBottom < 4 ? 'inset(100% 0 0 0)' : `inset(${Math.ceil(blockBottom - tr.top)}px 0 0 0)`;
        } else nextClip = 'inset(100% 0 0 0)';
      }
    }
    if (tag.style.clipPath !== nextClip) tag.style.clipPath = nextClip;
    // Yield the passive hint caption while a flying badge passes through its band so
    // the badge tracks without stepping and never obscures hint text.
    if (hint.height > 0 && nextClip !== 'inset(100% 0 0 0)') {
      const overlapsHint = tr.width > 0 && tr.height > 0 &&
        tr.left < hint.right && tr.right > hint.left && tr.top < hint.bottom && tr.bottom > hint.top;
      const wantVis = overlapsHint ? 'hidden' : '';
      if (hintEl.style.visibility !== wantVis) hintEl.style.visibility = wantVis;
    } else if (hintEl.style.visibility) {
      hintEl.style.visibility = '';
    }
  }

  // ---------------------------------------------------------------- floating 2D callouts
  const calloutFont = size => `900 ${size}px system-ui, -apple-system, "SF Pro Display", Roboto, sans-serif`;

  const calloutDuration = 1050;

  function addCallout(role, text, color, delay = 0) {
    const callout = { role, text, color, baseSize: role === 'gain' ? 20 : 28, delay, t0: performance.now(), orbitLocked: false };
    texts = texts.filter(t => t.role !== role);
    if (role === 'gain') texts.unshift(callout);
    else texts.push(callout);
  }

  function setCalloutStyle(size) {
    fxCtx.font = calloutFont(size);
    fxCtx.textAlign = 'center';
    fxCtx.textBaseline = 'middle';
    fxCtx.lineJoin = 'round';
    fxCtx.lineWidth = Math.max(1.6, size >= 20 ? Math.max(3.5, size * 0.17) : size * 0.18);
  }

  function splitCalloutLines(text, maxLines = 2) {
    if (maxLines === 3) {
      if (text === '3D-SUPERNOVA!') return ['3D-', 'SUPER-', 'NOVA!'];
      if (text === 'Alles abgeräumt!') return ['Alles', 'abge-', 'räumt!'];
      const parts = splitCalloutLines(text, 2);
      if (!parts) return null;
      const longest = parts[0].length >= parts[1].length ? 0 : 1;
      const s = parts[longest];
      if (s.length < 6) return null;
      const cut = Math.ceil(s.length / 2);
      const split = [s.slice(0, cut) + '-', s.slice(cut)];
      return longest === 0 ? [...split, parts[1]] : [parts[0], ...split];
    }
    const mid = text.length / 2;
    let best = -1, bestDist = Infinity;
    for (let i = 1; i < text.length - 1; i++) {
      if (text[i] === ' ' || text[i] === '-') {
        const d = Math.abs(i - mid);
        if (d < bestDist) { bestDist = d; best = i; }
      }
    }
    if (best < 0) return null;
    return text[best] === ' '
      ? [text.slice(0, best), text.slice(best + 1)]
      : [text.slice(0, best + 1), text.slice(best + 1)];
  }

  function calloutBounds(textOrLines, size, x = 0, y = 0) {
    setCalloutStyle(size);
    const lines = Array.isArray(textOrLines) ? textOrLines : [textOrLines];
    const stroke = fxCtx.lineWidth / 2;
    if (lines.length === 1) {
      const ink = fxCtx.measureText(lines[0]);
      // Both callouts animate opacity only, so these ink bounds cover every frame.
      return { left: x - ink.actualBoundingBoxLeft - stroke, right: x + ink.actualBoundingBoxRight + stroke,
        top: y - ink.actualBoundingBoxAscent - stroke, bottom: y + ink.actualBoundingBoxDescent + stroke };
    }
    const step = Math.ceil(size * 1.12);
    const y0 = y - ((lines.length - 1) * step) / 2;
    let left = Infinity, right = -Infinity, top = Infinity, bottom = -Infinity;
    for (let i = 0; i < lines.length; i++) {
      const ink = fxCtx.measureText(lines[i]);
      const ly = y0 + i * step;
      left = Math.min(left, x - ink.actualBoundingBoxLeft - stroke);
      right = Math.max(right, x + ink.actualBoundingBoxRight + stroke);
      top = Math.min(top, ly - ink.actualBoundingBoxAscent - stroke);
      bottom = Math.max(bottom, ly + ink.actualBoundingBoxDescent + stroke);
    }
    return { left, right, top, bottom };
  }

  function padded(r, pad = 6) {
    return { left: (r.left ?? r.x) - pad, right: (r.right ?? r.x + r.w) + pad,
      top: (r.top ?? r.y) - pad, bottom: (r.bottom ?? r.y + r.h) + pad };
  }

  function calloutFits(box, obstacles, margin = 6) {
    return box.left >= margin && box.right <= viewW - margin && box.top >= margin && box.bottom <= viewH - margin &&
      !obstacles.some(r => box.left < r.right && box.right > r.left && box.top < r.bottom && box.bottom > r.top);
  }

  function calloutPosition(t, scene, obstacles, points, margin = 6) {
    const { isPortrait, isShortLandscape, cage, dock, score, mode, topLeft, controls, camera } = scene;
    const gain = t.role === 'gain';
    function trySize(size, portraitBand = false, lines = [t.text]) {
      const ink = calloutBounds(lines, size);
      const w = ink.right - ink.left, h = ink.bottom - ink.top;
      function fit(left, top, blockers = obstacles) {
        return calloutFits({ left, right: left + w, top, bottom: top + h }, blockers, margin)
          ? { x: left - ink.left, y: top - ink.top, size, lines, margin } : null;
      }
      const center = viewW / 2 + ink.left;
      const underScore = Math.max(score.bottom, scene.gainAnchorY + ink.top);
      if (portraitBand) return fit(center, (points.bottom + cage.top - h) / 2);

      const aboveBoard = cage.top - h - 4;
      const boardCenter = (cage.left + cage.right) / 2 + ink.left;
      let targetLeft = gain ? center : boardCenter;
      let targetTop = gain ? underScore : aboveBoard;
      if (t.orbitLocked) {
        targetLeft = t.x + ink.left;
        targetTop = t.y + ink.top;
      }
      const preferred = fit(targetLeft, targetTop, gain ? scene.gainObstacles : obstacles);
      if (preferred) return preferred;
      if (!gain && !t.orbitLocked) {
        const pointsBottom = points?.bottom ?? score.bottom;
        const sideTop = Math.max(mode.bottom, pointsBottom);
        const sideBottom = Math.min(controls.top, isShortLandscape ? dock.bottom : dock.top);
        const leftEnd = Math.min(cage.left, score.left);
        const candidates = [
          [Math.max(cage.right, score.right) + 4, Math.max(sideTop, score.bottom) + 4],
          [(Math.max(6, camera?.right ?? 6) + leftEnd - w) / 2, Math.max(topLeft.bottom, pointsBottom) + 4],
          [cage.right + 4, (sideTop + sideBottom - h) / 2],
          [boardCenter, cage.bottom + 4]
        ];
        for (const [left, top] of candidates) {
          const position = fit(left, top);
          if (position) return position;
        }
      }

      // The nearest free position lies on the preferred coordinates or a blocking edge.
      const lefts = [targetLeft, margin, viewW - margin - w];
      const tops = [targetTop, margin, viewH - margin - h];
      for (const r of obstacles) {
        lefts.push(r.left - w, r.right);
        tops.push(r.top - h, r.bottom);
      }
      let nearest = null, distance = Infinity;
      for (const left of lefts) for (const top of tops) {
        const d = (left - targetLeft) ** 2 + (top - targetTop) ** 2;
        if (d >= distance) continue;
        const position = fit(left, top);
        if (position) { nearest = position; distance = d; }
      }
      return nearest;
    }

    if (!gain && isPortrait && points && !t.orbitLocked) {
      for (let size = t.baseSize - 2; size >= 16; size -= 2) {
        const position = trySize(size, true);
        if (position) return position;
      }
    }
    const base = gain ? Math.min(t.baseSize - (isPortrait ? 2 : 0), Math.max(16, viewW * 0.042)) : t.baseSize;
    const sizes = gain
      ? [base, 26, 24, 22, 20, 18, 16, 15, 14, 13, 12, 11, 10]
      : [base, 26, 24, 22, 20, 18, 16, 15, 14, 13, 12, 11, 10];
    for (const size of new Set(sizes)) {
      if (size > base) continue;
      const position = trySize(size);
      if (position) return position;
    }
    if (!gain) {
      const wrapped2 = splitCalloutLines(t.text, 2);
      if (wrapped2) {
        for (const size of [15, 14, 13, 12, 11, 10, 9, 8]) {
          const position = trySize(size, false, wrapped2);
          if (position) return position;
        }
      }
      const wrapped3 = splitCalloutLines(t.text, 3);
      if (wrapped3) {
        for (const size of [12, 11, 10, 9, 8, 7]) {
          const position = trySize(size, false, wrapped3);
          if (position) return position;
        }
      }
    }
    return null;
  }

  function revalidateCallouts(now = performance.now()) {
    if (!texts.length) return;
    texts = texts.filter(t => now - t.t0 - t.delay < calloutDuration);
    if (!texts.length) return;
    const hud = selector => {
      const r = document.querySelector(selector).getBoundingClientRect();
      return r.width && r.height ? padded(r) : null;
    };
    const { isPortrait, isShortLandscape, dockRect } = renderer.getLayoutMetrics();
    const board = renderer.getProjectedBoardBounds();
    const dock = padded(dockRect);
    const measureScoreBox = () => {
      const rects = ['.best-row', '#scoreVal', '.sub-row']
        .map(sel => document.querySelector(sel).getBoundingClientRect())
        .filter(r => r.width > 0 && r.height > 0);
      if (!rects.length) return document.querySelector('.score-hud').getBoundingClientRect();
      const left = Math.min(...rects.map(r => r.left)), right = Math.max(...rects.map(r => r.right));
      const top = Math.min(...rects.map(r => r.top)), bottom = Math.max(...rects.map(r => r.bottom));
      return { left, right, top, bottom, width: right - left, height: bottom - top };
    };
    let scoreBox = measureScoreBox();
    const liveBadge = $('liveRecordBadge');
    if (!liveBadge.classList.contains('show') && game.score > best && game.score > 0) {
      const prevBest = $('bestVal').textContent;
      $('bestVal').textContent = String(game.score);
      liveBadge.classList.add('show');
      const expanded = measureScoreBox();
      liveBadge.classList.remove('show');
      $('bestVal').textContent = prevBest;
      scoreBox = {
        left: Math.min(scoreBox.left, expanded.left),
        right: Math.max(scoreBox.right, expanded.right),
        top: Math.min(scoreBox.top, expanded.top),
        bottom: Math.max(scoreBox.bottom, expanded.bottom),
        width: Math.max(scoreBox.width, expanded.width),
        height: Math.max(scoreBox.height, expanded.height)
      };
    }
    const score = padded(scoreBox), mode = hud('#modeBtn'), topLeft = hud('.top-bar .btn-cluster:first-child');
    const nearChips = hud('#nearChips');
    const rawControls = hud('#dockControls'), camera = hud('.cam-rail'), layers = hud('#layerRail');
    const controls = rawControls && nearChips
      ? { left: Math.min(rawControls.left, nearChips.left), right: Math.max(rawControls.right, nearChips.right),
          top: Math.min(rawControls.top, nearChips.top), bottom: Math.max(rawControls.bottom, nearChips.bottom) }
      : rawControls || nearChips;
    const hudObstacles = [dock, score, mode, topLeft, rawControls, nearChips, camera, layers,
      hud('#comboPill'), hud('#liveRecordBadge'), hud('#keptTag')].filter(Boolean);
    const liveObstacles = [board, ...hudObstacles.map(r => padded(r, -6))];
    let orbitCage;
    let points = null;
    const solveTight = (item, sceneBase, cageBase, fixedBase, pts) => {
      let pos = calloutPosition(item, sceneBase, [cageBase, ...fixedBase], pts);
      if (!pos) {
        const baseBoard = item.orbitLocked
          ? (renderer.getFullOrbitBoardBounds?.() ?? renderer.getBoardViewportRect())
          : board;
        const tries = item.orbitLocked
          ? [[baseBoard, 4, -4, 6], [baseBoard, 1, -6, 2], [board, 2, -6, 6], [board, 1, -6, 2], [board, 0, -6, 1]]
          : [[board, 6, -4, 6], [board, 2, -6, 6], [board, 1, -6, 2], [board, 0, -6, 1]];
        for (const [bBox, boardPad, hudShrink, edgeMargin] of tries) {
          const tightCage = padded(bBox, boardPad);
          const tightHud = hudObstacles.map(r => padded(r, hudShrink));
          const tightOther = [];
          for (const other of texts) {
            if (other !== item && other.size) {
              tightOther.push(padded(calloutBounds(other.lines || other.text, other.size, other.x, other.y), Math.max(0, 6 + hudShrink)));
            }
          }
          const tightScene = { ...sceneBase, cage: tightCage, gainObstacles: [tightCage, ...tightHud, ...tightOther] };
          pos = calloutPosition(item, tightScene, [tightCage, ...tightHud, ...tightOther], pts, edgeMargin);
          if (pos) break;
        }
      }
      return pos;
    };
    const pendingHeadline = texts.find(item => item.role === 'headline');
    for (const t of texts) {
      if (now < t.t0 + t.delay) continue;
      let box = t.size && calloutBounds(t.lines || t.text, t.size, t.x, t.y);
      if (!box || !calloutFits(box, liveObstacles, t.margin || 6)) {
        // Keep the spawn position until contact. During an orbit, reserve the
        // entire sweep so subsequent camera frames cannot dislodge the label.
        if (box && (orbit?.moved || renderer.isCameraMoving())) t.orbitLocked = true;
        if (t.orbitLocked) {
          orbitCage ??= padded(renderer.getFullOrbitBoardBounds?.() ?? renderer.getBoardViewportRect(), 10);
        }
        const cage = t.orbitLocked ? orbitCage : padded(board, 18);
        const fixed = [...hudObstacles];
        for (const other of texts) {
          if (other !== t && other.size) fixed.push(padded(calloutBounds(other.lines || other.text, other.size, other.x, other.y)));
        }
        const gainCage = t.orbitLocked ? cage : padded(board, 4);
        const scene = { isPortrait, isShortLandscape, cage, dock, score, mode, topLeft, controls, camera,
          gainAnchorY: scoreBox.bottom + 14, gainObstacles: [gainCage, ...fixed] };
        // Pre-cap gain size on spawn so points never outsize a concurrent event headline.
        if (t.role === 'gain' && !t.size && pendingHeadline) {
          const headEst = pendingHeadline.size
            ? { size: pendingHeadline.size }
            : solveTight(pendingHeadline, scene, cage, fixed, null);
          if (headEst?.size) t.baseSize = Math.min(t.baseSize, headEst.size);
        }
        const position = solveTight(t, scene, cage, fixed, points);
        if (!position) { t.size = 0; continue; }
        Object.assign(t, position);
        box = calloutBounds(t.lines || t.text, t.size, t.x, t.y);
      }
      liveObstacles.push(box);
      if (t.role === 'gain') points = padded(box);
    }
    // Preserve visual hierarchy: never let points render larger than a concurrent event headline.
    const gainItem = texts.find(t => t.role === 'gain' && t.size > 0);
    const headItem = texts.find(t => t.role === 'headline' && t.size > 0);
    if (gainItem && headItem && headItem.size < gainItem.size) {
      gainItem.size = headItem.size;
    }
  }

  function render2DFx(now, dt) {
    fxCtx.setTransform(dpr, 0, 0, dpr, 0, 0);
    fxCtx.clearRect(0, 0, viewW, viewH);

    // Subtle celebration screen flash
    if (flashAlpha > 0.004) {
      fxCtx.fillStyle = flashColor;
      fxCtx.globalAlpha = flashAlpha;
      fxCtx.fillRect(0, 0, viewW, viewH);
      fxCtx.globalAlpha = 1;
      flashAlpha *= Math.exp(-dt * 7.5);
    } else {
      flashAlpha = 0;
    }

    // The renderer has advanced the camera, recoil and shake for this frame.
    revalidateCallouts(now);
    for (const t of texts) {
      const k = (now - t.t0 - t.delay) / calloutDuration;
      if (k < 0 || !t.size) continue;
      const alpha = k < 0.68 ? 1 : (1 - k) / 0.32;
      const lines = t.lines || [t.text];
      const step = lines.length > 1 ? Math.ceil(t.size * 1.12) : 0;
      const y0 = t.y - ((lines.length - 1) * step) / 2;
      setCalloutStyle(t.size);
      fxCtx.globalAlpha = clamp01(alpha);
      fxCtx.strokeStyle = 'rgba(7, 9, 18, 0.88)';
      fxCtx.fillStyle = t.color;
      for (let i = 0; i < lines.length; i++) {
        const ly = y0 + i * step;
        fxCtx.strokeText(lines[i], t.x, ly);
        fxCtx.fillText(lines[i], t.x, ly);
      }
      fxCtx.globalAlpha = 1;
    }
  }

  // ---------------------------------------------------------------- game flow
  function snapshot(parentCommitId) {
    return { runId, branchId, rev: runRev, updatedAt: Date.now(), commitId: uniqueId(), parentCommitId,
      snap: game.exportState(), totalPlanes, maxStreak, bestAtStart, celebratedRecord };
  }

  function queueChange(kind, res = null, opening = null, validate = null) {
    const m = mode;
    const prior = pendingChanges(m);
    const preview = projectedMode(m, prior);
    let parentCommitId = lastCommitId;
    // Rapid placements and rotations may precede their IDB acknowledgements.
    // Chain through this tab's valid journal entries even when another tab temporarily leads.
    for (const ev of prior) {
      const receipt = preview.receipts[ev.id];
      if (ev.order > lastAcceptedOrder && ev.run.branchId === branchId && ev.run.runId === runId && receipt && !receipt.invalid) {
        parentCommitId = ev.id;
      }
    }
    if (!opening) runRev += res?.dealt ? 2 : 1;
    const run = opening || snapshot(parentCommitId);
    lastOrder = Math.max(performance.timeOrigin + performance.now(), lastOrder + 0.001);
    const change = { kind, id: run.commitId, order: lastOrder, run,
      planes: res?.planeCount || 0 };
    change.journaled = Store.write(pendingPrefix(m) + change.id, change);
    if (!change.journaled) {
      change.sessionJournaled = writeSessionPending(pendingPrefix(m) + change.id, change);
      memoryJournal.set(change.id, change);
    }
    if (kind === 'open') change.recover = prior.map(ev => ev.id);
    // Apply the newly created event directly to preview instead of re-reading and re-validating everything.
    const invalidCommits = new Set(purgedInvalidCommits.get(m) || []);
    for (const [id, r] of Object.entries(preview.receipts || {})) if (r?.invalid) invalidCommits.add(id);
    preview.receipts ??= {};
    preview.receipts[change.id] ??= applyChange(preview, change, invalidCommits);
    Store.write('tetbreak3d.run.' + m, preview.run);
    return commitChange(m, change, validate).then(({ rec, receipt }) => {
      if (mode === m) {
        syncBest(rec);
        if (runId === run.runId) {
          const currentCommit = rec.run?.commitId === run.commitId;
          const validBranchStep = receipt && !receipt.invalid && (kind === 'place' || kind === 'rotate');
          if ((receipt.accepted || currentCommit || validBranchStep) && change.order > lastAcceptedOrder) {
            lastCommitId = run.commitId;
            lastAcceptedOrder = change.order;
          }
          if (currentCommit) bestAtStart = rec.run.bestAtStart;
          if (receipt.celebrated || (currentCommit && rec.run.celebratedRecord)) {
            celebratedRecord = true;
          }
          if (celebratedRecord && !recordCuePlayed && kind === 'place' && isRecordOwner && game.score >= best && best > 0) {
            recordCuePlayed = true;
            Audio?.playNewRecord(res?.planeCount ? 0.25 : 0);
            renderer.spawnRecordFireworks(N);
          }
        }
        updateScoreHUD();
      }
      return rec;
    });
  }

  function importRun(target, saved) {
    return saved?.snap?.over === false && saved.snap.allowRotate === target.allowRotate &&
      target.importState(saved.snap) && !target.over;
  }

  function executePlace(slot, ox, oy, oz) {
    if (hydration || !renderer.ok) return false;
    const res = game.place(slot, ox, oy, oz);
    if (!res) return false;

    const now = performance.now();
    drag = null;
    clearSelection();
    returning = returning.filter(flight => flight.slot !== slot);
    const activeRot = rotAnims[slot];
    const turning = activeRot && now < activeRot.t0 + (activeRot.duration || 160);
    const ghostMotion = turning
      ? renderer.takeGhostMotion?.(slot, res.ox, res.oy, res.oz, res.w, res.h, res.d, activeRot, now)
      : null;
    placeFx.push({
      cells: new Set(res.placed), t0: now,
      duration: Math.max(140, turning ? activeRot.t0 + (activeRot.duration || 160) - now : 140),
      rotAnim: turning ? activeRot : null, ghostMotion
    });
    delete rotAnims[slot];
    if (keptAnim?.moves.some(mv => mv.to === slot)) keptAnim = null;
    keptTagUntil = 0;
    bumpT0 = now;

    // 3D origin in grid space & projected screen position
    const gx = res.ox + res.w * 0.5;
    const gy = res.oy + res.h * 0.5;
    const gz = res.oz + res.d * 0.5;
    const proj = renderer.projectGridToScreen(gx - 0.5, gy - 0.5, gz - 0.5, N);
    const panX = Math.max(-0.85, Math.min(0.85, (proj.x / Math.max(1, viewW) - 0.5) * 1.7));

    // Tactile placement feedback
    if (Audio) Audio.playPlace(res.placed.length, panX);
    renderer.spawnPlacePop(res.placed, N, res.color);
    renderer.triggerBoardRecoil(0.5 + res.placed.length * 0.14);

    updateScoreHUD();
    updateComboHUD();
    addCallout('gain', '+' + res.points, '#ffe394');
    if (res.planeCount > 0) {
      totalPlanes += res.planeCount;
      maxStreak = Math.max(maxStreak, res.streak);

      const timings = Audio?.getClearTimings?.({ planeCount: res.planeCount, axisCount: res.axisCount,
        streak: res.streak, boardCleared: res.boardCleared });
      renderer.spawnClearBurst(res.cleared, [gx, gy, gz], res.planes, N, res.streak,
        res.boardCleared, timings?.fanfareOffsetsMs ?? null);
      renderer.triggerShake(res.boardCleared ? 1.0 : res.planeCount >= 2 ? 0.72 : 0.34);
      if (res.planeCount >= 2 || res.boardCleared) {
        renderer.triggerHitStop(res.boardCleared ? 65 : 42);
      }

      if (Audio) {
        Audio.playClear({
          planeCount: res.planeCount,
          axisCount: res.axisCount,
          streak: res.streak,
          boardCleared: res.boardCleared,
          cellCount: res.cleared.length,
          panX
        });
      }

      flashColor = res.boardCleared ? '#7efce0' : res.axisCount >= 2 ? '#5ceeff' : '#ffe082';
      flashAlpha = res.boardCleared ? 0.24 : res.planeCount >= 2 ? 0.15 : 0.08;

      const headline = res.boardCleared ? 'Alles abgeräumt!' :
        res.axisCount === 3 ? '3D-SUPERNOVA!' : res.axisCount === 2 ? '3D-KREUZ!' :
        res.planeCount >= 3 ? 'Dreifach-Ebene!' : res.planeCount === 2 ? 'Doppel-Ebene!' : '';
      if (headline) addCallout('headline', headline, flashColor, 120);
      haptic(res.planeCount >= 2 ? 38 : 20);
    } else {
      haptic(8);
    }
    if (res.streakLost && res.prevStreak >= 2) Audio?.playStreakLost(res.prevStreak);

    if (res.dealt) {
      // Preserve active rotations and in-flight return trajectories on kept pieces as they move to their new slot.
      const prevReturning = returning;
      returning = [];
      const nextRotAnims = {};
      const slideMoves = [];
      for (const mv of res.keptMoves) {
        if (rotAnims[mv.from]) nextRotAnims[mv.to] = rotAnims[mv.from];
        const activeRet = prevReturning.find(f => f.slot === mv.from);
        const rs = activeRet ? renderer.getReturningState?.(activeRet, now, game.traySize) : null;
        if (rs) {
          returning.push({
            slot: mv.to, piece: game.tray[mv.to],
            fromX: rs.x, fromY: rs.y, fromScale: rs.scale, fromLift: rs.lift,
            kept: true, t0: now, duration: 240
          });
        } else {
          slideMoves.push({ from: mv.from, to: mv.to, piece: game.tray[mv.to] });
        }
      }
      rotAnims = nextRotAnims;
      dealSlots = new Set(res.dealtSlots);
      if (res.keptMoves.length) {
        keptAnim = slideMoves.length ? { moves: slideMoves, t0: now, duration: 240 } : null;
        keptTagUntil = now + 850;
        dealT0 = now + 220;
      } else {
        dealT0 = now;
      }
      Audio?.playDeal(res.dealtSlots.length, (dealT0 - now) / 1000);
    }

    queueChange('place', res);
    if (res.over) {
      overT0 = now + (res.planeCount ? 580 : 240);
      lockedLayer = hoverSlot = -1;
      isolatedPlane = null;
      // Frame the stone sweep before the result sheet begins to appear.
      updateResultCard();
      layoutResults();
      Audio?.setComboTension(0, 0);
      const delays = [];
      game.board.forEach((color, i) => {
        if (!color) return;
        const [x, y, z] = TBCore.coordsOf(i, N);
        delays.push((y * N * 0.44 + x * 0.34 + z * 0.48) * 0.04);
      });
      delays.sort((a, b) => a - b);
      stoneTimer = setTimeout(() => Audio?.playStoneWave(delays), Math.max(0, overT0 - performance.now()));
      clearTimeout(overTimer);
      const delay = (overT0 - now) + N * 165 + 480;
      overTimer = setTimeout(() => {
        if (!overT0) return;
        if (Audio) Audio.playGameOver();
        showGameOver();
      }, delay);
    }
    boardChanged();
    updateKeepDots();
    updateActionBar();
    return true;
  }

  function layoutResults() {
    const cardRect = resultCard.getBoundingClientRect();
    if (renderer.getLayoutMetrics().isPortrait) {
      resultInsetBottom = Math.ceil(cardRect.height + 22);
      resultInsetRight = 0;
    } else {
      resultInsetRight = Math.ceil(cardRect.width + 32);
      resultInsetBottom = 0;
    }
  }

  function updateResultCard() {
    $('goScore').textContent = String(game.score);
    $('goBest').textContent = String(best);
    $('goMoves').textContent = String(game.moves);
    $('goPlanes').textContent = String(totalPlanes);
    $('goCombo').textContent = maxStreak > 0 ? `${maxStreak} (${TBCore.streakMultiplier(maxStreak)}×)` : '0';
    updateRecordBadges();
  }

  function showGameOver() {
    if (!overT0) return;
    updateResultCard();
    openOverlay('gameOver');
    layoutResults();
    resultCardOpening = true;
  }

  function isTabBranchFinished(rec, rId, bId) {
    if (!rec || !rId || !bId) return false;
    return (rec.lastFinished?.runId === rId && (rec.lastFinished.branchId || rec.lastFinished.runId) === bId) ||
      (rec.finishedBranches?.[bId]?.runId === rId);
  }

  function isTabBranchDiverged(rec, saved, bId) {
    if (!rec || !saved?.commitId || !bId || saved.branchId === bId || !isPlainRecord(rec.history)) return false;
    for (const [id, entry] of Object.entries(rec.history)) {
      if (id === saved.commitId || entry?.runId !== saved.runId || entry?.branchId !== bId) continue;
      if (!isDescendantCommit(rec, saved, { commitId: id, parentCommitId: entry.parentCommitId })) return true;
    }
    return false;
  }

  function enterRun(saved, resumed, rec = null) {
    clearTimeout(overTimer);
    clearTimeout(stoneTimer);
    runId = saved.runId;
    if (!resumed) tabBranches[mode] = saved.branchId;
    else {
      const curBranch = tabBranches[mode] ?? tabBranches.default;
      if (isTabBranchFinished(rec, saved.runId, curBranch) || isTabBranchDiverged(rec, saved, curBranch)) {
        tabBranches[mode] = uniqueId();
      }
    }
    branchId = tabBranches[mode] ?? tabBranches.default;
    try { sessionStorage.setItem(branchesKey, JSON.stringify(tabBranches)); } catch (_) {}
    runRev = saved.rev;
    lastCommitId = saved.commitId;
    lastAcceptedOrder = -Infinity;
    bestAtStart = count(saved.bestAtStart);
    celebratedRecord = saved.branchId === branchId && saved.celebratedRecord === true;
    recordCuePlayed = celebratedRecord;
    isRecordOwner = false;
    totalPlanes = count(saved.totalPlanes);
    maxStreak = Math.max(game.streak, count(saved.maxStreak));
    shownScore = game.score;
    drag = orbit = isolatedPlane = null;
    clearSelection();
    activePointers.clear();
    pinchMoved.clear();
    pinchDist = prevButtons = 0;
    pinchZoom = 1;
    hasPointer = wasCameraMoving = false;
    hoverSlot = lockedLayer = -1;
    rotAnims = {};
    placeFx = [];
    keptAnim = null;
    keptTagUntil = 0;
    returning = [];
    texts = [];
    flashAlpha = overT0 = resultInsetBottom = resultInsetRight = 0;
    resultCardOpening = false;
    bumpT0 = -1e9;
    dealT0 = resumed ? null : performance.now();
    dealSlots = null;

    renderer.setBoardSize(N);
    if (!resumed) Audio?.playDeal(game.traySize);
    document.querySelectorAll('.overlay.show').forEach(el => closeOverlay(el.id));
    updateModeButton();
    buildLayerRail();
    boardChanged();
    updateScoreHUD();
    updateKeepDots();
    updateComboHUD();
    updateActionBar();
    layout();
  }

  function openingRun() {
    return { runId: uniqueId(), branchId: uniqueId(), rev: 1, commitId: uniqueId(), parentCommitId: null, updatedAt: Date.now(),
      snap: game.exportState(), totalPlanes: 0, maxStreak: 0, bestAtStart: best, celebratedRecord: false };
  }

  function newGame() {
    hydration = null;
    best = Math.max(best, Store.getBest(mode));
    game.reset();
    const run = openingRun();
    enterRun(run, false);
    return queueChange('start', null, run);
  }

  function hydrateMode() {
    const target = game;
    const local = projectedMode(mode);
    best = Math.max(local.best, Store.getBest(mode));
    const opening = openingRun();
    const resumed = importRun(target, local.run);
    if (!resumed) target.importState(opening.snap);
    enterRun(resumed ? local.run : opening, resumed, local);
    syncBest(local);
    updateScoreHUD();
    const token = hydration = {};
    return queueChange('open', null, opening, run => importRun(Object.create(target), run)).then(rec => {
      if (hydration !== token) return;
      hydration = null;
      if (rec.run && (rec.run.commitId !== lastCommitId || rec.run.runId !== runId) && importRun(target, rec.run)) {
        enterRun(rec.run, rec.run.commitId !== opening.commitId, rec);
      } else if (rec.run) {
        if (isTabBranchFinished(rec, runId, branchId) || isTabBranchDiverged(rec, rec.run, branchId)) {
          tabBranches[mode] = branchId = uniqueId();
          try { sessionStorage.setItem(branchesKey, JSON.stringify(tabBranches)); } catch (_) {}
        }
        bestAtStart = rec.run.bestAtStart;
        celebratedRecord = rec.run.branchId === branchId && rec.run.celebratedRecord === true;
        if (celebratedRecord) recordCuePlayed = true;
      }
      syncBest(rec);
      updateScoreHUD();
    }).catch(() => {
      if (hydration === token) hydration = null;
    });
  }

  function setMode(m) {
    if (!Object.hasOwn(MODES, m)) return;
    if (m === mode && !game.over) {
      closeOverlay('modeDlg');
      return;
    }
    mode = m;
    Store.setMode(mode);
    game = new Game(Math.random, { mode });
    N = game.size;
    return hydrateMode();
  }

  let lastFocusedEl = null;
  function setHudInertFor(overlayId) {
    const hud = document.querySelector('.hud');
    const keepAudio = overlayId === 'gameOver';
    document.body.classList.toggle('game-over-open', keepAudio);
    if (!overlayId) {
      hud.inert = false;
      for (const el of hud.children) el.inert = false;
      for (const btn of hud.querySelectorAll('.top-bar button')) btn.inert = false;
      return;
    }
    if (keepAudio) {
      hud.inert = false;
      for (const el of hud.children) el.inert = !el.classList.contains('top-bar');
      for (const btn of hud.querySelectorAll('.top-bar button')) {
        btn.inert = btn.id !== 'soundBtn' && btn.id !== 'ambienceBtn';
      }
    } else {
      for (const el of hud.children) el.inert = false;
      for (const btn of hud.querySelectorAll('.top-bar button')) btn.inert = false;
      hud.inert = true;
    }
  }

  function openOverlay(id) {
    const dialog = $(id);
    if (dialog.classList.contains('show')) return;
    if (drag) cancelDrag();
    else if (selectedSlot >= 0) {
      clearSelection();
      updateActionBar();
    }
    orbit = null;
    hoverSlot = -1;
    hasPointer = false;
    for (const pid of activePointers.keys()) {
      if (stageCanvas.hasPointerCapture(pid)) stageCanvas.releasePointerCapture(pid);
    }
    activePointers.clear();
    pinchMoved.clear();
    pinchDist = prevButtons = 0;
    pinchZoom = 1;
    const previous = document.querySelector('.overlay.show');
    if (previous) closeOverlay(previous.id);
    lastFocusedEl = document.activeElement;
    dialog.inert = false;
    dialog.setAttribute('aria-hidden', 'false');
    dialog.classList.add('show');
    setHudInertFor(id);
    const primary = dialog.querySelector('.choice.current, .btn:not(.secondary)') || dialog.querySelector('button');
    primary?.focus({ preventScroll: true });
  }

  function closeOverlay(id) {
    const dialog = $(id);
    if (!dialog.classList.contains('show')) return;
    dialog.classList.remove('show');
    if (id === 'gameOver') {
      resultInsetBottom = resultInsetRight = 0;
      resultCardOpening = false;
    }
    setHudInertFor(null);
    if (dialog.contains(document.activeElement)) document.activeElement.blur();
    dialog.inert = true;
    lastFocusedEl?.focus({ preventScroll: true });
    dialog.setAttribute('aria-hidden', 'true');
    lastFocusedEl = null;
  }

  const knownBest = {};
  function refreshAllModeBests() {
    for (const m of Object.keys(MODES)) {
      const localBest = peekModeBest(m);
      knownBest[m] = Math.max(knownBest[m] || 0, localBest);
      if (m === mode && knownBest[m] > best) { best = knownBest[m]; updateScoreHUD(); }
      const el = $('rec-' + m);
      if (el) el.textContent = String(Math.max(m === mode ? best : 0, knownBest[m]));
    }
    return dbReady.then(() => {
      if (!database) return;
      return new Promise(resolve => {
        try {
          const tx = database.transaction('modes', 'readonly');
          const req = tx.objectStore('modes').getAll();
          req.onsuccess = () => {
            for (const raw of (req.result || [])) {
              if (!isPlainRecord(raw) || !Object.hasOwn(MODES, raw.mode)) continue;
              const migrated = migrateRecord(structuredClone(raw), raw.mode);
              const b = Math.max(Store.getBest(raw.mode), migrated.best);
              knownBest[raw.mode] = Math.max(knownBest[raw.mode] || 0, b);
              if (raw.mode === mode && b > best) { best = b; updateScoreHUD(); }
              const el = $('rec-' + raw.mode);
              if (el) el.textContent = String(Math.max(raw.mode === mode ? best : 0, knownBest[raw.mode]));
            }
            resolve();
          };
          req.onerror = () => resolve();
        } catch (_) { resolve(); }
      });
    });
  }

  function openModeDialog() {
    if (Audio) Audio.playButton();
    refreshAllModeBests();
    document.querySelectorAll('.choice').forEach(b => b.classList.toggle('current', b.dataset.mode === mode));
    $('modeNote').style.display = game.score > 0 && !overT0 ? '' : 'none';
    openOverlay('modeDlg');
  }

  // ---------------------------------------------------------------- pointer input (drag, tap-place, orbit, pinch)
  function trackPointer(e) {
    lastPointerX = e.clientX;
    lastPointerY = e.clientY;
    hasPointer = true;
    const rightPressed = (e.buttons & 2) && !(prevButtons & 2);
    prevButtons = e.buttons;
    return rightPressed;
  }

  function capture(id) {
    try { stageCanvas.setPointerCapture(id); } catch (_) {}
  }

  function hitTray(e) {
    return renderer.hitTestTrayAnimated(e.clientX, e.clientY, game.tray, renderState, e.timeStamp);
  }

  stageCanvas.addEventListener('webglcontextlost', () => {
    if (drag) cancelDrag();
    orbit = null;
    hoverSlot = -1;
    hasPointer = false;
    selectedGhost = selectedBlockedGhost = null;
    previewFeedback(null);
    for (const pid of activePointers.keys()) {
      if (stageCanvas.hasPointerCapture(pid)) stageCanvas.releasePointerCapture(pid);
    }
    activePointers.clear();
    pinchMoved.clear();
    pinchDist = prevButtons = 0;
    pinchZoom = 1;
  });

  stageCanvas.addEventListener('pointerdown', e => {
    if (document.querySelector('.overlay.show') || !renderer.ok) return;
    const primary = e.button === 0 || e.pointerType === 'touch';
    if (primary) stageCanvas.focus({ preventScroll: true });
    if (hydration) return;
    const rightPressed = trackPointer(e);
    activePointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
    capture(e.pointerId);

    if (activePointers.size >= 2) {
      const [a, b] = activePointers.values();
      pinchDist = Math.hypot(a.x - b.x, a.y - b.y);
      pinchZoom = renderer.targetZoom;
      pinchMoved.clear();
      if (drag) cancelDrag();
      orbit = null;
      selectedGhost = selectedBlockedGhost = null;
      previewFeedback(null);
      hasPointer = false;
      return;
    }

    e.preventDefault();
    if (drag) {
      if (rightPressed) rotateYaw();
      return;
    }
    if (orbit) return;
    const slot = primary && !overT0 ? hitTray(e) : -1;
    if (slot >= 0 && game.tray[slot]) {
      const piece = game.tray[slot];
      selectedGhost = selectedBlockedGhost = null;
      previewFeedback(null);
      wheelLayerAcc = 0;
      wheelPiece = piece;
      renderer.clearDragVisuals?.();
      const flight = returning.find(f => f.slot === slot);
      const caught = renderer.getCaughtReturningState?.(slot, flight, game.tray, renderState, e.timeStamp) || null;
      const kept = !!caught?.kept || (game.refill === 'keep' && slot === 0 && performance.now() < keptTagUntil);
      returning = returning.filter(f => f.slot !== slot);
      if (caught?.dealt) {
        dealSlots ||= new Set(game.tray.map((_, i) => i));
        dealSlots.delete(slot);
      }
      if (caught?.kept && keptAnim) {
        keptAnim.moves = keptAnim.moves.filter(mv => mv.to !== slot);
        if (!keptAnim.moves.length) keptAnim = null;
      }
      drag = {
        slot, piece, pointerId: e.pointerId, x: e.clientX, y: e.clientY,
        startX: e.clientX, startY: e.clientY, moved: false, caught, kept,
        touchLiftPx: e.pointerType === 'mouse' ? 0 : Math.min(92, Math.max(58, viewH * 0.088)),
        ghost: null, blockedGhost: null
      };
      Audio?.playPickup(piece.cells.length);
      haptic(6);
      updateActionBar();
      return;
    }

    const isRight = e.button === 2 && e.pointerType === 'mouse';
    const rightRotate = isRight && !overT0 && selectedSlot >= 0;
    orbit = {
      pointerId: e.pointerId, x: e.clientX, y: e.clientY, startX: e.clientX, startY: e.clientY,
      moved: !primary && !rightRotate,
      tapPlace: primary && !overT0 && selectedSlot >= 0,
      rightRotate
    };
    if (orbit.tapPlace) updateSelectedGhost(e.clientX, e.clientY);
    else if (orbit.moved) {
      selectedGhost = selectedBlockedGhost = null;
      previewFeedback(null);
    }
  });

  stageCanvas.addEventListener('pointermove', e => {
    if (document.querySelector('.overlay.show') || !renderer.ok) return;
    const rightPressed = trackPointer(e);
    if (activePointers.has(e.pointerId)) activePointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (activePointers.size >= 2) {
      const [pA, pB] = activePointers.entries();
      const [idA, a] = pA, [idB, b] = pB;
      if (e.pointerId === idA || e.pointerId === idB) pinchMoved.add(e.pointerId);
      const dist = Math.hypot(a.x - b.x, a.y - b.y);
      if (pinchDist > 0) {
        const raw = pinchZoom + (dist - pinchDist) * 0.003;
        renderer.setZoomTarget(raw);
        // Once both active pinch pointers have reported a step, re-anchor at the
        // clamped target so reversing from a zoom limit has zero dead travel while
        // a constant-span two-finger pan never loses zoom to intermediate clamping.
        if (pinchMoved.has(idA) && pinchMoved.has(idB)) {
          pinchDist = dist;
          pinchZoom = renderer.targetZoom;
          pinchMoved.clear();
        }
      }
      hasPointer = false;
      return;
    }

    if (drag?.pointerId === e.pointerId) {
      e.preventDefault();
      drag.x = e.clientX;
      drag.y = e.clientY;
      if (!drag.moved && Math.hypot(drag.x - drag.startX, drag.y - drag.startY) > 8) {
        drag.moved = true;
        selectedSlot = -1;
        updateActionBar();
      }
      if (rightPressed) rotateYaw();
      else updateDragGhost();
      // Releasing the primary button first in a chord is also a pointermove.
      if (!(e.buttons & 1) && (e.buttons & 2)) endPointer(e, false);
      return;
    }

    if (orbit?.pointerId === e.pointerId) {
      e.preventDefault();
      if (!orbit.moved && Math.hypot(e.clientX - orbit.startX, e.clientY - orbit.startY) > 8) {
        selectedGhost = selectedBlockedGhost = null;
        previewFeedback(null);
        orbit.moved = true;
        orbit.tapPlace = false;
        orbit.rightRotate = false;
      }
      if (orbit.moved) {
        const dx = e.clientX - orbit.x;
        const dy = e.clientY - orbit.y;
        orbit.x = e.clientX;
        orbit.y = e.clientY;
        if (dx || dy) {
          renderer.orbitBy(-dx * 0.0085, dy * 0.0072);
          $('camViewTag').textContent = 'FREI';
        }
      }
      else if (orbit.tapPlace) updateSelectedGhost(e.clientX, e.clientY);
      return;
    }

    if (e.pointerType === 'mouse' && !overT0) {
      hoverSlot = hitTray(e);
      updateSelectedGhost(e.clientX, e.clientY);
    }
  });

  function endPointer(e, cancelled) {
    cancelled ||= !!document.querySelector('.overlay.show') || !renderer.ok;
    if (!cancelled) trackPointer(e);
    else prevButtons = 0;
    const wasPinch = pinchDist > 0;
    activePointers.delete(e.pointerId);
    if (activePointers.size >= 2) {
      const [a, b] = activePointers.values();
      pinchDist = Math.hypot(a.x - b.x, a.y - b.y);
      pinchZoom = renderer.targetZoom;
      pinchMoved.clear();
    } else {
      pinchDist = 0;
      pinchZoom = 1;
      pinchMoved.clear();
    }
    if (wasPinch && activePointers.size === 1 && !cancelled && !drag) {
      const [[remId, remPos]] = activePointers.entries();
      orbit = {
        pointerId: remId, x: remPos.x, y: remPos.y,
        startX: remPos.x, startY: remPos.y, moved: true, tapPlace: false
      };
      return;
    }

    if (drag?.pointerId === e.pointerId) {
      hoverSlot = !cancelled && e.pointerType === 'mouse' ? hitTray(e) : -1;
      if (cancelled) { cancelDrag(); return; }
      const d = drag;
      const traveled = Math.hypot(e.clientX - d.startX, e.clientY - d.startY);
      if (!d.moved && traveled <= 8) {
        drag = null;
        const next = selectedSlot === d.slot ? -1 : d.slot;
        const nextKept = next === 0 && !!d.kept;
        clearSelection();
        selectedSlot = next;
        selectedKept = nextKept;
        wheelPiece = next >= 0 ? game.tray[next] : null;
        if (d.caught) launchReturn(d.slot, d.piece, d.caught.x, d.caught.y, d.caught.scale, d.caught.lift || 0, !!d.kept, !!d.caught.fromSlide);
        updateActionBar();
        return;
      }
      const previousGhost = d.blockedGhost || d.ghost;
      d.x = e.clientX;
      d.y = e.clientY;
      d.moved = true;
      updateDragGhost();
      if (!orbit?.moved && d.ghost && executePlace(d.slot, d.ghost.ox, d.ghost.oy, d.ghost.oz)) return;
      cancelDrag(!!d.blockedGhost, d.blockedGhost || d.ghost || previousGhost);
      return;
    }

    if (orbit?.pointerId === e.pointerId) {
      const dist = Math.hypot(e.clientX - orbit.startX, e.clientY - orbit.startY);
      const tap = orbit.tapPlace && !orbit.moved && dist <= 8;
      const rightRot = orbit.rightRotate && !orbit.moved && dist <= 8;
      orbit = null;
      if (!cancelled && rightRot && selectedSlot >= 0) {
        rotateYaw();
        updateSelectedGhost(e.clientX, e.clientY);
      } else if (!cancelled && tap && selectedSlot >= 0) {
        updateSelectedGhost(e.clientX, e.clientY);
        if (selectedGhost && executePlace(selectedSlot, selectedGhost.ox, selectedGhost.oy, selectedGhost.oz)) return;
        if (selectedBlockedGhost) {
          const kept = game.refill === 'keep' && selectedSlot === 0 &&
            (selectedKept || performance.now() < keptTagUntil || returning.some(f => f.slot === 0 && f.kept));
          const activeRet = returning.find(f => f.slot === selectedSlot);
          if (activeRet && kept) activeRet.kept = true;
          Audio?.playBlocked();
        } else Audio?.playCancel();
        clearSelection();
        updateActionBar();
      } else if (cancelled || e.pointerType !== 'mouse') {
        hasPointer = false;
        selectedGhost = selectedBlockedGhost = null;
        previewFeedback(null);
      }
    }
  }

  stageCanvas.addEventListener('pointerup', e => endPointer(e, false));
  stageCanvas.addEventListener('pointercancel', e => endPointer(e, true));
  stageCanvas.addEventListener('pointerleave', () => {
    hoverSlot = -1;
    if (drag || orbit) return;
    hasPointer = false;
    selectedGhost = selectedBlockedGhost = null;
    previewFeedback(null);
  });

  // Mouse wheel: adjust X-ray Height Layer when holding/selecting a piece, or zoom camera otherwise
  stageCanvas.addEventListener('wheel', e => {
    e.preventDefault();
    const dy = e.deltaMode === 1 ? e.deltaY * 16 : e.deltaMode === 2 ? e.deltaY * 120 : e.deltaY;
    const dx = e.deltaMode === 1 ? e.deltaX * 16 : e.deltaMode === 2 ? e.deltaX * 120 : e.deltaX;
    if (!dy || Math.abs(dy) < Math.abs(dx)) return;
    if (e.ctrlKey || e.shiftKey || (!drag && selectedSlot < 0)) {
      wheelLayerAcc = 0;
      wheelPiece = null;
      renderer.zoomBy(Math.max(-0.24, Math.min(0.24, -dy * 0.0012)));
    } else {
      const activePiece = drag?.piece || game.tray[selectedSlot] || null;
      if (activePiece !== wheelPiece || e.timeStamp - lastWheelT > 400 || Math.sign(dy) !== Math.sign(wheelLayerAcc)) {
        wheelLayerAcc = 0;
      }
      wheelPiece = activePiece;
      lastWheelT = e.timeStamp;
      wheelLayerAcc += dy;
      while (Math.abs(wheelLayerAcc) >= WHEEL_LAYER_STEP) {
        const dir = wheelLayerAcc < 0 ? 1 : -1;
        wheelLayerAcc -= Math.sign(wheelLayerAcc) * WHEEL_LAYER_STEP;
        stepLayer(dir, true);
      }
    }
  }, { passive: false });

  // ---------------------------------------------------------------- keyboard shortcuts
  window.addEventListener('keydown', e => {
    if (e.metaKey || e.ctrlKey || e.altKey) return;
    if (e.key === 'Escape' && drag) {
      e.preventDefault();
      if (e.repeat) return;
      cancelDrag();
      return;
    }
    const modal = document.querySelector('.overlay.show');
    if (modal) {
      if (e.key.toLowerCase() === 'm') {
        e.preventDefault();
        if (e.repeat) return;
        toggleMute();
      } else if (e.key === 'Escape' || (e.key === '?' && modal.id === 'helpDlg')) {
        e.preventDefault();
        if (e.repeat) return;
        if (modal.id !== 'gameOver') closeOverlay(modal.id);
        if (overT0) showGameOver();
      } else if (e.key === 'Tab') {
        const extra = modal.id === 'gameOver'
          ? [$('soundBtn'), $('ambienceBtn')].filter(b => b && !b.disabled) : [];
        const buttons = [...extra, ...modal.querySelectorAll('button:not(:disabled)')];
        if (buttons.length) {
          e.preventDefault();
          const idx = buttons.indexOf(document.activeElement);
          const next = idx < 0
            ? (e.shiftKey ? buttons.length - 1 : 0)
            : (idx + (e.shiftKey ? -1 : 1) + buttons.length) % buttons.length;
          buttons[next].focus();
        }
      }
      return;
    }
    const k = e.key.toLowerCase();
    const onInteractive = e.target !== stageCanvas && !!e.target?.closest?.('button, a, input, select, textarea, [tabindex]');
    if (k === ' ' && onInteractive) return;
    if (k === 'r') { e.preventDefault(); rotateYaw(); }
    else if (k === 'f' || k === ' ') { e.preventDefault(); rotateTilt(); }
    else if (k === 'q' || k === 'a' || e.key === 'ArrowLeft') { e.preventDefault(); snapCamera(-1); }
    else if (k === 'e' || k === 'd' || e.key === 'ArrowRight') { e.preventDefault(); snapCamera(1); }
    else if (k === 'w' || e.key === 'ArrowUp') { e.preventDefault(); stepLayer(1); }
    else if (k === 's' || e.key === 'ArrowDown') { e.preventDefault(); stepLayer(-1); }
    else if (k === '0') { e.preventDefault(); setLockedLayer(-1); }
    else if (k >= '1' && k <= String(N)) { e.preventDefault(); setLockedLayer(parseInt(k, 10) - 1); }
    else if (k === 'v') { e.preventDefault(); cycleCameraPreset(); }
    else if (k === 'm') { e.preventDefault(); if (e.repeat) return; toggleMute(); }
    else if (e.key === '?') { e.preventDefault(); if (e.repeat) return; if (Audio) Audio.playButton(); openOverlay('helpDlg'); }
    else if (k === 'escape') {
      if (e.repeat) return;
      if (selectedSlot >= 0) {
        clearSelection();
        if (Audio) Audio.playCancel();
        updateActionBar();
      } else if (lockedLayer >= 0 || isolatedPlane) {
        setLockedLayer(-1);
      }
    }
  });

  // ---------------------------------------------------------------- HUD button bindings
  function toggleMute() {
    if (!Audio) return;
    Audio.setMuted(!Audio.isMuted());
    updateAudioButtons();
    if (!Audio.isMuted()) Audio.playButton();
  }

  function toggleAmbience() {
    if (!Audio) return;
    if (Audio.isMuted()) {
      Audio.setMuted(false);
      Audio.setAmbience(true);
    } else {
      Audio.setAmbience(!Audio.isAmbienceEnabled());
    }
    updateAudioButtons();
    Audio.playButton();
  }

  function snapCamera(dir) {
    renderer.snapYaw(dir);
    $('camViewTag').textContent = 'FREI';
    Audio?.playCameraSnap(dir);
  }

  function cycleCameraPreset() {
    camPresetIdx = (camPresetIdx + 1) % CAM_PRESETS.length;
    const p = CAM_PRESETS[camPresetIdx];
    renderer.setCameraPreset(p.id);
    $('camViewTag').textContent = p.label;
    Audio?.playCameraPreset(p.id);
  }

  $('restartBtn').addEventListener('click', () => {
    if (Audio) Audio.playButton();
    if (game.score === 0 || overT0) newGame();
    else openOverlay('confirm');
  });
  $('soundBtn').addEventListener('click', toggleMute);
  $('ambienceBtn').addEventListener('click', toggleAmbience);
  $('helpBtn').addEventListener('click', () => {
    if (Audio) Audio.playButton();
    openOverlay('helpDlg');
  });
  $('helpClose').addEventListener('click', () => {
    if (Audio) Audio.playButton();
    closeOverlay('helpDlg');
  });
  $('cfCancel').addEventListener('click', () => {
    if (Audio) Audio.playButton();
    closeOverlay('confirm');
  });
  $('cfOk').addEventListener('click', () => {
    if (Audio) Audio.playButton();
    newGame();
  });
  $('goPlay').addEventListener('click', () => {
    if (!$('gameOver').classList.contains('show')) return;
    if (Audio) Audio.playButton();
    newGame();
  });
  $('modeBtn').addEventListener('click', openModeDialog);
  $('goMode').addEventListener('click', openModeDialog);
  $('modeCancel').addEventListener('click', () => {
    if (Audio) Audio.playButton();
    closeOverlay('modeDlg');
    if (overT0) showGameOver();
  });
  document.querySelectorAll('.choice').forEach(b => b.addEventListener('click', () => {
    if (Audio) Audio.playButton();
    setMode(b.dataset.mode);
  }));

  $('camLeftBtn').addEventListener('click', () => snapCamera(-1));
  $('camRightBtn').addEventListener('click', () => snapCamera(1));
  $('camViewBtn').addEventListener('click', cycleCameraPreset);
  $('layerAutoBtn').addEventListener('click', () => setLockedLayer(-1));
  $('rotYawBtn').addEventListener('click', rotateYaw);
  $('rotPitchBtn').addEventListener('click', rotateTilt);
  $('rotLockedBadge').addEventListener('click', rotateYaw);
  $('layerUpBtn').addEventListener('click', () => stepLayer(1));
  $('layerDownBtn').addEventListener('click', () => stepLayer(-1));

  // Block native browser pinch/contextmenu inside the game
  ['gesturestart', 'gesturechange', 'contextmenu'].forEach(type =>
    document.addEventListener(type, e => e.preventDefault(), { passive: false })
  );

  // ---------------------------------------------------------------- main render loop
  // render() advances the camera spring before it reads the two ghost fields.
  // Resolve the hit at that point so drawing and releasing use the same projection.
  let pickOnDraw = false;
  let previousOrigin = null;
  function refreshFramePick() {
    if (!pickOnDraw) return;
    pickOnDraw = false;
    const moving = renderer.isCameraMoving();
    // Recoil, shake and the idle bob can also move the projected board beneath a pointer.
    const origin = renderer.projectGridToScreen(0, 0, 0, N);
    if (moving || wasCameraMoving || origin.x !== previousOrigin?.x || origin.y !== previousOrigin?.y) {
      refreshActiveGhost();
    }
    wasCameraMoving = moving;
    previousOrigin = origin;
  }
  const renderState = {
    get keptAnim() { return keptAnim; },
    get dealT0() { return dealT0; },
    get dealSlots() { return dealSlots; },
    get returning() { return returning; },
    get drag() { return drag && (drag.moved || drag.caught) ? drag : null; },
    get ghost() {
      refreshFramePick();
      return drag ? drag.ghost : selectedGhost;
    },
    get blockedGhost() {
      refreshFramePick();
      return drag ? drag.blockedGhost : selectedBlockedGhost;
    }
  };

  function tick(now) {
    rafId = requestAnimationFrame(tick);
    const dtMs = lastFrameT ? Math.min(60, Math.max(0, now - lastFrameT)) : 16.67;
    const dt = dtMs * 0.001;
    lastFrameT = now;

    // Smooth animated score roll-up + spring scale bump
    if (shownScore !== game.score) {
      const diff = game.score - shownScore;
      const f = 1 - Math.pow(0.82, dtMs / 16.67);
      shownScore += diff > 0 ? Math.max(1, Math.ceil(diff * f)) : diff;
      $('scoreVal').textContent = String(shownScore);
    }
    const bk = clamp01((now - bumpT0) / 260);
    const scoreScale = bk < 1 ? 1 + 0.14 * Math.sin(Math.PI * bk) : 1;
    $('scoreVal').style.transform = scoreScale > 1.001 ? `scale(${scoreScale.toFixed(3)})` : '';

    // Cleanup expired rotation animations
    for (const k of Object.keys(rotAnims)) {
      if (now - rotAnims[k].t0 > rotAnims[k].duration + 40) delete rotAnims[k];
    }

    if (pinchDist > 0 && activePointers.size >= 2) {
      const [a, b] = activePointers.values();
      const dist = Math.hypot(a.x - b.x, a.y - b.y);
      const raw = pinchZoom + (dist - pinchDist) * 0.003;
      if (raw !== renderer.targetZoom) {
        pinchDist = dist;
        pinchZoom = renderer.targetZoom;
        pinchMoved.clear();
      }
    }
    if (placeFx.length) placeFx = placeFx.filter(fx => now - fx.t0 < fx.duration);
    if (keptAnim && now - keptAnim.t0 >= keptAnim.duration) keptAnim = null;
    if (returning.length) returning = returning.filter(f => now - f.t0 < f.duration);
    pickOnDraw = (!orbit || orbit.tapPlace) && hasPointer && (drag?.moved || selectedSlot >= 0);
    updateKeptTag(now);
    renderState.placeFx = placeFx;
    renderState.nearPlanes = nearPlanes;
    renderState.isolatedPlane = isolatedPlane;
    renderState.game = game;
    renderState.board = game.board;
    renderState.n = N;
    renderState.tray = game.tray;
    renderState.fits = fits;
    renderState.lockedLayer = lockedLayer;
    renderState.selectedSlot = selectedSlot;
    renderState.aiming = !!(drag || selectedSlot >= 0);
    renderState.hoverSlot = hoverSlot;
    renderState.rotAnims = rotAnims;
    renderState.comboStreak = game.streak;
    renderState.overT0 = overT0;
    if (resultCardOpening) {
      layoutResults();
      resultCardOpening = resultCard.getAnimations().length > 0;
    }
    renderState.resultInsetBottom = resultInsetBottom;
    renderState.resultInsetRight = resultInsetRight;

    renderer.render(now, renderState);
    updateYawDirection();
    render2DFx(now, dt);
  }

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') {
      if (rafId) cancelAnimationFrame(rafId);
      rafId = 0;
      lastFrameT = 0;
      previewFeedback(null);
    } else {
      if (Audio?.syncFromStorage?.()) updateAudioButtons();
      if (!rafId) {
        refreshActiveGhost();
        rafId = requestAnimationFrame(tick);
      }
    }
  });

  if (syncChannel) {
    syncChannel.onmessage = e => {
      const msg = e?.data;
      if (!isPlainRecord(msg) || msg.type !== 'record' || !Object.hasOwn(MODES, msg.mode)) return;
      const m = msg.mode;
      const nextBest = Math.max(knownBest[m] || 0, safeModeBest(m, count(msg.best)), peekModeBest(m));
      knownBest[m] = nextBest;
      if (m === mode && nextBest > best) {
        best = nextBest;
        isRecordOwner = false;
        updateScoreHUD();
      }
      const el = $('rec-' + m);
      if (el) el.textContent = String(m === mode ? Math.max(best, nextBest) : nextBest);
    };
  }

  window.addEventListener('storage', e => {
    if (e.key === 'tetbreak.muted' || e.key === 'tetbreak.ambience') {
      if (Audio?.syncFromStorage?.(e.key)) updateAudioButtons();
      return;
    }
    if (e.key?.startsWith(pendingPrefix(mode))) {
      Store.write('tetbreak3d.run.' + mode, projectedMode(mode).run);
      return;
    }
    for (const m of Object.keys(MODES)) {
      if (e.key === 'tetbreak3d.record.' + m || e.key === BEST_KEY[m] || e.key === null) {
        const nextBest = Math.max(knownBest[m] || 0, peekModeBest(m),
          e.key === BEST_KEY[m] ? parseBest(e.newValue, m) : 0);
        knownBest[m] = nextBest;
        if (m === mode) {
          if (e.key === 'tetbreak3d.record.' + mode) syncBest(readLocalMode(mode));
          if (nextBest > best) {
            best = nextBest;
            isRecordOwner = false;
          }
          updateScoreHUD();
        }
        const el = $('rec-' + m);
        if (el) el.textContent = String(m === mode ? Math.max(best, nextBest) : nextBest);
      }
    }
  });

  const hudObserver = new ResizeObserver(layout);
  hudObserver.observe($('dockControls'));
  hudObserver.observe(resultCard);
  hudObserver.observe(document.querySelector('.score-hud'));
  window.addEventListener('resize', layout);
  if (window.visualViewport) window.visualViewport.addEventListener('resize', layout);

  // Hooks for automated tests / shell
  window.TetBreak = {
    get game() { return game; },
    get best() { return best; },
    get mode() { return mode; },
    get renderer() { return renderer; },
    get audio() { return Audio; },
    get lockedLayer() { return lockedLayer; },
    setLockedLayer,
    rotateDrawerPieces,
    rotateActivePiece: rotateDrawerPieces,
    setMode,
    newGame,
    relayout: layout,
    refreshHUD: () => {
      updateScoreHUD();
      boardChanged();
      refreshActiveGhost();
      updateKeepDots();
      updateComboHUD();
      updateActionBar();
    }
  };

  if (window.isSecureContext) {
    try { if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(() => {}); } catch (_) {}
    try { if (navigator.storage && navigator.storage.persist) navigator.storage.persist().catch(() => {}); } catch (_) {}
  }

  updateAudioButtons();
  hydrateMode();
  refreshAllModeBests();
  if (!document.hidden) rafId = requestAnimationFrame(tick);
})();
