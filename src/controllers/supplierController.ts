 import { Request, Response } from 'express';
import Supplier from '../models/Supplier';
import OnboardingOtp from '../models/OnboardingOtp';
import Lead from '../models/Lead';
import MaterialInquiry from '../models/MaterialInquiry';
import RFQ from '../models/RFQ';
import InquiryMessage from '../models/InquiryMessage';
import path from 'path';
import bcrypt from 'bcryptjs';
import cloudinary from '../config/cloudinary';
import { generateWhatsAppWebURL } from '../utils/whatsappService';
import { notifySupplierApplicationReceived } from '../utils/notifications';
import { sendEmail } from '../config/email';
import { onboardingOtpEmailTemplate } from '../utils/emailTemplates';
import {
  OTP_TTL_MS,
  OTP_RESEND_COOLDOWN_MS,
  OTP_WINDOW_MS,
  OTP_MAX_PER_WINDOW,
  OTP_MAX_ATTEMPTS,
  generateOtp,
  hashOtp,
  verifyOtpHash,
  issueEmailVerificationToken,
  verifyEmailVerificationToken,
} from '../utils/onboardingOtp';
import { Types } from 'mongoose';
import { discardSupplierDocument, persistSupplierDocument, SUPPLIER_DOCUMENT_TYPES } from '../config/multer';
import {
  isLinkedToSupplier,
  loadSupplierMatchContext,
  matchMaterialInquiry,
  matchRfq,
  materialInquiryCandidates,
  rfqCandidates,
} from '../services/leadMatching';

// RitzYard admin WhatsApp number for all notifications
const RITZYARD_ADMIN_PHONE = process.env.RITZYARD_ADMIN_PHONE || '919136242706';

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

// Seller onboarding document rules (see Onboarding Required Documents).
const ENTITY_TYPES = ['proprietorship', 'llp', 'private_limited'] as const;
type EntityType = typeof ENTITY_TYPES[number];
const BASE_REQUIRED_DOCUMENTS = ['pan', 'gst', 'bankProof', 'addressProof'] as const;
const ENTITY_REQUIRED_DOCUMENTS: Record<EntityType, readonly string[]> = {
  proprietorship: [],
  llp: ['incorporationCertificate', 'llpAgreement', 'partnerDocs', 'partnerResolution', 'partnerList'],
  private_limited: ['incorporationCertificate', 'moaAoa', 'directorDocs', 'boardResolution', 'shareholderList'],
};

export const sendOnboardingOtp = async (req: Request, res: Response) => {
  try {
    const email = String(req.body?.email || '').trim().toLowerCase();
    const contactPerson = typeof req.body?.contactPerson === 'string' ? req.body.contactPerson.trim().slice(0, 80) : '';
    if (!EMAIL_PATTERN.test(email)) {
      return res.status(400).json({ success: false, message: 'Enter a valid email address' });
    }

    const existingSupplier = await Supplier.findOne({ email }).select('status');
    if (existingSupplier?.status === 'approved') {
      return res.status(400).json({
        success: false,
        message: 'A supplier with this email is already registered and approved',
      });
    }

    const now = new Date();
    const existing = await OnboardingOtp.findOne({ email });
    if (existing) {
      const waitMs = OTP_RESEND_COOLDOWN_MS - (now.getTime() - existing.lastSentAt.getTime());
      if (waitMs > 0) {
        const resendAfterSeconds = Math.ceil(waitMs / 1000);
        return res.status(429).json({
          success: false,
          message: `Please wait ${resendAfterSeconds}s before requesting a new code`,
          resendAfterSeconds,
        });
      }
    }

    const inWindow = !!existing && now.getTime() - existing.windowStartedAt.getTime() < OTP_WINDOW_MS;
    const windowCount = inWindow ? existing!.windowCount : 0;
    if (windowCount >= OTP_MAX_PER_WINDOW) {
      return res.status(429).json({
        success: false,
        message: 'Too many verification codes requested. Please try again in a few minutes.',
      });
    }

    const otp = generateOtp();
    const sent = await sendEmail(email, 'Your RitzYard verification code', onboardingOtpEmailTemplate(otp, contactPerson));
    if (!sent) {
      return res.status(502).json({
        success: false,
        message: 'We could not send the verification code right now. Please try again shortly.',
      });
    }

    await OnboardingOtp.findOneAndUpdate(
      { email },
      {
        email,
        otpHash: hashOtp(email, otp),
        expiresAt: new Date(now.getTime() + OTP_TTL_MS),
        attempts: 0,
        lastSentAt: now,
        windowStartedAt: inWindow ? existing!.windowStartedAt : now,
        windowCount: windowCount + 1,
      },
      { upsert: true, new: true, setDefaultsOnInsert: true }
    );

    if (process.env.NODE_ENV !== 'production') {
      console.log(`🔐 Onboarding OTP for ${email}: ${otp}`);
    }
    console.log(`📧 Onboarding OTP sent to ${email}`);
    return res.json({
      success: true,
      message: 'Verification code sent to your email',
      expiresInSeconds: OTP_TTL_MS / 1000,
      resendAfterSeconds: OTP_RESEND_COOLDOWN_MS / 1000,
    });
  } catch (error: any) {
    console.error('❌ Send onboarding OTP error:', error);
    return res.status(500).json({ success: false, message: 'Could not send the verification code. Please try again.' });
  }
};

