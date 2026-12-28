import multer from 'multer';
import path from 'path';
import fs from 'fs';
import { cloudinaryStorage } from './cloudinary';
import mongoose from 'mongoose';

// Ensure upload directory exists (for documents)
const uploadDir = path.join(__dirname, '../../uploads');
if (!fs.existsSync(uploadDir)) {
  fs.mkdirSync(uploadDir, { recursive: true });
}

// Configure local storage (for documents like PDFs)
const localStorage = multer.diskStorage({
  destination: (req, file, cb) => {
    cb(null, uploadDir);
  },
  filename: (req, file, cb) => {
    const uniqueSuffix = Date.now() + '-' + Math.round(Math.random() * 1E9);
    const ext = path.extname(file.originalname);
    const name = path.basename(file.originalname, ext);
    cb(null, `${name}-${uniqueSuffix}${ext}`);
  }
});

// File filter for images (used with Cloudinary)
const imageFilter = (req: any, file: Express.Multer.File, cb: multer.FileFilterCallback) => {
  const allowedExtensions = /jpg|jpeg|png|webp|gif/;
  const extname = allowedExtensions.test(path.extname(file.originalname).toLowerCase());
  
  const allowedMimeTypes = [
    'image/jpeg',
    'image/jpg', 
    'image/png',
    'image/webp',
    'image/gif'
  ];
  const mimetype = allowedMimeTypes.includes(file.mimetype);
  
  if (extname && mimetype) {
    cb(null, true);
  } else {
    cb(new Error(`Invalid image type. Only JPG, PNG, WEBP, GIF files are allowed. Received: ${file.mimetype}`));
  }
};

// File filter for documents - Accept PDFs and images
const documentFilter = (req: any, file: Express.Multer.File, cb: multer.FileFilterCallback) => {
  // Allowed file extensions
  const allowedExtensions = /^\.(pdf|jpg|jpeg|png|doc|docx)$/i;
  const extname = allowedExtensions.test(path.extname(file.originalname).toLowerCase());
  
  // Allowed MIME types - including all PDF variations
  const allowedMimeTypes = [
    'application/pdf',
    'image/jpeg',
    'image/jpg', 
    'image/png',
    'application/msword',
    'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
  ];
  const mimetype = allowedMimeTypes.includes(file.mimetype);
  
  if (extname && mimetype) {
    cb(null, true);
  } else {
    cb(new Error(`Invalid file type. Only PDF, JPG, PNG, DOC, DOCX files are allowed. Received: ${file.mimetype}`));
  }
};

// Multer instance for images (uses Cloudinary) - For profile pictures, product images, etc.
export const uploadImages = multer({
  storage: cloudinaryStorage,
  fileFilter: imageFilter,
  limits: {
    fileSize: 5 * 1024 * 1024 // 5MB limit
  }
});

// Multer instance for product images (uses Cloudinary)
export const uploadProductImage = multer({
  storage: cloudinaryStorage,
  fileFilter: imageFilter,
  limits: {
    fileSize: 5 * 1024 * 1024 // 5MB limit
  }
});

export const SUPPLIER_DOCUMENT_TYPES = [
  'pan', 'gst', 'cin', 'bankProof', 'businessLicense', 'aadhaar',
  'udyam', 'addressProof', 'shopLicense', 'incorporationCertificate',
  'llpAgreement', 'partnerDocs', 'partnerResolution', 'partnerList',
  'moaAoa', 'directorDocs', 'boardResolution', 'shareholderList'
] as const;
export type SupplierDocumentType = typeof SUPPLIER_DOCUMENT_TYPES[number];
export const isSupplierDocumentType = (value: string): value is SupplierDocumentType =>
  (SUPPLIER_DOCUMENT_TYPES as readonly string[]).includes(value);

// Supplier documents stay in memory until persisted to the existing MongoDB database.
export const uploadSupplierFiles = multer({
  storage: multer.memoryStorage(),
  fileFilter: (req, file, cb) => file.fieldname === 'logo'
    ? imageFilter(req, file, cb) : documentFilter(req, file, cb),
  limits: { fileSize: 5 * 1024 * 1024, files: 20, fields: 40, parts: 60 }
});

