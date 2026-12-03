/**
 * Purpose: Shift Service (Phase 4b-1).
 * Opening, reading, listing, breaks and closing of shifts. The cash drawer's movements and mid
 * counts are 4b-2.
 *
 * WHO MAY DO WHAT (permissions are resolved at the shift's store):
 * - open: `sale:create` (route) — the shift belongs to the caller;
 * - read one: the shift's own cashier, or `shift:read`;
 * - list: `sale:create` or `shift:read`; without `shift:read` only the caller's own shifts;
 * - breaks: the shift's own cashier only;
 * - close: the own cashier, or `shift:manage` (force close).
 *
 * BLIND CLOSE: while a shift runs, its expected cash and variance (and those of its counts) are
 * null for a caller without `shift:read` at its store. A closed shift shows them to everyone.
 *
 * CONCURRENCY: open claims the register (`currentShiftId: null` → the new shift) in the same
 * transaction that inserts the shift, and two partial unique indexes back "one running shift per
 * register / per cashier". State changes (break, close) are conditional updates on the state they
 * leave, so a double press gets the matching 409 instead of a second change.
 */

import mongoose from "mongoose";
import { Shift, ShiftDocument, IShift, ICashCount, VarianceStatus } from "../models/shift.model";
import { Register } from "../models/register.model";
import { Store } from "../models/store.model";
import { IUser } from "../models/user.model";
import { ApiError } from "../utils/ApiError";
import { formatMoney, multiplyMoney, parseMoney, sumMoney } from "../utils/money";
import { buildPaginationMeta, resolvePaging } from "../utils/pagination";
import { runOrganizationWide } from "../utils/requestContext";
import { getCurrency } from "../config/currencies.config";
import { logger } from "../config/logger.config";
import { getOrganizationCurrency } from "./organization.service";
import { getEffectivePermissions, storesWithPermission } from "./permission.service";
import { SHIFT_STATUSES, VARIANCE_STATUSES } from "../validators/shift.validator";
import type { CloseShiftInput, OpenShiftInput, StartBreakInput } from "../validators/shift.validator";

// ==========================================
// The caller
// ==========================================

/** The signed-in user acting on shifts, with their permissions per store (memoised). */
export interface ShiftActor {
  organizationId: string;
  userId: string;
  name: string;
  user: IUser;
  permissionsAt(storeId: string): Promise<string[]>;
}

export function shiftActor(organizationId: string, user: IUser & { _id: mongoose.Types.ObjectId }): ShiftActor {
  const cache = new Map<string, Promise<string[]>>();
  return {
    organizationId,
    userId: user._id.toString(),
    name: personName(user),
    user,
    permissionsAt(storeId: string) {
      const key = storeId.toLowerCase();
      if (!cache.has(key)) cache.set(key, getEffectivePermissions(user, key));
      return cache.get(key)!;
    },
  };
}

export const personName = (user: { firstName?: string; lastName?: string; email?: string }) =>
  `${user.firstName ?? ""} ${user.lastName ?? ""}`.trim() || user.email || "Unknown";

const grants = (permissions: string[], permission: string) => permissions.includes("*") || permissions.includes(permission);

async function can(actor: ShiftActor, storeId: string, permission: string) {
  return grants(await actor.permissionsAt(storeId), permission);
}

// ==========================================
// Errors
// ==========================================

const shiftNotFound = () =>
  ApiError.coded(404, "SHIFT_NOT_FOUND", "Shift not found.", [{ field: "shiftId", code: "SHIFT_NOT_FOUND" }]);
const shiftClosed = () => ApiError.coded(409, "SHIFT_CLOSED", "This shift is already closed.");
const forbidden = (message: string) => new ApiError(403, `Access Denied: ${message}`);

function stateError(shift: Pick<IShift, "isOpen" | "status">, wanted: "open" | "on_break"): ApiError {
  if (!shift.isOpen) return shiftClosed();
  return wanted === "open"
    ? ApiError.coded(409, "SHIFT_ON_BREAK", "This shift is already on a break.")
    : ApiError.coded(409, "SHIFT_NOT_ON_BREAK", "This shift is not on a break.");
}

