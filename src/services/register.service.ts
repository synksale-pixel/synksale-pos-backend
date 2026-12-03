/**
 * Purpose: Register Service (Phase 4a-2).
 * Listing, reading, creating, renaming/deactivating and deleting a store's registers, and the
 * default register every store is created with.
 * Register is organization+store scoped by the tenantScopePlugin (the route's scopeToStore puts
 * the store in the request context); organizationId and storeId are still passed explicitly.
 */

import mongoose from "mongoose";
import { Register, RegisterDocument, DEFAULT_REGISTER_NAME, registerNameKey } from "../models/register.model";
import { ApiError } from "../utils/ApiError";
import { logger } from "../config/logger.config";
import type { CreateRegisterInput, UpdateRegisterInput } from "../validators/register.validator";
import { Shift } from "../models/shift.model";
import { formatMoney, parseMoney } from "../utils/money";
import { getCurrency } from "../config/currencies.config";
import { getOrganizationCurrency } from "./organization.service";

function notFound(): ApiError {
  return ApiError.coded(404, "REGISTER_NOT_FOUND", "Register not found.", [{ field: "registerId", code: "REGISTER_NOT_FOUND" }]);
}

function nameTaken(name: string): ApiError {
  return ApiError.coded(409, "REGISTER_NAME_TAKEN", `Another register in this store is already named '${name}'.`, [
    { field: "name", code: "REGISTER_NAME_TAKEN" },
  ]);
}

function inUse(shiftCount: number): ApiError {
  return ApiError.coded(409, "REGISTER_IN_USE", "This register has shifts and cannot be deleted. Deactivate it instead.", [
    { code: "REGISTER_IN_USE", meta: { shiftCount } },
  ]);
}

function hasOpenShift(): ApiError {
  return ApiError.coded(409, "REGISTER_HAS_OPEN_SHIFT", "This register has a shift open. Close the shift before deactivating the register.", [
    { field: "isActive", code: "REGISTER_HAS_OPEN_SHIFT" },
  ]);
}

async function currencyDecimals(organizationId: string) {
  return getCurrency(await getOrganizationCurrency(organizationId)).decimals;
}

function isDuplicateName(error: unknown): boolean {
  const dup = error as { code?: number; keyPattern?: Record<string, unknown> };
  return dup.code === 11000 && Boolean(dup.keyPattern?.nameKey);
}

type RunningShift = { _id: mongoose.Types.ObjectId; status: string; cashierId: mongoose.Types.ObjectId; cashierName: string; openedAt: Date };

function toView(register: RegisterDocument, decimals: number, running: Map<string, RunningShift>) {
  const shift = register.currentShiftId ? running.get(String(register.currentShiftId)) : undefined;
  return {
    _id: register._id,
    id: register._id,
    organizationId: register.organizationId,
    storeId: register.storeId,
    name: register.name,
    isActive: register.isActive,
    drawerLimit: formatMoney(register.drawerLimitMinor ?? 0, decimals),
    lastClosingCash: register.lastClosingCashMinor == null ? null : formatMoney(register.lastClosingCashMinor, decimals),
    currentShift: shift
      ? { id: shift._id, status: shift.status, cashier: { id: shift.cashierId, name: shift.cashierName }, openedAt: shift.openedAt }
      : null,
    createdAt: register.createdAt,
    updatedAt: register.updatedAt,
  };
}

/** Views for registers of one store, with the shift running on each (one query). */
async function toViews(organizationId: string, registers: RegisterDocument[]) {
  const shiftIds = registers.map((register) => register.currentShiftId).filter((id): id is mongoose.Types.ObjectId => !!id);
  const [decimals, shifts] = await Promise.all([
    currencyDecimals(organizationId),
    shiftIds.length
      ? Shift.find({ _id: { $in: shiftIds }, organizationId, isOpen: true })
          .select("status cashierId cashierName openedAt")
          .lean<RunningShift[]>()
      : [],
  ]);
  const running = new Map(shifts.map((shift) => [String(shift._id), shift]));
  return registers.map((register) => toView(register, decimals, running));
}

async function toOneView(organizationId: string, register: RegisterDocument) {
  const [view] = await toViews(organizationId, [register]);
  return view;
}

async function findRegisterOrThrow(organizationId: string, storeId: string, registerId: string) {
  const register = await Register.findOne({ _id: registerId, organizationId, storeId });
  if (!register) throw notFound();
  return register;
}

async function nameExists(organizationId: string, storeId: string, name: string, excludeId?: mongoose.Types.ObjectId) {
  const filter: Record<string, unknown> = { organizationId, storeId, nameKey: registerNameKey(name) };
  if (excludeId) filter._id = { $ne: excludeId };
  return Boolean(await Register.exists(filter));
}