export const supplierDocumentMime = (filename: string): string => {
  const types: Record<string, string> = {
    '.pdf': 'application/pdf', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
    '.png': 'image/png', '.doc': 'application/msword',
    '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
  };
  return types[path.extname(filename).toLowerCase()] || 'application/octet-stream';
};

export const supplierDocumentBucket = () => {
  if (!mongoose.connection.db) throw new Error('Document storage is not ready');
  return new mongoose.mongo.GridFSBucket(mongoose.connection.db, { bucketName: 'supplierDocuments' });
};

export const persistSupplierDocument = async (
  supplierId: string, type: SupplierDocumentType, file: Pick<Express.Multer.File, 'buffer' | 'originalname'>
) => {
  const contentType = supplierDocumentMime(file.originalname);
  if (!file.buffer?.length || file.buffer.length > 5 * 1024 * 1024 || contentType === 'application/octet-stream') {
    throw Object.assign(new Error('Upload a PDF, JPG, PNG, DOC, or DOCX document up to 5 MB'), { statusCode: 400 });
  }
  const signatures: Record<string, boolean> = {
    'application/pdf': file.buffer.subarray(0, 5).toString() === '%PDF-',
    'image/png': file.buffer.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])),
    'image/jpeg': file.buffer[0] === 0xff && file.buffer[1] === 0xd8 && file.buffer[2] === 0xff,
    'application/msword': file.buffer.subarray(0, 8).equals(Buffer.from([208, 207, 17, 224, 161, 177, 26, 225])),
    'application/vnd.openxmlformats-officedocument.wordprocessingml.document': file.buffer.subarray(0, 4).equals(Buffer.from([80, 75, 3, 4]))
  };
  if (!signatures[contentType]) throw Object.assign(new Error('The document content does not match its file type'), { statusCode: 400 });
  const stream = supplierDocumentBucket().openUploadStream(path.basename(file.originalname), {
    metadata: { supplierId, type, contentType }
  });
  try {
    await new Promise<void>((resolve, reject) => {
      stream.once('error', reject);
      stream.once('finish', resolve);
      stream.end(file.buffer);
    });
  } catch (error) {
    await stream.abort().catch(() => undefined);
    throw error;
  }
  return {
    fileUrl: `/api/admin/suppliers/${supplierId}/documents/${type}`,
    fileName: path.basename(file.originalname), uploadedAt: new Date(),
    storageId: stream.id.toString(), contentType
  };
};

export const discardSupplierDocument = async (storageId: string) => {
  await supplierDocumentBucket().delete(new mongoose.Types.ObjectId(storageId));
};

// Older onboarding stored hashes in uploads/temp but saved links without /temp.
export const readLegacySupplierDocument = async (fileUrl: string): Promise<Buffer | null> => {
  let relative: string;
  try {
    const pathname = new URL(fileUrl, 'http://localhost').pathname;
    const index = pathname.indexOf('/uploads/');
    if (index < 0) return null;
    relative = decodeURIComponent(pathname.slice(index + '/uploads/'.length));
  } catch { return null; }
  const filename = relative.startsWith('temp/') ? relative.slice(5) : relative;
  if (!filename || filename === '.' || filename === '..' || /[\\/\u0000]/.test(filename)) return null;
  for (const candidate of [path.join(uploadDir, 'temp', filename), path.join(uploadDir, filename)]) {
    try {
      const stat = await fs.promises.stat(candidate);
      if (!stat.isFile() || stat.size > 5 * 1024 * 1024) continue;
      return await fs.promises.readFile(candidate);
    } catch (error: any) {
      if (error.code !== 'ENOENT') throw error;
    }
  }
  return null;
};

// Multer instance for documents (uses local storage)
export const upload = multer({
  storage: localStorage,
  fileFilter: documentFilter,
  limits: {
    fileSize: 5 * 1024 * 1024 // 5MB limit
  }
});