// ==========================================
// Money and counts
// ==========================================

async function currencyDecimals(organizationId: string) {
  return getCurrency(await getOrganizationCurrency(organizationId)).decimals;
}

/** opening + salesCash − refundsCash + payIns − payOuts − drops, in minor units. */
export function expectedCashMinor(shift: IShift) {
  return (
    shift.openingCashMinor +
    shift.salesCashMinor -
    shift.refundsCashMinor +
    shift.payInsMinor -
    shift.payOutsMinor -
    shift.dropsMinor
  );
}

export function varianceStatusOf(varianceMinor: number, toleranceMinor: number): VarianceStatus {
  if (Math.abs(varianceMinor) <= toleranceMinor) return "balanced";
  return varianceMinor > 0 ? "over" : "short";
}

/**
 * Parses a note-by-note count and checks it adds up to the entered total. Lines come back
 * highest value first. An absent count is an empty list.
 */
export function parseCountLines(
  lines: { value: string; quantity: number }[] | undefined,
  totalMinor: number,
  decimals: number,
  field: string
) {
  if (!lines) return [];
  const parsed = lines.map((line, index) => ({
    valueMinor: parseMoney(line.value, decimals, `${field}[${index}].value`),
    quantity: line.quantity,
  }));
  const countTotal = sumMoney(parsed.map((line) => multiplyMoney(line.valueMinor, line.quantity)));
  if (countTotal !== totalMinor) {
    const message = `The count adds up to ${formatMoney(countTotal, decimals)}, not the ${formatMoney(totalMinor, decimals)} entered.`;
    throw ApiError.coded(400, "COUNT_TOTAL_MISMATCH", message, [
      { field, code: "COUNT_TOTAL_MISMATCH", message, meta: { countTotal: formatMoney(countTotal, decimals) } },
    ]);
  }
  return parsed.sort((a, b) => b.valueMinor - a.valueMinor);
}

/** The store's local calendar date of `at` (YYYY-MM-DD). */
export function localDate(at: Date, timeZone: string) {
  return new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" }).format(at);
}

// ==========================================
// Views
// ==========================================

const MINUTE = 60_000;

const breakMinutes = (startedAt: Date, endedAt: Date | null) =>
  endedAt ? Math.max(1, Math.round((endedAt.getTime() - startedAt.getTime()) / MINUTE)) : 0;

interface ViewContext {
  decimals: number;
  storeNames: Map<string, string>;
  registers: Map<string, { name: string; drawerLimitMinor: number }>;
  /** Stores whose running shifts the caller may see expected cash for (`shift:read`). */
  seesExpected: Map<string, boolean>;
}

async function viewContext(actor: ShiftActor, shifts: IShift[]): Promise<ViewContext> {
  const storeIds = [...new Set(shifts.map((shift) => String(shift.storeId)))];
  const registerIds = [...new Set(shifts.map((shift) => String(shift.registerId)))];
  const [decimals, stores, registers, sees] = await Promise.all([
    currencyDecimals(actor.organizationId),
    storeIds.length
      ? Store.find({ _id: { $in: storeIds }, organizationId: actor.organizationId, isDelete: { $in: [true, false, null] } })
          .select("name")
          .lean<{ _id: mongoose.Types.ObjectId; name: string }[]>()
      : [],
    registerIds.length
      ? runOrganizationWide(() =>
          Register.find({ _id: { $in: registerIds }, organizationId: actor.organizationId, isDelete: { $in: [true, false, null] } })
            .select("name drawerLimitMinor")
            .lean<{ _id: mongoose.Types.ObjectId; name: string; drawerLimitMinor?: number }[]>()
        )
      : [],
    Promise.all(storeIds.map(async (id) => [id, await can(actor, id, "shift:read")] as const)),
  ]);
  return {
    decimals,
    storeNames: new Map(stores.map((store) => [String(store._id), store.name])),
    registers: new Map(registers.map((r) => [String(r._id), { name: r.name, drawerLimitMinor: r.drawerLimitMinor ?? 0 }])),
    seesExpected: new Map(sees),
  };
}

