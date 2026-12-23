/**
 * Transactional email notifications for buyers, suppliers and the RitzYard admin team.
 *
 * Every function here is fire-and-forget: it never throws and never blocks the API response.
 * Privacy-by-design: buyer emails never contain supplier contact details, and supplier
 * emails never contain buyer contact details - both sides talk through RitzYard chat.
 */
import { sendEmail } from '../config/email';
import { notificationEmailTemplate, escapeHtml } from './emailTemplates';
import Supplier from '../models/Supplier';
import RFQ from '../models/RFQ';
import MaterialInquiry from '../models/MaterialInquiry';

const BUYER_URL = (process.env.BUYER_PORTAL_URL || 'https://ritzyard.com').replace(/\/$/, '');
const SUPPLIER_URL = (process.env.SUPPLIER_PORTAL_URL || 'https://ritzyardseller.com').replace(/\/$/, '');
const ADMIN_URL = (process.env.ADMIN_PANEL_URL || 'https://admin.ritzyard.com').replace(/\/$/, '');

const adminRecipients = () =>
  (process.env.ADMIN_NOTIFY_EMAIL || '')
    .split(',')
    .map((e) => e.trim())
    .filter(Boolean);

const run = (label: string, task: () => Promise<unknown>) => {
  task().catch((err) => console.error(`⚠️  Email notification "${label}" failed (non-blocking):`, err?.message || err));
};

const send = (to: string | undefined, subject: string, html: string) => (to ? sendEmail(to, subject, html) : Promise.resolve(false));

const notifyAdmins = async (subject: string, html: string) => {
  for (const to of adminRecipients()) await sendEmail(to, subject, html);
};

const formatINR = (amount?: number, currency = 'INR') =>
  typeof amount === 'number' && !Number.isNaN(amount)
    ? `${currency === 'INR' ? '₹' : `${currency} `}${amount.toLocaleString('en-IN')}`
    : undefined;

const orderRef = (order: any) => `ORD-${String(order._id).slice(-8).toUpperCase()}`;

const getSupplier = async (supplierId: any) => {
  if (!supplierId) return null;
  if (supplierId.email) return supplierId;
  return Supplier.findById(supplierId).select('email companyName contactPerson');
};

const firstName = (name?: string) => (name || '').trim() || 'there';

const STATUS_LABELS: Record<string, string> = {
  new: 'Received',
  pending: 'Pending review',
  under_review: 'Under review',
  quoted: 'Quote received',
  negotiating: 'In negotiation',
  accepted: 'Accepted',
  rejected: 'Not approved',
  completed: 'Completed',
  cancelled: 'Cancelled',
  confirmed: 'Confirmed',
  processing: 'Processing',
  shipped: 'Shipped',
  delivered: 'Delivered',
};
const statusLabel = (status?: string) => STATUS_LABELS[status || ''] || status || '';

// ───────────────────────────── RFQ ─────────────────────────────

export const notifyRFQSubmitted = (rfqs: any[]) =>
  run('rfq-submitted', async () => {
    const first = rfqs[0];
    if (!first) return;
    const items = rfqs.map((r) => `${r.productName} – ${r.quantity} ${r.unit || ''}`.trim()).join(', ');

    await send(
      first.email,
      `RFQ received – ${first.inquiryNumber}`,
      notificationEmailTemplate({
        title: 'RFQ received',
        tone: 'success',
        greeting: `Hi ${firstName(first.customerName)},`,
        intro:
          'Thank you for your request for quotation. Our team is reviewing it and will match you with verified suppliers shortly. Keep your RFQ number handy to track progress.',
        details: [
          ['RFQ number', first.inquiryNumber],
          ['Products', items],
          ['Company', first.company],
          ['Delivery location', first.deliveryLocation],
        ],
        ctaText: 'Track your RFQ',
        ctaUrl: `${BUYER_URL}/track-inquiry`,
      })
    );

    await notifyAdmins(
      `New RFQ ${first.inquiryNumber} from ${first.customerName}`,
      notificationEmailTemplate({
        title: 'New RFQ',
        intro: `A new RFQ with <strong>${rfqs.length}</strong> product(s) is waiting for review.`,
        details: [
          ['RFQ number', first.inquiryNumber],
          ['Buyer', first.customerName],
          ['Company', first.company],
          ['Email', first.email],
          ['Phone', first.phone],
          ['Products', items],
          ['Delivery location', first.deliveryLocation],
        ],
        ctaText: 'Open admin panel',
        ctaUrl: ADMIN_URL,
        footerText: 'Internal RitzYard admin notification.',
      })
    );
  });

