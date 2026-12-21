import { Response } from 'express';
import { isObjectIdOrHexString, Types } from 'mongoose';
import Inventory, { IInventory, normalizeStockUnit, refreshStock, stockNumber, validStockQuantity } from '../models/Inventory';
import Product from '../models/Product';
import Supplier from '../models/Supplier';
import { AuthRequest } from '../middleware/auth';

export class StockError extends Error {
  constructor(public status: number, message: string, public lineId?: string) { super(message); }
}

export function respondStockError(res: Response, error: unknown, fallback: string) {
  if (error instanceof StockError) {
    return res.status(error.status).json({ success: false, message: error.message, ...(error.lineId && { lineId: error.lineId }) });
  }
  const dbError = error as { name?: string; code?: number; message?: string };
  if (dbError.name === 'VersionError' || dbError.code === 11000) {
    return res.status(409).json({ success: false, message: 'The record changed. Refresh and try again.' });
  }
  if (dbError.name === 'ValidationError' || dbError.name === 'CastError') {
    return res.status(400).json({ success: false, message: 'Invalid stock or order data.' });
  }
  if (dbError.code === 20 || dbError.code === 263 || dbError.name === 'MongoServerSelectionError') {
    return res.status(503).json({ success: false, message: 'Stock transactions are unavailable. No change was confirmed; retry after refreshing.' });
  }
  console.error(fallback, dbError.name, dbError.code);
  return res.status(500).json({ success: false, message: fallback });
}

export function recordMovement(row: IInventory, type: IInventory['movements'][number]['type'], quantity: number,
  currentQuantity: number, reservedQuantity: number, reason: string, performedBy: string, referenceId?: string) {
  row.movements.push({ type, quantity, previousQuantity: row.stock.currentQuantity, newQuantity: currentQuantity,
    previousReserved: row.stock.reservedQuantity, newReserved: reservedQuantity, reason, performedBy, referenceId, timestamp: new Date() });
  row.stock.currentQuantity = currentQuantity;
  row.stock.reservedQuantity = reservedQuantity;
  refreshStock(row);
}

function supplierId(req: AuthRequest): Types.ObjectId {
  if (req.supplier?.status !== 'approved') throw new StockError(403, 'An approved supplier account is required.');
  return req.supplier._id;
}

function snapshot(row: IInventory) {
  refreshStock(row);
  const data = row.toObject();
  return { ...data, movements: data.movements.slice(-20).reverse() };
}

async function openStock(ownerId: Types.ObjectId, body: any) {
  const { productId, stock, pricing, sku, barcode, location } = body || {};
  const quantity = stock?.currentQuantity;
  const unit = normalizeStockUnit(stock?.unit);
  const reorderPoint = stock?.reorderPoint ?? 20;
  const costPrice = pricing?.costPrice ?? 0;
  const sellingPrice = pricing?.sellingPrice ?? 0;
  if (!isObjectIdOrHexString(productId) || !unit || !validStockQuantity(quantity) || !validStockQuantity(reorderPoint) ||
      !validStockQuantity(costPrice) || !validStockQuantity(sellingPrice) || (sku !== undefined && (typeof sku !== 'string' || sku.length > 100))) {
    throw new StockError(400, 'Select a product and unit, and enter valid non-negative stock and reorder quantities.');
  }
  if (stock.reservedQuantity !== undefined && stock.reservedQuantity !== 0) {
    throw new StockError(400, 'Opening stock cannot set reservations.');
  }
  const product = await Product.findOne({ _id: productId, supplierId: ownerId, status: 'active' }).select('_id');
  if (!product) throw new StockError(404, 'Approved product not found.');
  if (await Inventory.exists({ productId, supplierId: ownerId })) {
    throw new StockError(409, 'Opening stock already exists. Use a count adjustment.');
  }
  const row = new Inventory({ productId, supplierId: ownerId, sku: sku?.trim() || undefined, barcode, location,
    stock: { currentQuantity: 0, reservedQuantity: 0, availableQuantity: 0, unit, reorderPoint },
    pricing: { costPrice, sellingPrice }, reconciledAt: new Date() });
  recordMovement(row, 'opening', quantity, quantity, 0, 'Opening physical count', String(ownerId));
  return row.save();
}

