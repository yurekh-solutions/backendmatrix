import { Request, Response } from 'express';
import mongoose, { ClientSession, isObjectIdOrHexString, Types } from 'mongoose';
import Order, { IOrder, OrderLine } from '../models/Order';
import RFQ from '../models/RFQ';
import MaterialInquiry from '../models/MaterialInquiry';
import Inventory, { IInventory, normalizeStockUnit, stockNumber, validStockQuantity } from '../models/Inventory';
import Product from '../models/Product';
import Supplier from '../models/Supplier';
import { AuthRequest } from '../middleware/auth';
import { notifyOrderCreated, notifyOrderStatusChanged } from '../utils/notifications';
import { recordMovement, respondStockError, StockError } from './inventoryController';

const statuses = ['pending', 'confirmed', 'processing', 'shipped', 'delivered', 'cancelled'];
const asId = (value: unknown) => isObjectIdOrHexString(value) ? String(value).toLowerCase() : null;
const remaining = (line: OrderLine) => stockNumber(line.orderedQuantity - line.shippedQuantity - line.cancelledQuantity);
const withoutOperations = (order: IOrder) => {
  const { fulfillmentOperations, ...data } = order.toObject();
  return data;
};
function publicOrder(order: IOrder) {
  const data = withoutOperations(order);
  return { ...data, ...(data.lines && { lines: data.lines.map(({ productName, sku, unit, orderedQuantity, shippedQuantity, cancelledQuantity }) =>
    ({ productName, sku, unit, orderedQuantity, shippedQuantity, cancelledQuantity })) }) };
}

async function ensureSourceOpen(sourceId: Types.ObjectId, session: ClientSession) {
  // Check legacy orders as well as tracked orders. Source state is saved in the same transaction.
  if (await Order.exists({ rfqId: sourceId }).session(session)) throw new StockError(409, 'This request already has an order.');
}

interface SourceLine { id: string; unit: unknown; quantity: number }
async function reserveLines(order: IOrder, source: SourceLine[], matches: Map<string, string>, actor: string, session: ClientSession) {
  if (source.length === 0 || source.length > 100 || matches.size !== source.length || source.some(line => !matches.has(line.id))) {
    throw new StockError(400, 'Choose the exact stock item for every line.', source.find(line => !matches.has(line.id))?.id);
  }
  if (!await Supplier.exists({ _id: order.supplierId, status: 'approved', isActive: true }).session(session)) {
    throw new StockError(404, 'This supplier is not approved yet.');
  }
  const rows = new Map<string, { inventory: IInventory; name: string }>();
  const lines: OrderLine[] = [];
  for (const sourceLine of source) {
    const inventoryId = matches.get(sourceLine.id)!;
    const unit = normalizeStockUnit(sourceLine.unit);
    if (!unit || !validStockQuantity(sourceLine.quantity) || sourceLine.quantity <= 0) {
      throw new StockError(400, 'This line needs a correct quantity and unit.', sourceLine.id);
    }
    let selected = rows.get(inventoryId);
    if (!selected) {
      const inventory = await Inventory.findOne({ _id: inventoryId, supplierId: order.supplierId }).session(session);
      if (!inventory || !inventory.reconciledAt || !['active', 'out_of_stock'].includes(inventory.status)) {
        throw new StockError(409, 'Choose stock that the supplier has counted and keeps active.', sourceLine.id);
      }
      const product = await Product.findOne({ _id: inventory.productId, supplierId: order.supplierId, status: 'active' }).session(session).select('name');
      if (!product) throw new StockError(409, 'The selected product is no longer approved.', sourceLine.id);
      selected = { inventory, name: product.name };
      rows.set(inventoryId, selected);
    }
    const row = selected.inventory;
    if (normalizeStockUnit(row.stock.unit) !== unit) throw new StockError(409, `Please use ${unit}, the unit saved for this stock.`, sourceLine.id);
    const available = stockNumber(row.stock.currentQuantity - row.stock.reservedQuantity);
    if (available < sourceLine.quantity) throw new StockError(409, `Only ${available} ${unit} of ${selected.name} is ready to sell.`, sourceLine.id);
    recordMovement(row, 'reservation', sourceLine.quantity, row.stock.currentQuantity, stockNumber(row.stock.reservedQuantity + sourceLine.quantity),
      'Kept for order', actor, String(order._id));
    lines.push({ sourceLineId: sourceLine.id, inventoryId: row._id as Types.ObjectId, productId: row.productId,
      productName: selected.name, sku: row.sku, unit, orderedQuantity: sourceLine.quantity, shippedQuantity: 0, cancelledQuantity: 0 });
  }
  const units = new Set(lines.map(line => line.unit));
  order.lines = lines;
  order.productName = lines.map(line => line.productName).join(', ');
  if (units.size === 1) {
    order.unit = lines[0].unit;
    order.quantity = stockNumber(lines.reduce((sum, line) => sum + line.orderedQuantity, 0));
  }
  for (const { inventory } of rows.values()) await inventory.save({ session });
}