export const verifyOnboardingOtp = async (req: Request, res: Response) => {
  try {
    const email = String(req.body?.email || '').trim().toLowerCase();
    const otp = String(req.body?.otp || '').trim();
    if (!EMAIL_PATTERN.test(email)) {
      return res.status(400).json({ success: false, message: 'Enter a valid email address' });
    }
    if (!/^\d{6}$/.test(otp)) {
      return res.status(400).json({ success: false, message: 'Enter the 6-digit verification code' });
    }

    const record = await OnboardingOtp.findOne({ email });
    if (!record || record.expiresAt.getTime() <= Date.now()) {
      if (record) await OnboardingOtp.deleteOne({ _id: record._id });
      return res.status(400).json({ success: false, message: 'Verification code expired. Please request a new code.' });
    }
    if (record.attempts >= OTP_MAX_ATTEMPTS) {
      return res.status(429).json({ success: false, message: 'Too many incorrect attempts. Please request a new code.' });
    }
    if (!verifyOtpHash(email, otp, record.otpHash)) {
      record.attempts += 1;
      await record.save();
      const attemptsRemaining = Math.max(0, OTP_MAX_ATTEMPTS - record.attempts);
      return res.status(400).json({
        success: false,
        message: attemptsRemaining
          ? `Incorrect verification code. ${attemptsRemaining} attempt${attemptsRemaining === 1 ? '' : 's'} remaining.`
          : 'Too many incorrect attempts. Please request a new code.',
        attemptsRemaining,
      });
    }

    await OnboardingOtp.deleteOne({ _id: record._id });
    return res.json({
      success: true,
      message: 'Email verified successfully',
      verificationToken: issueEmailVerificationToken(email),
    });
  } catch (error: any) {
    console.error('❌ Verify onboarding OTP error:', error);
    return res.status(500).json({ success: false, message: 'Could not verify the code. Please try again.' });
  }
};

