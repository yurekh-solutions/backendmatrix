import { Request, Response } from 'express';
import Supplier from '../models/Supplier';
import Product from '../models/Product';
import Inventory from '../models/Inventory';
import { sendEmail } from '../config/email';
import { approvalEmailTemplate, rejectionEmailTemplate } from '../utils/emailTemplates';
import { notifyProductApproved, notifyProductRejected } from '../utils/notifications';
import { Types } from 'mongoose';
import {
  discardSupplierDocument, isSupplierDocumentType, persistSupplierDocument, readLegacySupplierDocument,
  supplierDocumentBucket, supplierDocumentMime
} from '../config/multer';

const SUPPLIER_PORTAL_URL = (process.env.SUPPLIER_PORTAL_URL || 'https://ritzyardseller.com').replace(/\/$/, '');

interface AuthRequest extends Request {
  admin?: any;
}

/**
 * Sanitize image URLs by removing filesystem paths
 * Converts paths like /opt/render/project/src/uploads/image.jpg to /uploads/image.jpg
 */
const sanitizeImagePath = (imagePath: string): string => {
  if (!imagePath) return '';
  
  // If it's already a full URL, return as-is
  if (imagePath.startsWith('http://') || imagePath.startsWith('https://')) {
    return imagePath;
  }
  
  // Remove filesystem path prefix if present
  if (imagePath.includes('/uploads/')) {
    const uploadsIndex = imagePath.indexOf('/uploads/');
    return imagePath.substring(uploadsIndex);
  }
  
  return imagePath;
};

export const getPendingSuppliers = async (req: AuthRequest, res: Response) => {
  try {
    const suppliers = await Supplier.find({ status: 'pending' })
      .sort({ submittedAt: -1 })
      .select('-password');
    
    res.json({
      success: true,
      count: suppliers.length,
      data: suppliers
    });
  } catch (error: any) {
    res.status(500).json({ success: false, message: error.message });
  }
};

export const getAllSuppliers = async (req: AuthRequest, res: Response) => {
  try {
    const { status, search, page = 1, limit = 10 } = req.query;
    
    const query: any = {};
    if (status) query.status = status;
    if (search) {
      query.$or = [
        { companyName: { $regex: search, $options: 'i' } },
        { email: { $regex: search, $options: 'i' } }
      ];
    }
    
    const suppliers = await Supplier.find(query)
      .sort({ submittedAt: -1 })
      .limit(Number(limit))
      .skip((Number(page) - 1) * Number(limit))
      .select('-password');
    
    const total = await Supplier.countDocuments(query);
    
    res.json({
      success: true,
      data: suppliers,
      pagination: {
        total,
        page: Number(page),
        pages: Math.ceil(total / Number(limit))
      }
    });
  } catch (error: any) {
    res.status(500).json({ success: false, message: error.message });
  }
};

export const getSupplierById = async (req: AuthRequest, res: Response) => {
  try {
    const supplier = await Supplier.findById(req.params.id).select('-password');
    
    if (!supplier) {
      return res.status(404).json({ success: false, message: 'Supplier not found' });
    }
    
    res.json({ success: true, data: supplier });
  } catch (error: any) {
    res.status(500).json({ success: false, message: error.message });
  }
};

