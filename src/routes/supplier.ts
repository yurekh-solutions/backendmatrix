import express from 'express';
import { submitOnboarding, checkApplicationStatus, getSupplierInquiries, updateSupplierProfile, getUnreadInquiryCount, respondToInquiry, sendOnboardingOtp, verifyOnboardingOtp } from '../controllers/supplierController';
import { uploadSupplierFiles } from '../config/multer';
import { uploadImages } from '../config/multer'; // For logo (Cloudinary)
import { supplierAuth } from '../middleware/auth';

// Custom multer configuration to handle both image (logo) and document uploads
const uploadMixed = uploadSupplierFiles.fields([
  { name: 'logo', maxCount: 1 },
  { name: 'gst', maxCount: 1 },
  { name: 'cin', maxCount: 1 },
  { name: 'pan', maxCount: 1 },
  { name: 'bankProof', maxCount: 1 },
  { name: 'businessLicense', maxCount: 1 },
  { name: 'aadhaar', maxCount: 1 },
  { name: 'udyam', maxCount: 1 },
  { name: 'addressProof', maxCount: 1 },
  { name: 'shopLicense', maxCount: 1 },
  { name: 'incorporationCertificate', maxCount: 1 },
  { name: 'llpAgreement', maxCount: 1 },
  { name: 'partnerDocs', maxCount: 1 },
  { name: 'partnerResolution', maxCount: 1 },
  { name: 'partnerList', maxCount: 1 },
  { name: 'moaAoa', maxCount: 1 },
  { name: 'directorDocs', maxCount: 1 },
  { name: 'boardResolution', maxCount: 1 },
  { name: 'shareholderList', maxCount: 1 }
]);

const router = express.Router();

// Public routes
router.post('/otp/send', sendOnboardingOtp);
router.post('/otp/verify', verifyOnboardingOtp);

router.post(
  '/submit',
  uploadMixed,
  submitOnboarding
);

router.get('/check-status', checkApplicationStatus);

// Protected route - get supplier's inquiries
router.get('/inquiries', supplierAuth, getSupplierInquiries);

// Protected route - get unread inquiry count for notification badge
router.get('/inquiries/unread-count', supplierAuth, getUnreadInquiryCount);

// Protected route - respond to an inquiry
router.post('/inquiries/:inquiryId/respond', supplierAuth, respondToInquiry);

// Protected route - update supplier profile
router.put('/profile', supplierAuth, uploadImages.single('logo'), updateSupplierProfile);

export default router;