export const convertRFQToOrder = async (req: AuthRequest, res: Response) => {
  try {
    const rfqId = asId(req.body?.rfqId), supplierId = asId(req.body?.supplierId), inventoryId = asId(req.body?.inventoryId);
    const quotedPrice = req.body?.quotedPrice;
    if (!rfqId || !supplierId || !inventoryId || !validStockQuantity(quotedPrice) || quotedPrice <= 0) {
      throw new StockError(400, 'Choose a supplier and the exact stock item, then enter your price.');
    }
    const order = await mongoose.connection.transaction(async session => {
      const rfq = await RFQ.findById(rfqId).session(session);
      if (!rfq) throw new StockError(404, 'RFQ not found.');
      if (rfq.status === 'completed' || rfq.status === 'rejected') throw new StockError(409, 'This RFQ cannot be converted.');
      await ensureSourceOpen(rfq._id as Types.ObjectId, session);
      const order = new Order({ rfqId, sourceId: rfqId, sourceType: 'rfq', customerId: rfq.userId, customerName: rfq.customerName,
        customerEmail: rfq.email, customerPhone: rfq.phone, supplierId, totalAmount: quotedPrice,
        deliveryAddress: rfq.deliveryLocation, expectedDeliveryDate: rfq.expectedDeliveryDate });
      await reserveLines(order, [{ id: rfqId, unit: rfq.unit, quantity: rfq.quantity }], new Map([[rfqId, inventoryId]]), String(req.admin?._id), session);
      await order.save({ session });
      rfq.status = 'completed';
      rfq.supplierResponse = { supplierId: new Types.ObjectId(supplierId), quotedPrice, quotedDate: new Date() };
      await rfq.save({ session });
      return order;
    });
    notifyOrderCreated(order);
    return res.status(201).json({ success: true, message: 'Order created and stock kept aside.', data: order });
  } catch (error) {
    return respondStockError(res, error, 'Could not create the order. Please try again.');
  }
};