function countView(count: ICashCount, hide: boolean, decimals: number) {
  const money = (minor: number | null) => (minor === null || hide ? null : formatMoney(minor, decimals));
  return {
    id: count._id,
    kind: count.kind,
    countedCash: formatMoney(count.countedMinor, decimals),
    lines: count.lines.map((line) => ({ value: formatMoney(line.valueMinor, decimals), quantity: line.quantity })),
    expectedCash: money(count.expectedMinor),
    variance: money(count.varianceMinor),
    varianceStatus: hide ? null : count.varianceStatus,
    countedBy: { id: count.countedById, name: count.countedByName },
    countedAt: count.countedAt,
    notes: count.notes,
  };
}

function shiftView(shift: ShiftDocument | IShift & { _id: mongoose.Types.ObjectId }, ctx: ViewContext, full: boolean) {
  const { decimals } = ctx;
  const fmt = (minor: number) => formatMoney(minor, decimals);
  const now = new Date();
  const storeId = String(shift.storeId);
  const register = ctx.registers.get(String(shift.registerId));
  const running = shift.isOpen;
  const hide = running && !ctx.seesExpected.get(storeId);

  const expectedNow = expectedCashMinor(shift);
  const expected = running ? expectedNow : (shift.expectedAtCloseMinor ?? expectedNow);

  const breaks = shift.breaks.map((b) => ({
    id: b._id,
    type: b.type,
    startedAt: b.startedAt,
    endedAt: b.endedAt,
    durationMinutes: breakMinutes(b.startedAt, b.endedAt),
  }));
  const end = shift.closedAt ?? now;
  // A running break counts towards the break total with its minutes so far.
  const totalBreakMinutes = shift.breaks.reduce(
    (total, b) => total + (b.endedAt ? breakMinutes(b.startedAt, b.endedAt) : Math.floor((end.getTime() - b.startedAt.getTime()) / MINUTE)),
    0
  );
  const netWorkMinutes = Math.max(0, Math.floor((end.getTime() - shift.openedAt.getTime()) / MINUTE) - totalBreakMinutes);

  const drawerLimit = register?.drawerLimitMinor ?? 0;
  const view = {
    _id: shift._id,
    id: shift._id,
    organizationId: shift.organizationId,
    storeId: shift.storeId,
    store: { id: shift.storeId, name: ctx.storeNames.get(storeId) ?? null },
    register: { id: shift.registerId, name: register?.name ?? null },
    cashier: { id: shift.cashierId, name: shift.cashierName },
    date: shift.date,
    status: shift.status,
    openedAt: shift.openedAt,
    closedAt: shift.closedAt,
    closedBy: shift.closedById ? { id: shift.closedById, name: shift.closedByName } : null,
    forceClosed: shift.forceClosed,
    breaks,
    totalBreakMinutes,
    netWorkMinutes,
    transactionCount: shift.transactionCount,
    totalSales: fmt(shift.totalSalesMinor),
    totalRefunds: fmt(shift.totalRefundsMinor),
    netSales: fmt(shift.totalSalesMinor - shift.totalRefundsMinor),
    salesByMethod: {
      cash: fmt(shift.salesByMethodMinor?.cash ?? 0),
      card: fmt(shift.salesByMethodMinor?.card ?? 0),
      wallet: fmt(shift.salesByMethodMinor?.wallet ?? 0),
      bank_transfer: fmt(shift.salesByMethodMinor?.bank_transfer ?? 0),
    },
    cash: {
      opening: fmt(shift.openingCashMinor),
      salesCash: fmt(shift.salesCashMinor),
      refundsCash: fmt(shift.refundsCashMinor),
      payIns: fmt(shift.payInsMinor),
      payOuts: fmt(shift.payOutsMinor),
      drops: fmt(shift.dropsMinor),
      expected: hide ? null : fmt(expected),
      counted: shift.countedMinor === null ? null : fmt(shift.countedMinor),
      variance: shift.varianceMinor === null ? null : fmt(shift.varianceMinor),
      varianceStatus: shift.varianceStatus,
    },
    drawerOverLimit: running && drawerLimit > 0 && expectedNow > drawerLimit,
    notes: { opening: shift.notes?.opening ?? null, closing: shift.notes?.closing ?? null },
  };
  if (!full) return view;
  return {
    ...view,
    counts: shift.counts.map((count) => countView(count, hide, decimals)),
    // Pay-ins, pay-outs and drops arrive with 4b-2.
    cashMovements: [] as unknown[],
  };
}