export const notifyRFQApproved = (rfq: any) =>
  run('rfq-approved', () =>
    send(
      rfq.email,
      `Your RFQ ${rfq.inquiryNumber} has been approved`,
      notificationEmailTemplate({
        title: 'RFQ approved',
        tone: 'success',
        greeting: `Hi ${firstName(rfq.customerName)},`,
        intro:
          'Good news! Your RFQ has been approved and shared with matching verified suppliers. You will be notified as soon as quotes arrive.',
        details: [
          ['RFQ number', rfq.inquiryNumber],
          ['Product', rfq.productName],
          ['Quantity', `${rfq.quantity} ${rfq.unit || ''}`.trim()],
          ['Delivery location', rfq.deliveryLocation],
        ],
        ctaText: 'Track your RFQ',
        ctaUrl: `${BUYER_URL}/track-inquiry`,
      })
    )
  );

export const notifyRFQRejected = (rfq: any, reason?: string) =>
  run('rfq-rejected', () =>
    send(
      rfq.email,
      `Update on your RFQ ${rfq.inquiryNumber}`,
      notificationEmailTemplate({
        title: 'RFQ update',
        tone: 'warning',
        greeting: `Hi ${firstName(rfq.customerName)},`,
        intro:
          'Thank you for your RFQ. Unfortunately we are unable to process this request right now. You are welcome to submit a new RFQ with updated details.',
        details: [
          ['RFQ number', rfq.inquiryNumber],
          ['Product', rfq.productName],
        ],
        note: reason,
        noteLabel: 'Reason',
        ctaText: 'Submit a new RFQ',
        ctaUrl: `${BUYER_URL}/rfq`,
      })
    )
  );

export const notifyRFQSupplierQuoted = (rfq: any, supplierName?: string) =>
  run('rfq-supplier-quoted', () =>
    notifyAdmins(
      `Supplier quote on RFQ ${rfq.inquiryNumber}`,
      notificationEmailTemplate({
        title: 'Supplier quote',
        intro: 'A supplier has responded to an assigned RFQ. Review it in the admin panel before sharing with the buyer.',
        details: [
          ['RFQ number', rfq.inquiryNumber],
          ['Product', rfq.productName],
          ['Supplier', supplierName],
          ['Quoted price', formatINR(rfq.supplierResponse?.quotedPrice)],
        ],
        ctaText: 'Open admin panel',
        ctaUrl: ADMIN_URL,
        footerText: 'Internal RitzYard admin notification.',
      })
    )
  );

// ───────────────────────── Material Inquiry ─────────────────────────

const materialsSummary = (inquiry: any) =>
  (inquiry.materials || []).map((m: any) => `${m.materialName} – ${m.quantity} ${m.unit || ''}`.trim()).join(', ');

export const notifyInquirySubmitted = (inquiry: any) =>
  run('inquiry-submitted', async () => {
    await send(
      inquiry.email,
      `Inquiry received – ${inquiry.inquiryNumber}`,
      notificationEmailTemplate({
        title: 'Inquiry received',
        tone: 'success',
        greeting: `Hi ${firstName(inquiry.customerName)},`,
        intro:
          'Thank you for your material inquiry. We are matching it with verified suppliers and will share the best quotes with you soon.',
        details: [
          ['Inquiry number', inquiry.inquiryNumber],
          ['Materials', materialsSummary(inquiry)],
          ['Delivery location', inquiry.deliveryLocation],
          ['Estimated value', formatINR(inquiry.totalEstimatedValue)],
        ],
        ctaText: 'Track your inquiry',
        ctaUrl: `${BUYER_URL}/track-inquiry`,
      })
    );

    await notifyAdmins(
      `New material inquiry ${inquiry.inquiryNumber} from ${inquiry.customerName}`,
      notificationEmailTemplate({
        title: 'New inquiry',
        intro: 'A new material inquiry has been submitted.',
        details: [
          ['Inquiry number', inquiry.inquiryNumber],
          ['Buyer', inquiry.customerName],
          ['Company', inquiry.companyName],
          ['Email', inquiry.email],
          ['Phone', inquiry.phone],
          ['Materials', materialsSummary(inquiry)],
          ['Delivery location', inquiry.deliveryLocation],
          ['Estimated value', formatINR(inquiry.totalEstimatedValue)],
        ],
        ctaText: 'Open admin panel',
        ctaUrl: ADMIN_URL,
        footerText: 'Internal RitzYard admin notification.',
      })
    );
  });

