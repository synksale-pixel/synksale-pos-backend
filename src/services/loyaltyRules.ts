/**
 * Purpose: Loyalty points rules (pure functions, no database).
 * Ported from the frontend's `features/loyalty/loyaltyRules.js` (Loyalty API Handoff), with one
 * change: an earned lot's expiry is the `expiresAt` fixed on its ledger row at write time, not
 * worked out from today's `expiryMonths`, so changing the setting never moves old points.
 *
 * Money is in minor units; points are whole numbers.
 */

/** The organization's programme, money in minor units. */
export interface LoyaltySettings {
  enabled: boolean;
  earnPoints: number;
  earnPerMinor: number;
  pointValueMinor: number;
  minRedeemPoints: number;
  maxRedeemPercent: number;
  expiryMonths: number;
}

/** A ledger row as the balance needs it. */
export interface LedgerRow {
  points: number;
  at: Date;
  expiresAt: Date | null;
}

export interface LoyaltyBalance {
  /** Live points minus debt; negative when a return took back points already spent. */
  balance: number;
  /** Live points expiring within the next `soonDays` days, and the earliest such date. */
  expiringSoon: { points: number; at: Date } | null;
  /** Points that expired unused. */
  expired: number;
}

const DAY_MS = 24 * 60 * 60 * 1000;
export const EXPIRING_SOON_DAYS = 30;

/**
 * Walks the rows oldest first. A positive row first pays off any debt, then the rest becomes a
 * lot with its expiry; a negative row takes from the oldest live lots, and what is left over
 * becomes debt. A lot expires (its unused points are lost) once its date has passed.
 */
export function computeBalance(rows: LedgerRow[], now: Date, soonDays = EXPIRING_SOON_DAYS): LoyaltyBalance {
  const ordered = [...rows].sort((a, b) => a.at.getTime() - b.at.getTime());
  const lots: { points: number; expiresAt: Date | null }[] = [];
  let debt = 0;
  let expired = 0;

  const expireUpTo = (moment: Date) => {
    for (const lot of lots) {
      if (lot.points > 0 && lot.expiresAt && lot.expiresAt.getTime() <= moment.getTime()) {
        expired += lot.points;
        lot.points = 0;
      }
    }
  };

  for (const row of ordered) {
    expireUpTo(row.at);
    if (row.points > 0) {
      const paid = Math.min(row.points, debt);
      debt -= paid;
      const left = row.points - paid;
      if (left > 0) lots.push({ points: left, expiresAt: row.expiresAt });
    } else if (row.points < 0) {
      let need = -row.points;
      for (const lot of lots) {
        if (need === 0) break;
        const take = Math.min(lot.points, need);
        lot.points -= take;
        need -= take;
      }
      debt += need;
    }
  }
  expireUpTo(now);

  const live = lots.filter((lot) => lot.points > 0);
  const soonLimit = now.getTime() + soonDays * DAY_MS;
  const soon = live.filter((lot) => lot.expiresAt && lot.expiresAt.getTime() <= soonLimit);
  const soonPoints = soon.reduce((total, lot) => total + lot.points, 0);
  const soonAt = soon.reduce<Date | null>(
    (earliest, lot) => (!earliest || lot.expiresAt!.getTime() < earliest.getTime() ? lot.expiresAt : earliest),
    null
  );

  return {
    balance: live.reduce((total, lot) => total + lot.points, 0) - debt,
    expiringSoon: soonPoints > 0 && soonAt ? { points: soonPoints, at: soonAt } : null,
    expired,
  };
}

/** When points earned (or granted) at `at` expire: `expiryMonths` later, or never when 0. */
export function expiryFor(at: Date, expiryMonths: number): Date | null {
  if (!expiryMonths) return null;
  const expires = new Date(at.getTime());
  expires.setUTCMonth(expires.getUTCMonth() + expiryMonths);
  return expires;
}

/** Points earned on the amount actually paid, rounded down. 0 when the programme is off. */
export function pointsEarned(paidMinor: number, settings: LoyaltySettings): number {
  if (!settings.enabled || paidMinor <= 0 || settings.earnPerMinor <= 0) return 0;
  return Math.floor((paidMinor * settings.earnPoints) / settings.earnPerMinor);
}

/** The money `points` take off a bill, in minor units. */
export function pointsValueMinor(points: number, settings: LoyaltySettings): number {
  return points * settings.pointValueMinor;
}

/**
 * The most points usable on a bill: the smaller of the balance and what `maxRedeemPercent` of the
 * bill is worth in points; 0 when the programme is off or the balance is under the minimum.
 */
export function maxRedeemablePoints(balance: number, billMinor: number, settings: LoyaltySettings): number {
  if (!settings.enabled || balance < settings.minRedeemPoints || balance <= 0 || billMinor <= 0) return 0;
  const cap = Math.floor((billMinor * settings.maxRedeemPercent) / (100 * settings.pointValueMinor));
  return Math.max(0, Math.min(balance, cap));
}
