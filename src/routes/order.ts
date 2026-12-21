import express from 'express';
import {
  convertRFQToOrder,
  convertMaterialInquiryToOrder,
  getCustomerOrders,
  getOrderById,
  getSupplierOrders,
  updateOrderStatus,
  fulfillOrder,
  getAllOrders,
} from '../controllers/orderController';
import { authenticateAdmin, authenticateSupplier } from '../middleware/auth';
import { getOrderableInventory, getOrderableSuppliers } from '../controllers/inventoryController';

const router = express.Router();

// Public routes (no auth required for customer order tracking)
router.get('/customer', getCustomerOrders); // Get orders by email
router.get('/supplier', authenticateSupplier, getSupplierOrders);
router.get('/:id', getOrderById); // Get single order for tracking

// Admin routes
router.post('/rfq/convert', authenticateAdmin, convertRFQToOrder);
router.post('/inquiry/convert', authenticateAdmin, convertMaterialInquiryToOrder);
router.get('/admin/all', authenticateAdmin, getAllOrders);
router.get('/admin/suppliers', authenticateAdmin, getOrderableSuppliers);
router.get('/admin/suppliers/:supplierId/inventory', authenticateAdmin, getOrderableInventory);

// Supplier routes
router.get('/supplier/:supplierId', authenticateSupplier, getSupplierOrders);
router.put('/:id/status', authenticateSupplier, updateOrderStatus);
router.post('/:id/fulfillment', authenticateSupplier, fulfillOrder);

export default router;