export const submitOnboarding = async (req: Request, res: Response) => {
  const storedDocumentIds: string[] = [];
  let documentsCommitted = false;
  try {
    console.log('📥 Received onboarding submission');
    console.log('📋 Request headers:', req.headers);
    console.log('📋 Request body:', req.body);
    console.log('📎 Files received:', Object.keys(req.files || {}));
    console.log('📏 Content-Length:', req.headers['content-length']);
    
    const {
      companyName,
      email,
      phone,
      contactPerson,
      businessType,
      entityType,
      password,
      address,
      businessDescription,
      productsOffered,
      yearsInBusiness,
      emailVerificationToken
    } = req.body;
    
    // Collect missing fields for detailed error message
    const missingFields: string[] = [];
    
    // Validate required fields
    if (!companyName) missingFields.push('companyName');
    if (!email) missingFields.push('email');
    if (!phone) missingFields.push('phone');
    if (!contactPerson) missingFields.push('contactPerson');
    if (!password) missingFields.push('password');
    if (!businessDescription) missingFields.push('businessDescription');
    if (!productsOffered) missingFields.push('productsOffered');
    if (!yearsInBusiness) missingFields.push('yearsInBusiness');
    
    // Validate address field
    if (!address) {
      missingFields.push('address');
    } else {
      try {
        const parsedAddress = JSON.parse(address);
        if (!parsedAddress.street) missingFields.push('address.street');
        if (!parsedAddress.city) missingFields.push('address.city');
        if (!parsedAddress.state) missingFields.push('address.state');
        if (!parsedAddress.pincode) missingFields.push('address.pincode');
      } catch (e) {
        missingFields.push('address (invalid JSON)');
      }
    }
    
    if (missingFields.length > 0) {
      console.error('❌ Missing required fields:', missingFields);
      return res.status(400).json({
        success: false,
        message: `Missing required fields: ${missingFields.join(', ')}`,
        missingFields
      });
    }

    const normalizedEmail = String(email).trim().toLowerCase();
    if (!EMAIL_PATTERN.test(normalizedEmail)) {
      return res.status(400).json({ success: false, message: 'Enter a valid email address' });
    }

    // Entity-specific onboarding applies to the seller document flow; older
    // clients that omit entityType keep the legacy single-document behaviour.
    const rawEntityType = typeof entityType === 'string' ? entityType.trim().toLowerCase() : '';
    if (rawEntityType && !ENTITY_TYPES.includes(rawEntityType as EntityType)) {
      return res.status(400).json({ success: false, message: 'Invalid entity type' });
    }
    const resolvedEntityType = rawEntityType as EntityType | '';
    const files = req.files as { [fieldname: string]: Express.Multer.File[] };
    // Reapplying (for example after a rejection) updates the same record and
    // keeps documents that were not replaced by a new upload.
    const existingSupplier = await Supplier.findOne({ email: normalizedEmail });

    if (resolvedEntityType) {
      if (!verifyEmailVerificationToken(
        typeof emailVerificationToken === 'string' ? emailVerificationToken : '',
        normalizedEmail
      )) {
        return res.status(400).json({
          success: false,
          code: 'EMAIL_NOT_VERIFIED',
          message: 'Verify your email address with the one-time password before submitting your application'
        });
      }

      const requiredDocumentTypes: readonly string[] = [
        ...BASE_REQUIRED_DOCUMENTS,
        ...ENTITY_REQUIRED_DOCUMENTS[resolvedEntityType]
      ];
      const missingDocuments = requiredDocumentTypes.filter(
        type => !files?.[type]?.[0] && !existingSupplier?.documents?.[type]?.fileName
      );
      if (missingDocuments.length > 0) {
        return res.status(400).json({
          success: false,
          message: `Missing required documents: ${missingDocuments.join(', ')}`,
          missingDocuments
        });
      }
    }

    // Validate password
    if (!password) {
      console.error('❌ Password is required');
      return res.status(400).json({
        success: false,
        message: 'Password is required'
      });
    }

    if (password.length < 6) {
      return res.status(400).json({
        success: false,
        message: 'Password must be at least 6 characters long'
      });
    }

    // Hash password
    const hashedPassword = await bcrypt.hash(password, 10);
    
    // Check if supplier already exists
    if (existingSupplier && existingSupplier.status === 'approved') {
      console.log('⚠️ Supplier already exists and approved:', normalizedEmail);
      return res.status(400).json({
        success: false,
        message: 'A supplier with this email is already registered and approved'
      });
    }
    
    // Process uploaded files
    const documents: any = {};
    // Documents already on file survive a resubmission unless a replacement is uploaded.
    if (existingSupplier?.documents) {
      for (const type of SUPPLIER_DOCUMENT_TYPES) {
        const existingDocument = existingSupplier.documents[type];
        if (existingDocument?.fileName) {
          documents[type] = {
            fileUrl: existingDocument.fileUrl,
            fileName: existingDocument.fileName,
            uploadedAt: existingDocument.uploadedAt,
            ...(existingDocument.storageId && { storageId: existingDocument.storageId }),
            ...(existingDocument.contentType && { contentType: existingDocument.contentType }),
          };
        }
      }
    }
    const supplierId = existingSupplier?._id || new Types.ObjectId();
    let logoUrl: string | undefined = undefined;
    if (!files?.pan?.[0] && !existingSupplier?.documents?.pan?.fileName) {
      return res.status(400).json({ success: false, message: 'PAN document is required' });
    }
    
    if (files) {
      // Handle logo upload to Cloudinary (optional)
      if (files.logo && files.logo[0]) {
        try {
          console.log('📸 Uploading logo to Cloudinary...');
          const result = await cloudinary.uploader.upload(`data:${files.logo[0].mimetype};base64,${files.logo[0].buffer.toString('base64')}`, {
            folder: 'supplier-logos',
            transformation: [
              { width: 200, height: 200, crop: 'fill', gravity: 'center' },
              { quality: 'auto' }
            ]
          });
          logoUrl = result.secure_url;
          console.log('✅ Logo uploaded successfully:', logoUrl);
        } catch (err) {
          console.error('❌ Error uploading logo:', err);
          // Logo upload is optional, continue even if it fails
        }
      }
      // Persist every supported document before saving its protected retrieval URL.
      for (const type of SUPPLIER_DOCUMENT_TYPES) {
        if (files[type]?.[0]) {
          documents[type] = await persistSupplierDocument(String(supplierId), type, files[type][0]);
          storedDocumentIds.push(documents[type].storageId);
        }
      }
    }
    
    // Create or update supplier
    let supplier;
    if (existingSupplier) {
      // Update existing (for reapplication)
      console.log('🔄 Updating existing supplier application:', normalizedEmail);
      supplier = await Supplier.findByIdAndUpdate(
        existingSupplier._id,
        {
          $set: {
            companyName,
            phone,
            contactPerson,
            businessType,
            ...(resolvedEntityType && { entityType: resolvedEntityType }),
            emailVerified: true,
            password: hashedPassword,
            address: JSON.parse(address),
            documents,
            businessDescription,
            productsOffered: JSON.parse(productsOffered),
            yearsInBusiness: Number(yearsInBusiness),
            ...(logoUrl && { logo: logoUrl }), // Only update logo if provided
            status: 'pending',
            submittedAt: new Date(),
            lastModified: new Date()
          },
          // Clear the previous review outcome so the admin sees a fresh application.
          $unset: { rejectionReason: 1, rejectedStep: 1 }
        },
        { new: true }
      );
    } else {
      // Create new supplier
      console.log('✨ Creating new supplier application:', normalizedEmail);
      supplier = await Supplier.create({
        _id: supplierId,
        companyName,
        email: normalizedEmail,
        emailVerified: true,
        phone,
        contactPerson,
        businessType,
        ...(resolvedEntityType && { entityType: resolvedEntityType }),
        password: hashedPassword,
        address: JSON.parse(address),
        documents,
        businessDescription,
        productsOffered: JSON.parse(productsOffered),
        yearsInBusiness: Number(yearsInBusiness),
        ...(logoUrl && { logo: logoUrl }), // Only include logo if provided
        status: 'pending'
      });
    }
    
    if (!supplier) throw new Error('Supplier application no longer exists');
    documentsCommitted = true;
    const previousIds = SUPPLIER_DOCUMENT_TYPES
      .filter(type => files?.[type]?.[0])
      .map(type => existingSupplier?.documents?.[type]?.storageId)
      .filter((id): id is string => !!id);
    await Promise.allSettled(previousIds.map(discardSupplierDocument));
    console.log('✅ Supplier application submitted successfully:', supplier._id);
    if (supplier) notifySupplierApplicationReceived(supplier, !!existingSupplier);
    res.status(201).json({
      success: true,
      message: 'Supplier onboarding application submitted successfully',
      data: supplier
    });
  } catch (error: any) {
    if (!documentsCommitted) await Promise.allSettled(storedDocumentIds.map(discardSupplierDocument));
    console.error('❌ Onboarding error:', error);
    res.status(error.statusCode === 400 ? 400 : 500).json({
      success: false,
      message: error.message || 'Failed to submit application'
    });
  }
};

