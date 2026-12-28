import mongoose, { Document, Schema } from 'mongoose';

export interface IOnboardingOtp extends Document {
  email: string;
  otpHash: string;
  expiresAt: Date;
  attempts: number;
  lastSentAt: Date;
  windowStartedAt: Date;
  windowCount: number;
  createdAt: Date;
  updatedAt: Date;
}

// One active onboarding OTP per email address. The code itself is stored
// only as an HMAC hash; the plain value exists only in the outgoing email.
const onboardingOtpSchema = new Schema<IOnboardingOtp>({
  email: {
    type: String,
    required: true,
    unique: true,
    lowercase: true,
    trim: true
  },
  otpHash: {
    type: String,
    required: true
  },
  expiresAt: {
    type: Date,
    required: true
  },
  attempts: {
    type: Number,
    default: 0
  },
  lastSentAt: {
    type: Date,
    required: true
  },
  windowStartedAt: {
    type: Date,
    required: true
  },
  windowCount: {
    type: Number,
    default: 1
  }
}, {
  timestamps: true
});

// Expired records are removed automatically by MongoDB.
onboardingOtpSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

export default mongoose.model<IOnboardingOtp>('OnboardingOtp', onboardingOtpSchema);