export const upsertInventory = async (req: AuthRequest, res: Response) => {
  try {
    const row = await openStock(supplierId(req), req.body);
    return res.status(201).json({ success: true, data: snapshot(row) });
  } catch (error) {
    return respondStockError(res, error, 'Failed to record opening stock.');
  }
};

export const getSupplierInventory = async (req: AuthRequest, res: Response) => {
  try {
    const rows = await Inventory.find({ supplierId: supplierId(req) }).populate('productId', 'name category description image').sort({ 'stock.availableQuantity': 1 });
    const data = rows.map(snapshot).filter(row => (!req.query.status || row.status === req.query.status) &&
      (req.query.lowStock !== 'true' || row.alerts.lowStockAlert) && (req.query.outOfStock !== 'true' || row.alerts.outOfStockAlert));
    return res.json({ success: true, data });
  } catch (error) {
    return respondStockError(res, error, 'Failed to fetch inventory.');
  }
};

export const getInventoryById = async (req: AuthRequest, res: Response) => {
  try {
    const row = await Inventory.findOne({ _id: req.params.id, supplierId: supplierId(req) }).populate('productId', 'name category description image');
    if (!row) throw new StockError(404, 'Inventory not found.');
    return res.json({ success: true, data: snapshot(row) });
  } catch (error) {
    return respondStockError(res, error, 'Failed to fetch inventory.');
  }
};

export const updateStock = async (req: AuthRequest, res: Response) => {
  try {
    const ownerId = supplierId(req);
    const { quantity, type, reason, referenceId, revision, confirmLedger, unit } = req.body;
    if (!validStockQuantity(quantity) || !['adjustment', 'purchase', 'sale', 'return', 'damaged'].includes(type) ||
        (type !== 'adjustment' && quantity === 0) || typeof reason !== 'string' || !reason.trim() || reason.length > 500 ||
        !Number.isSafeInteger(revision) || revision < 0 || (referenceId !== undefined && (typeof referenceId !== 'string' || referenceId.length > 120))) {
      throw new StockError(400, 'Enter a valid stock quantity, reason, and current revision.');
    }
    const row = await Inventory.findOne({ _id: req.params.id, supplierId: ownerId });
    if (!row) throw new StockError(404, 'Inventory not found.');
    if ((row.get('__v') ?? 0) !== revision) throw new StockError(409, 'Stock changed. Refresh and recount before saving.');
    const storedUnit = normalizeStockUnit(row.stock.unit);
    if (!storedUnit || (unit !== undefined && normalizeStockUnit(unit) !== storedUnit)) {
      throw new StockError(400, 'The count must use the recorded stock unit.');
    }
    if (confirmLedger === true && type !== 'adjustment') throw new StockError(400, 'Confirm the ledger with a physical count.');
    const current = row.stock.currentQuantity;
    const newQuantity = type === 'adjustment' ? quantity : stockNumber(current + (type === 'sale' || type === 'damaged' ? -quantity : quantity));
    if (!validStockQuantity(newQuantity) || newQuantity < row.stock.reservedQuantity) {
      throw new StockError(409, 'On-hand stock cannot be lower than reserved stock or exceed the supported limit.');
    }
    if (type === 'purchase') { row.analytics!.totalPurchased += quantity; row.lastPurchaseDate = new Date(); }
    if (type === 'return') row.analytics!.totalReturned += quantity;
    if (type === 'damaged') row.analytics!.totalDamaged += quantity;
    if (type === 'sale') { row.analytics!.totalSold += quantity; row.lastSaleDate = new Date(); }
    const confirmed = confirmLedger === true && !row.reconciledAt;
    if (confirmed) row.reconciledAt = new Date();
    recordMovement(row, type, stockNumber(newQuantity - current), newQuantity, row.stock.reservedQuantity,
      `${reason.trim()}${confirmed ? ' (warehouse ledger confirmed)' : ''}`, String(ownerId), referenceId);
    await row.save();
    return res.json({ success: true, data: snapshot(row) });
  } catch (error) {
    return respondStockError(res, error, 'Failed to update stock.');
  }
};

export const getLowStockAlerts = async (req: AuthRequest, res: Response) => {
  try {
    const rows = await Inventory.find({ supplierId: supplierId(req), status: { $in: ['active', 'out_of_stock'] } }).populate('productId', 'name category');
    const data = rows.map(snapshot);
    const lowStock = data.filter(row => row.alerts.lowStockAlert);
    const outOfStock = data.filter(row => row.alerts.outOfStockAlert);
    return res.json({ success: true, data: { lowStock, outOfStock, totalAlerts: lowStock.length + outOfStock.length } });
  } catch (error) {
    return respondStockError(res, error, 'Failed to fetch stock alerts.');
  }
};

