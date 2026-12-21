// Build the backend first. Pass the installed mongodb-memory-server-core module path.
// This test starts and stops its own loopback replica set; it never loads .env.
const assert = require('node:assert/strict');
const { once } = require('node:events');
const { randomUUID } = require('node:crypto');
const mongoose = require('mongoose');
const express = require('express');
const { MongoMemoryReplSet } = require(process.argv[2] || 'mongodb-memory-server-core');

process.env.JWT_SECRET = randomUUID();
const notifications = require('../dist/utils/notifications');
const notices = [];
for (const key of Object.keys(notifications).filter((key) => key.startsWith('notify'))) {
  notifications[key] = (...args) => { notices.push([key, ...args]); };
}
require('../dist/utils/whatsappService').notifyMaterialInquiryViaWhatsApp = async () => ({ whatsappUrl: 'mock' });
require('../dist/services/inquiryRoutingService').routeInquiryToSuppliers = async () => ({ suppliersMatched: 0 });
const model = (name) => require(`../dist/models/${name}`).default;
const [Inventory, Product, Supplier, Admin, RFQ, Inquiry, Order] = ['Inventory', 'Product', 'Supplier', 'Admin', 'RFQ', 'MaterialInquiry', 'Order'].map(model);
const { generateToken } = require('../dist/utils/jwt');
const route = (name) => require(`../dist/routes/${name}`).default;
const oid = () => new mongoose.Types.ObjectId();
const ids = Object.fromEntries(['admin', 'owner', 'outsider', 'bars', 'bags', 'other', 'pending'].map((key) => [key, oid()]));
const actors = { admin: generateToken(ids.admin, 'admin'), owner: generateToken(ids.owner, 'supplier'), outsider: generateToken(ids.outsider, 'supplier') };
const buyer = { customerName: 'Fixture Buyer', email: 'buyer@example.test', phone: '9000000000', deliveryLocation: 'Pune' };

