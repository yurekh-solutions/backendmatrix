import axios from 'axios';
import https from 'https';
import nodemailer from 'nodemailer';

const BREVO_API_URL = 'https://api.brevo.com/v3/smtp/email';
const brevoAgent = new https.Agent({ rejectUnauthorized: true });

// EMAIL_FROM accepts either "noreply@ritzyard.com" or "RitzYard <noreply@ritzyard.com>"
const getSender = () => {
  const raw = (process.env.EMAIL_FROM || process.env.SMTP_USER || '').trim();
  const match = raw.match(/^(.*)<([^>]+)>$/);
  const name = (match && match[1].trim().replace(/^"|"$/g, '')) || process.env.EMAIL_FROM_NAME || 'RitzYard';
  return { name, email: (match ? match[2] : raw).trim() };
};

const isValidEmail = (value?: string) => !!value && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value.trim());

export const isBrevoEmailConfigured = () =>
  Boolean(process.env.BREVO_API_KEY?.trim() && process.env.EMAIL_FROM?.trim() && isValidEmail(getSender().email));

/**
 * Send a transactional email.
 *
 * Provider order:
 *  1. Brevo HTTP API (BREVO_API_KEY) - works on Render free instances, which block outbound SMTP ports
 *  2. SMTP via nodemailer (SMTP_HOST/SMTP_USER/SMTP_PASS) - local development fallback
 *
 * Never throws; returns true when the provider accepted the message.
 */
export const sendEmail = async (
  to: string,
  subject: string,
  html: string,
  { requireBrevo = false }: { requireBrevo?: boolean } = {},
) => {
  if (requireBrevo && !isBrevoEmailConfigured()) return false;
  if (!isValidEmail(to)) {
    console.warn(`⚠️  Email skipped - invalid recipient: "${to}"`);
    return false;
  }

  const sender = getSender();
  const recipient = to.trim();

  const brevoApiKey = process.env.BREVO_API_KEY?.trim();
  try {
    if (brevoApiKey) {
      if (!sender.email) {
        console.error('❌ Email not sent: set EMAIL_FROM to a sender verified in Brevo');
        return false;
      }

      const { data } = await axios.post(
        BREVO_API_URL,
        {
          sender,
          to: [{ email: recipient }],
          replyTo: { email: process.env.EMAIL_REPLY_TO || sender.email, name: sender.name },
          subject,
          htmlContent: html,
        },
        {
          headers: {
            'api-key': brevoApiKey,
            'content-type': 'application/json',
            accept: 'application/json',
          },
          httpsAgent: brevoAgent,
          maxRedirects: 0,
          timeout: 15000,
        }
      );

      if (requireBrevo) {
        console.log('Brevo accepted a password recovery email');
      } else {
        console.log(`✅ Email sent via Brevo to ${recipient} (${subject}) - id ${data?.messageId || 'n/a'}`);
      }
      return true;
    }

    if (!process.env.SMTP_USER || !process.env.SMTP_PASS) {
      console.warn(`⚠️  Email not sent to ${recipient}: no provider configured (set BREVO_API_KEY + EMAIL_FROM)`);
      return false;
    }

    const transporter = nodemailer.createTransport({
      host: process.env.SMTP_HOST || 'smtp.gmail.com',
      port: parseInt(process.env.SMTP_PORT || '587'),
      secure: process.env.SMTP_PORT === '465',
      auth: {
        user: process.env.SMTP_USER,
        pass: process.env.SMTP_PASS,
      },
    });

    const info = await transporter.sendMail({
      from: `${sender.name} <${sender.email}>`,
      to: recipient,
      subject,
      html,
    });

    console.log(`✅ Email sent via SMTP to ${recipient} (${subject}) - id ${info.messageId}`);
    return true;
  } catch (error: any) {
    if (requireBrevo) {
      const status = error?.response?.status;
      console.error('Brevo rejected a password recovery email or could not be reached.',
        typeof status === 'number' ? `HTTP ${status}` : 'No HTTP response');
      return false;
    }
    const detail = error?.response?.data ? JSON.stringify(error.response.data) : error.message;
    console.error(`❌ Email sending failed to ${recipient} (${subject}):`, detail);
    return false;
  }
};