export const getInventoryAnalytics = async (req: AuthRequest, res: Response) => {
  try {
    const rows = await Inventory.find({ supplierId: supplierId(req), status: { $in: ['active', 'out_of_stock'] } }).populate('productId', 'name category');
    rows.forEach(refreshStock);
    const byUnit: Record<string, { sold: number; purchased: number }> = {};
    for (const row of rows) {
      const unit = normalizeStockUnit(row.stock.unit);
      if (!unit) continue;
      const current = byUnit[unit] ??= { sold: 0, purchased: 0 };
      current.sold = stockNumber(current.sold + (row.analytics?.totalSold ?? 0));
      current.purchased = stockNumber(current.purchased + (row.analytics?.totalPurchased ?? 0));
    }
    return res.json({ success: true, data: {
      totalProducts: rows.length,
      totalStockValue: rows.reduce((sum, row) => sum + row.stock.currentQuantity * row.pricing.costPrice, 0),
      lowStockItems: rows.filter(row => row.alerts.lowStockAlert).length,
      outOfStockItems: rows.filter(row => row.alerts.outOfStockAlert).length,
      byUnit,
      topSellingProducts: rows.map(row => ({ product: row.productId, unit: row.stock.unit, soldQuantity: row.analytics?.totalSold ?? 0,
        revenue: (row.analytics?.totalSold ?? 0) * row.pricing.sellingPrice })).sort((a, b) => b.revenue - a.revenue).slice(0, 10)
    } });
  } catch (error) {
    return respondStockError(res, error, 'Failed to fetch inventory analytics.');
  }
};

export const bulkImportInventory = async (req: AuthRequest, res: Response) => {
  try {
    const owner = supplierId(req);
    const { items } = req.body;
    if (!Array.isArray(items) || items.length === 0 || items.length > 100) throw new StockError(400, 'Send between 1 and 100 opening-count rows.');
    const results = { success: 0, failed: 0, errors: [] as Array<{ productId?: string; error: string }> };
    for (const item of items) {
      try {
        await openStock(owner, { productId: item?.productId, sku: item?.sku,
          stock: { currentQuantity: item?.quantity, unit: item?.unit ?? 'units', reorderPoint: item?.reorderPoint },
          pricing: { costPrice: item?.costPrice, sellingPrice: item?.price } });
        results.success++;
      } catch (error) {
        results.failed++;
        results.errors.push({ productId: item?.productId, error: error instanceof StockError ? error.message : 'Opening count not saved.' });
      }
    }
    return res.json({ success: true, data: results });
  } catch (error) {
    return respondStockError(res, error, 'Failed to import opening stock.');
  }
};

export const getOrderableSuppliers = async (_req: AuthRequest, res: Response) => {
  try {
    const rows = await Supplier.find({ status: 'approved', isActive: true }).select('companyName').sort({ companyName: 1 });
    return res.json({ success: true, data: rows });
  } catch (error) {
    return respondStockError(res, error, 'Failed to fetch approved suppliers.');
  }
};

export const getOrderableInventory = async (req: AuthRequest, res: Response) => {
  try {
    const supplier = req.params.supplierId;
    if (!isObjectIdOrHexString(supplier) || !await Supplier.exists({ _id: supplier, status: 'approved', isActive: true })) {
      throw new StockError(404, 'Approved supplier not found.');
    }
    const rows = await Inventory.find({ supplierId: supplier, reconciledAt: { $type: 'date' }, status: { $in: ['active', 'out_of_stock'] } })
      .select('productId sku stock').populate({ path: 'productId', select: 'name', match: { supplierId: supplier, status: 'active' } });
    return res.json({ success: true, data: rows.filter(row => row.productId && normalizeStockUnit(row.stock.unit)).map(row => ({
      _id: row._id, productId: row.productId, sku: row.sku, unit: normalizeStockUnit(row.stock.unit),
      available: stockNumber(row.stock.currentQuantity - row.stock.reservedQuantity),
    })) });
  } catch (error) {
    return respondStockError(res, error, 'Failed to fetch available supplier SKUs.');
  }
};
