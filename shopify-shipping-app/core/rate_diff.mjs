// Diffing engine for master tariff updates and per-store pending update notifications.
// Used when WMS Stocka publishes a new master tariff version so each store gets notified
// ONLY if couriers used by its active profile actually changed.

import crypto from 'node:crypto';
import { COURIERS, WEIGHT_BRACKETS, getActiveCouriersForProfile } from './profiles.mjs';

/**
 * Computes a deterministic SHA-256 hash of a master rates object.
 */
export function hashMasterRates(masterRates) {
  const keys = Object.keys(masterRates || {}).sort();
  const canonical = {};
  for (const k of keys) {
    const e = masterRates[k];
    canonical[k] = {
      r: e.region || '',
      c: e.comuna || '',
      d: COURIERS.map((co) => e.transit_days?.[co.id] ?? null),
      p: WEIGHT_BRACKETS.map((b) => COURIERS.map((co) => e.rates?.[b.key]?.[co.id] ?? null))
    };
  }
  return crypto.createHash('sha256').update(JSON.stringify(canonical)).digest('hex');
}

/**
 * Compares two master rate snapshots and produces a courier-level diff summary.
 */
export function diffMasterRates(prevRates = {}, nextRates = {}) {
  const allKeys = new Set([...Object.keys(prevRates || {}), ...Object.keys(nextRates || {})]);
  const perCourier = {};

  for (const c of COURIERS) {
    perCourier[c.id] = {
      changedComunas: 0,
      addedComunas: 0,
      removedComunas: 0,
      priceCellsChanged: 0,
      transitDaysChanged: 0,
      avgDeltaPercent: 0,
      _pctSum: 0,
      _pctCount: 0,
      samples: []
    };
  }

  for (const key of [...allKeys].sort()) {
    const prev = prevRates?.[key];
    const next = nextRates?.[key];
    const label = next?.comuna || prev?.comuna || key;

    for (const c of COURIERS) {
      const stats = perCourier[c.id];
      let comunaChanged = false;
      const hadPrev = WEIGHT_BRACKETS.some((b) => (prev?.rates?.[b.key]?.[c.id] ?? null) !== null);
      const hasNext = WEIGHT_BRACKETS.some((b) => (next?.rates?.[b.key]?.[c.id] ?? null) !== null);

      if (!hadPrev && hasNext) {
        stats.addedComunas++;
        comunaChanged = true;
      } else if (hadPrev && !hasNext) {
        stats.removedComunas++;
        comunaChanged = true;
      }

      if ((prev?.transit_days?.[c.id] ?? null) !== (next?.transit_days?.[c.id] ?? null)) {
        stats.transitDaysChanged++;
        comunaChanged = true;
      }

      for (const b of WEIGHT_BRACKETS) {
        const oldVal = prev?.rates?.[b.key]?.[c.id] ?? null;
        const newVal = next?.rates?.[b.key]?.[c.id] ?? null;
        if (oldVal !== newVal) {
          stats.priceCellsChanged++;
          comunaChanged = true;
          if (oldVal && newVal && oldVal > 0) {
            stats._pctSum += ((newVal - oldVal) / oldVal) * 100;
            stats._pctCount++;
          }
          if (b.key === '0-1' && stats.samples.length < 5) {
            stats.samples.push({ comuna: label, bracket: b.key, before: oldVal, after: newVal });
          }
        }
      }

      if (comunaChanged) {
        stats.changedComunas++;
      }
    }
  }

  const changedCouriers = [];
  const summaryByCourier = {};

  for (const c of COURIERS) {
    const s = perCourier[c.id];
    const avgPct = s._pctCount > 0 ? Math.round((s._pctSum / s._pctCount) * 10) / 10 : 0;
    if (s.changedComunas > 0) {
      changedCouriers.push(c.id);
    }
    summaryByCourier[c.id] = {
      changedComunas: s.changedComunas,
      addedComunas: s.addedComunas,
      removedComunas: s.removedComunas,
      priceCellsChanged: s.priceCellsChanged,
      transitDaysChanged: s.transitDaysChanged,
      avgDeltaPercent: avgPct,
      samples: s.samples
    };
  }

  return {
    hasChanges: changedCouriers.length > 0,
    changedCouriers,
    summaryByCourier
  };
}

/**
 * Checks whether a merchant's effective profile is impacted by a master tariff diff.
 */
export function isProfileAffectedByMasterDiff(effectiveProfile, masterDiff) {
  if (!masterDiff || !masterDiff.hasChanges) return false;
  const active = new Set(getActiveCouriersForProfile(effectiveProfile));
  return masterDiff.changedCouriers.some((cId) => active.has(cId));
}

/**
 * Builds a merchant-friendly diff between the currently synced compiled bundle and the newly compiled bundle.
 */
export function diffCompiledBundles(prevBundle, nextBundle) {
  if (!prevBundle) {
    return {
      isInitial: true,
      hasChanges: true,
      changedComunasCount: nextBundle.stats.coveredComunas,
      affectedCouriers: nextBundle.activeCouriers,
      minDeltaClp: 0,
      maxDeltaClp: 0,
      samples: []
    };
  }

  if (prevBundle.contentHash === nextBundle.contentHash) {
    return {
      isInitial: false,
      hasChanges: false,
      changedComunasCount: 0,
      affectedCouriers: [],
      minDeltaClp: 0,
      maxDeltaClp: 0,
      samples: []
    };
  }

  const allKeys = new Set([
    ...Object.keys(prevBundle.resolvedMatrix || {}),
    ...Object.keys(nextBundle.resolvedMatrix || {})
  ]);

  let changedComunasCount = 0;
  const affectedCouriers = new Set();
  let minDeltaClp = Infinity;
  let maxDeltaClp = -Infinity;
  const samples = [];

  for (const key of [...allKeys].sort()) {
    const prev = prevBundle.resolvedMatrix?.[key];
    const next = nextBundle.resolvedMatrix?.[key];
    let comunaDiff = false;

    for (const c of COURIERS) {
      for (const b of WEIGHT_BRACKETS) {
        const oldPrice = prev?.rates?.[b.key]?.[c.id] ?? null;
        const newPrice = next?.rates?.[b.key]?.[c.id] ?? null;
        if (oldPrice !== newPrice) {
          comunaDiff = true;
          affectedCouriers.add(c.id);
          if (oldPrice !== null && newPrice !== null) {
            const delta = newPrice - oldPrice;
            if (delta < minDeltaClp) minDeltaClp = delta;
            if (delta > maxDeltaClp) maxDeltaClp = delta;
          }
          if (b.key === '0-1' && samples.length < 8) {
            samples.push({
              comuna: next?.comuna || prev?.comuna || key,
              region: next?.region || prev?.region || '',
              courier: c.id,
              bracket: b.key,
              beforeClp: oldPrice,
              afterClp: newPrice
            });
          }
        }
      }
    }

    if (comunaDiff) changedComunasCount++;
  }

  return {
    isInitial: false,
    hasChanges: true,
    changedComunasCount,
    affectedCouriers: [...affectedCouriers],
    minDeltaClp: Number.isFinite(minDeltaClp) ? minDeltaClp : 0,
    maxDeltaClp: Number.isFinite(maxDeltaClp) ? maxDeltaClp : 0,
    samples
  };
}