export const getSupplierDocument = async (req: AuthRequest, res: Response) => {
  const { id, type } = req.params;
  if (!Types.ObjectId.isValid(id) || !isSupplierDocumentType(type)) {
    return res.status(400).json({ success: false, message: 'Invalid supplier or document type' });
  }
  try {
    const supplier = await Supplier.findById(id);
    if (!supplier) return res.status(404).json({ success: false, message: 'Supplier not found' });
    let document = supplier.documents[type];
    if (!document?.fileUrl) {
      return res.status(404).json({ success: false, code: 'DOCUMENT_MISSING', message: 'No document uploaded. Upload the original file to restore it.' });
    }
    let buffer: Buffer | null = null;
    if (document.storageId) {
      if (Types.ObjectId.isValid(document.storageId)) {
        const bucket = supplierDocumentBucket();
        const storageId = new Types.ObjectId(document.storageId);
        const stored = await bucket.find({
          _id: storageId, 'metadata.supplierId': id, 'metadata.type': type
        }).next();
        if (stored && stored.length <= 5 * 1024 * 1024) {
          const chunks: Buffer[] = [];
          for await (const chunk of bucket.openDownloadStream(storageId)) chunks.push(Buffer.from(chunk));
          buffer = Buffer.concat(chunks);
        }
      }
    } else {
      buffer = await readLegacySupplierDocument(document.fileUrl);
      if (buffer) {
        const migrated = await persistSupplierDocument(id, type, { buffer, originalname: document.fileName });
        try {
          const result = await Supplier.updateOne(
            { _id: id, [`documents.${type}.fileUrl`]: document.fileUrl, [`documents.${type}.storageId`]: { $exists: false } },
            { $set: { [`documents.${type}`]: migrated } }
          );
          if (!result.modifiedCount) await discardSupplierDocument(migrated.storageId);
        } catch (error) {
          await discardSupplierDocument(migrated.storageId).catch(() => undefined);
          throw error;
        }
        document = migrated;
      }
    }
    if (!buffer) {
      return res.status(404).json({ success: false, code: 'DOCUMENT_MISSING', message: 'This older file is no longer available. Upload the original document to restore it.' });
    }
    const contentType = supplierDocumentMime(document.fileName);
    const disposition = req.query.download === '1' || contentType === 'application/octet-stream' ? 'attachment' : 'inline';
    const filename = encodeURIComponent(document.fileName).replace(/['()*]/g, c => `%${c.charCodeAt(0).toString(16)}`);
    res.setHeader('Content-Type', contentType);
    res.setHeader('Content-Disposition', `${disposition}; filename="document"; filename*=UTF-8''${filename}`);
    res.setHeader('Cache-Control', 'private, no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    return res.send(buffer);
  } catch (error) {
    console.error('Supplier document retrieval failed:', error);
    return res.status(500).json({ success: false, message: 'Unable to load the document. Please try again.' });
  }
};

export const replaceSupplierDocument = async (req: AuthRequest, res: Response) => {
  const { id, type } = req.params;
  if (!Types.ObjectId.isValid(id) || !isSupplierDocumentType(type)) {
    return res.status(400).json({ success: false, message: 'Invalid supplier or document type' });
  }
  if (!req.file) return res.status(400).json({ success: false, message: 'A document file is required' });
  let uncommittedId: string | undefined;
  try {
    const supplier = await Supplier.findById(id);
    if (!supplier) return res.status(404).json({ success: false, message: 'Supplier not found' });
    const oldId = supplier.documents[type]?.storageId;
    const document = await persistSupplierDocument(id, type, req.file);
    uncommittedId = document.storageId;
    const result = await Supplier.updateOne({ _id: id }, { $set: { [`documents.${type}`]: document, lastModified: new Date() } });
    if (!result.matchedCount) {
      await discardSupplierDocument(document.storageId);
      return res.status(404).json({ success: false, message: 'Supplier not found' });
    }
    uncommittedId = undefined;
    if (oldId) await discardSupplierDocument(oldId).catch(() => undefined);
    return res.json({ success: true, data: document, message: 'Document saved successfully' });
  } catch (error: any) {
    if (uncommittedId) await discardSupplierDocument(uncommittedId).catch(() => undefined);
    console.error('Supplier document replacement failed:', error);
    return res.status(error.statusCode === 400 ? 400 : 500).json({
      success: false, message: error.statusCode === 400 ? error.message : 'Unable to save the document. Please try again.'
    });
  }
};

export const approveSupplier = async (req: AuthRequest, res: Response) => {
  try {
    console.log('Approve request received for ID:', req.params.id);
    console.log('Admin from token:', req.admin);
    
    const supplier = await Supplier.findById(req.params.id);
    
    if (!supplier) {
      return res.status(404).json({ success: false, message: 'Supplier not found' });
    }
    
    if (supplier.status === 'approved') {
      return res.status(400).json({ success: false, message: 'Supplier already approved' });
    }
    
    supplier.status = 'approved';
    if (req.admin) {
      supplier.reviewedBy = req.admin._id || req.admin.id;
    }
    supplier.reviewedAt = new Date();
    supplier.rejectionReason = undefined;
    supplier.rejectedStep = undefined;
    
    await supplier.save();
    
    // Send approval email
    let emailSent = false;
    try {
      const loginUrl = `${SUPPLIER_PORTAL_URL}/login`;
      const emailHtml = approvalEmailTemplate(supplier.companyName, loginUrl);
      emailSent = await sendEmail(supplier.email, 'Your RitzYard supplier account is approved', emailHtml);
    } catch (emailError) {
      console.error('Failed to send approval email:', emailError);
      // Don't fail the approval if email fails
    }
    
    res.json({
      success: true,
      message: emailSent ? 'Supplier approved successfully and email sent' : 'Supplier approved successfully but email failed to send',
      data: supplier,
      emailSent
    });
  } catch (error: any) {
    console.error('Error approving supplier:', error);
    res.status(500).json({ success: false, message: error.message });
  }
};

export const rejectSupplier = async (req: AuthRequest, res: Response) => {
  try {
    const { reason, rejectedStep } = req.body;
    
    if (!reason || reason.trim() === '') {
      return res.status(400).json({ success: false, message: 'Rejection reason is required' });
    }

    const REJECTION_STEP_LABELS: Record<string, string> = {
      company: 'Step 1 - Company information',
      business: 'Step 2 - Business details',
      documents: 'Step 3 - Documents',
    };
    const resolvedStep = typeof rejectedStep === 'string' && REJECTION_STEP_LABELS[rejectedStep]
      ? (rejectedStep as 'company' | 'business' | 'documents')
      : undefined;
    
    const supplier = await Supplier.findById(req.params.id);
    
    if (!supplier) {
      return res.status(404).json({ success: false, message: 'Supplier not found' });
    }
    
    supplier.status = 'rejected';
    supplier.rejectionReason = reason;
    supplier.rejectedStep = resolvedStep;
    if (req.admin) {
      supplier.reviewedBy = req.admin._id || req.admin.id;
    }
    supplier.reviewedAt = new Date();
    
    await supplier.save();
    
    // Send rejection email
    let emailSent = false;
    try {
      // Resume link carries the email so the portal can prefill the form.
      const reapplyUrl = `${SUPPLIER_PORTAL_URL}/onboarding?email=${encodeURIComponent(supplier.email)}`;
      const emailHtml = rejectionEmailTemplate(
        supplier.companyName,
        reason,
        reapplyUrl,
        resolvedStep ? REJECTION_STEP_LABELS[resolvedStep] : undefined
      );
      emailSent = await sendEmail(supplier.email, 'Your RitzYard supplier application needs corrections', emailHtml);
    } catch (emailError) {
      console.error('Failed to send rejection email:', emailError);
      // Don't fail the rejection if email fails
    }
    
    res.json({
      success: true,
      message: emailSent ? 'Supplier rejected and email sent' : 'Supplier rejected but email failed to send',
      data: supplier,
      emailSent
    });
  } catch (error: any) {
    console.error('Error rejecting supplier:', error);
    res.status(500).json({ success: false, message: error.message });
  }
};

export const getStatistics = async (req: AuthRequest, res: Response) => {
  try {
    const [pending, approved, rejected, total] = await Promise.all([
      Supplier.countDocuments({ status: 'pending' }),
      Supplier.countDocuments({ status: 'approved' }),
      Supplier.countDocuments({ status: 'rejected' }),
      Supplier.countDocuments()
    ]);
    
    res.json({
      success: true,
      data: {
        pending,
        approved,
        rejected,
        total
      }
    });
  } catch (error: any) {
    res.status(500).json({ success: false, message: error.message });
  }
};

// ========== PRODUCT MANAGEMENT ==========

export const getAllProducts = async (req: AuthRequest, res: Response) => {
  try {
    const { status, search, source, page = 1, limit = 50 } = req.query;
    
    const query: any = {};
    if (status && status !== 'all') query.status = status;
    // 'uploaded' means the listing came out of an Excel / Tally sheet rather than a form.
    if (source === 'uploaded') query.source = 'uploaded';
    else if (source === 'manual') query.source = { $ne: 'uploaded' };
    if (search) {
      query.$or = [
        { name: { $regex: search, $options: 'i' } },
        { category: { $regex: search, $options: 'i' } }
      ];
    }
    
    const products = await Product.find(query)
      .populate('supplierId', 'companyName email')
      .sort({ createdAt: -1 })
      .limit(Number(limit))
      .skip((Number(page) - 1) * Number(limit));
    
    const total = await Product.countDocuments(query);

    // The real stock number lives in the inventory ledger, so an uploaded listing can be
    // judged on what the supplier actually has instead of the placeholder on the product.
    const ledgerRows = products.length
      ? await Inventory.find({ productId: { $in: products.map(product => product._id) } })
        .select('productId stock reconciledAt').lean()
      : [];
    const ledgers = new Map<string, any>(ledgerRows.map((row: any) => [String(row.productId), row]));
    
    // Convert relative image paths to absolute URLs
    const apiUrl = process.env.API_URL || process.env.RENDER_EXTERNAL_URL || 'http://localhost:5000';
    const productsWithFullImageUrls = products.map(product => {
      const productObj = product.toObject();
      const ledger = ledgers.get(String(productObj._id));
      if (ledger?.stock) {
        productObj.stockLedger = {
          quantity: Number(ledger.stock.currentQuantity) || 0,
          reserved: Number(ledger.stock.reservedQuantity) || 0,
          unit: ledger.stock.unit || 'units',
          reconciled: Boolean(ledger.reconciledAt),
        };
      }
      if (productObj.image) {
        // First sanitize the image path (remove filesystem paths)
        const cleanPath = sanitizeImagePath(productObj.image);
        // Then ensure it's absolute
        if (!cleanPath.startsWith('http')) {
          productObj.image = `${apiUrl}${cleanPath.startsWith('/') ? '' : '/'}${cleanPath}`;
        } else {
          productObj.image = cleanPath;
        }
      }
      return productObj;
    });
    
    res.json({
      success: true,
      data: productsWithFullImageUrls,
      pagination: {
        total,
        page: Number(page),
        pages: Math.ceil(total / Number(limit))
      }
    });
  } catch (error: any) {
    res.status(500).json({ success: false, message: error.message });
  }
};

export const approveProduct = async (req: AuthRequest, res: Response) => {
  try {
    const product = await Product.findById(req.params.id);
    
    if (!product) {
      return res.status(404).json({ success: false, message: 'Product not found' });
    }
    
    product.status = 'active';
    product.rejectionReason = undefined;
    await product.save();

    notifyProductApproved(product);
    
    res.json({
      success: true,
      message: 'Product approved successfully',
      data: product
    });
  } catch (error: any) {
    res.status(500).json({ success: false, message: error.message });
  }
};

export const rejectProduct = async (req: AuthRequest, res: Response) => {
  try {
    const { reason } = req.body;
    
    const product = await Product.findById(req.params.id);
    
    if (!product) {
      return res.status(404).json({ success: false, message: 'Product not found' });
    }
    
    product.status = 'rejected';
    if (reason) product.rejectionReason = reason;
    await product.save();

    notifyProductRejected(product, reason);
    
    res.json({
      success: true,
      message: 'Product rejected',
      data: product
    });
  } catch (error: any) {
    res.status(500).json({ success: false, message: error.message });
  }
};

/**
 * A supplier's sheet can hold two hundred listings, so approving them one click at a time is
 * not workable. No notifyProductApproved call here on purpose: that mails once per product,
 * and one sheet deserves one decision, not two hundred emails.
 */
export const bulkApproveProducts = async (req: AuthRequest, res: Response) => {
  try {
    const { ids, uploadedOnly } = req.body ?? {};

    const query: any = { status: 'pending' };
    if (Array.isArray(ids) && ids.length) {
      const valid = ids.filter((id: string) => Types.ObjectId.isValid(id)).slice(0, 500);
      if (!valid.length) {
        return res.status(400).json({ success: false, message: 'No valid products selected' });
      }
      query._id = { $in: valid.map((id: string) => new Types.ObjectId(id)) };
    } else if (uploadedOnly !== true) {
      return res.status(400).json({ success: false, message: 'Nothing selected to approve' });
    } else {
      query.source = 'uploaded';
    }

    const result = await Product.updateMany(query, {
      $set: { status: 'active' },
      $unset: { rejectionReason: '' }
    });

    res.json({
      success: true,
      message: `${result.modifiedCount} listing${result.modifiedCount === 1 ? '' : 's'} approved`,
      data: { approved: result.modifiedCount, alreadyReviewed: result.matchedCount - result.modifiedCount }
    });
  } catch (error: any) {
    res.status(500).json({ success: false, message: error.message });
  }
};
