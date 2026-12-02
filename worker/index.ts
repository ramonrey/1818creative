// Cloudflare Worker for 1818creative.com. Static pages come from the Astro
// build in ./dist via the ASSETS binding; this script only answers
// POST /api/check, the automated website check behind /check.

import { scanPage } from './scan';
import { googleProfile, pageSpeed } from './sources';
import { claudeReview, ruleChecks, ruleReview } from './review';

export interface Env {
  ASSETS: Fetcher;
  CHECK_LIMITER?: RateLimit;
  ANTHROPIC_API_KEY?: string;
  PAGESPEED_API_KEY?: string;
  GOOGLE_PLACES_API_KEY?: string;
  CHECK_MODEL?: string;
}

const json = (body: unknown, status = 200, extra: HeadersInit = {}) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...extra },
  });

// Only public http(s) sites by hostname: no IPs, localhost, ports or odd
// schemes, so the check can't be pointed at anything internal.
function cleanUrl(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  let s = raw.trim();
  if (!s || s.length > 300) return null;
  if (!/^https?:\/\//i.test(s)) s = `https://${s}`;
  let u: URL;
  try {
    u = new URL(s);
  } catch {
    return null;
  }
  const host = u.hostname.toLowerCase();
  if (!['http:', 'https:'].includes(u.protocol) || u.username || u.password || u.port) return null;
  if (!host.includes('.') || /^[\d.]+$/.test(host) || host.includes(':')) return null;
  if (/(^|\.)(localhost|local|internal|lan|home|corp)$/.test(host)) return null;
  u.hash = '';
  return u.toString();
}

const cleanText = (v: unknown, max: number) =>
  typeof v === 'string' && v.trim() ? v.trim().replace(/\s+/g, ' ').slice(0, max) : null;

async function handleCheck(req: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
  if (req.method !== 'POST') return json({ error: 'Use POST.' }, 405, { Allow: 'POST' });

  const origin = req.headers.get('Origin');
  if (origin && !/^https:\/\/(www\.)?1818creative\.com$|^https:\/\/[\w-]+\.ramon-bdf\.workers\.dev$|^http:\/\/localhost:\d+$/.test(origin))
    return json({ error: 'Not allowed.' }, 403);

  let body: Record<string, unknown>;
  try {
    body = (await req.json()) as Record<string, unknown>;
  } catch {
    return json({ error: 'Send JSON.' }, 400);
  }

  const url = cleanUrl(body.url);
  if (!url) return json({ error: "That doesn't look like a website address. Try something like yourbusiness.com." }, 400);
  const business = cleanText(body.business, 120);
  const instagram = cleanText(body.instagram, 60)?.replace(/^@/, '').toLowerCase() ?? null;

  if (env.CHECK_LIMITER) {
    const ip = req.headers.get('CF-Connecting-IP') ?? 'unknown';
    const { success } = await env.CHECK_LIMITER.limit({ key: ip });
    if (!success) return json({ error: 'Too many checks in a row. Give it a minute and try again.' }, 429);
  }

  // Same site + same inputs within an hour: serve the saved result instead of
  // paying for PageSpeed and Claude again.
  const cacheKey = new Request(
    `https://1818creative.com/__check-cache?${new URLSearchParams({ u: url, b: business ?? '', i: instagram ?? '' })}`,
  );
  const cache = caches.default;
  const hit = await cache.match(cacheKey);
  if (hit) return json({ ...(await hit.json() as object), cached: true });

  const scan = await scanPage(url);
  if (!scan.ok) return json({ error: scan.error ?? "We couldn't load that site." }, 422);

  // Search Google by the name they gave, else the name in the site's schema,
  // else the page title's first segment.
  const query = business ?? scan.schema.name ?? scan.title?.split(/[|–—-]/)[0]?.trim() ?? null;
  const [speed, place] = await Promise.all([
    pageSpeed(scan.finalUrl, env.PAGESPEED_API_KEY),
    googleProfile(query, scan.finalUrl, env.GOOGLE_PLACES_API_KEY),
  ]);

  const checks = ruleChecks(scan, speed, place, instagram);
  const review =
    (await claudeReview({
      apiKey: env.ANTHROPIC_API_KEY,
      model: env.CHECK_MODEL || 'claude-opus-5-5',
      url,
      scan,
      speed,
      place,
      instagram,
      checks,
    })) ?? ruleReview(checks);

  const result = {
    url,
    finalUrl: scan.finalUrl,
    checkedAt: new Date().toISOString(),
    signs: review.checks.filter((c) => c.status !== 'pass').length,
    summary: review.summary,
    checks: review.checks,
    fixes: review.fixes,
    metrics: {
      mobileScore: speed.score,
      loadSeconds: speed.lcpMs === null ? null : Math.round(speed.lcpMs / 100) / 10,
      pageMb: speed.pageWeightKb === null ? null : Math.round(speed.pageWeightKb / 102.4) / 10,
      builtWith: scan.generator,
    },
    google: place.ok
      ? { name: place.name, address: place.address, phone: place.phone, rating: place.rating, reviews: place.reviews }
      : null,
    writtenBy: review.writtenBy,
    limits: [speed.ok ? null : 'speed', place.ok ? null : 'google'].filter(Boolean),
  };

  ctx.waitUntil(
    cache.put(cacheKey, new Response(JSON.stringify(result), { headers: { 'Cache-Control': 'max-age=3600' } })),
  );
  return json(result);
}

export default {
  async fetch(req: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const { pathname } = new URL(req.url);
    if (pathname === '/api/check') {
      try {
        return await handleCheck(req, env, ctx);
      } catch (e) {
        console.error('check failed', e);
        return json({ error: 'Something went wrong on our end. Please try again.' }, 500);
      }
    }
    return env.ASSETS.fetch(req);
  },
} satisfies ExportedHandler<Env>;