const INQUIRY_STATUS_MESSAGES: Record<string, { intro: string; tone: 'success' | 'info' | 'warning' }> = {
  under_review: { intro: 'Our team has started reviewing your inquiry and is reaching out to matching suppliers.', tone: 'info' },
  quoted: { intro: 'Your inquiry has received a quote from a verified RitzYard supplier.', tone: 'success' },
  negotiating: { intro: 'We are negotiating the best price and terms with suppliers on your behalf.', tone: 'info' },
  accepted: { intro: 'A supplier quote for your inquiry has been accepted. Our team will contact you with the next steps.', tone: 'success' },
  rejected: { intro: 'Unfortunately we are unable to fulfil this inquiry right now. You are welcome to submit a new one.', tone: 'warning' },
  completed: { intro: 'Your inquiry has been completed and converted to an order.', tone: 'success' },
  cancelled: { intro: 'Your inquiry has been cancelled. Contact us if this was unexpected.', tone: 'warning' },
};

export const notifyInquiryStatusChanged = (inquiry: any, previousStatus?: string) =>
  run('inquiry-status', async () => {
    if (!inquiry.status || inquiry.status === previousStatus) return;
    const msg = INQUIRY_STATUS_MESSAGES[inquiry.status];
    if (!msg) return;

    await send(
      inquiry.email,
      `Inquiry ${inquiry.inquiryNumber}: ${statusLabel(inquiry.status)}`,
      notificationEmailTemplate({
        title: statusLabel(inquiry.status),
        tone: msg.tone,
        greeting: `Hi ${firstName(inquiry.customerName)},`,
        intro: msg.intro,
        details: [
          ['Inquiry number', inquiry.inquiryNumber],
          ['Materials', materialsSummary(inquiry)],
          ['Status', statusLabel(inquiry.status)],
        ],
        note: inquiry.adminNotes,
        noteLabel: 'Message from RitzYard',
        ctaText: inquiry.status === 'rejected' ? 'Submit a new inquiry' : 'Track your inquiry',
        ctaUrl: inquiry.status === 'rejected' ? `${BUYER_URL}/inquiry` : `${BUYER_URL}/track-inquiry`,
      })
    );
  });

export const notifyInquiryQuoteAdded = (inquiry: any, quote: any) =>
  run('inquiry-quote', () =>
    send(
      inquiry.email,
      `New quote for inquiry ${inquiry.inquiryNumber}`,
      notificationEmailTemplate({
        title: 'Quote received',
        tone: 'success',
        greeting: `Hi ${firstName(inquiry.customerName)},`,
        intro: 'A verified RitzYard supplier has sent a quote for your inquiry.',
        details: [
          ['Inquiry number', inquiry.inquiryNumber],
          ['Materials', materialsSummary(inquiry)],
          ['Quoted price', formatINR(Number(quote?.quotedPrice))],
          ['Valid until', quote?.validUntil ? new Date(quote.validUntil).toLocaleDateString('en-IN') : undefined],
        ],
        ctaText: 'View your inquiry',
        ctaUrl: `${BUYER_URL}/track-inquiry`,
      })
    )
  );

