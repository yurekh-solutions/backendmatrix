import mongoose, { Document, Schema } from 'mongoose';

export type SupplierEntityType = 'proprietorship' | 'llp' | 'private_limited';
export type SupplierRejectionStep = 'company' | 'business' | 'documents';

export interface ISupplier extends Document {
  // Basic Information
  companyName: string;
  email: string;
  emailVerified?: boolean;
  phone: string;
  contactPerson: string;
  businessType: 'business' | 'individual';
  entityType?: SupplierEntityType;
  logo?: string; // Company logo URL (stored in Cloudinary)
  
  // Address
  address: {
    street: string;
    city: string;
    state: string;
    pincode: string;
    country: string;
  };
  
  // Documents
  documents: {
    gst?: {
      fileUrl: string;
      fileName: string;
      uploadedAt: Date;
      storageId?: string;
      contentType?: string;
    };
    cin?: {
      fileUrl: string;
      fileName: string;
      uploadedAt: Date;
      storageId?: string;
      contentType?: string;
    };
    pan: {
      fileUrl: string;
      fileName: string;
      uploadedAt: Date;
      storageId?: string;
      contentType?: string;
    };
    bankProof?: {
      fileUrl: string;
      fileName: string;
      uploadedAt: Date;
      storageId?: string;
      contentType?: string;
    };
    businessLicense?: {
      fileUrl: string;
      fileName: string;
      uploadedAt: Date;
      storageId?: string;
      contentType?: string;
    };
    aadhaar?: {
      fileUrl: string;
      fileName: string;
      uploadedAt: Date;
      storageId?: string;
      contentType?: string;
    };
    udyam?: {
      fileUrl: string;
      fileName: string;
      uploadedAt: Date;
      storageId?: string;
      contentType?: string;
    };
    addressProof?: {
      fileUrl: string;
      fileName: string;
      uploadedAt: Date;
      storageId?: string;
      contentType?: string;
    };
    shopLicense?: {
      fileUrl: string;
      fileName: string;
      uploadedAt: Date;
      storageId?: string;
      contentType?: string;
    };
    incorporationCertificate?: {
      fileUrl: string;
      fileName: string;
      uploadedAt: Date;
      storageId?: string;
      contentType?: string;
    };
    llpAgreement?: {
      fileUrl: string;
      fileName: string;
      uploadedAt: Date;
      storageId?: string;
      contentType?: string;
    };
    partnerDocs?: {
      fileUrl: string;
      fileName: string;
      uploadedAt: Date;
      storageId?: string;
      contentType?: string;
    };
    partnerResolution?: {
      fileUrl: string;
      fileName: string;
      uploadedAt: Date;
      storageId?: string;
      contentType?: string;
    };
    partnerList?: {
      fileUrl: string;
      fileName: string;
      uploadedAt: Date;
      storageId?: string;
      contentType?: string;
    };
    moaAoa?: {
      fileUrl: string;
      fileName: string;
      uploadedAt: Date;
      storageId?: string;
      contentType?: string;
    };
    directorDocs?: {
      fileUrl: string;
      fileName: string;
      uploadedAt: Date;
      storageId?: string;
      contentType?: string;
    };
    boardResolution?: {
      fileUrl: string;
      fileName: string;
      uploadedAt: Date;
      storageId?: string;
      contentType?: string;
    };
    shareholderList?: {
      fileUrl: string;
      fileName: string;
      uploadedAt: Date;
      storageId?: string;
      contentType?: string;
    };
  };
  
  // Business Details
  businessDescription: string;
  productsOffered: string[];
  yearsInBusiness: number;
  
  // Automation Suite Settings
  automationSettings?: {
    autoReplyEnabled: boolean;
    leadScoringEnabled: boolean;
    orderAutomationEnabled: boolean;
    inventoryTrackingEnabled: boolean;
    priceOptimizerEnabled: boolean;
  };
  
  // Status & Review
  status: 'pending' | 'approved' | 'rejected';
  rejectionReason?: string;
  rejectedStep?: SupplierRejectionStep;
  reviewedBy?: mongoose.Types.ObjectId;
  reviewedAt?: Date;
  
  // Supplier Credentials (created after approval)
  password?: string;
  isActive: boolean;
  
  // Password Reset
  passwordResetToken?: string;
  passwordResetTokenExpiry?: Date;
  
  // Timestamps
  submittedAt: Date;
  lastModified: Date;
}

