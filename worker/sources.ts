// Outside data for the check: Google PageSpeed (mobile speed + a phone-sized
// screenshot) and, when a key is set, the Google Business Profile via Places.

export interface Speed {
  ok: boolean;
  error?: string;
  score: number | null; // 0-100 Lighthouse performance
  lcpMs: number | null; // Largest Contentful Paint
  fcpMs: number | null;
  tbtMs: number | null;
  cls: number | null;
  pageWeightKb: number | null;
  screenshot: string | null; // base64 JPEG, no data: prefix
}

const PSI = 'https://www.googleapis.com/pagespeedonline/v5/runPagespeed';
// Partial response keeps the payload small (the full report is ~1 MB of JSON).
const PSI_FIELDS =
  'lighthouseResult(categories/performance/score,audits(largest-contentful-paint,first-contentful-paint,total-blocking-time,cumulative-layout-shift,total-byte-weight,final-screenshot)(numericValue,details/data))';

type Audit = { numericValue?: number; details?: { data?: string } };

export async function pageSpeed(url: string, key: string | undefined): Promise<Speed> {
  const none: Speed = { ok: false, score: null, lcpMs: null, fcpMs: null, tbtMs: null, cls: null, pageWeightKb: null, screenshot: null };
  if (!key) return { ...none, error: 'PAGESPEED_API_KEY is not set.' };

  const run = async (withFields: boolean) => {
    const q = new URLSearchParams({ url, strategy: 'mobile', category: 'performance', key });
    if (withFields) q.set('fields', PSI_FIELDS);
    return fetch(`${PSI}?${q}`, { signal: AbortSignal.timeout(55_000) });
  };

  try {
    let res = await run(true);
    if (res.status === 400) res = await run(false); // fields syntax rejected: take the full report
    if (!res.ok) {
      const body = (await res.json().catch(() => ({}))) as { error?: { message?: string } };
      return { ...none, error: body.error?.message?.slice(0, 200) ?? `PageSpeed HTTP ${res.status}` };
    }
    const data = (await res.json()) as {
      lighthouseResult?: { categories?: { performance?: { score?: number } }; audits?: Record<string, Audit> };
    };
    const a = data.lighthouseResult?.audits ?? {};
    const num = (id: string) => (typeof a[id]?.numericValue === 'number' ? a[id].numericValue! : null);
    const shot = a['final-screenshot']?.details?.data ?? null;
    const perf = data.lighthouseResult?.categories?.performance?.score;
    const weight = num('total-byte-weight');
    return {
      ok: true,
      score: typeof perf === 'number' ? Math.round(perf * 100) : null,
      lcpMs: num('largest-contentful-paint'),
      fcpMs: num('first-contentful-paint'),
      tbtMs: num('total-blocking-time'),
      cls: num('cumulative-layout-shift'),
      pageWeightKb: weight === null ? null : Math.round(weight / 1024),
      screenshot: shot?.startsWith('data:image/jpeg;base64,') ? shot.slice('data:image/jpeg;base64,'.length) : null,
    };
  } catch (e) {
    return { ...none, error: (e as Error).name === 'TimeoutError' ? 'PageSpeed timed out.' : 'PageSpeed request failed.' };
  }
}

export interface Place {
  ok: boolean;
  error?: string;
  searched: string | null;
  name: string | null;
  address: string | null;
  phone: string | null;
  website: string | null;
  hours: string[] | null;
  status: string | null; // OPERATIONAL | CLOSED_TEMPORARILY | CLOSED_PERMANENTLY
  rating: number | null;
  reviews: number | null;
  photoCount: number | null;
}

const hostOf = (u: string | null | undefined) => {
  try {
    return u ? new URL(u).hostname.replace(/^www\./, '') : null;
  } catch {
    return null;
  }
};

export async function googleProfile(query: string | null, siteUrl: string, key: string | undefined): Promise<Place> {
  const none: Place = { ok: false, searched: query, name: null, address: null, phone: null, website: null, hours: null, status: null, rating: null, reviews: null, photoCount: null };
  if (!key) return { ...none, error: 'GOOGLE_PLACES_API_KEY is not set.' };
  if (!query) return { ...none, error: 'No business name to search for.' };

  try {
    const res = await fetch('https://places.googleapis.com/v1/places:searchText', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Goog-Api-Key': key,
        'X-Goog-FieldMask':
          'places.displayName,places.formattedAddress,places.nationalPhoneNumber,places.websiteUri,places.regularOpeningHours.weekdayDescriptions,places.businessStatus,places.rating,places.userRatingCount,places.photos.name',
      },
      // Bias toward the 209 / Greater Sacramento, where the campaign runs.
      body: JSON.stringify({
        textQuery: query,
        maxResultCount: 5,
        locationBias: { circle: { center: { latitude: 38.25, longitude: -121.3 }, radius: 50000 } },
      }),
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) return { ...none, error: `Places HTTP ${res.status}` };
    const data = (await res.json()) as {
      places?: Array<{
        displayName?: { text?: string };
        formattedAddress?: string;
        nationalPhoneNumber?: string;
        websiteUri?: string;
        regularOpeningHours?: { weekdayDescriptions?: string[] };
        businessStatus?: string;
        rating?: number;
        userRatingCount?: number;
        photos?: unknown[];
      }>;
    };
    const places = data.places ?? [];
    const site = hostOf(siteUrl);
    // Prefer the listing that links back to this site; otherwise the top hit.
    const p = places.find((x) => hostOf(x.websiteUri) === site) ?? places[0];
    if (!p) return { ...none, error: 'No Google Business Profile found.' };
    return {
      ok: true,
      searched: query,
      name: p.displayName?.text ?? null,
      address: p.formattedAddress ?? null,
      phone: p.nationalPhoneNumber ?? null,
      website: p.websiteUri ?? null,
      hours: p.regularOpeningHours?.weekdayDescriptions ?? null,
      status: p.businessStatus ?? null,
      rating: p.rating ?? null,
      reviews: p.userRatingCount ?? null,
      photoCount: p.photos?.length ?? 0,
    };
  } catch {
    return { ...none, error: 'Places request failed.' };
  }
}

export { hostOf };