/** Admin approved a supplier quote submitted on a routed lead. Lead emails are masked, so resolve the real buyer. */
export const notifyLeadQuoteApproved = (lead: any) =>
  run('lead-quote-approved', async () => {
    const ref = lead.inquiryRef;
    if (!ref) return;
    const source: any =
      (await MaterialInquiry.findOne({ inquiryNumber: ref }).lean<any>()) || (await RFQ.findOne({ inquiryNumber: ref }).lean<any>());
    if (!source?.email) return;

    await send(
      source.email,
      `New quote for ${ref}`,
      notificationEmailTemplate({
        title: 'Quote received',
        tone: 'success',
        greeting: `Hi ${firstName(source.customerName)},`,
        intro: 'A verified RitzYard supplier has sent a quote for your request.',
        details: [
          ['Reference', ref],
          ['Quoted price', formatINR(lead.quotedPrice)],
        ],
        note: lead.quoteMessage,
        noteLabel: 'Supplier message',
        ctaText: 'View your request',
        ctaUrl: `${BUYER_URL}/track-inquiry`,
      })
    );
  });

// ───────────────────────────── Supplier ─────────────────────────────

export const notifySupplierApplicationReceived = (supplier: any, isReapplication = false) =>
  run('supplier-application', async () => {
    await send(
      supplier.email,
      'RitzYard supplier application received',
      notificationEmailTemplate({
        title: isReapplication ? 'Application resubmitted' : 'Application received',
        tone: 'success',
        greeting: `Hi ${supplier.contactPerson || supplier.companyName},`,
        intro: `Thank you for applying to sell on RitzYard. Our team will verify the details of <strong>${escapeHtml(
          supplier.companyName
        )}</strong> and email you once a decision is made, usually within 24–48 hours.`,
        details: [
          ['Company', supplier.companyName],
          ['Registered email', supplier.email],
          ['Status', 'Pending review'],
        ],
        ctaText: 'Check application status',
        ctaUrl: `${SUPPLIER_URL}/status`,
      })
    );

    await notifyAdmins(
      `${isReapplication ? 'Supplier reapplication' : 'New supplier application'}: ${supplier.companyName}`,
      notificationEmailTemplate({
        title: 'Supplier application',
        intro: 'A supplier application is waiting for approval.',
        details: [
          ['Company', supplier.companyName],
          ['Contact person', supplier.contactPerson],
          ['Email', supplier.email],
          ['Phone', supplier.phone],
          ['Business type', supplier.businessType],
          ['Status', statusLabel(supplier.status) || 'Pending review'],
        ],
        footerText: 'Internal RitzYard admin notification.',
      })
    );
  });

export const notifySupplierNewLead = (
  supplier: { email?: string; companyName?: string },
  inquiry: { inquiryNumber: string; deliveryLocation: string; materials: Array<{ materialName: string; quantity: number; unit: string }> }
) =>
  run('supplier-new-lead', () =>
    send(
      supplier.email,
      `New buyer inquiry ${inquiry.inquiryNumber} matches your products`,
      notificationEmailTemplate({
        title: 'New buyer inquiry',
        greeting: `Hi ${supplier.companyName || 'there'},`,
        intro: 'A verified buyer is looking for materials you supply. Sign in to your dashboard to view the inquiry and send your best quote.',
        details: [
          ['Inquiry number', inquiry.inquiryNumber],
          ['Materials', inquiry.materials.map((m) => `${m.materialName} – ${m.quantity} ${m.unit}`).join(', ')],
          ['Delivery location', inquiry.deliveryLocation],
        ],
        ctaText: 'View inquiry',
        ctaUrl: `${SUPPLIER_URL}/products/inquiries`,
      })
    )
  );

// ───────────────────────────── Product ─────────────────────────────

export const notifyProductApproved = (product: any) =>
  run('product-approved', async () => {
    const supplier = await getSupplier(product.supplierId);
    await send(
      supplier?.email,
      `Your product "${product.name}" is now live`,
      notificationEmailTemplate({
        title: 'Product approved',
        tone: 'success',
        greeting: `Hi ${supplier?.companyName || 'there'},`,
        intro: 'Your product has been approved and is now visible to buyers on the RitzYard marketplace.',
        details: [
          ['Product', product.name],
          ['Category', product.category],
        ],
        ctaText: 'Manage your products',
        ctaUrl: `${SUPPLIER_URL}/products`,
      })
    );
  });