const supplierSchema = new Schema<ISupplier>({
  companyName: {
    type: String,
    required: true,
    trim: true
  },
  email: {
    type: String,
    required: true,
    unique: true,
    lowercase: true,
    trim: true
  },
  emailVerified: {
    type: Boolean,
    default: false
  },
  phone: {
    type: String,
    required: true
  },
  contactPerson: {
    type: String,
    required: true
  },
  businessType: {
    type: String,
    enum: ['business', 'individual'],
    required: true
  },
  entityType: {
    type: String,
    enum: ['proprietorship', 'llp', 'private_limited']
  },
  logo: {
    type: String
  },
  address: {
    street: { type: String, required: true },
    city: { type: String, required: true },
    state: { type: String, required: true },
    pincode: { type: String, required: true },
    country: { type: String, default: 'India' }
  },
  documents: {
    gst: {
      fileUrl: String,
      fileName: String,
      uploadedAt: Date,
      storageId: String,
      contentType: String
    },
    cin: {
      fileUrl: String,
      fileName: String,
      uploadedAt: Date,
      storageId: String,
      contentType: String
    },
    pan: {
      fileUrl: { type: String, required: true },
      fileName: { type: String, required: true },
      uploadedAt: { type: Date, default: Date.now },
      storageId: String,
      contentType: String
    },
    bankProof: {
      fileUrl: String,
      fileName: String,
      uploadedAt: Date,
      storageId: String,
      contentType: String
    },
    businessLicense: {
      fileUrl: String,
      fileName: String,
      uploadedAt: Date,
      storageId: String,
      contentType: String
    },
    aadhaar: {
      fileUrl: String,
      fileName: String,
      uploadedAt: Date,
      storageId: String,
      contentType: String
    },
    udyam: {
      fileUrl: String,
      fileName: String,
      uploadedAt: Date,
      storageId: String,
      contentType: String
    },
    addressProof: {
      fileUrl: String,
      fileName: String,
      uploadedAt: Date,
      storageId: String,
      contentType: String
    },
    shopLicense: {
      fileUrl: String,
      fileName: String,
      uploadedAt: Date,
      storageId: String,
      contentType: String
    },
    incorporationCertificate: {
      fileUrl: String,
      fileName: String,
      uploadedAt: Date,
      storageId: String,
      contentType: String
    },
    llpAgreement: {
      fileUrl: String,
      fileName: String,
      uploadedAt: Date,
      storageId: String,
      contentType: String
    },
    partnerDocs: {
      fileUrl: String,
      fileName: String,
      uploadedAt: Date,
      storageId: String,
      contentType: String
    },
    partnerResolution: {
      fileUrl: String,
      fileName: String,
      uploadedAt: Date,
      storageId: String,
      contentType: String
    },
    partnerList: {
      fileUrl: String,
      fileName: String,
      uploadedAt: Date,
      storageId: String,
      contentType: String
    },
    moaAoa: {
      fileUrl: String,
      fileName: String,
      uploadedAt: Date,
      storageId: String,
      contentType: String
    },
    directorDocs: {
      fileUrl: String,
      fileName: String,
      uploadedAt: Date,
      storageId: String,
      contentType: String
    },
    boardResolution: {
      fileUrl: String,
      fileName: String,
      uploadedAt: Date,
      storageId: String,
      contentType: String
    },
    shareholderList: {
      fileUrl: String,
      fileName: String,
      uploadedAt: Date,
      storageId: String,
      contentType: String
    }
  },
  businessDescription: {
    type: String,
    required: true
  },
  productsOffered: [{
    type: String
  }],
  yearsInBusiness: {
    type: Number,
    required: true,
    min: 0
  },
  automationSettings: {
    autoReplyEnabled: { type: Boolean, default: false },
    leadScoringEnabled: { type: Boolean, default: false },
    orderAutomationEnabled: { type: Boolean, default: false },
    inventoryTrackingEnabled: { type: Boolean, default: false },
    priceOptimizerEnabled: { type: Boolean, default: false }
  },
  status: {
    type: String,
    enum: ['pending', 'approved', 'rejected'],
    default: 'pending'
  },
  rejectionReason: {
    type: String
  },
  rejectedStep: {
    type: String,
    enum: ['company', 'business', 'documents']
  },
  reviewedBy: {
    type: Schema.Types.ObjectId,
    ref: 'Admin'
  },
  reviewedAt: {
    type: Date
  },
  password: {
    type: String
  },
  isActive: {
    type: Boolean,
    default: true
  },
  passwordResetToken: {
    type: String,
    sparse: true
  },
  passwordResetTokenExpiry: {
    type: Date
  },
  submittedAt: {
    type: Date,
    default: Date.now
  },
  lastModified: {
    type: Date,
    default: Date.now
  }
}, {
  timestamps: true
});

// Index for faster queries
// Note: email index is automatically created by unique: true
supplierSchema.index({ status: 1 });

export default mongoose.model<ISupplier>('Supplier', supplierSchema);
