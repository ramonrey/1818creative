// Fetches a visitor's homepage and pulls out the signals the four carousel
// checks need. Plain regex over the HTML: we only need rough facts (is there a
// tap-to-call link near the top, are hours listed, which builder made it), and
// this keeps CPU time low on the Worker.

export interface PageScan {
  ok: boolean;
  error?: string;
  finalUrl: string;
  status: number;
  https: boolean;
  responseMs: number;
  title: string | null;
  description: string | null;
  hasViewport: boolean;
  generator: string | null;
  callLinks: { count: number; nearTop: boolean };
  actionLinks: { labels: string[]; nearTop: boolean };
  phones: string[];
  hoursOnPage: boolean;
  address: string | null;
  schema: {
    found: boolean;
    name: string | null;
    telephone: string | null;
    hasHours: boolean;
  };
  mapsLink: boolean;
  instagramHandles: string[];
  socialLinks: string[];
  ogImage: boolean;
  copyrightYear: number | null;
}

const UA =
  'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Mobile Safari/537.36 1818CreativeWebsiteCheck/1.0 (+https://1818creative.com/check)';

const MAX_HTML = 1_500_000;

// Words people use for "the next step" on a small-business site, plus the
// booking/ordering platforms that usually sit behind those buttons.
const ACTION_TEXT =
  /\b(book|booking|schedule|appointment|reserve|reservation|order|get a quote|free quote|request a quote|estimate|call now|call us|contact us|get directions|directions|visit us|menu)\b/i;
const ACTION_HOSTS =
  /(calendly|acuityscheduling|squareup|square\.site|vagaro|booksy|fresha|mindbodyonline|setmore|schedulicity|toasttab|doordash|ubereats|grubhub|opentable|resy|tock|housecallpro|jobber|google\.com\/maps|maps\.app\.goo\.gl|goo\.gl\/maps)/i;

const DAY = /\b(mon|tue|tues|wed|thu|thur|thurs|fri|sat|sun)(day)?\b/i;
const TIME = /\b\d{1,2}(:\d{2})?\s?(am|pm|a\.m\.|p\.m\.)/i;
const PHONE = /(?:\+?1[\s.-]?)?\(?\b([2-9]\d{2})\)?[\s.-]?(\d{3})[\s.-]?(\d{4})\b/g;

function attr(tag: string, name: string): string | null {
  const m = tag.match(new RegExp(`${name}\\s*=\\s*("([^"]*)"|'([^']*)'|([^\\s>]+))`, 'i'));
  return m ? (m[2] ?? m[3] ?? m[4] ?? '').trim() : null;
}

function decode(s: string): string {
  return s
    .replace(/&amp;/g, '&')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/&nbsp;/g, ' ')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>');
}

function stripTags(html: string): string {
  return decode(
    html
      .replace(/<script[\s\S]*?<\/script>/gi, ' ')
      .replace(/<style[\s\S]*?<\/style>/gi, ' ')
      .replace(/<[^>]+>/g, ' '),
  )
    .replace(/\s+/g, ' ')
    .trim();
}

export function normalizePhone(p: string): string {
  const digits = p.replace(/\D/g, '');
  return digits.length === 11 && digits.startsWith('1') ? digits.slice(1) : digits;
}

function collectSchema(html: string) {
  const out = { found: false, name: null as string | null, telephone: null as string | null, hasHours: false };
  const blocks = html.match(/<script[^>]*application\/ld\+json[^>]*>[\s\S]*?<\/script>/gi) ?? [];
  const visit = (node: unknown) => {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) return node.forEach(visit);
    const o = node as Record<string, unknown>;
    if (o['@graph']) visit(o['@graph']);
    const looksLocal =
      'openingHours' in o || 'openingHoursSpecification' in o || 'address' in o || 'telephone' in o;
    if (looksLocal) {
      out.found = true;
      if (!out.name && typeof o.name === 'string') out.name = o.name;
      if (!out.telephone && typeof o.telephone === 'string') out.telephone = o.telephone;
      if (o.openingHours || o.openingHoursSpecification) out.hasHours = true;
    }
  };
  for (const b of blocks) {
    const json = b.replace(/^<script[^>]*>/i, '').replace(/<\/script>$/i, '');
    try {
      visit(JSON.parse(json));
    } catch {
      /* malformed JSON-LD is common; ignore it */
    }
  }
  return out;
}

