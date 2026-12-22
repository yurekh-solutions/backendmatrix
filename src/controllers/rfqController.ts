import { Request, Response } from 'express';
import RFQ from '../models/RFQ';
import { normalizeStockUnit, validStockQuantity } from '../models/Inventory';
import { AuthRequest } from '../middleware/auth';
import { notifyRFQViaWhatsApp, sendRFQToWhatsApp } from '../utils/whatsappService';
import { routeInquiryToSuppliers } from '../services/inquiryRoutingService';
import { resolveProductLinks, isLinkedToSupplier, loadSupplierMatchContext, matchRfq, rfqCandidates } from '../services/leadMatching';
import { notifyRFQSubmitted, notifyRFQApproved, notifyRFQRejected, notifyRFQSupplierQuoted } from '../utils/notifications';

// Customer: Submit RFQ
export const submitRFQ = async (req: Request, res: Response) => {
  try {
    const { customerName, company, location, email, phone, items, totalItems } = req.body;

    // Validate required fields
    if (!customerName || !email || !phone || !location || !Array.isArray(items) || items.length === 0 || items.length > 100) {
      return res.status(400).json({
        success: false,
        message: 'Provide name, email, phone, delivery location, and up to 100 line items.'
      });
    }

    const normalizedItems = items.map(item => ({ ...item, unit: normalizeStockUnit(item?.unit ?? 'MT') }));
    if (normalizedItems.some(item => !item.productName || !item.category || !item.unit || !validStockQuantity(item.quantity) || item.quantity <= 0)) {
      return res.status(400).json({ success: false, message: 'Every RFQ line needs a positive quantity and a supported unit.' });
    }

    // Keep the link between a buyer request and the supplier whose product
    // page it came from, instead of re-guessing the supplier from text later.
    const productLinks = await resolveProductLinks(normalizedItems);

    // Helper: save a single RFQ item with duplicate-key retry
    const saveRFQItem = async (item: any, retries = 5): Promise<any> => {
      const link = productLinks.find(item);
      const rfq = new RFQ({
        customerName, email, phone, company,
        deliveryLocation: location,
        productCategory: item.category,
        productName: item.productName,
        sourceProductId: link ? link.productId : (item.productId ? String(item.productId) : undefined),
        sourceSupplierId: link?.supplierId,
        quantity: item.quantity,
        unit: item.unit,
        status: 'pending',
      });
      try {
        return await rfq.save();
      } catch (err: any) {
        // E11000 = MongoDB duplicate key — regenerate number and retry
        if (err.code === 11000 && retries > 0) {
          const now = new Date();
          const y  = now.getFullYear().toString().slice(-2);
          const m  = (now.getMonth() + 1).toString().padStart(2, '0');
          const d  = now.getDate().toString().padStart(2, '0');
          const ts = Date.now().toString().slice(-6);
          const rnd = Math.floor(Math.random() * 9000 + 1000);
          rfq.inquiryNumber = `RFQ${y}${m}${d}${ts}${rnd}`;
          return saveRFQItem(item, retries - 1);
        }
        throw err;
      }
    };

    // Save items sequentially to avoid race conditions
    const rfqs: any[] = [];
    for (const item of normalizedItems) {
      const saved = await saveRFQItem(item);
      rfqs.push(saved);
    }

    // Send WhatsApp notification
    try {
      const whatsappNotification = await notifyRFQViaWhatsApp({
        customerName,
        email,
        phone,
        company: company || undefined,
        location: location || undefined,
        items: items.map(item => ({
          productName: item.productName,
          category: item.category,
          brand: item.brand || 'Standard',
          grade: item.grade || 'Standard',
          quantity: item.quantity,
        })),
      });
      console.log('✅ WhatsApp notification sent for RFQ');
    } catch (whatsappError) {
      console.error('⚠️  WhatsApp notification error (non-blocking):', whatsappError);
      // Continue - don't fail RFQ submission due to WhatsApp error
    }

    // Route RFQ to matching suppliers (fire and forget)
    (async () => {
      try {
        console.log('\n🚀 Routing RFQ to matching suppliers...');
        // Convert RFQ items to material format for routing
        const materials = normalizedItems.map(item => ({
          materialName: item.productName,
          category: item.category || 'General',
          quantity: item.quantity,
          unit: item.unit
        }));

        const routingResult = await routeInquiryToSuppliers({
          inquiryId: rfqs[0]._id.toString(),
          inquiryNumber: rfqs[0].inquiryNumber,
          customerName,
          companyName: company,
          email,
          phone,
          materials,
          deliveryLocation: location || 'India',
          totalEstimatedValue: undefined,
          directSupplierIds: [...new Set(rfqs.map(rfq => String(rfq.sourceSupplierId)).filter(id => id && id !== 'undefined'))],
        });
        console.log('✅ RFQ routing complete:', routingResult);
      } catch (routingError: any) {
        console.error('⚠️  RFQ routing error (background task, non-blocking):', routingError.message);
      }
    })(); // FIRE AND FORGET

    // Email confirmation to buyer + alert to admins (non-blocking)
    notifyRFQSubmitted(rfqs);

    res.status(201).json({
      success: true,
      message: `RFQ submitted successfully for ${rfqs.length} product(s). We will contact you soon via WhatsApp.`,
      data: rfqs,
      rfqNumber: rfqs[0]?.inquiryNumber || null,
    });
  } catch (error: any) {
    console.error('❌ RFQ submission error:', error.message, error);
    res.status(500).json({
      success: false,
      message: 'Failed to submit RFQ: ' + error.message,
    });
  }
};