export const notifyProductRejected = (product: any, reason?: string) =>
  run('product-rejected', async () => {
    const supplier = await getSupplier(product.supplierId);
    await send(
      supplier?.email,
      `Update on your product "${product.name}"`,
      notificationEmailTemplate({
        title: 'Product not approved',
        tone: 'warning',
        greeting: `Hi ${supplier?.companyName || 'there'},`,
        intro: 'Your product listing could not be approved yet. Please update it and submit again.',
        details: [
          ['Product', product.name],
          ['Category', product.category],
        ],
        note: reason,
        noteLabel: 'Reason',
        ctaText: 'Update your product',
        ctaUrl: `${SUPPLIER_URL}/products`,
      })
    );
  });

// ───────────────────────────── Orders ─────────────────────────────

const orderQuantitySummary = (order: any): string => order.lines?.length
  ? order.lines.map((line: { productName: string; orderedQuantity: number; unit: string }) =>
      `${line.productName}: ${line.orderedQuantity} ${line.unit}`).join('; ')
  : `${order.quantity ?? ''} ${order.unit || ''}`.trim();

export const notifyOrderCreated = (order: any) =>
  run('order-created', async () => {
    const ref = orderRef(order);
    const amount = formatINR(order.totalAmount, order.currency);

    await send(
      order.customerEmail,
      `Order confirmed – ${ref}`,
      notificationEmailTemplate({
        title: 'Order created',
        tone: 'success',
        greeting: `Hi ${firstName(order.customerName)},`,
        intro: 'Your order has been created with a verified RitzYard supplier. We will keep you updated at every step until delivery.',
        details: [
          ['Order', ref],
          ['Product', order.productName],
          ['Quantity', orderQuantitySummary(order)],
          ['Amount', amount],
          ['Delivery address', order.deliveryAddress],
        ],
        ctaText: 'Track your order',
        ctaUrl: `${BUYER_URL}/track/${order._id}`,
      })
    );

    const supplier = await getSupplier(order.supplierId);
    await send(
      supplier?.email,
      `New order ${ref} assigned to you`,
      notificationEmailTemplate({
        title: 'New order',
        tone: 'success',
        greeting: `Hi ${supplier?.companyName || 'there'},`,
        intro: 'RitzYard has assigned a new order to you. Please confirm it and update the status from your dashboard.',
        details: [
          ['Order', ref],
          ['Product', order.productName],
          ['Quantity', orderQuantitySummary(order)],
          ['Amount', amount],
          ['Delivery city', String(order.deliveryAddress || '').split(',')[0]],
        ],
        ctaText: 'Open your orders',
        ctaUrl: `${SUPPLIER_URL}/orders`,
      })
    );
  });

const ORDER_STATUS_MESSAGES: Record<string, { intro: string; tone: 'success' | 'info' | 'warning' }> = {
  confirmed: { intro: 'Your order has been confirmed by the supplier.', tone: 'success' },
  processing: { intro: 'Your order is being prepared for dispatch.', tone: 'info' },
  shipped: { intro: 'Your order has been shipped and is on its way.', tone: 'success' },
  delivered: { intro: 'Your order has been delivered. Thank you for choosing RitzYard!', tone: 'success' },
  cancelled: { intro: 'Your order has been cancelled. Contact us if you have any questions.', tone: 'warning' },
};

export const notifyOrderStatusChanged = (order: any, previousStatus?: string) =>
  run('order-status', async () => {
    if (!order.status || order.status === previousStatus) return;
    const msg = ORDER_STATUS_MESSAGES[order.status];
    if (!msg) return;
    const ref = orderRef(order);

    await send(
      order.customerEmail,
      `Order ${ref}: ${statusLabel(order.status)}`,
      notificationEmailTemplate({
        title: `Order ${statusLabel(order.status).toLowerCase()}`,
        tone: msg.tone,
        greeting: `Hi ${firstName(order.customerName)},`,
        intro: msg.intro,
        details: [
          ['Order', ref],
          ['Product', order.productName],
          ['Quantity', orderQuantitySummary(order)],
          ['Status', statusLabel(order.status)],
          ['Tracking number', order.trackingNumber],
        ],
        ctaText: 'Track your order',
        ctaUrl: `${BUYER_URL}/track/${order._id}`,
      })
    );
  });
