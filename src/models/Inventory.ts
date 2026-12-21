import mongoose, { Document, Schema } from 'mongoose';

const unitAliases: Record<string, string> = {
  mt: 'MT', tonne: 'MT', tonnes: 'MT', 'metric ton': 'MT', 'metric tons': 'MT',
  kg: 'kg', kilogram: 'kg', kilograms: 'kg', g: 'g',
  unit: 'units', units: 'units', pc: 'pcs', pcs: 'pcs', piece: 'pcs', pieces: 'pcs',
  bar: 'bars', bars: 'bars', bag: 'bags', bags: 'bags', box: 'boxes', boxes: 'boxes',
  sheet: 'sheets', sheets: 'sheets', roll: 'rolls', rolls: 'rolls', bundle: 'bundles', bundles: 'bundles',
  m: 'm', meter: 'm', meters: 'm', metre: 'm', metres: 'm', ft: 'ft', feet: 'ft',
  sqft: 'sq ft', 'sq ft': 'sq ft', 'ft²': 'sq ft', sqm: 'sq m', 'sq m': 'sq m', 'm²': 'sq m',
  m3: 'm³', 'm³': 'm³', l: 'L', liter: 'L', liters: 'L', litre: 'L', litres: 'L',
};

export function normalizeStockUnit(value: unknown): string | undefined {
  const key = typeof value === 'string' ? value.trim().toLowerCase().replace(/\s+/g, ' ') : '';
  return Object.prototype.hasOwnProperty.call(unitAliases, key) ? unitAliases[key] : undefined;
}

// Round each arithmetic operation consistently to avoid floating-point stock residue.
export const stockNumber = (value: number) => Number(value.toFixed(6));
export const validStockQuantity = (value: unknown): value is number =>
  typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 1e9 && stockNumber(value) === value;

export interface IInventory extends Document {
  productId: mongoose.Types.ObjectId;
  supplierId: mongoose.Types.ObjectId;
  
  // Stock Information
  stock: {
    currentQuantity: number;
    reservedQuantity: number;
    availableQuantity: number;
    unit: string;
    minimumStockLevel: number;
    maximumStockLevel?: number;
    reorderPoint: number;
    reorderQuantity: number;
  };
  
  // Location Details
  location?: {
    warehouse: string;
    rack?: string;
    bin?: string;
    aisle?: string;
  };
  
  // Pricing
  pricing: {
    costPrice: number;
    sellingPrice: number;
    mrp?: number;
    discount?: number;
    taxRate: number;
    currency: string;
  };
  
  // Stock Movements
  movements: Array<{
    type: 'purchase' | 'sale' | 'return' | 'damaged' | 'adjustment' | 'transfer' | 'opening' | 'reservation' | 'dispatch' | 'release';
    quantity: number;
    previousQuantity: number;
    newQuantity: number;
    previousReserved?: number;
    newReserved?: number;
    reason?: string;
    referenceId?: string; // Order ID, Transfer ID, etc.
    timestamp: Date;
    performedBy?: string;
  }>;
  
  // Alerts
  alerts: {
    lowStockAlert: boolean;
    outOfStockAlert: boolean;
    expiryAlert: boolean;
    lastAlertSent?: Date;
  };
  
  // Batch Information (for products with batches)
  batches?: Array<{
    batchNumber: string;
    quantity: number;
    manufacturingDate?: Date;
    expiryDate?: Date;
    supplierBatchId?: string;
  }>;
  
  // SKU and Identifiers
  sku?: string;
  barcode?: string;
  
  // Status
  status: 'active' | 'inactive' | 'discontinued' | 'out_of_stock';
  
  // Existing records require a warehouse-ledger confirmation before reservation.
  reconciledAt?: Date;
  lastStockUpdate: Date;
  lastPurchaseDate?: Date;
  lastSaleDate?: Date;
  
  // Analytics
  analytics?: {
    totalPurchased: number;
    totalSold: number;
    totalReturned: number;
    totalDamaged: number;
    averageMonthlySales: number;
    turnoverRate?: number;
  };
  
  // Timestamps
  createdAt: Date;
  updatedAt: Date;
}

