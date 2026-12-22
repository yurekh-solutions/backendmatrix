/**
 * Lead matching
 *
 * One rule for every place a buyer request is shown to a supplier:
 * a request belongs to a supplier when the buyer sent it from that
 * supplier's own product page, or when the words in the request
 * overlap with what the supplier actually sells (their listed
 * products first, then the categories they typed at signup).
 *
 * Previously each caller built its own regex and they matched in
 * opposite directions, so a request could be visible on one page and
 * invisible on another.
 */

import mongoose from 'mongoose';
import Product from '../models/Product';
import Supplier from '../models/Supplier';
import RFQ from '../models/RFQ';
import MaterialInquiry from '../models/MaterialInquiry';

// Words that describe quantity or quality, never the material itself.
const STOPWORDS = new Set([
  'materials', 'material', 'products', 'product', 'items', 'item', 'grade', 'grades',
  'premium', 'quality', 'standard', 'bulk', 'quote', 'quotes', 'price', 'pricing',
  'supply', 'supplies', 'supplier', 'general', 'other', 'with', 'from', 'and', 'for',
  'the', 'any', 'best', 'new',
]);

/** Only recent requests are offered by text match; linked requests always stay visible. */
const RECENT_WINDOW_DAYS = 90;
const CANDIDATE_LIMIT = 300;

const MIN_STEM_LENGTH = 4;