export const checkApplicationStatus = async (req: Request, res: Response) => {
  try {
    const { email } = req.query;
    
    if (!email) {
      return res.status(400).json({
        success: false,
        message: 'Email is required'
      });
    }

    const emailQuery = String(email).trim().toLowerCase();
    const supplier = await Supplier.findOne({ email: emailQuery }).select('-password');
    
    if (!supplier) {
      return res.json({
        success: true,
        exists: false,
        message: 'No application found with this email'
      });
    }
    
    // A rejected supplier can reopen the form pre-filled at the step that was
    // flagged, so previously accepted documents do not need to be re-uploaded.
    const isRejected = supplier.status === 'rejected';
    const documentNames: Record<string, string> = {};
    if (isRejected) {
      for (const type of SUPPLIER_DOCUMENT_TYPES) {
        const fileName = supplier.documents?.[type]?.fileName;
        if (fileName) documentNames[type] = fileName;
      }
    }

    res.json({
      success: true,
      exists: true,
      data: {
        status: supplier.status,
        email: supplier.email,
        companyName: supplier.companyName,
        submittedAt: supplier.submittedAt,
        rejectionReason: supplier.rejectionReason,
        rejectedStep: isRejected ? supplier.rejectedStep : undefined,
        reviewedAt: supplier.reviewedAt,
        ...(isRejected && {
          application: {
            companyName: supplier.companyName,
            contactPerson: supplier.contactPerson,
            phone: supplier.phone,
            entityType: supplier.entityType,
            address: supplier.address,
            businessDescription: supplier.businessDescription,
            productsOffered: supplier.productsOffered,
            yearsInBusiness: supplier.yearsInBusiness,
            documents: documentNames
          }
        })
      }
    });
  } catch (error: any) {
    res.status(500).json({
      success: false,
      message: error.message
    });
  }
};

