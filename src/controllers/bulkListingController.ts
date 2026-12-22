import { Response } from 'express';
import { Types } from 'mongoose';
import Category from '../models/Category';
import Inventory, { normalizeStockUnit, stockNumber, validStockQuantity } from '../models/Inventory';
import Product from '../models/Product';
import { recordMovement, respondStockError, StockError } from './inventoryController';
import { AuthRequest } from '../middleware/auth';

// Suppliers keep their stock in Excel or Tally. Rather than typing 200 items by hand,
// they send us the sheet and we turn each row into a listing plus its live stock number.
const MAX_ROWS = 200;

const nameKey = (value: string) => value.trim().toLowerCase().replace(/\s+/g, ' ');
const slugKey = (value: string) => value.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/(^-|-$)/g, '');

// "1,200.5", "₹52" and "10 MT" all come out of spreadsheets. Numbers with more than
// six decimals would be rejected by the stock model, so everything is rounded first.
const toNumber = (value: unknown): number | undefined => {
  if (typeof value === 'number' && Number.isFinite(value)) return stockNumber(value);
  if (typeof value !== 'string') return undefined;
  const cleaned = value.replace(/[^\d.-]/g, '');
  if (!cleaned || cleaned === '-' || cleaned === '.' || cleaned === '-.') return undefined;
  const parsed = Number(cleaned);
  return Number.isFinite(parsed) ? stockNumber(parsed) : undefined;
};

const text = (value: unknown, max: number) =>
  (typeof value === 'string' || typeof value === 'number' ? String(value) : '').trim().slice(0, max);

type ListingRef = { _id: Types.ObjectId; name: string; status: string };

export const bulkImportListings = async (req: AuthRequest, res: Response) => {
  try {
    const supplier = req.supplier;
    if (!supplier || supplier.status !== 'approved') throw new StockError(403, 'Your seller account needs approval first.');
    const ownerId = supplier._id;
    const rows = Array.isArray(req.body?.items) ? req.body.items : [];
    if (!rows.length) throw new StockError(400, 'There is nothing to add. Please upload your file again.');
    if (rows.length > MAX_ROWS) throw new StockError(400, `Please send up to ${MAX_ROWS} rows at a time.`);
    // An uploaded sheet is not a physical stock count, so orders stay blocked until
    // the supplier says they have checked the numbers themselves.
    const counted = req.body?.countedMyself === true;
    // Kept so the admin review screen can show which file a listing came from.
    const fileName = text(req.body?.fileName, 160);

    const [catalog, categories] = await Promise.all([
      Product.find({ supplierId: ownerId }).select('name status').lean(),
      Category.find({ status: 'approved', isActive: true }).select('name slug').lean(),
    ]);
    const byName = new Map<string, ListingRef>(catalog.map(row => [nameKey(row.name),
      { _id: row._id as Types.ObjectId, name: row.name, status: row.status }]));
    const byCategory = new Map<string, string>();
    categories.forEach(row => {
      byCategory.set(nameKey(row.slug), row.slug);
      byCategory.set(nameKey(row.name), row.slug);
      byCategory.set(slugKey(row.name), row.slug);
    });

    const result = {
      productsAdded: 0, productsAlreadyThere: 0, needsApproval: 0,
      stockAdded: 0, stockUpdated: 0, stockUnchanged: 0,
      errors: [] as Array<{ row: number; name: string; error: string }>,
    };

    for (const [index, raw] of rows.entries()) {
      const item = (raw ?? {}) as Record<string, unknown>;
      const name = text(item.name, 200);
      try {
        if (!name) throw new StockError(400, 'This row has no product name.');
        const category = byCategory.get(nameKey(text(item.category, 80))) || byCategory.get(slugKey(text(item.category, 80)));
        if (!category) throw new StockError(400, 'Pick a category from our list so buyers can find this item.');

        let product = byName.get(nameKey(name));
        const quantity = toNumber(item.quantity);
        const unit = normalizeStockUnit(text(item.unit, 24));
        if (!product) {
          const description = text(item.description, 2000) ||
            `${name} available from ${supplier.companyName}. Tell us your quantity and delivery place, and we will share the price and dispatch time.`;
          const created = await Product.create({
            supplierId: ownerId,
            name,
            category,
            subcategory: slugKey(text(item.subcategory, 80)) || undefined,
            description,
            specifications: {
              brand: text(item.brand, 80) ? [text(item.brand, 80)] : [],
              grades: text(item.grade, 80) ? [text(item.grade, 80)] : [],
            },
            price: { amount: Math.max(toNumber(item.price) ?? 0, 0), currency: 'INR', unit: unit || 'unit' },
            // The admin approves straight from the review list, so the quantity that came
            // with the row has to sit on the listing itself and not only in the ledger.
            stock: { available: quantity === undefined || quantity > 0, quantity: quantity ?? 0,
              minimumOrder: Math.max(toNumber(item.minimumOrder) ?? 0, 0), reserved: 0 },
            status: 'pending',
            source: 'uploaded',
            sourceFile: fileName || undefined,
            importedAt: new Date(),
          });
          product = { _id: created._id as Types.ObjectId, name: created.name, status: created.status };
          byName.set(nameKey(name), product);
          result.productsAdded++;
        } else {
          result.productsAlreadyThere++;
        }

        if (quantity === undefined || !product) {
          if (product.status === 'pending') result.needsApproval++;
          continue;
        }
        if (!['active', 'pending'].includes(product.status)) {
          throw new StockError(400, 'This listing is not live, so its stock was not saved.');
        }
        if (!validStockQuantity(quantity)) throw new StockError(400, 'Check the quantity in this row.');

        const stockRow = await Inventory.findOne({ productId: product._id, supplierId: ownerId });
        if (stockRow) {
          const stored = normalizeStockUnit(stockRow.stock.unit);
          if (unit && stored && unit !== stored) throw new StockError(409, 'Please use the same unit you saved first.');
          if (quantity < stockRow.stock.reservedQuantity) {
            throw new StockError(409, 'You cannot enter less than what is already kept for orders.');
          }
          if (quantity !== stockRow.stock.currentQuantity) {
            recordMovement(stockRow, 'adjustment', stockNumber(quantity - stockRow.stock.currentQuantity), quantity,
              stockRow.stock.reservedQuantity, 'Updated from your uploaded list', String(ownerId));
            result.stockUpdated++;
          } else {
            result.stockUnchanged++;
          }
          if (counted && !stockRow.reconciledAt) stockRow.reconciledAt = new Date();
          await stockRow.save();
        } else {
          const opening = new Inventory({
            productId: product._id, supplierId: ownerId, sku: text(item.sku, 100) || undefined,
            stock: { currentQuantity: 0, reservedQuantity: 0, availableQuantity: 0, unit: unit || 'units',
              reorderPoint: Math.max(toNumber(item.reorderPoint) ?? 20, 0) },
            pricing: { costPrice: Math.max(toNumber(item.costPrice) ?? 0, 0), sellingPrice: Math.max(toNumber(item.price) ?? 0, 0) },
            reconciledAt: counted ? new Date() : undefined,
          });
          recordMovement(opening, 'opening', quantity, quantity, 0, 'First stock count from your list', String(ownerId));
          await opening.save();
          result.stockAdded++;
        }
        if (product.status === 'pending') result.needsApproval++;
      } catch (error) {
        result.errors.push({ row: index + 1, name,
          error: error instanceof StockError ? error.message : 'This row was not saved.' });
      }
    }

    return res.json({ success: true, data: result });
  } catch (error) {
    return respondStockError(res, error, 'Could not add your list. Please try again.');
  }
};
