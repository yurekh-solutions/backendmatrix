import mongoose, { Document, Schema } from 'mongoose';

export interface OrderLine {
  _id?: mongoose.Types.ObjectId;
  sourceLineId: string;
  inventoryId: mongoose.Types.ObjectId;
  productId: mongoose.Types.ObjectId;
  productName: string;
  sku?: string;
  unit: string;
  orderedQuantity: number;
  shippedQuantity: number;
  cancelledQuantity: number;
}

export interface IOrder extends Document {
  rfqId: mongoose.Types.ObjectId;
  customerId?: string;
  customerName: string;
  customerEmail: string;
  customerPhone: string;
  supplierId: mongoose.Types.ObjectId;
  productName: string;
  quantity?: number;
  unit?: string;
  sourceType?: 'rfq' | 'material-inquiry';
  sourceId?: mongoose.Types.ObjectId;
  lines?: OrderLine[];
  fulfillmentOperations?: Array<{
    operationId: string;
    signature: string;
    type: 'dispatch' | 'cancel-remaining';
    trackingNumber?: string;
    quantities: Array<{ lineId: string; quantity: number }>;
    at: Date;
  }>;
  totalAmount: number;
  currency: string;
  status: 'pending' | 'confirmed' | 'processing' | 'shipped' | 'delivered' | 'cancelled';
  deliveryAddress: string;
  expectedDeliveryDate?: Date;
  actualDeliveryDate?: Date;
  paymentStatus: 'pending' | 'partial' | 'paid' | 'refunded';
  trackingNumber?: string;
  adminNotes?: string;
  createdAt: Date;
  updatedAt: Date;
}

const OrderLineSchema = new Schema<OrderLine>({
  sourceLineId: { type: String, required: true },
  inventoryId: { type: Schema.Types.ObjectId, ref: 'Inventory', required: true },
  productId: { type: Schema.Types.ObjectId, ref: 'Product', required: true },
  productName: { type: String, required: true },
  sku: String,
  unit: { type: String, required: true },
  orderedQuantity: { type: Number, required: true },
  shippedQuantity: { type: Number, default: 0 },
  cancelledQuantity: { type: Number, default: 0 },
});

const OperationSchema = new Schema({
  operationId: { type: String, required: true },
  signature: { type: String, required: true },
  type: { type: String, enum: ['dispatch', 'cancel-remaining'], required: true },
  trackingNumber: String,
  quantities: [{ _id: false, lineId: String, quantity: Number }],
  at: { type: Date, default: Date.now },
}, { _id: false });

const OrderSchema = new Schema<IOrder>(
  {
    rfqId: {
      type: Schema.Types.ObjectId,
      ref: 'RFQ',
      required: true,
    },
    customerId: String,
    customerName: {
      type: String,
      required: true,
    },
    customerEmail: {
      type: String,
      required: true,
    },
    customerPhone: {
      type: String,
      required: true,
    },
    supplierId: {
      type: Schema.Types.ObjectId,
      ref: 'Supplier',
      required: true,
    },
    productName: {
      type: String,
      required: true,
    },
    quantity: Number,
    unit: String,
    sourceType: { type: String, enum: ['rfq', 'material-inquiry'] },
    sourceId: Schema.Types.ObjectId,
    lines: { type: [OrderLineSchema], default: undefined },
    fulfillmentOperations: { select: false, default: undefined, type: [OperationSchema] },
    totalAmount: {
      type: Number,
      required: true,
    },
    currency: {
      type: String,
      default: 'INR',
    },
    status: {
      type: String,
      enum: ['pending', 'confirmed', 'processing', 'shipped', 'delivered', 'cancelled'],
      default: 'pending',
    },
    deliveryAddress: {
      type: String,
      required: true,
    },
    expectedDeliveryDate: Date,
    actualDeliveryDate: Date,
    paymentStatus: {
      type: String,
      enum: ['pending', 'partial', 'paid', 'refunded'],
      default: 'pending',
    },
    trackingNumber: String,
    adminNotes: String,
  },
  { timestamps: true, optimisticConcurrency: true }
);

OrderSchema.index({ sourceType: 1, sourceId: 1 }, {
  unique: true,
  partialFilterExpression: { sourceType: { $exists: true }, sourceId: { $exists: true } },
});

export default mongoose.model<IOrder>('Order', OrderSchema);