async function viewOne(actor: ShiftActor, shift: ShiftDocument) {
  return shiftView(shift, await viewContext(actor, [shift]), true);
}

// ==========================================
// Lookups
// ==========================================

async function findShiftOrThrow(organizationId: string, storeId: string, shiftId: string) {
  if (!mongoose.isValidObjectId(shiftId)) throw ApiError.invalidField("shiftId", "shiftId must be a 24-character hex id.");
  const shift = await Shift.findOne({ _id: shiftId, organizationId, storeId });
  if (!shift) throw shiftNotFound();
  return shift;
}

/** The caller's running shift in any store, or null. */
async function runningShiftOf(organizationId: string, cashierId: string) {
  return runOrganizationWide(() => Shift.findOne({ organizationId, cashierId, isOpen: true }));
}

const isOwn = (actor: ShiftActor, shift: IShift) => String(shift.cashierId) === actor.userId;

// ==========================================
// Open
// ==========================================

/** Throws the 409 that explains why this caller cannot open on this register, if any. */
async function assertCanOpen(actor: ShiftActor, register: { _id: mongoose.Types.ObjectId; name: string }) {
  const mine = await runningShiftOf(actor.organizationId, actor.userId);
  if (mine) {
    throw ApiError.coded(409, "SHIFT_ALREADY_OPEN", "You already have a shift open.", [
      { code: "SHIFT_ALREADY_OPEN", meta: { shiftId: mine._id, storeId: mine.storeId, registerId: mine.registerId } },
    ]);
  }
  const busy = await Shift.findOne({ organizationId: actor.organizationId, registerId: register._id, isOpen: true });
  if (busy) {
    throw ApiError.coded(409, "REGISTER_BUSY", `${register.name} already has a shift open by ${busy.cashierName}.`, [
      { field: "registerId", code: "REGISTER_BUSY", meta: { shiftId: busy._id, cashier: { id: busy.cashierId, name: busy.cashierName } } },
    ]);
  }
}

const isDuplicateKey = (error: unknown) => (error as { code?: number })?.code === 11000;

class RegisterClaimLost extends Error {}

