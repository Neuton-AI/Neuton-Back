import { and, asc, desc, eq, gt, inArray, isNotNull } from 'drizzle-orm';
import type { Database } from '../db/client.js';
import { INVENTORY_UNITS, type InventoryUnit } from '../db/schema/enums.js';
import { inventoryItems, receiptItems, receipts } from '../db/schema/index.js';
import { quantity as qty, unitCost } from './money.js';
import { applyWeightedAverage, type InventoryCostUpdate } from './pricing.js';

export interface InventorySnapshot {
  currentQuantity: string;
  averageUnitCost: string | null;
  unit: InventoryUnit | null;
  baseUnit: string;
  baseUnitAmount: string;
}

export interface InventoryMaterial {
  rawMaterialName: string;
  baseUnit: string;
  baseUnitAmount: number;
  baseUnitCost: number;
  baseUnitAverageCost: number;
}

type InventoryDb = Pick<Database, 'select' | 'insert' | 'update'>;

function normalizeName(name: string): string {
  return name.trim().replace(/\s+/g, ' ').toLowerCase();
}

async function findInventoryItem(
  db: InventoryDb,
  shopId: string,
  rawMaterialName: string,
): Promise<string | null> {
  const name = rawMaterialName.trim();
  if (name.length === 0) return null;
  const normalized = normalizeName(name);

  const candidates = await db
    .select({ id: inventoryItems.id, name: inventoryItems.name })
    .from(inventoryItems)
    .where(and(eq(inventoryItems.shopId, shopId)));

  for (const candidate of candidates) {
    if (normalizeName(candidate.name) === normalized) {
      return candidate.id;
    }
  }
  return null;
}

export async function findOrCreateInventoryItem(
  db: InventoryDb,
  shopId: string,
  rawMaterialName: string,
  unit: string | null,
  context?: 'receipt' | 'recipe' | 'generic',
): Promise<string | null> {
  const found = await findInventoryItem(db, shopId, rawMaterialName);
  if (found) return found;
  if (context === 'recipe') {
    return null;
  }

  const name = rawMaterialName.trim();
  if (name.length === 0) return null;

  const inventoryUnit =
    INVENTORY_UNITS.find((candidate) => candidate === unit) ?? 'unit';

  const created = await db
    .insert(inventoryItems)
    .values({
      shopId,
      name,
      rawMaterialName: name,
      unit: inventoryUnit,
      baseUnit: inventoryUnit,
      baseUnitAmount: '0.000',
      baseUnitCost: '0.000000',
      currentQuantity: '0.000',
    })
    .returning({ id: inventoryItems.id });

  return created[0]?.id ?? null;
}

export async function lockInventoryRows(
  db: InventoryDb,
  inventoryItemIds: string[],
  shopId?: string,
): Promise<Map<string, InventorySnapshot>> {
  const locked = new Map<string, InventorySnapshot>();
  if (inventoryItemIds.length === 0) return locked;

  const ordered = [...new Set(inventoryItemIds)].sort((a, b) =>
    a < b ? -1 : a > b ? 1 : 0,
  );

  const rows = await db
    .select({
      id: inventoryItems.id,
      currentQuantity: inventoryItems.currentQuantity,
      averageUnitCost: inventoryItems.averageUnitCost,
      unit: inventoryItems.unit,
      baseUnit: inventoryItems.baseUnit,
      baseUnitAmount: inventoryItems.baseUnitAmount,
    })
    .from(inventoryItems)
    .where(
      and(
        inArray(inventoryItems.id, ordered),
        shopId ? eq(inventoryItems.shopId, shopId) : undefined,
      ),
    )
    .orderBy(asc(inventoryItems.id))
    .for('update');

  for (const row of rows) {
    locked.set(row.id, {
      currentQuantity: row.currentQuantity,
      averageUnitCost: row.averageUnitCost,
      unit: row.unit,
      baseUnit: row.baseUnit,
      baseUnitAmount: row.baseUnitAmount,
    });
  }

  return locked;
}

export async function writeInventoryMaterial(
  db: InventoryDb,
  inventoryItemId: string,
  material: InventoryMaterial,
): Promise<void> {
  await db
    .update(inventoryItems)
    .set({
      rawMaterialName: material.rawMaterialName,
      baseUnit: material.baseUnit,
      baseUnitAmount: material.baseUnitAmount.toFixed(3),
      baseUnitCost: material.baseUnitCost.toFixed(6),
      baseUnitAverageCost: material.baseUnitAverageCost.toFixed(6),
      updatedAt: new Date(),
    })
    .where(eq(inventoryItems.id, inventoryItemId));
}

export interface BaseUnitPurchase {
  baseUnitCost: string;
  baseUnitAmount: string;
}

export async function loadBaseUnitPurchases(
  db: InventoryDb,
  shopId: string,
  inventoryItemId: string,
  baseUnit: string,
): Promise<BaseUnitPurchase[]> {
  const rows = await db
    .select({
      baseUnitCost: receiptItems.baseUnitCost,
      baseUnitAmount: receiptItems.baseUnitAmount,
    })
    .from(receiptItems)
    .innerJoin(receipts, eq(receipts.id, receiptItems.receiptId))
    .where(
      and(
        eq(receiptItems.shopId, shopId),
        eq(receipts.shopId, shopId),
        eq(receiptItems.inventoryItemId, inventoryItemId),
        eq(receipts.status, 'verified'),
        eq(receiptItems.baseUnit, baseUnit),
        gt(receiptItems.quantity, '0'),
        gt(receiptItems.baseUnitAmount, '0'),
        isNotNull(receiptItems.baseUnitCost),
      ),
    )
    .orderBy(
      desc(receipts.verifiedAt),
      desc(receipts.id),
      desc(receiptItems.id),
    )
    .limit(20);
  return rows.flatMap(({ baseUnitCost, baseUnitAmount }) =>
    baseUnitCost === null || baseUnitAmount === null
      ? []
      : [{ baseUnitCost, baseUnitAmount }],
  );
}

async function writeInventoryState(
  db: InventoryDb,
  inventoryItemId: string,
  next: InventoryCostUpdate,
): Promise<void> {
  await db
    .update(inventoryItems)
    .set({
      currentQuantity: qty(next.currentQuantity),
      lastUnitCost: unitCost(next.lastUnitCost),
      averageUnitCost: unitCost(next.averageUnitCost),
      updatedAt: new Date(),
    })
    .where(eq(inventoryItems.id, inventoryItemId));
}

export async function applyPurchaseFrom(
  db: InventoryDb,
  inventoryItemId: string,
  purchasedQuantity: number,
  unitPrice: number,
  snapshot: InventorySnapshot | undefined,
): Promise<InventorySnapshot | undefined> {
  if (!snapshot) return undefined;

  const next = applyWeightedAverage(snapshot, {
    quantity: purchasedQuantity,
    unitPrice,
  });
  await writeInventoryState(db, inventoryItemId, next);

  return {
    ...snapshot,
    currentQuantity: qty(next.currentQuantity),
    averageUnitCost: unitCost(next.averageUnitCost),
  };
}