export const convertMaterialInquiryToOrder = async (req: AuthRequest, res: Response) => {
  try {
    const inquiryId = asId(req.body?.inquiryId), quoteId = asId(req.body?.acceptedQuoteId);
    const selections = req.body?.lines;
    if (!inquiryId || !quoteId || !Array.isArray(selections) || !selections.length || selections.length > 100) {
      throw new StockError(400, 'Choose the accepted quote and the exact stock item for each material.');
    }
    const mappings = new Map<string, string>();
    for (const entry of selections) {
      const lineId = asId(entry?.sourceLineId), inventoryId = asId(entry?.inventoryId);
      if (!lineId || !inventoryId || mappings.has(lineId)) throw new StockError(400, 'Pick one stock item for each material.', lineId || undefined);
      mappings.set(lineId, inventoryId);
    }
    const order = await mongoose.connection.transaction(async session => {
      const inquiry = await MaterialInquiry.findById(inquiryId).session(session);
      if (!inquiry) throw new StockError(404, 'Material inquiry not found.');
      if (inquiry.status !== 'accepted') throw new StockError(409, 'This inquiry is not accepted yet.');
      const quote = inquiry.supplierQuotes?.find(q => String((q as { _id?: Types.ObjectId })._id) === quoteId);
      if (!quote) throw new StockError(404, 'Quote not found.');
      if (quote.status !== 'accepted' || !validStockQuantity(quote.quotedPrice) || quote.quotedPrice <= 0) {
        throw new StockError(409, 'This quote is not accepted, or the price is wrong.');
      }
      await ensureSourceOpen(inquiry._id as Types.ObjectId, session);
      const order = new Order({ rfqId: inquiryId, sourceId: inquiryId, sourceType: 'material-inquiry', customerName: inquiry.customerName,
        customerEmail: inquiry.email, customerPhone: inquiry.phone, supplierId: quote.supplierId, totalAmount: quote.quotedPrice,
        deliveryAddress: [inquiry.deliveryLocation, inquiry.deliveryAddress].filter(Boolean).join(', ') });
      await reserveLines(order, inquiry.materials.map(line => ({ id: String((line as { _id?: Types.ObjectId })._id), unit: line.unit, quantity: line.quantity })),
        mappings, String(req.admin?._id), session);
      await order.save({ session });
      inquiry.status = 'completed';
      await inquiry.save({ session });
      return order;
    });
    notifyOrderCreated(order);
    return res.status(201).json({ success: true, message: 'Order created and stock kept aside.', data: order });
  } catch (error) {
    return respondStockError(res, error, 'Could not create the order. Please try again.');
  }
};