// Get all inquiries (leads) for a supplier
export const getSupplierInquiries = async (req: any, res: Response) => {
  try {
    const supplierId = req.supplier?._id;
    
    if (!supplierId) {
      return res.status(401).json({
        success: false,
        message: 'Unauthorized'
      });
    }

    console.log('🚀 Fetching inquiries for supplier:', supplierId);

    // What this supplier sells: their approved products plus the categories
    // they typed at signup. Same rule the leads page uses.
    const matchContext = await loadSupplierMatchContext(supplierId);

    // 1. Lead-based inquiries (directly assigned)
    const leads = await Lead.find({ supplierId })
      .sort({ createdAt: -1 })
      .limit(200);

    const leadInquiries = leads.map((inquiry: any) => {
      // Use inquiryRef if present (set by routing service), else use _id as thread key
      const chatThreadId = inquiry.inquiryRef || inquiry._id.toString();
      return {
        _id: inquiry._id,
        sourceType: 'lead',
        chatThreadId,
        productId: inquiry.productId || 'N/A',
        productName: inquiry.productName || inquiry.company || 'Product Inquiry',
        buyerName: inquiry.name || 'Buyer',
        buyerEmail: '(Protected by RitzYard)',
        buyerPhone: 'Contact via RitzYard Portal',
        buyerCompany: inquiry.company || 'Individual',
        quantity: inquiry.quantity || 0,
        unit: inquiry.unit || 'units',
        budget: inquiry.budget || `₹${(inquiry.potential || 0).toLocaleString()}`,
        description: inquiry.message || inquiry.description || `Inquiry for ${inquiry.company || 'product'}`,
        status: inquiry.status === 'new' ? 'new' : inquiry.status === 'contacted' ? 'responded' : inquiry.status === 'qualified' ? 'quoted' : 'converted',
        score: inquiry.score || 50,
        tags: inquiry.tags || [],
        // Step 1: Pre-filled wa.me link for the supplier to open WhatsApp on their phone
        whatsappUrl: inquiry.whatsappUrl || null,
        createdAt: inquiry.createdAt,
        updatedAt: inquiry.updatedAt
      };
    });

    // 2. Material Inquiries matching supplier categories (only if supplier is approved)
    let materialInquiries: any[] = [];
    let rfqInquiries: any[] = [];

    if (matchContext) {
      const supplierKey = supplierId.toString();
      // Inquiries already saved as a direct lead must not be listed twice.
      const alreadySeen = new Set(
        leads.map((lead: any) => String(lead.inquiryRef || '')).filter(Boolean)
      );

      const [miDocs, rfqDocs] = await Promise.all([
        materialInquiryCandidates(supplierKey),
        rfqCandidates(supplierKey),
      ]);

      const matchedMis = miDocs.filter((mi: any) =>
        !alreadySeen.has(String(mi.inquiryNumber || '')) &&
        (isLinkedToSupplier(mi, supplierKey) || matchMaterialInquiry(matchContext, mi).matched)
      );

      materialInquiries = matchedMis.map((mi: any) => {
        const firstMat = mi.materials[0] || {};
        const allMats = mi.materials.map((m: any) => `${m.materialName} (${m.quantity} ${m.unit})`).join(', ');
        return {
          _id: `mi_${mi._id}`,
          sourceType: 'material_inquiry',
          chatThreadId: mi.inquiryNumber,
          inquiryNumber: mi.inquiryNumber,
          productId: mi._id.toString(),
          productName: firstMat.materialName || 'Material Inquiry',
          buyerName: mi.customerName || 'Buyer',
          buyerEmail: '(Protected by RitzYard)',
          buyerPhone: 'Contact via RitzYard Portal',
          buyerCompany: mi.companyName || 'Individual',
          quantity: firstMat.quantity || 0,
          unit: firstMat.unit || 'MT',
          budget: mi.totalEstimatedValue ? `₹${mi.totalEstimatedValue.toLocaleString()}` : 'Open to quotes',
          description: `Materials needed: ${allMats}. Delivery: ${mi.deliveryLocation}.${mi.additionalRequirements ? ' ' + mi.additionalRequirements : ''}`,
          status: mi.status === 'new' ? 'new' : mi.status === 'quoted' ? 'quoted' : mi.status === 'accepted' ? 'converted' : 'new',
          score: 70,
          tags: mi.materials.map((m: any) => m.category).filter((v: string, i: number, a: string[]) => a.indexOf(v) === i),
          createdAt: mi.createdAt,
          updatedAt: mi.updatedAt
        };
      });

      // 3. RFQ matching what this supplier sells
      const matchedRfqs = rfqDocs.filter((rfq: any) =>
        !alreadySeen.has(String(rfq.inquiryNumber || '')) &&
        (isLinkedToSupplier(rfq, supplierKey) || matchRfq(matchContext, rfq).matched)
      );

      rfqInquiries = matchedRfqs.map((rfq: any) => ({
        _id: `rfq_${rfq._id}`,
        sourceType: 'rfq',
        chatThreadId: rfq.inquiryNumber,
        inquiryNumber: rfq.inquiryNumber,
        productId: rfq._id.toString(),
        productName: rfq.productName || rfq.productCategory || 'RFQ',
        buyerName: rfq.customerName || 'Buyer',
        buyerEmail: '(Protected by RitzYard)',
        buyerPhone: 'Contact via RitzYard Portal',
        buyerCompany: rfq.company || 'Individual',
        quantity: rfq.quantity || 0,
        unit: rfq.unit || 'MT',
        budget: 'Open to quotes',
        description: `RFQ for ${rfq.productName} (${rfq.productCategory}). Qty: ${rfq.quantity} ${rfq.unit}. Location: ${rfq.deliveryLocation}.${rfq.specifications ? ' Specs: ' + rfq.specifications : ''}`,
        status: rfq.status === 'pending' ? 'new' : rfq.status === 'quoted' ? 'quoted' : rfq.status === 'accepted' ? 'converted' : 'responded',
        score: 65,
        tags: [rfq.productCategory].filter(Boolean),
        createdAt: rfq.createdAt,
        updatedAt: rfq.updatedAt
      }));
    }

    // Merge all, deduplicate by _id, sort newest first
    const allInquiries = [...leadInquiries, ...materialInquiries, ...rfqInquiries]
      .sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());

    // Attach unread message counts per thread
    const threadIds = allInquiries
      .map((i: any) => i.chatThreadId)
      .filter(Boolean);

    const unreadCounts: Record<string, number> = {};
    if (threadIds.length > 0) {
      const unreadAgg = await InquiryMessage.aggregate([
        {
          $match: {
            inquiryId: { $in: threadIds },
            senderRole: 'buyer',
            readBy: { $ne: supplierId.toString() },
          },
        },
        { $group: { _id: '$inquiryId', count: { $sum: 1 } } },
      ]);
      for (const row of unreadAgg) {
        unreadCounts[row._id] = row.count;
      }
    }

    const allWithUnread = allInquiries.map((i: any) => ({
      ...i,
      unreadMessages: unreadCounts[i.chatThreadId] || 0,
    }));

    // Calculate stats
    const stats = {
      total: allWithUnread.length,
      new: allWithUnread.filter((i: any) => i.status === 'new').length,
      responded: allWithUnread.filter((i: any) => i.status === 'responded').length,
      qualified: allWithUnread.filter((i: any) => i.status === 'quoted').length,
      converted: allWithUnread.filter((i: any) => i.status === 'converted').length,
    };

    console.log(`✅ Found ${leadInquiries.length} leads + ${materialInquiries.length} MIs + ${rfqInquiries.length} RFQs = ${allWithUnread.length} total`);

    res.json({
      success: true,
      inquiries: allWithUnread,
      count: allWithUnread.length,
      stats
    });
  } catch (error: any) {
    console.error('❌ Error fetching inquiries:', error.message);
    res.status(500).json({
      success: false,
      message: 'Failed to fetch inquiries'
    });
  }
};

