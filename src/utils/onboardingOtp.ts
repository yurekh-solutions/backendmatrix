import crypto from 'crypto';
import jwt from 'jsonwebtoken';

// Values are derived from JWT_SECRET with purpose separation so onboarding
// OTP hashes and verification tokens can never be used as login tokens.
const baseSecret = process.env.JWT_SECRET || 'your_super_secret_jwt_key';
const OTP_PEPPER = crypto.createHmac('sha256', baseSecret).update('supplier-onboarding-otp').digest('hex');
const VERIFICATION_TOKEN_SECRET = crypto.createHmac('sha256', baseSecret).update('supplier-onboarding-verified').digest('hex');

export const OTP_TTL_MS = 10 * 60 * 1000;
export const OTP_RESEND_COOLDOWN_MS = 60 * 1000;
export const OTP_WINDOW_MS = 15 * 60 * 1000;
export const OTP_MAX_PER_WINDOW = 5;
export const OTP_MAX_ATTEMPTS = 5;
export const OTP_TOKEN_TTL = '30m';

export const generateOtp = () => String(crypto.randomInt(0, 1000000)).padStart(6, '0');

export const hashOtp = (email: string, otp: string) =>
  crypto.createHmac('sha256', OTP_PEPPER).update(`${email.trim().toLowerCase()}:${otp}`).digest('hex');

export const verifyOtpHash = (email: string, otp: string, hash?: string) => {
  const expected = Buffer.from(hashOtp(email, otp), 'hex');
  const actual = Buffer.from(hash || '', 'hex');
  return expected.length === actual.length && crypto.timingSafeEqual(expected, actual);
};

export const issueEmailVerificationToken = (email: string) =>
  jwt.sign(
    { email: email.trim().toLowerCase(), purpose: 'supplier-onboarding-email' },
    VERIFICATION_TOKEN_SECRET,
    { expiresIn: OTP_TOKEN_TTL }
  );

export const verifyEmailVerificationToken = (token?: string, email?: string) => {
  if (!token || !email) return false;
  try {
    const payload = jwt.verify(token, VERIFICATION_TOKEN_SECRET) as any;
    return payload?.purpose === 'supplier-onboarding-email' &&
      typeof payload.email === 'string' &&
      payload.email === email.trim().toLowerCase();
  } catch {
    return false;
  }
};