export const fulfillOrder = async (req: AuthRequest, res: Response) => {
  try {
    const orderId = asId(req.params.id);
    const { operationId, action, lines, trackingNumber } = req.body || {};
    const owner = req.supplier?._id;
    if (req.supplier?.status !== 'approved') throw new StockError(403, 'Your seller account needs approval first.');
    if (!orderId || typeof operationId !== 'string' || !/^[a-zA-Z0-9-]{16,80}$/.test(operationId) || !['dispatch', 'cancel-remaining'].includes(action)) {
      throw new StockError(400, 'We could not read this request. Please refresh and try again.');
    }
    const tracking = typeof trackingNumber === 'string' ? trackingNumber.trim() : '';
    const requested = new Map<string, number>();
    if (action === 'dispatch') {
      if (!Array.isArray(lines) || !lines.length || lines.length > 100 || !tracking || tracking.length > 100) {
        throw new StockError(400, 'Please write the transport number and how much you are sending.');
      }
      for (const entry of lines) {
        const lineId = asId(entry?.lineId);
        if (!lineId || requested.has(lineId) || !validStockQuantity(entry?.quantity) || entry.quantity <= 0) {
          throw new StockError(400, 'Please enter how much you are sending for each item.', lineId || undefined);
        }
        requested.set(lineId, entry.quantity);
      }
    }
    const signature = JSON.stringify([action, action === 'dispatch' ? tracking : '', Array.from(requested).sort(([a], [b]) => a.localeCompare(b))]);
    const result = await mongoose.connection.transaction(async session => {
      const order = await Order.findOne({ _id: orderId, supplierId: owner }).select('+fulfillmentOperations').session(session);
      if (!order) throw new StockError(404, 'Order not found.');
      if (!order.lines?.length) throw new StockError(409, 'This is an old order. Please change your stock yourself on the My Stock page.');
      const prior = order.fulfillmentOperations?.find(op => op.operationId === operationId);
      if (prior) {
        if (prior.signature !== signature) throw new StockError(409, 'This was already saved. Please refresh and check the order.');
        return { order, changed: false, previousStatus: order.status };
      }
      const previousStatus = order.status;
      const allowed = action === 'dispatch' ? ['confirmed', 'processing'] : ['pending', 'confirmed', 'processing'];
      if (!allowed.includes(previousStatus)) throw new StockError(409, 'This order is not ready for that step yet.');
      const byId = new Map(order.lines.map(line => [String(line._id), line]));
      const quantities = action === 'dispatch' ? requested : new Map(order.lines.filter(line => remaining(line) > 0).map(line => [String(line._id), remaining(line)]));
      if (!quantities.size) throw new StockError(409, 'Nothing is left to cancel.');
      const rows = new Map<string, IInventory>();
      for (const [lineId, quantity] of quantities) {
        const line = byId.get(lineId);
        if (!line || quantity > remaining(line)) throw new StockError(409, 'You cannot send more than what is left on this order.', lineId);
        const key = String(line.inventoryId);
        let inventory = rows.get(key);
        if (!inventory) {
          const found = await Inventory.findOne({ _id: line.inventoryId, productId: line.productId, supplierId: owner }).session(session);
          if (!found) throw new StockError(409, 'The stock item for this line is missing. Please count your stock first.', lineId);
          inventory = found;
          rows.set(key, inventory);
        }
        if (normalizeStockUnit(inventory.stock.unit) !== line.unit || inventory.stock.reservedQuantity < quantity ||
            inventory.stock.currentQuantity < inventory.stock.reservedQuantity) {
          throw new StockError(409, 'Please count this stock first, then send the order.', lineId);
        }
        const dispatch = action === 'dispatch';
        const onHand = dispatch ? stockNumber(inventory.stock.currentQuantity - quantity) : inventory.stock.currentQuantity;
        recordMovement(inventory, dispatch ? 'dispatch' : 'release', quantity, onHand, stockNumber(inventory.stock.reservedQuantity - quantity),
          dispatch ? 'Sent to buyer' : 'Cancelled, not sent', String(owner), orderId);
        if (dispatch) {
          line.shippedQuantity = stockNumber(line.shippedQuantity + quantity);
          inventory.analytics!.totalSold = stockNumber(inventory.analytics!.totalSold + quantity);
          inventory.lastSaleDate = new Date();
        } else line.cancelledQuantity = stockNumber(line.cancelledQuantity + quantity);
      }
      for (const inventory of rows.values()) await inventory.save({ session });
      const hasRemainder = order.lines.some(line => remaining(line) > 0);
      const hasDispatch = order.lines.some(line => line.shippedQuantity > 0);
      order.status = hasRemainder ? 'processing' : hasDispatch ? 'shipped' : 'cancelled';
      if (action === 'dispatch') order.trackingNumber = tracking;
      order.fulfillmentOperations ??= [];
      order.fulfillmentOperations.push({ operationId, signature, type: action, trackingNumber: tracking || undefined,
        quantities: Array.from(quantities, ([lineId, quantity]) => ({ lineId, quantity })), at: new Date() });
      await order.save({ session });
      return { order, changed: true, previousStatus };
    });
    if (result.changed) notifyOrderStatusChanged(result.order, result.previousStatus);
    return res.json({ success: true, data: withoutOperations(result.order) });
  } catch (error) {
    return respondStockError(res, error, 'Could not save this. Please try again.');
  }
};

export const updateOrderStatus = async (req: AuthRequest, res: Response) => {
  try {
    const id = asId(req.params.id);
    const { status, trackingNumber, notes } = req.body || {};
    if (req.supplier?.status !== 'approved') throw new StockError(403, 'Your seller account needs approval first.');
    if (!id || !statuses.includes(status) || (trackingNumber !== undefined && (typeof trackingNumber !== 'string' || trackingNumber.length > 100)) ||
        (notes !== undefined && (typeof notes !== 'string' || notes.length > 500))) throw new StockError(400, 'Please check the order status and transport number.');
    const order = await Order.findOne({ _id: id, supplierId: req.supplier._id });
    if (!order) throw new StockError(404, 'Order not found.');
    const previousStatus = order.status;
    if (previousStatus === status) return res.json({ success: true, data: order });
    if (order.lines?.length) {
      const allowed: Record<string, string> = { pending: 'confirmed', confirmed: 'processing', shipped: 'delivered' };
      if (allowed[previousStatus] !== status) throw new StockError(409, 'Please use "I have sent it" or "I cannot supply the rest" to change your stock.');
    } else if (['delivered', 'cancelled'].includes(previousStatus)) {
      throw new StockError(409, 'This order has already been closed.');
    }
    order.status = status;
    if (!order.lines?.length && trackingNumber?.trim()) order.trackingNumber = trackingNumber.trim();
    if (notes?.trim()) order.adminNotes = notes.trim();
    if (status === 'delivered') {
      order.actualDeliveryDate = new Date();
      if (!order.lines?.length && order.paymentStatus === 'pending') order.paymentStatus = 'paid';
    }
    await order.save();
    notifyOrderStatusChanged(order, previousStatus);
    return res.json({ success: true, message: 'Order status updated.', data: order });
  } catch (error) {
    return respondStockError(res, error, 'Could not update the order. Please try again.');
  }
};