export async function openShift(actor: ShiftActor, storeId: string, input: OpenShiftInput) {
  const { organizationId } = actor;
  const [decimals, store, register] = await Promise.all([
    currencyDecimals(organizationId),
    Store.findOne({ _id: storeId, organizationId }).select("timezone"),
    Register.findOne({ _id: input.registerId, organizationId, storeId }),
  ]);
  if (!store) throw new ApiError(404, "Store not found.");
  if (!register) {
    throw ApiError.coded(404, "REGISTER_NOT_FOUND", "Register not found.", [{ field: "registerId", code: "REGISTER_NOT_FOUND" }]);
  }
  if (!register.isActive) {
    throw ApiError.coded(409, "REGISTER_INACTIVE", `${register.name} is deactivated. Pick another register.`, [
      { field: "registerId", code: "REGISTER_INACTIVE" },
    ]);
  }

  const openingMinor = parseMoney(input.openingCash, decimals, "openingCash");
  const openingLines = parseCountLines(input.openingCount, openingMinor, decimals, "openingCount");

  await assertCanOpen(actor, register);

  const now = new Date();
  const shiftId = new mongoose.Types.ObjectId();
  const session = await mongoose.startSession();
  try {
    await session.withTransaction(async () => {
      const claimed = await Register.updateOne(
        { _id: register._id, organizationId, storeId, isActive: true, currentShiftId: null },
        { $inc: { shiftCount: 1 }, $set: { currentShiftId: shiftId } },
        { session }
      );
      if (claimed.matchedCount === 0) throw new RegisterClaimLost();

      await Shift.create(
        [
          {
            _id: shiftId,
            organizationId,
            storeId,
            registerId: register._id,
            cashierId: actor.userId,
            cashierName: actor.name,
            date: localDate(now, store.timezone),
            status: "open",
            isOpen: true,
            openedAt: now,
            openingCashMinor: openingMinor,
            counts: [
              {
                kind: "opening",
                countedMinor: openingMinor,
                lines: openingLines,
                expectedMinor: null,
                varianceMinor: null,
                varianceStatus: null,
                countedById: actor.userId,
                countedByName: actor.name,
                countedAt: now,
                notes: null,
              },
            ],
            notes: { opening: input.notes ?? null, closing: null },
          },
        ],
        { session }
      );
    });
  } catch (error) {
    if (error instanceof RegisterClaimLost || isDuplicateKey(error)) {
      // Lost a race: another open (on this register, or by this cashier) won. Say which.
      const current = await Register.findOne({ _id: register._id, organizationId, storeId });
      if (current && !current.isActive) {
        throw ApiError.coded(409, "REGISTER_INACTIVE", `${register.name} is deactivated. Pick another register.`, [
          { field: "registerId", code: "REGISTER_INACTIVE" },
        ]);
      }
      await assertCanOpen(actor, register);
      throw ApiError.coded(409, "REGISTER_BUSY", `${register.name} already has a shift open.`, [
        { field: "registerId", code: "REGISTER_BUSY" },
      ]);
    }
    throw error;
  } finally {
    await session.endSession();
  }

  logger.info(`Shift opened: ${shiftId} register=${register._id} store=${storeId} org=${organizationId} by user=${actor.userId}`);
  const shift = await Shift.findOne({ _id: shiftId, organizationId, storeId });
  return viewOne(actor, shift!);
}

// ==========================================
// Reads
// ==========================================

export async function getCurrentShift(actor: ShiftActor) {
  const shift = await runningShiftOf(actor.organizationId, actor.userId);
  if (!shift) return null;
  return runOrganizationWide(() => viewOne(actor, shift));
}

export async function getShift(actor: ShiftActor, storeId: string, shiftId: string) {
  const shift = await findShiftOrThrow(actor.organizationId, storeId, shiftId);
  if (!isOwn(actor, shift) && !(await can(actor, storeId, "shift:read"))) {
    throw forbidden("You can only view your own shifts here. Viewing another cashier's shift needs shift:read.");
  }
  return viewOne(actor, shift);
}

export interface ListShiftsQuery {
  status?: string;
  registerId?: string;
  cashierId?: string;
  variance?: string;
  from?: string;
  to?: string;
  page?: number;
  limit?: number;
}

const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/;

/** Validates the list filters into a Mongo filter (without the store/visibility part). */
function shiftFilters(query: ListShiftsQuery, seesAll: boolean) {
  const filter: Record<string, unknown> = {};
  if (query.status) {
    const statuses = query.status.split(",").map((s) => s.trim()).filter(Boolean);
    const bad = statuses.find((s) => !(SHIFT_STATUSES as readonly string[]).includes(s));
    if (bad || statuses.length === 0) {
      throw ApiError.invalidField("status", `status must be one or more of: ${SHIFT_STATUSES.join(", ")}.`);
    }
    filter.status = { $in: statuses };
  }
  for (const field of ["registerId", "cashierId"] as const) {
    const value = query[field];
    if (value === undefined) continue;
    if (!mongoose.isValidObjectId(value)) throw ApiError.invalidField(field, `${field} must be a 24-character hex id.`);
    if (field === "cashierId" && !seesAll) continue;
    filter[field] = new mongoose.Types.ObjectId(value);
  }
  if (query.variance !== undefined) {
    if (!(VARIANCE_STATUSES as readonly string[]).includes(query.variance)) {
      throw ApiError.invalidField("variance", `variance must be one of: ${VARIANCE_STATUSES.join(", ")}.`);
    }
    if (seesAll) filter.varianceStatus = query.variance;
  }
  const date: Record<string, string> = {};
  for (const [field, op] of [["from", "$gte"], ["to", "$lte"]] as const) {
    const value = query[field];
    if (value === undefined) continue;
    if (!DATE_ONLY.test(value)) throw ApiError.invalidField(field, "Use a date in the form YYYY-MM-DD.");
    date[op] = value;
  }
  if (Object.keys(date).length) filter.date = date;
  return filter;
}

