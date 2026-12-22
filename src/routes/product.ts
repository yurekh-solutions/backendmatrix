import express from 'express';
import * as productController from '../controllers/productController';
import { bulkImportListings } from '../controllers/bulkListingController';
import { supplierAuth } from '../middleware/auth';
import { upload, uploadProductImage } from '../config/multer';

const router = express.Router();

// Public routes
router.get('/public', productController.getAllProducts);
router.get('/public/:id', productController.getProductById);
router.get('/suppliers/:category', productController.getSuppliersByCategory);

// Supplier routes (protected) - Use uploadProductImage for product images
router.post('/', supplierAuth, uploadProductImage.single('productImage'), productController.addProduct);
// Excel / Tally upload: many listings and their stock numbers in one go
router.post('/bulk-import', supplierAuth, bulkImportListings);
router.get('/my-products', supplierAuth, productController.getSupplierProducts);
router.put('/:id', supplierAuth, uploadProductImage.single('productImage'), productController.updateProduct);
router.delete('/:id', supplierAuth, productController.deleteProduct);

export default router;