export async function scanPage(url: string): Promise<PageScan> {
  const started = Date.now();
  const empty: PageScan = {
    ok: false,
    finalUrl: url,
    status: 0,
    https: url.startsWith('https://'),
    responseMs: 0,
    title: null,
    description: null,
    hasViewport: false,
    generator: null,
    callLinks: { count: 0, nearTop: false },
    actionLinks: { labels: [], nearTop: false },
    phones: [],
    hoursOnPage: false,
    address: null,
    schema: { found: false, name: null, telephone: null, hasHours: false },
    mapsLink: false,
    instagramHandles: [],
    socialLinks: [],
    ogImage: false,
    copyrightYear: null,
  };

  let res: Response;
  try {
    res = await fetch(url, {
      headers: { 'User-Agent': UA, Accept: 'text/html,application/xhtml+xml' },
      redirect: 'follow',
      signal: AbortSignal.timeout(12_000),
    });
  } catch (e) {
    return { ...empty, error: `Couldn't reach the site (${(e as Error).name === 'TimeoutError' ? 'timed out' : 'connection failed'}).` };
  }

  const responseMs = Date.now() - started;
  const finalUrl = res.url || url;
  const type = res.headers.get('content-type') ?? '';
  if (!res.ok || !type.includes('html')) {
    return {
      ...empty,
      finalUrl,
      status: res.status,
      responseMs,
      error: res.ok ? 'That link is not a web page.' : `The site answered with an error (HTTP ${res.status}).`,
    };
  }

  let html = await res.text();
  if (html.length > MAX_HTML) html = html.slice(0, MAX_HTML);

  const bodyStart = Math.max(0, html.search(/<body/i));
  const body = html.slice(bodyStart);
  // "Near the top": the header/nav, or roughly the first screen of markup.
  const headerEnd = body.search(/<\/header>/i);
  const topCut = Math.max(headerEnd > 0 ? headerEnd : 0, Math.min(body.length, 9000));
  const top = body.slice(0, topCut);

  const anchors = [...body.matchAll(/<a\b([^>]*)>([\s\S]*?)<\/a>/gi)].map((m) => ({
    href: decode(attr(m[1], 'href') ?? ''),
    text: stripTags(m[2]).slice(0, 80),
    index: m.index ?? 0,
  }));
  // <button> elements count as actions too (Book now buttons often are).
  const buttons = [...body.matchAll(/<button\b[^>]*>([\s\S]*?)<\/button>/gi)].map((m) => ({
    href: '',
    text: stripTags(m[1]).slice(0, 80),
    index: m.index ?? 0,
  }));

  const tel = anchors.filter((a) => a.href.toLowerCase().startsWith('tel:'));
  const actions = [...anchors, ...buttons].filter(
    (a) => !a.href.toLowerCase().startsWith('tel:') && (ACTION_TEXT.test(a.text) || ACTION_HOSTS.test(a.href)),
  );

  const text = stripTags(body);
  const phones = [...new Set([...text.matchAll(PHONE)].map((m) => `${m[1]}${m[2]}${m[3]}`))].slice(0, 5);
  for (const t of tel) {
    const n = normalizePhone(t.href);
    if (n.length === 10 && !phones.includes(n)) phones.push(n);
  }

  // Hours: a day name within a short window of a clock time.
  let hoursOnPage = false;
  for (const m of text.matchAll(new RegExp(DAY.source, 'gi'))) {
    const window = text.slice(m.index ?? 0, (m.index ?? 0) + 60);
    if (TIME.test(window) || /closed|open 24/i.test(window)) {
      hoursOnPage = true;
      break;
    }
  }

  const addr = text.match(
    /\b\d{2,6}\s+[A-Z0-9][\w.\s]{2,40}?\b(st|street|ave|avenue|blvd|boulevard|rd|road|dr|drive|ln|lane|way|ct|court|pl|place|hwy|highway|pkwy|parkway)\b\.?(,?\s*(suite|ste|#)\s*\w+)?,?\s+[A-Z][a-zA-Z\s]{2,30},?\s+(CA|California)\b(\s+\d{5})?/i,
  );

  const head = html.slice(0, bodyStart || 20000);
  const metaTag = (re: RegExp) => head.match(re)?.[0] ?? null;
  const titleMatch = head.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  const descTag = metaTag(/<meta[^>]+name=["']description["'][^>]*>/i);
  const genTag = metaTag(/<meta[^>]+name=["']generator["'][^>]*>/i);

  let generator = genTag ? attr(genTag, 'content') : null;
  if (!generator) {
    if (/wix\.com|wixstatic/i.test(html)) generator = 'Wix';
    else if (/squarespace/i.test(html)) generator = 'Squarespace';
    else if (/wp-content|wp-includes/i.test(html)) generator = 'WordPress';
    else if (/img1\.wsimg\.com|godaddy/i.test(html)) generator = 'GoDaddy Website Builder';
    else if (/cdn\.shopify|myshopify/i.test(html)) generator = 'Shopify';
    else if (/webflow/i.test(html)) generator = 'Webflow';
  }

  const igHandles = [
    ...new Set(
      anchors
        .map((a) => a.href.match(/instagram\.com\/([A-Za-z0-9._]+)/i)?.[1]?.toLowerCase())
        .filter((h): h is string => !!h && !['p', 'reel', 'explore', 'accounts'].includes(h)),
    ),
  ];
  const socialLinks = [
    ...new Set(
      anchors
        .map((a) => a.href.match(/(facebook|instagram|tiktok|yelp|linkedin|youtube|x|twitter)\.com/i)?.[1]?.toLowerCase())
        .filter((s): s is string => !!s),
    ),
  ];

  const years = [...text.matchAll(/(?:©|&copy;|copyright)\s*(?:\d{4}\s*[-–]\s*)?(\d{4})/gi)].map((m) => Number(m[1]));

  return {
    ok: true,
    finalUrl,
    status: res.status,
    https: finalUrl.startsWith('https://'),
    responseMs,
    title: titleMatch ? stripTags(titleMatch[1]).slice(0, 120) : null,
    description: descTag ? attr(descTag, 'content')?.slice(0, 200) ?? null : null,
    hasViewport: /<meta[^>]+name=["']viewport["']/i.test(head),
    generator,
    callLinks: { count: tel.length, nearTop: tel.some((t) => t.index < topCut) },
    actionLinks: {
      labels: [...new Set(actions.map((a) => a.text || a.href).filter(Boolean))].slice(0, 6),
      nearTop: actions.some((a) => a.index < topCut),
    },
    phones,
    hoursOnPage,
    address: addr ? addr[0].replace(/\s+/g, ' ').trim() : null,
    schema: collectSchema(html),
    mapsLink: anchors.some((a) => /google\.[a-z.]+\/maps|maps\.app\.goo\.gl|goo\.gl\/maps|maps\.google/i.test(a.href)) || /google\.com\/maps\/embed/i.test(body),
    instagramHandles: igHandles,
    socialLinks,
    ogImage: /<meta[^>]+property=["']og:image["']/i.test(head),
    copyrightYear: years.length ? Math.max(...years) : null,
  };
}