async function pageOfShifts(actor: ShiftActor, filter: Record<string, unknown>, query: ListShiftsQuery) {
  const { page, limit, skip } = resolvePaging(query);
  const [shifts, total] = await Promise.all([
    Shift.find(filter).sort({ openedAt: -1, _id: -1 }).skip(skip).limit(limit),
    Shift.countDocuments(filter),
  ]);
  const ctx = await viewContext(actor, shifts);
  return { shifts: shifts.map((shift) => shiftView(shift, ctx, false)), pagination: buildPaginationMeta(page, limit, total) };
}

export async function listStoreShifts(actor: ShiftActor, storeId: string, query: ListShiftsQuery) {
  const seesAll = await can(actor, storeId, "shift:read");
  if (!seesAll && !(await can(actor, storeId, "sale:create"))) {
    throw forbidden("Listing shifts needs sale:create or shift:read at this store.");
  }
  const filter: Record<string, unknown> = { ...shiftFilters(query, seesAll), organizationId: actor.organizationId, storeId };
  if (!seesAll) filter.cashierId = new mongoose.Types.ObjectId(actor.userId);
  return pageOfShifts(actor, filter, query);
}

/**
 * Shifts across every store the caller can access ("All stores"). Visibility is per store: all
 * shifts where they hold `shift:read`, their own where they hold only `sale:create`.
 */
export async function listOrganizationShifts(actor: ShiftActor, query: ListShiftsQuery & { storeId?: string }) {
  if (query.storeId) return listStoreShifts(actor, query.storeId.toLowerCase(), query);

  const [reads, sells] = await Promise.all([
    storesWithPermission(actor.user, "shift:read"),
    storesWithPermission(actor.user, "sale:create"),
  ]);
  const own = new mongoose.Types.ObjectId(actor.userId);
  const visibility: Record<string, unknown>[] = [];
  if (reads === "all") {
    // Every shift of the organization.
  } else {
    if (reads.size) visibility.push({ storeId: { $in: [...reads].map((id) => new mongoose.Types.ObjectId(id)) } });
    if (sells === "all") visibility.push({ cashierId: own });
    else if (sells.size) visibility.push({ storeId: { $in: [...sells].map((id) => new mongoose.Types.ObjectId(id)) }, cashierId: own });
    if (visibility.length === 0) throw forbidden("Listing shifts needs sale:create or shift:read.");
  }

  // cashierId and variance filter within what is visible (AND), so they never widen it.
  const filter: Record<string, unknown> = { ...shiftFilters(query, true), organizationId: actor.organizationId };
  if (visibility.length) filter.$or = visibility;
  return runOrganizationWide(() => pageOfShifts(actor, filter, query));
}

// ==========================================
// Breaks
// ==========================================

async function ownShiftForBreak(actor: ShiftActor, storeId: string, shiftId: string) {
  const shift = await findShiftOrThrow(actor.organizationId, storeId, shiftId);
  if (!isOwn(actor, shift)) throw forbidden("Only the shift's own cashier can start or end its breaks.");
  return shift;
}

export async function startBreak(actor: ShiftActor, storeId: string, shiftId: string, input: StartBreakInput) {
  const shift = await ownShiftForBreak(actor, storeId, shiftId);
  if (shift.status !== "open") throw stateError(shift, "open");

  const updated = await Shift.findOneAndUpdate(
    { _id: shift._id, organizationId: actor.organizationId, storeId, status: "open" },
    {
      $set: { status: "on_break" },
      $push: { breaks: { _id: new mongoose.Types.ObjectId(), type: input.type, startedAt: new Date(), endedAt: null } },
    },
    { new: true }
  );
  if (!updated) throw stateError((await findShiftOrThrow(actor.organizationId, storeId, shiftId)), "open");
  return viewOne(actor, updated);
}