// Customer: Get RFQs by email
export const getCustomerRFQs = async (req: Request, res: Response) => {
  try {
    const { email } = req.query;

    if (!email) {
      return res.status(400).json({
        success: false,
        message: 'Email is required',
      });
    }

    const rfqs = await RFQ.find({ email })
      .populate('assignedSupplier', 'companyName phone email')
      .sort({ createdAt: -1 });

    res.json({
      success: true,
      data: rfqs,
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      message: 'Failed to fetch RFQs',
    });
  }
};

// Supplier: Get RFQs this supplier should answer
export const getSupplierRFQs = async (req: AuthRequest, res: Response) => {
  try {
    const supplierId = req.supplier._id;
    const supplierKey = String(supplierId);
    const context = await loadSupplierMatchContext(supplierId);

    const [assigned, candidates] = await Promise.all([
      RFQ.find({ $or: [{ assignedSupplier: supplierId }, { sourceSupplierId: supplierId }] })
        .sort({ createdAt: -1 }),
      context ? rfqCandidates(supplierKey) : Promise.resolve([] as any[]),
    ]);

    const byId = new Map(assigned.map(rfq => [String(rfq._id), rfq]));
    for (const rfq of candidates) {
      if (byId.has(String(rfq._id))) continue;
      if (isLinkedToSupplier(rfq, supplierKey) || (context && matchRfq(context, rfq).matched)) {
        byId.set(String(rfq._id), rfq);
      }
    }

    const rfqs = [...byId.values()]
      .sort((a: any, b: any) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());

    res.json({
      success: true,
      data: rfqs,
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      message: 'Failed to fetch RFQs',
    });
  }
};

// Supplier: Respond to RFQ
export const respondToRFQ = async (req: AuthRequest, res: Response) => {
  try {
    const { id } = req.params;
    const supplierId = req.supplier._id;
    const { quotedPrice, notes } = req.body;

    const rfq = await RFQ.findOne({ _id: id, assignedSupplier: supplierId });

    if (!rfq) {
      return res.status(404).json({
        success: false,
        message: 'RFQ not found',
      });
    }

    rfq.supplierResponse = {
      supplierId,
      quotedPrice,
      quotedDate: new Date(),
      notes,
    };
    rfq.status = 'quoted';
    await rfq.save();

    notifyRFQSupplierQuoted(rfq, req.supplier?.companyName);

    res.json({
      success: true,
      message: 'Quote submitted successfully',
      data: rfq,
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      message: 'Failed to submit quote',
    });
  }
};

// Admin: Get all RFQs
export const getAllRFQs = async (req: Request, res: Response) => {
  try {
    const rfqs = await RFQ.find()
      .populate('assignedSupplier', 'companyName phone email')
      .sort({ createdAt: -1 });

    res.json({
      success: true,
      count: rfqs.length,
      data: rfqs,
    });
  } catch (error: any) {
    console.error('❌ Error fetching RFQs:', error.message);
    res.status(500).json({
      success: false,
      message: 'Failed to fetch RFQs',
    });
  }
};