const InventorySchema = new Schema<IInventory>({
  productId: {
    type: Schema.Types.ObjectId,
    ref: 'Product',
    required: true,
    index: true
  },
  supplierId: {
    type: Schema.Types.ObjectId,
    ref: 'Supplier',
    required: true,
    index: true
  },
  stock: {
    currentQuantity: { type: Number, required: true, default: 0 },
    reservedQuantity: { type: Number, default: 0 },
    availableQuantity: { type: Number, required: true, default: 0 },
    unit: { type: String, required: true, default: 'units' },
    minimumStockLevel: { type: Number, default: 10 },
    maximumStockLevel: Number,
    reorderPoint: { type: Number, default: 20 },
    reorderQuantity: { type: Number, default: 50 }
  },
  location: {
    warehouse: String,
    rack: String,
    bin: String,
    aisle: String
  },
  pricing: {
    costPrice: { type: Number, required: true },
    sellingPrice: { type: Number, required: true },
    mrp: Number,
    discount: { type: Number, default: 0 },
    taxRate: { type: Number, default: 18 },
    currency: { type: String, default: 'INR' }
  },
  movements: [{
    type: {
      type: String,
      enum: ['purchase', 'sale', 'return', 'damaged', 'adjustment', 'transfer', 'opening', 'reservation', 'dispatch', 'release'],
      required: true
    },
    quantity: { type: Number, required: true },
    previousQuantity: { type: Number, required: true },
    newQuantity: { type: Number, required: true },
    previousReserved: Number,
    newReserved: Number,
    reason: String,
    referenceId: String,
    timestamp: { type: Date, default: Date.now },
    performedBy: String
  }],
  alerts: {
    lowStockAlert: { type: Boolean, default: false },
    outOfStockAlert: { type: Boolean, default: false },
    expiryAlert: { type: Boolean, default: false },
    lastAlertSent: Date
  },
  batches: [{
    batchNumber: { type: String, required: true },
    quantity: { type: Number, required: true },
    manufacturingDate: Date,
    expiryDate: Date,
    supplierBatchId: String
  }],
  sku: {
    type: String,
    index: true
  },
  barcode: String,
  status: {
    type: String,
    enum: ['active', 'inactive', 'discontinued', 'out_of_stock'],
    default: 'active',
    index: true
  },
  reconciledAt: Date,
  lastStockUpdate: { type: Date, default: Date.now },
  lastPurchaseDate: Date,
  lastSaleDate: Date,
  analytics: {
    totalPurchased: { type: Number, default: 0 },
    totalSold: { type: Number, default: 0 },
    totalReturned: { type: Number, default: 0 },
    totalDamaged: { type: Number, default: 0 },
    averageMonthlySales: { type: Number, default: 0 },
    turnoverRate: Number
  }
}, {
  timestamps: true,
  optimisticConcurrency: true
});

// Compound index for supplier + product
InventorySchema.index({ supplierId: 1, productId: 1 }, { unique: true });
InventorySchema.index({ status: 1, supplierId: 1 });
InventorySchema.index({ 'stock.availableQuantity': 1 });
InventorySchema.index({ sku: 1 });

export function refreshStock(inventory: IInventory) {
  const { stock, alerts } = inventory;
  stock.availableQuantity = stockNumber(stock.currentQuantity - stock.reservedQuantity);
  alerts.outOfStockAlert = stock.availableQuantity <= 0;
  alerts.lowStockAlert = stock.availableQuantity > 0 && stock.availableQuantity <= stock.reorderPoint;
  if (inventory.status === 'active' || inventory.status === 'out_of_stock') {
    inventory.status = alerts.outOfStockAlert ? 'out_of_stock' : 'active';
  }
}

InventorySchema.pre('validate', function () {
  if (!validStockQuantity(this.stock.currentQuantity) || !validStockQuantity(this.stock.reservedQuantity) ||
      this.stock.currentQuantity < this.stock.reservedQuantity) {
    this.invalidate('stock.currentQuantity', 'On-hand stock must cover all reserved stock');
  }
  refreshStock(this);
});

InventorySchema.pre('save', function () {
  this.lastStockUpdate = new Date();
});

export default mongoose.model<IInventory>('Inventory', InventorySchema);