// Get unread/new inquiry count for notification badge
export const getUnreadInquiryCount = async (req: any, res: Response) => {
  try {
    const supplierId = req.supplier?._id;
    
    if (!supplierId) {
      return res.status(401).json({
        success: false,
        message: 'Unauthorized'
      });
    }

    const unreadCount = await Lead.countDocuments({ 
      supplierId, 
      status: 'new' 
    });

    res.json({
      success: true,
      unreadCount
    });
  } catch (error: any) {
    console.error('❌ Error fetching unread count:', error.message);
    res.status(500).json({
      success: false,
      message: 'Failed to fetch unread count'
    });
  }
};

// Respond to an inquiry (update lead status and add note)
export const respondToInquiry = async (req: any, res: Response) => {
  try {
    const supplierId = req.supplier?._id;
    const { inquiryId } = req.params;
    const { message, quotedPrice, status } = req.body;
    
    if (!supplierId) {
      return res.status(401).json({
        success: false,
        message: 'Unauthorized'
      });
    }

    const lead = await Lead.findOne({ _id: inquiryId, supplierId });
    
    if (!lead) {
      return res.status(404).json({
        success: false,
        message: 'Inquiry not found'
      });
    }

    // Update lead status
    lead.status = status || 'contacted';
    
    // Store quoted price and message on the lead
    if (quotedPrice) {
      (lead as any).quotedPrice = parseFloat(quotedPrice);
      (lead as any).quoteStatus = 'pending_admin';
    }
    if (message) {
      (lead as any).quoteMessage = message;
      lead.tags = [...(lead.tags || []), `Quote: ${message.substring(0, 50)}`];
    }
    
    await lead.save();

    // Get supplier info for notification
    const supplier = await Supplier.findById(supplierId).select('companyName');
    const supplierName = supplier?.companyName || 'Supplier';

    // Notify RitzYard admin via WhatsApp (fire and forget)
    try {
      const adminMsg = `🏭 *QUOTE RECEIVED - RitzYard Marketplace*\n\n` +
        `📋 Inquiry Lead: ${lead._id}\n` +
        `🏢 Supplier: ${supplierName}\n` +
        `📦 Product: ${(lead as any).productName || 'Product Inquiry'}\n` +
        (quotedPrice ? `💰 Quoted Price: ₹${parseFloat(quotedPrice).toLocaleString()}\n` : '') +
        (message ? `💬 Message: ${message.substring(0, 100)}\n` : '') +
        `\n👉 Login to Admin Panel to review and approve this quote.`;
      const waUrl = generateWhatsAppWebURL(RITZYARD_ADMIN_PHONE, adminMsg);
      console.log('📲 Admin WhatsApp notification URL:', waUrl.substring(0, 80) + '...');
    } catch (notifyErr) {
      console.warn('WhatsApp notify failed (non-blocking):', notifyErr);
    }

    console.log(`✅ Inquiry ${inquiryId} updated by supplier ${supplierId}`);

    res.json({
      success: true,
      message: 'Response recorded successfully',
      data: {
        inquiryId,
        status: lead.status,
        quotedPrice
      }
    });
  } catch (error: any) {
    console.error('❌ Error responding to inquiry:', error.message);
    res.status(500).json({
      success: false,
      message: 'Failed to respond to inquiry'
    });
  }
};