// Admin: Approve RFQ
export const approveRFQ = async (req: AuthRequest, res: Response) => {
  try {
    const { id } = req.params;

    const rfq = await RFQ.findById(id);

    if (!rfq) {
      return res.status(404).json({
        success: false,
        message: 'RFQ not found',
      });
    }

    if (rfq.status !== 'pending') {
      return res.status(400).json({
        success: false,
        message: 'RFQ is not in pending status',
      });
    }

    rfq.status = 'accepted';
    await rfq.save();

    notifyRFQApproved(rfq);

    res.json({
      success: true,
      message: 'RFQ approved successfully',
      data: rfq,
    });
  } catch (error: any) {
    console.error('❌ Error approving RFQ:', error.message);
    res.status(500).json({
      success: false,
      message: 'Failed to approve RFQ',
    });
  }
};

// Admin: Reject RFQ
export const rejectRFQ = async (req: AuthRequest, res: Response) => {
  try {
    const { id } = req.params;
    const { reason } = req.body;

    const rfq = await RFQ.findById(id);

    if (!rfq) {
      return res.status(404).json({
        success: false,
        message: 'RFQ not found',
      });
    }

    if (rfq.status !== 'pending') {
      return res.status(400).json({
        success: false,
        message: 'RFQ is not in pending status',
      });
    }

    rfq.status = 'rejected';
    if (reason) {
      rfq.adminNotes = reason;
    }
    await rfq.save();

    notifyRFQRejected(rfq, reason);

    res.json({
      success: true,
      message: 'RFQ rejected successfully',
      data: rfq,
    });
  } catch (error: any) {
    console.error('❌ Error rejecting RFQ:', error.message);
    res.status(500).json({
      success: false,
      message: 'Failed to reject RFQ',
    });
  }
};

// Public: Track RFQ by email + inquiry number (buyer tracking)
export const trackRFQ = async (req: Request, res: Response) => {
  try {
    const { email, inquiryNumber } = req.query;

    if (!email || !inquiryNumber) {
      return res.status(400).json({
        success: false,
        message: 'Email and inquiry number are required',
      });
    }

    const rfq = await RFQ.findOne({
      email: (email as string).toLowerCase().trim(),
      inquiryNumber: inquiryNumber as string,
    }).populate('assignedSupplier', 'companyName');

    if (!rfq) {
      return res.status(404).json({
        success: false,
        message: 'Inquiry not found. Please check your email and inquiry number.',
      });
    }

    // Build safe supplier quote if exists
    const supplierQuotes = [];
    if (rfq.supplierResponse?.quotedPrice) {
      const supplierName = (rfq.assignedSupplier as any)?.companyName || 'RitzYard Verified Supplier';
      supplierQuotes.push({
        supplierName,
        quotedPrice: rfq.supplierResponse.quotedPrice,
        notes: rfq.supplierResponse.notes,
        quotedDate: rfq.supplierResponse.quotedDate,
        status: rfq.status,
      });
    }

    res.json({
      success: true,
      data: {
        inquiryNumber: rfq.inquiryNumber,
        customerName: rfq.customerName,
        status: rfq.status === 'pending' ? 'new' : rfq.status,
        priority: 'normal',
        materials: [{
          materialName: rfq.productName,
          category: rfq.productCategory,
          quantity: rfq.quantity,
          unit: rfq.unit,
        }],
        deliveryLocation: rfq.deliveryLocation,
        createdAt: rfq.createdAt,
        updatedAt: rfq.updatedAt,
        supplierQuotes,
        ritzYardWhatsApp: 'https://wa.me/919136242706?text=' + encodeURIComponent(`Hi RitzYard, I want to follow up on inquiry #${rfq.inquiryNumber}`),
      },
    });
  } catch (error: any) {
    console.error('❌ Error tracking RFQ:', error.message);
    res.status(500).json({
      success: false,
      message: 'Failed to fetch inquiry',
    });
  }
};

export const deleteRFQ = async (req: AuthRequest, res: Response) => {
  try {
    const { id } = req.params;

    const rfq = await RFQ.findByIdAndDelete(id);

    if (!rfq) {
      return res.status(404).json({
        success: false,
        message: 'RFQ not found',
      });
    }

    res.json({
      success: true,
      message: 'RFQ deleted successfully',
    });
  } catch (error: any) {
    console.error('❌ Error deleting RFQ:', error.message);
    res.status(500).json({
      success: false,
      message: 'Failed to delete RFQ',
    });
  }
};