const normalize = (value: unknown): string =>
  String(value ?? '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();

/** Meaningful words of a phrase: "Premium Plywood BWP Grade" -> ["plywood", "bwp"]. */
const phraseTokens = (value: unknown): string[] =>
  [...new Set(normalize(value).split(' ').filter(word => word.length > 2 && !STOPWORDS.has(word)))];

const stemsOverlap = (left: string, right: string): boolean =>
  left === right ||
  (left.length >= MIN_STEM_LENGTH && right.length >= MIN_STEM_LENGTH &&
    (left.includes(right) || right.includes(left)));

export interface MatchContext {
  /** Phrases this supplier is known by, used to explain the match back to them. */
  phrases: string[];
  /** Pre-computed words across all of those phrases. */
  tokens: string[];
}

export interface MatchResult {
  matched: boolean;
  /** Words from the buyer request that matched. */
  words: string[];
  /** Supplier phrases that caused the match, for "Why you?" copy and tags. */
  categories: string[];
}

/**
 * Build a match context from data the caller already has, so bulk callers
 * can load suppliers and products in two queries instead of one per supplier.
 */
export const buildMatchContext = (
  productsOffered: unknown[] | undefined,
  products: Array<{ name?: string; category?: string; subcategory?: string }> | undefined
): MatchContext => {
  const phrases = [
    ...(products || []).map(p => p.category),
    ...(products || []).map(p => p.name),
    ...(products || []).map(p => p.subcategory),
    ...(productsOffered || []),
  ].map(normalize).filter(Boolean);
  return { phrases, tokens: [...new Set(phrases.flatMap(phraseTokens))] };
};

/** Context for one supplier, or null when the supplier cannot receive leads. */
export const loadSupplierMatchContext = async (supplierId: unknown): Promise<MatchContext | null> => {
  const id = String(supplierId ?? '');
  if (!id || !mongoose.isValidObjectId(id)) return null;
  const [supplier, products] = await Promise.all([
    Supplier.findById(id).select('productsOffered status').lean(),
    Product.find({ supplierId: id, status: 'active' }).select('name category subcategory').lean(),
  ]);
  if (!supplier || supplier.status !== 'approved') return null;
  return buildMatchContext(supplier.productsOffered, products);
};

/** Does this supplier sell what the request asks for? */
export const matchRequest = (context: MatchContext, requestPhrases: unknown[]): MatchResult => {
  const words = [...new Set((requestPhrases || []).flatMap(phraseTokens))];
  if (!words.length || !context.tokens.length) return { matched: false, words: [], categories: [] };
  const hits = words.filter(word => context.tokens.some(token => stemsOverlap(word, token)));
  if (!hits.length) return { matched: false, words: [], categories: [] };
  const categories = [...new Set(
    context.phrases.filter(phrase => phraseTokens(phrase).some(token => hits.some(hit => stemsOverlap(hit, token))))
  )].slice(0, 3);
  return { matched: true, words: hits, categories };
};

export const matchRfq = (context: MatchContext, rfq: { productCategory?: string; productName?: string }): MatchResult =>
  matchRequest(context, [rfq?.productCategory, rfq?.productName]);

export const matchMaterialInquiry = (
  context: MatchContext,
  inquiry: { materials?: Array<{ category?: string; materialName?: string }> }
): MatchResult =>
  matchRequest(context, (inquiry?.materials || []).flatMap(m => [m.category, m.materialName]));

/** True when the buyer sent the request straight from this supplier's product page. */
export const isLinkedToSupplier = (doc: any, supplierId: string): boolean => {
  const id = String(supplierId);
  if (String(doc?.sourceSupplierId ?? '') === id) return true;
  return Array.isArray(doc?.linkedSupplierIds) &&
    doc.linkedSupplierIds.some((value: unknown) => String(value) === id);
};

const dedupeById = <T extends { _id: unknown }>(docs: T[]): T[] =>
  [...new Map(docs.map(doc => [String(doc._id), doc])).values()];

const recentWindow = () => new Date(Date.now() - RECENT_WINDOW_DAYS * 86400000);

/** Requests linked to this supplier, plus everything asked for recently. */
export const rfqCandidates = async (supplierId: string) => {
  const [linked, recent] = await Promise.all([
    RFQ.find({ sourceSupplierId: supplierId }).sort({ createdAt: -1 }).limit(CANDIDATE_LIMIT).lean(),
    RFQ.find({ createdAt: { $gte: recentWindow() } }).sort({ createdAt: -1 }).limit(CANDIDATE_LIMIT).lean(),
  ]);
  return dedupeById([...linked, ...recent]);
};

export const materialInquiryCandidates = async (supplierId: string) => {
  const [linked, recent] = await Promise.all([
    MaterialInquiry.find({ linkedSupplierIds: supplierId }).sort({ createdAt: -1 }).limit(CANDIDATE_LIMIT).lean(),
    MaterialInquiry.find({ createdAt: { $gte: recentWindow() } }).sort({ createdAt: -1 }).limit(CANDIDATE_LIMIT).lean(),
  ]);
  return dedupeById([...linked, ...recent]);
};

export interface ProductLink {
  productId: string;
  supplierId: string;
  category: string;
}

export interface ProductLinkLookup {
  /** Link for one buyer line item, by catalogue id first then by product name. */
  find: (item: { productId?: unknown; productName?: unknown; materialName?: unknown }) => ProductLink | undefined;
}

const escapeRegex = (value: string): string => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * Work out which supplier lists each product the buyer mentioned.
 * Buyers may send a database id, a catalogue id from the static product
 * list, or only a name, so all three are tried. Anything unknown simply
 * returns no link and the request falls back to word matching.
 */
export const resolveProductLinks = async (
  items: Array<{ productId?: unknown; productName?: unknown; materialName?: unknown }>
): Promise<ProductLinkLookup> => {
  const ids = [...new Set((items || [])
    .map(item => String(item?.productId ?? '').trim())
    .filter(id => mongoose.isValidObjectId(id)))];
  const names = [...new Set((items || [])
    .map(item => normalize(item?.productName ?? item?.materialName))
    .filter(Boolean))];

  const empty: ProductLinkLookup = { find: () => undefined };
  if (!ids.length && !names.length) return empty;

  const products = await Product.find({
    status: 'active',
    $or: [
      ...(ids.length ? [{ _id: { $in: ids.map(id => new mongoose.Types.ObjectId(id)) } }] : []),
      ...(names.length ? [{ name: { $regex: `^(${names.map(escapeRegex).join('|')})$`, $options: 'i' } }] : []),
    ],
  }).select('_id supplierId name category').lean();
  if (!products.length) return empty;

  const supplierIds = [...new Set(products.map(p => String(p.supplierId)))];
  const approved = await Supplier.find({ _id: { $in: supplierIds }, status: 'approved' }).select('_id').lean();
  const approvedIds = new Set(approved.map(s => String(s._id)));

  const links = products
    .filter(p => approvedIds.has(String(p.supplierId)))
    .map(p => ({ productId: String(p._id), supplierId: String(p.supplierId), category: String(p.category || '') }));

  const byId = new Map(links.map(link => [link.productId, link]));
  const byName = new Map(products
    .filter(p => approvedIds.has(String(p.supplierId)))
    .map(p => [normalize(p.name), { productId: String(p._id), supplierId: String(p.supplierId), category: String(p.category || '') } as ProductLink]));

  return {
    find: item => byId.get(String(item?.productId ?? '').trim()) || byName.get(normalize(item?.productName ?? item?.materialName)),
  };
};

export default {
  buildMatchContext,
  loadSupplierMatchContext,
  matchRequest,
  matchRfq,
  matchMaterialInquiry,
  isLinkedToSupplier,
  rfqCandidates,
  materialInquiryCandidates,
  resolveProductLinks,
};