// Update Supplier Profile
export const updateSupplierProfile = async (req: Request, res: Response) => {
  try {
    const supplierId = (req as any).user?.id;
    
    if (!supplierId) {
      return res.status(401).json({
        success: false,
        message: 'Unauthorized'
      });
    }

    console.log('📥 Updating supplier profile:', supplierId);
    console.log('📋 Request body:', req.body);

    const {
      companyName,
      phone,
      address,
      city,
      state,
      gstNumber,
      website,
      description
    } = req.body;

    // Build update object
    const updateData: any = {};
    if (companyName) updateData.companyName = companyName;
    if (phone) updateData.phone = phone;
    if (gstNumber) updateData.gstNumber = gstNumber;
    if (website) updateData.website = website;
    if (description) updateData.businessDescription = description;

    // Handle address
    if (address || city || state) {
      const supplier = await Supplier.findById(supplierId);
      const currentAddress = (supplier?.address || {}) as any;
      updateData.address = {
        ...currentAddress,
        street: address || currentAddress.street || '',
        city: city || currentAddress.city || '',
        state: state || currentAddress.state || ''
      };
    }

    // Handle logo upload
    if (req.file) {
      try {
        console.log('📸 Uploading new logo to Cloudinary...');
        const result = await cloudinary.uploader.upload(req.file.path, {
          folder: 'supplier-logos',
          transformation: [
            { width: 200, height: 200, crop: 'fill', gravity: 'center' },
            { quality: 'auto' }
          ]
        });
        updateData.logo = result.secure_url;
        console.log('✅ Logo uploaded:', result.secure_url);
      } catch (err) {
        console.error('❌ Error uploading logo:', err);
      }
    }

    // Update supplier
    const updatedSupplier = await Supplier.findByIdAndUpdate(
      supplierId,
      { $set: updateData },
      { new: true }
    );

    if (!updatedSupplier) {
      return res.status(404).json({
        success: false,
        message: 'Supplier not found'
      });
    }

    console.log('✅ Supplier profile updated:', updatedSupplier._id);

    res.json({
      success: true,
      message: 'Profile updated successfully',
      supplier: {
        id: updatedSupplier._id,
        companyName: updatedSupplier.companyName,
        email: updatedSupplier.email,
        phone: updatedSupplier.phone,
        logo: updatedSupplier.logo,
        address: updatedSupplier.address,
        gstNumber: (updatedSupplier as any).gstNumber,
        website: (updatedSupplier as any).website,
        businessDescription: updatedSupplier.businessDescription
      }
    });
  } catch (error: any) {
    console.error('❌ Error updating profile:', error.message);
    res.status(500).json({
      success: false,
      message: 'Failed to update profile'
    });
  }
};