/** Every register of the store (a store has few), sorted by name. Not paginated. */
export async function listRegisters(organizationId: string, storeId: string, input: { isActive?: boolean }) {
  const filter: Record<string, unknown> = { organizationId, storeId };
  if (input.isActive !== undefined) filter.isActive = input.isActive;
  const registers = await Register.find(filter).sort({ nameKey: 1, _id: 1 });
  return { registers: await toViews(organizationId, registers) };
}

export async function getRegister(organizationId: string, storeId: string, registerId: string) {
  return toOneView(organizationId, await findRegisterOrThrow(organizationId, storeId, registerId));
}

export async function createRegister(organizationId: string, storeId: string, input: CreateRegisterInput, actorUserId: string) {
  const drawerLimitMinor =
    input.drawerLimit === undefined ? 0 : parseMoney(input.drawerLimit, await currencyDecimals(organizationId), "drawerLimit");
  if (await nameExists(organizationId, storeId, input.name)) throw nameTaken(input.name);

  const register = new Register({
    organizationId: new mongoose.Types.ObjectId(organizationId),
    storeId: new mongoose.Types.ObjectId(storeId),
    name: input.name,
    isActive: input.isActive ?? true,
    drawerLimitMinor,
  });
  try {
    await register.save();
  } catch (error) {
    if (isDuplicateName(error)) throw nameTaken(input.name);
    throw error;
  }

  logger.info(`Register created: ${register._id} store=${storeId} org=${organizationId} by user=${actorUserId}`);
  return toOneView(organizationId, register);
}

/**
 * Renames, deactivates or reactivates, or sets the drawer limit. Deactivating is conditional on
 * no shift running, in the same write that a shift open claims (`currentShiftId: null` and
 * `isActive: true`), so a register cannot be deactivated under a shift being opened.
 */
export async function updateRegister(
  organizationId: string,
  storeId: string,
  registerId: string,
  input: UpdateRegisterInput,
  actorUserId: string
) {
  const register = await findRegisterOrThrow(organizationId, storeId, registerId);

  const $set: Record<string, unknown> = {};
  if (input.name !== undefined) {
    if (registerNameKey(input.name) !== register.nameKey && (await nameExists(organizationId, storeId, input.name, register._id))) {
      throw nameTaken(input.name);
    }
    $set.name = input.name;
    $set.nameKey = registerNameKey(input.name);
  }
  if (input.isActive !== undefined) $set.isActive = input.isActive;
  if (input.drawerLimit !== undefined) {
    $set.drawerLimitMinor = parseMoney(input.drawerLimit, await currencyDecimals(organizationId), "drawerLimit");
  }

  const filter: Record<string, unknown> = { _id: register._id, organizationId, storeId };
  if (input.isActive === false) filter.currentShiftId = null;

  let updated: RegisterDocument | null;
  try {
    updated = await Register.findOneAndUpdate(filter, { $set }, { new: true, runValidators: true });
  } catch (error) {
    if (isDuplicateName(error)) throw nameTaken(input.name ?? register.name);
    throw error;
  }
  if (!updated) {
    const current = await Register.findOne({ _id: register._id, organizationId, storeId });
    if (!current) throw notFound();
    throw hasOpenShift();
  }

  logger.info(`Register updated: ${registerId} store=${storeId} org=${organizationId} by user=${actorUserId}`);
  return toOneView(organizationId, updated);
}

/**
 * Soft-deletes a register that has never had a shift; its name becomes reusable. Conditional on
 * `shiftCount` being 0 in the same write, which 4b's shift open increments.
 */
export async function deleteRegister(organizationId: string, storeId: string, registerId: string, actorUserId: string) {
  const register = await findRegisterOrThrow(organizationId, storeId, registerId);
  const deleted = await Register.updateOne(
    { _id: register._id, organizationId, storeId, shiftCount: { $not: { $gt: 0 } } },
    { $set: { isDelete: true } }
  );
  if (deleted.matchedCount === 0) {
    const current = await Register.findOne({ _id: register._id, organizationId, storeId });
    if (!current) throw notFound();
    throw inUse(current.shiftCount);
  }
  logger.info(`Register deleted: ${registerId} store=${storeId} org=${organizationId} by user=${actorUserId}`);
}

/** Creates a new store's "Register 1", inside the store-create transaction. */
export async function createDefaultRegister(
  organizationId: mongoose.Types.ObjectId,
  storeId: mongoose.Types.ObjectId,
  session: mongoose.ClientSession
) {
  await Register.create([{ organizationId, storeId, name: DEFAULT_REGISTER_NAME }], { session });
}