export const getSupplierOrders = async (req: AuthRequest, res: Response) => {
  try {
    const owner = req.supplier?._id;
    if (req.supplier?.status !== 'approved') throw new StockError(403, 'Your seller account needs approval first.');
    if (!owner || (req.params.supplierId && asId(req.params.supplierId) !== String(owner))) throw new StockError(404, 'Supplier not found.');
    const orders = await Order.find({ supplierId: owner }).sort({ createdAt: -1 });
    return res.json({ success: true, count: orders.length, stats: { total: orders.length,
      ...Object.fromEntries(statuses.map(status => [status, orders.filter(order => order.status === status).length])) }, data: orders });
  } catch (error) {
    return respondStockError(res, error, 'Could not load your orders.');
  }
};

export const getCustomerOrders = async (req: Request, res: Response) => {
  try {
    const email = req.query.email;
    if (typeof email !== 'string' || !email) throw new StockError(400, 'Please enter your email.');
    const orders = await Order.find({ customerEmail: email }).populate('supplierId', 'companyName phone email').sort({ createdAt: -1 });
    return res.json({ success: true, count: orders.length, data: orders.map(publicOrder) });
  } catch (error) {
    return respondStockError(res, error, 'Could not load your orders.');
  }
};

export const getOrderById = async (req: Request, res: Response) => {
  try {
    if (!asId(req.params.id)) throw new StockError(404, 'Order not found.');
    const order = await Order.findById(req.params.id).populate('supplierId', 'companyName phone email');
    if (!order) throw new StockError(404, 'Order not found.');
    const labels = [
      ['Order Placed', 'Your order has been received'], ['Confirmed', 'Order confirmed by supplier'], ['Processing', 'Order is being prepared'],
      ['Shipped', `Tracking: ${order.trackingNumber || 'N/A'}`], ['Delivered', 'Order delivered successfully'],
    ];
    const timeline = labels.slice(0, Math.max(0, statuses.indexOf(order.status === 'cancelled' ? 'pending' : order.status)) + 1)
      .map(([status, description], idx) => ({ status, description,
        timestamp: idx === 0 ? order.createdAt : idx === 4 ? order.actualDeliveryDate || order.updatedAt : order.updatedAt }));
    return res.json({ success: true, data: { order: publicOrder(order), timeline } });
  } catch (error) {
    return respondStockError(res, error, 'Could not load this order.');
  }
};

export const getAllOrders = async (req: Request, res: Response) => {
  try {
    const status = req.query.status;
    const limit = Math.max(1, Math.min(250, Number.parseInt(String(req.query.limit || '100'), 10) || 100));
    const orders = await Order.find(typeof status === 'string' && statuses.includes(status) ? { status } : {})
      .populate('supplierId', 'companyName email phone').sort({ createdAt: -1 }).limit(limit);
    const counts = await Promise.all(statuses.map(async status => [status, await Order.countDocuments({ status })] as const));
    return res.json({ success: true, count: orders.length, stats: { total: await Order.countDocuments(), ...Object.fromEntries(counts) }, data: orders });
  } catch (error) {
    return respondStockError(res, error, 'Could not load the orders.');
  }
};