async function main() {
  let replica, server;
  try {
    replica = await MongoMemoryReplSet.create({ replSet: { count: 1, ip: '127.0.0.1' } });
    await mongoose.connect(replica.getUri('inventory_fixture'), { maxPoolSize: 10 });
    await Promise.all([Inventory.init(), Order.init(), RFQ.init(), Inquiry.init()]);
    await Admin.collection.insertOne({ _id: ids.admin, isActive: true, email: 'admin@example.test' });
    await Supplier.collection.insertMany(['owner', 'outsider'].map((key) => ({ _id: ids[key], companyName: key, status: 'approved', isActive: true, email: `${key}@example.test` })));
    const products = ['bars', 'bags', 'other', 'pending'].map((key) => ({ _id: ids[key], supplierId: ids.owner, name: `Fixture ${key}`, price: 50, category: 'steel', status: key === 'pending' ? 'pending' : 'active' }));
    await Product.collection.insertMany(products);
    const app = express();
    app.use(express.json());
    for (const [url, name] of [['inventory', 'inventory'], ['orders', 'order'], ['material-inquiries', 'materialInquiry']]) app.use(`/api/${url}`, route(name));
    app.get('/api/products/my-products', (_req, res) => res.json({ success: true, data: products }));
    server = app.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const origin = `http://127.0.0.1:${server.address().port}`;
    const raw = async (path, actor, method = 'GET', body) => {
      const response = await fetch(`${origin}/api${path}`, { method, headers: { ...(actor && { Authorization: `Bearer ${actors[actor]}` }), ...(body && { 'Content-Type': 'application/json' }) }, body: body ? JSON.stringify(body) : undefined });
      return { status: response.status, ...await response.json() };
    };
    const api = async (code, ...args) => {
      const result = await raw(...args);
      assert.equal(result.status, code, `${args[2] || 'GET'} ${args[0]}: ${result.message || JSON.stringify(result.data)}`);
      return result;
    };
    const opening = (key, quantity, unit, actor = 'owner', code = 201) => api(code, '/inventory', actor, 'POST', { productId: ids[key], sku: key.toUpperCase(), stock: { currentQuantity: quantity, unit, reorderPoint: 5 } });
    const stock = async (id, expected, movements) => {
      const { data } = await api(200, `/inventory/${id}`, 'owner');
      assert.deepEqual([data.stock.currentQuantity, data.stock.reservedQuantity, data.stock.availableQuantity], expected);
      if (movements) assert.deepEqual(data.movements.map(({ type }) => type), movements);
      return data;
    };
    let serial = 0;
    const rfq = (quantity, unit = 'bars') => RFQ.create({ ...buyer, productName: 'Fixture bars', productCategory: 'steel', quantity, unit, status: 'accepted', inquiryNumber: `TEST-${++serial}` });
    const convert = (row, inventoryId, code = 201, actor = 'admin') => api(code, '/orders/rfq/convert', actor, 'POST', { rfqId: row._id, supplierId: ids.owner, inventoryId, quotedPrice: 500 });
    const status = (order, value, code = 200) => api(code, `/orders/${order._id}/status`, 'owner', 'PUT', { status: value });
    const fulfill = (order, payload, code = 200, actor = 'owner') => api(code, `/orders/${order._id}/fulfillment`, actor, 'POST', payload);
    const adjust = (row, quantity, code = 200, overrides = {}) => api(code, `/inventory/${row._id}/stock`, 'owner', 'PATCH', { quantity, revision: row.__v, type: 'adjustment', unit: row.stock.unit, reason: 'Cycle count', ...overrides });

    await opening('pending', 10, 'bars', 'owner', 404);
    await opening('bars', 120, 'bars', 'outsider', 404);
    await opening('bars', 120, 'unknown', 'owner', 400);
    const { data: bars } = await opening('bars', 120, 'bars');
    const { data: other } = await opening('other', 200, 'bars');
    const { data: bags } = await opening('bags', 10, 'bags');
    await opening('bars', 120, 'bars', 'owner', 409);
    await api(404, `/inventory/${bars._id}`, 'outsider');
    await api(401, `/orders/admin/suppliers/${ids.owner}/inventory`, 'owner');
    await api(401, '/material-inquiries/admin/all');
    await stock(bars._id, [120, 0, 120], ['opening']);

    const request = await rfq(35, 'bar');
    await convert(request, bags._id, 409);
    await convert(request, bars._id, 401, 'owner');
    const { data: order } = await convert(request, bars._id);
    assert.equal(order.lines[0].sku, 'BARS');
    const reserved = await stock(bars._id, [120, 35, 85], ['reservation', 'opening']);
    await stock(other._id, [200, 0, 200], ['opening']);
    await convert(request, bars._id, 409);
    await adjust(reserved, 34, 409);
    await adjust(reserved, 120, 400, { reason: ' ' });
    await adjust(reserved, 120, 400, { unit: 'MT' });
    await status(order, 'confirmed');
    await status(order, 'shipped', 409);
    const dispatch = { operationId: randomUUID(), action: 'dispatch', trackingNumber: 'TEST-DISPATCH', lines: [{ lineId: order.lines[0]._id, quantity: 20 }] };
    await fulfill(order, dispatch, 404, 'outsider');
    await fulfill(order, dispatch);
    await fulfill(order, dispatch);
    await fulfill(order, { ...dispatch, trackingNumber: 'DIFFERENT' }, 409);
    await stock(bars._id, [100, 15, 85], ['dispatch', 'reservation', 'opening']);
    const cancel = { operationId: randomUUID(), action: 'cancel-remaining' };
    await fulfill(order, cancel);
    await fulfill(order, cancel);
    await stock(bars._id, [100, 0, 100], ['release', 'dispatch', 'reservation', 'opening']);
    await status(order, 'delivered');
    const delivered = await stock(bars._id, [100, 0, 100], ['release', 'dispatch', 'reservation', 'opening']);
    await stock(other._id, [200, 0, 200], ['opening']);
    await adjust(reserved, 100, 409);
    const { data: zero } = await adjust(delivered, 0);
    assert.deepEqual([zero.alerts.outOfStockAlert, zero.alerts.lowStockAlert], [true, false]);
    const { data: restocked } = await adjust(zero, 5);
    assert.deepEqual([restocked.alerts.outOfStockAlert, restocked.alerts.lowStockAlert, restocked.status], [false, true, 'active']);
    await adjust(restocked, 100);
    console.log('PDF balance transitions, SKU isolation, retry IDs, authorization, and count alerts passed.');

    await Inventory.collection.updateOne({ _id: new mongoose.Types.ObjectId(other._id) }, { $unset: { reconciledAt: '' } });
    const legacyRow = await stock(other._id, [200, 0, 200]);
    const legacyRequest = await rfq(20);
    const legacy = await Order.create({ rfqId: legacyRequest._id, customerName: buyer.customerName, customerEmail: buyer.email, customerPhone: buyer.phone, supplierId: ids.owner, productName: 'Legacy order', quantity: 20, unit: 'bars', deliveryAddress: buyer.deliveryLocation, totalAmount: 400 });
    await fulfill(legacy, { operationId: randomUUID(), action: 'cancel-remaining' }, 409);
    await status(legacy, 'delivered');
    await stock(other._id, [200, 0, 200], ['opening']);
    const newRequest = await rfq(5);
    await convert(newRequest, other._id, 409);
    await adjust(legacyRow, 200, 200, { confirmLedger: true });
    assert((await stock(other._id, [200, 0, 200])).reconciledAt);

    const { data: inquiry } = await api(201, '/material-inquiries', undefined, 'POST', { ...buyer, materials: [
      { materialName: 'Bar A', category: 'Steel', quantity: 60, unit: 'bar' },
      { materialName: 'Bar B', category: 'Steel', quantity: 50, unit: 'bars' },
      { materialName: 'Bag C', category: 'Steel', quantity: 3, unit: 'bag' },
    ] });
    const { data: quoted } = await api(200, `/material-inquiries/admin/${inquiry._id}/quote`, 'admin', 'POST', { supplierId: ids.owner, quotedPrice: 800 });
    const quote = quoted.supplierQuotes[0];
    await api(200, `/material-inquiries/admin/${inquiry._id}/quote/${quote._id}`, 'admin', 'PATCH', { status: 'accepted' });
    const payload = (rows) => ({ inquiryId: inquiry._id, acceptedQuoteId: quote._id, lines: inquiry.materials.map((line, index) => ({ sourceLineId: line._id, inventoryId: rows[index] })) });
    const shortage = await api(409, '/orders/inquiry/convert', 'admin', 'POST', payload([bars._id, bars._id, bags._id]));
    assert.equal(shortage.lineId, inquiry.materials[1]._id);
    await stock(bars._id, [100, 0, 100]);
    assert.equal((await Inquiry.findById(inquiry._id)).status, 'accepted');
    const beforeRollbackNotices = notices.length;
    const originalCreate = Order.prototype.save;
    Order.prototype.save = async function (...args) {
      if (String(this.sourceId) === inquiry._id) throw new Error('Injected failure after stock saves');
      return originalCreate.apply(this, args);
    };
    const mix = payload([bars._id, other._id, bags._id]);
    try { await api(500, '/orders/inquiry/convert', 'admin', 'POST', mix); }
    finally { Order.prototype.save = originalCreate; }
    await stock(bars._id, [100, 0, 100]);
    await stock(other._id, [200, 0, 200]);
    await stock(bags._id, [10, 0, 10]);
    assert.equal(await Order.countDocuments({ sourceId: inquiry._id }), 0);
    assert.equal((await Inquiry.findById(inquiry._id)).status, 'accepted');
    assert.equal(notices.length, beforeRollbackNotices);
    const { data: mixed } = await api(201, '/orders/inquiry/convert', 'admin', 'POST', mix);
    assert.equal(mixed.quantity, undefined);
    assert.deepEqual(mixed.lines.map(({ orderedQuantity, unit }) => [orderedQuantity, unit]), [[60, 'bars'], [50, 'bars'], [3, 'bags']]);
    assert.equal((await Inquiry.findById(inquiry._id)).status, 'completed');
    await api(409, '/orders/inquiry/convert', 'admin', 'POST', mix);
    const { data: tracked } = await api(200, `/orders/${mixed._id}`);
    assert.deepEqual(tracked.order.lines.map(({ sku, unit }) => [sku, unit]), [['BARS', 'bars'], ['OTHER', 'bars'], ['BAGS', 'bags']]);

    const requests = [await rfq(30), await rfq(30)];
    const competing = await Promise.all(requests.map((entry) => raw('/orders/rfq/convert', 'admin', 'POST', { rfqId: entry._id, supplierId: ids.owner, inventoryId: bars._id, quotedPrice: 500 })));
    assert.deepEqual(competing.map((r) => r.status).sort(), [201, 409]);
    await stock(bars._id, [100, 90, 10]);
    const duplicate = await rfq(1);
    const duplicateBody = { rfqId: duplicate._id, supplierId: ids.owner, inventoryId: bars._id, quotedPrice: 500 };
    const repeated = await Promise.all([raw('/orders/rfq/convert', 'admin', 'POST', duplicateBody), raw('/orders/rfq/convert', 'admin', 'POST', duplicateBody)]);
    assert.deepEqual(repeated.map((r) => r.status).sort(), [201, 409]);
    await stock(bars._id, [100, 91, 9]);
    console.log('Mixed units, shared-SKU shortage, rollback, duplicate/concurrent conversion, and legacy isolation passed.');
  } finally {
    if (server) await new Promise((resolve) => server.close(resolve));
    try { await mongoose.disconnect(); } finally { await replica?.stop(); }
  }
}
main().catch((error) => { console.error(error); process.exitCode = 1; });