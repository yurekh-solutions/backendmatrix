const BRAND = '#B4532A';
const BRAND_DARK = '#7A3419';

const TONES = {
  success: { accent: '#15803D', bg: '#F0FDF4', border: '#BBF7D0' },
  info: { accent: BRAND, bg: '#FFF7ED', border: '#FED7AA' },
  warning: { accent: '#B91C1C', bg: '#FEF2F2', border: '#FECACA' },
};

export type EmailTone = keyof typeof TONES;

// Escape user-supplied values before placing them in HTML
export const escapeHtml = (value: unknown): string =>
  String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');

export interface NotificationEmailOptions {
  title: string;
  greeting?: string;
  intro: string;
  details?: Array<[string, unknown]>;
  note?: string;
  noteLabel?: string;
  ctaText?: string;
  ctaUrl?: string;
  tone?: EmailTone;
  footerText?: string;
}

/**
 * Shared RitzYard transactional email layout.
 * Inline styles only, so it renders the same in Gmail, Outlook and mobile clients.
 * `intro` may contain trusted HTML; every other value is escaped.
 */
export const notificationEmailTemplate = ({
  title,
  greeting,
  intro,
  details = [],
  note,
  noteLabel = 'Note',
  ctaText,
  ctaUrl,
  tone = 'info',
  footerText = 'You are receiving this email because of your activity on RitzYard.',
}: NotificationEmailOptions) => {
  const t = TONES[tone];
  const rows = details
    .filter(([, value]) => value !== undefined && value !== null && String(value).trim() !== '')
    .map(
      ([label, value]) => `
          <tr>
            <td style="padding:10px 14px;border-bottom:1px solid #F1E7E1;color:#7C6F68;font-size:13px;width:40%;vertical-align:top;">${escapeHtml(label)}</td>
            <td style="padding:10px 14px;border-bottom:1px solid #F1E7E1;color:#2B211C;font-size:14px;font-weight:600;vertical-align:top;">${escapeHtml(value)}</td>
          </tr>`
    )
    .join('');

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${escapeHtml(title)}</title>
</head>
<body style="margin:0;padding:0;background:#F6F1EE;font-family:Arial,Helvetica,sans-serif;color:#2B211C;">
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#F6F1EE;padding:24px 12px;">
    <tr>
      <td align="center">
        <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:600px;background:#FFFFFF;border-radius:14px;overflow:hidden;border:1px solid #EADBD2;">
          <tr>
            <td style="background:${BRAND};background:linear-gradient(135deg,${BRAND} 0%,${BRAND_DARK} 100%);padding:22px 28px;">
              <div style="font-size:22px;font-weight:700;color:#FFFFFF;letter-spacing:0.3px;">RitzYard</div>
              <div style="font-size:12px;color:#FBE3D6;margin-top:2px;">Where Value Meets Velocity</div>
            </td>
          </tr>
          <tr>
            <td style="padding:28px;">
              <div style="display:inline-block;background:${t.bg};border:1px solid ${t.border};color:${t.accent};font-size:12px;font-weight:700;padding:5px 12px;border-radius:999px;text-transform:uppercase;letter-spacing:0.5px;">${escapeHtml(title)}</div>
              ${greeting ? `<p style="font-size:16px;margin:20px 0 6px;">${escapeHtml(greeting)}</p>` : ''}
              <p style="font-size:15px;line-height:1.6;margin:${greeting ? '0' : '20px'} 0 18px;color:#4A3D36;">${intro}</p>
              ${rows ? `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="border:1px solid #F1E7E1;border-radius:10px;border-collapse:separate;overflow:hidden;margin:6px 0 18px;">${rows}</table>` : ''}
              ${note ? `<div style="background:${t.bg};border-left:4px solid ${t.accent};padding:12px 16px;border-radius:6px;margin:0 0 18px;font-size:14px;line-height:1.5;"><strong>${escapeHtml(noteLabel)}:</strong><br>${escapeHtml(note).replace(/\r?\n/g, '<br>')}</div>` : ''}
              ${ctaText && ctaUrl ? `<table role="presentation" cellpadding="0" cellspacing="0" style="margin:8px 0 4px;"><tr><td style="background:${BRAND};border-radius:8px;"><a href="${escapeHtml(ctaUrl)}" style="display:inline-block;padding:12px 26px;color:#FFFFFF;font-size:14px;font-weight:700;text-decoration:none;">${escapeHtml(ctaText)}</a></td></tr></table>` : ''}
              <p style="font-size:13px;line-height:1.6;color:#7C6F68;margin:22px 0 0;">Need help? Reply to this email or write to <a href="mailto:support@ritzyard.ai" style="color:${BRAND};">support@ritzyard.ai</a>.</p>
            </td>
          </tr>
          <tr>
            <td style="background:#FBF7F5;padding:16px 28px;border-top:1px solid #F1E7E1;font-size:11px;line-height:1.6;color:#9A8B83;">
              ${escapeHtml(footerText)}<br>
              &copy; ${new Date().getFullYear()} RitzYard &middot; 01 RR DM Road, Vakola Bridge, Santacruz, Mumbai 400055
            </td>
          </tr>
        </table>
      </td>
    </tr>
  </table>
</body>
</html>`;
};

export const onboardingOtpEmailTemplate = (otp: string, contactPerson?: string) =>
  notificationEmailTemplate({
    title: 'Verify your email',
    tone: 'info',
    greeting: contactPerson ? `Hi ${contactPerson},` : undefined,
    intro: `Use this one-time password to verify your email address and continue your RitzYard seller onboarding. It is valid for 10 minutes.<div style="margin:18px 0 4px;font-size:32px;font-weight:700;letter-spacing:8px;color:${BRAND_DARK};">${escapeHtml(otp)}</div>`,
    note: 'Never share this code with anyone. If you did not request it, you can ignore this email.',
    noteLabel: 'Security note',
    footerText: 'You are receiving this email because an email verification code was requested on RitzYard Seller.',
  });

export const approvalEmailTemplate = (companyName: string, dashboardUrl: string) =>
  notificationEmailTemplate({
    title: 'Application approved',
    tone: 'success',
    greeting: `Congratulations ${companyName}!`,
    intro:
      'Your supplier application has been <strong>approved</strong>. You can now sign in to the RitzYard Supplier Portal to list products, receive buyer inquiries and manage orders.',
    ctaText: 'Sign in to your dashboard',
    ctaUrl: dashboardUrl,
  });

export const rejectionEmailTemplate = (companyName: string, reason: string, reapplyUrl: string, stepLabel?: string) =>
  notificationEmailTemplate({
    title: 'Application needs corrections',
    tone: 'warning',
    greeting: `Dear ${companyName},`,
    intro:
      'Thank you for applying to become a RitzYard supplier partner. Our team reviewed your application and could not approve it in its current form. Your details and uploaded documents are saved — open your application below, fix only what was flagged and resubmit it for review.',
    details: stepLabel ? [['Needs correction in', stepLabel]] : [],
    note: reason,
    noteLabel: 'Reason for rejection',
    ctaText: 'Update and reapply',
    ctaUrl: reapplyUrl,
    footerText: 'You are receiving this email because you applied to sell on RitzYard.',
  });