export async function endBreak(actor: ShiftActor, storeId: string, shiftId: string) {
  const shift = await ownShiftForBreak(actor, storeId, shiftId);
  if (shift.status !== "on_break") throw stateError(shift, "on_break");

  const updated = await Shift.findOneAndUpdate(
    { _id: shift._id, organizationId: actor.organizationId, storeId, status: "on_break" },
    { $set: { status: "open", "breaks.$[running].endedAt": new Date() } },
    { new: true, arrayFilters: [{ "running.endedAt": null }] }
  );
  if (!updated) throw stateError((await findShiftOrThrow(actor.organizationId, storeId, shiftId)), "on_break");
  return viewOne(actor, updated);
}

// ==========================================
// Close
// ==========================================

export async function closeShift(actor: ShiftActor, storeId: string, shiftId: string, input: CloseShiftInput) {
  const { organizationId } = actor;
  const shift = await findShiftOrThrow(organizationId, storeId, shiftId);
  const own = isOwn(actor, shift);
  if (own ? !(await can(actor, storeId, "sale:create")) : !(await can(actor, storeId, "shift:manage"))) {
    throw forbidden(own ? "Closing a shift needs sale:create at this store." : "Closing another cashier's shift needs shift:manage.");
  }
  if (!shift.isOpen) throw shiftClosed();

  const [decimals, store] = await Promise.all([
    currencyDecimals(organizationId),
    Store.findOne({ _id: storeId, organizationId }).select("cashSettings"),
  ]);
  const countedMinor = parseMoney(input.countedCash, decimals, "countedCash");
  const lines = parseCountLines(input.count, countedMinor, decimals, "count");
  const toleranceMinor = store?.cashSettings?.toleranceMinor ?? 0;

  const now = new Date();
  let closed!: ShiftDocument;
  const session = await mongoose.startSession();
  try {
    await session.withTransaction(async () => {
      // Read inside the transaction: a sale or cash movement $inc-ing the shift conflicts and
      // retries, so the expected cash is the drawer's at the moment of closing.
      const current = await Shift.findOne({ _id: shift._id, organizationId, storeId }).session(session);
      if (!current || !current.isOpen) throw shiftClosed();

      const expectedMinor = expectedCashMinor(current);
      const varianceMinor = countedMinor - expectedMinor;
      const varianceStatus = varianceStatusOf(varianceMinor, toleranceMinor);
      const onBreak = current.status === "on_break";

      const updated = await Shift.findOneAndUpdate(
        { _id: shift._id, organizationId, storeId, isOpen: true },
        {
          $set: {
            status: "closed",
            isOpen: false,
            closedAt: now,
            closedById: actor.userId,
            closedByName: actor.name,
            forceClosed: !own,
            expectedAtCloseMinor: expectedMinor,
            countedMinor,
            varianceMinor,
            varianceStatus,
            toleranceMinor,
            "notes.closing": input.notes ?? null,
            ...(onBreak ? { "breaks.$[running].endedAt": now } : {}),
          },
          $push: {
            counts: {
              _id: new mongoose.Types.ObjectId(),
              kind: "close",
              countedMinor,
              lines,
              expectedMinor,
              varianceMinor,
              varianceStatus,
              countedById: actor.userId,
              countedByName: actor.name,
              countedAt: now,
              notes: input.notes ?? null,
            },
          },
        },
        { new: true, session, ...(onBreak ? { arrayFilters: [{ "running.endedAt": null }] } : {}) }
      );
      if (!updated) throw shiftClosed();

      await Register.updateOne(
        { _id: current.registerId, organizationId, storeId, currentShiftId: current._id },
        { $set: { currentShiftId: null, lastClosingCashMinor: countedMinor } },
        { session }
      );
      closed = updated;
    });
  } finally {
    await session.endSession();
  }

  logger.info(
    `Shift closed: ${shiftId} store=${storeId} org=${organizationId} by user=${actor.userId}${own ? "" : " (force close)"} variance=${closed.varianceMinor}`
  );
  return viewOne(actor, closed);
}
