// Turns the raw signals into the four carousel checks. Checks 01-03 are scored
// by rules (they're measurable); check 04 (does it still look like you) needs
// eyes, so Claude judges it from the phone screenshot. Claude also writes the
// plain-English findings and the top three fixes. If Claude is unavailable,
// the rule-based wording below is returned instead, so a check never fails
// outright.

import Anthropic from '@anthropic-ai/sdk';
import type { PageScan } from './scan';
import { normalizePhone } from './scan';
import type { Place, Speed } from './sources';
import { hostOf } from './sources';

export type Status = 'pass' | 'warn' | 'fail';
export type CheckId = 'speed' | 'next_step' | 'google_match' | 'brand';

export interface Check {
  id: CheckId;
  status: Status;
  finding: string;
  evidence: string[];
}

export interface Fix {
  title: string;
  why: string;
}

export interface Review {
  summary: string;
  checks: Check[];
  fixes: Fix[];
  writtenBy: 'claude' | 'rules';
}

const secs = (ms: number | null) => (ms === null ? null : `${(ms / 1000).toFixed(1)}s`);
const fmtPhone = (d: string) => (d.length === 10 ? `(${d.slice(0, 3)}) ${d.slice(3, 6)}-${d.slice(6)}` : d);

// ---------- Rules ----------------------------------------------------------

function speedCheck(speed: Speed, scan: PageScan): Check {
  const ev: string[] = [];
  if (speed.ok && speed.lcpMs !== null) {
    ev.push(`Main content showed up in ${secs(speed.lcpMs)} on a mid-range phone (Google's target: 2.5s).`);
    if (speed.score !== null) ev.push(`Google PageSpeed mobile score: ${speed.score}/100.`);
    if (speed.pageWeightKb !== null) ev.push(`Page size: ${(speed.pageWeightKb / 1024).toFixed(1)} MB.`);
    const status: Status = speed.lcpMs <= 2500 ? 'pass' : speed.lcpMs <= 4000 ? 'warn' : 'fail';
    const finding =
      status === 'pass'
        ? 'Your site loads fast on a phone.'
        : status === 'warn'
          ? 'Your site is a little slow on a phone. Some visitors will give up before it finishes.'
          : 'Your site is slow on a phone. Many visitors will tap back before it loads.';
    return { id: 'speed', status, finding, evidence: ev };
  }
  // No PageSpeed data: fall back to how long the server took to answer us.
  if (!scan.hasViewport) ev.push("The page isn't set up for phone screens (no viewport tag).");
  ev.push(`The server answered in ${secs(scan.responseMs)}. A full phone speed test wasn't available this time.`);
  const status: Status = !scan.hasViewport || scan.responseMs > 2500 ? 'fail' : scan.responseMs > 1200 ? 'warn' : 'pass';
  return {
    id: 'speed',
    status,
    finding: status === 'pass' ? 'Your server responds quickly.' : 'Your site is slow to respond on a phone.',
    evidence: ev,
  };
}

function nextStepCheck(scan: PageScan): Check {
  const ev: string[] = [];
  const { callLinks, actionLinks } = scan;
  if (callLinks.count) ev.push(`Tap-to-call link: ${callLinks.nearTop ? 'yes, near the top' : 'yes, but lower on the page'}.`);
  else ev.push('No tap-to-call link found.');
  if (actionLinks.labels.length)
    ev.push(`Action buttons found: ${actionLinks.labels.slice(0, 4).map((l) => `"${l}"`).join(', ')}${actionLinks.nearTop ? '' : ' (none near the top)'}.`);
  else ev.push('No book, order, quote or directions button found.');

  const topAction = callLinks.nearTop || actionLinks.nearTop;
  const anyAction = callLinks.count > 0 || actionLinks.labels.length > 0;
  const status: Status = topAction && callLinks.count > 0 ? 'pass' : topAction || anyAction ? 'warn' : 'fail';
  const finding =
    status === 'pass'
      ? 'People can call or take the next step in one tap from the top of the page.'
      : status === 'warn'
        ? 'There is a next step, but people have to look for it.'
        : "There's no clear way to call, book or order. Visitors have to hunt for it.";
  return { id: 'next_step', status, finding, evidence: ev };
}

function googleCheck(scan: PageScan, place: Place): Check {
  const ev: string[] = [];
  if (place.ok) {
    const problems: string[] = [];
    if (place.status && place.status !== 'OPERATIONAL') problems.push(`Google lists the business as ${place.status.replace('_', ' ').toLowerCase()}.`);
    const gPhone = place.phone ? normalizePhone(place.phone) : null;
    if (gPhone && scan.phones.length && !scan.phones.includes(gPhone))
      problems.push(`Phone on Google is ${fmtPhone(gPhone)}, but the site shows ${scan.phones.slice(0, 2).map(fmtPhone).join(' / ')}.`);
    if (gPhone && !scan.phones.length) problems.push(`Google has a phone number (${fmtPhone(gPhone)}) but the site doesn't show one.`);
    const site = hostOf(scan.finalUrl);
    if (!place.website) problems.push("The Google profile doesn't link to the website.");
    else if (hostOf(place.website) !== site) problems.push(`The Google profile links to ${hostOf(place.website)}, not this site.`);
    if (place.hours?.length && !scan.hoursOnPage && !scan.schema.hasHours) problems.push("Google lists hours, but the site doesn't.");

    ev.push(`Found on Google: ${place.name}${place.address ? `, ${place.address}` : ''}.`);
    if (place.rating !== null) ev.push(`${place.rating}★ from ${place.reviews ?? 0} reviews, ${place.photoCount ?? 0}+ photos.`);
    ev.push(...problems);
    const status: Status = problems.length === 0 ? 'pass' : problems.length === 1 && !problems[0].includes('closed') ? 'warn' : 'fail';
    return {
      id: 'google_match',
      status,
      finding: status === 'pass' ? 'Your Google listing and your site agree.' : 'Your Google listing and your site tell people different things.',
      evidence: ev,
    };
  }

  // No Google data: judge whether the site even states the basics.
  const basics = [scan.phones.length > 0, scan.hoursOnPage || scan.schema.hasHours, !!scan.address || scan.mapsLink];
  ev.push(`Phone on site: ${basics[0] ? 'yes' : 'no'}. Hours on site: ${basics[1] ? 'yes' : 'no'}. Address or map: ${basics[2] ? 'yes' : 'no'}.`);
  if (!scan.schema.found) ev.push("The site doesn't give Google structured business info (LocalBusiness schema).");
  const have = basics.filter(Boolean).length;
  const status: Status = have === 3 && scan.schema.found ? 'pass' : have >= 2 ? 'warn' : 'fail';
  return {
    id: 'google_match',
    status,
    finding:
      status === 'pass'
        ? 'Your site lists your hours, phone and location clearly. Make sure Google says the same.'
        : "Your site is missing basics like hours, phone or address, so Google and your site can easily drift apart.",
    evidence: ev,
  };
}

function brandFallback(scan: PageScan, instagram: string | null): Check {
  const ev: string[] = [];
  const year = new Date().getFullYear();
  if (scan.copyrightYear && scan.copyrightYear < year - 1) ev.push(`Footer still says © ${scan.copyrightYear}.`);
  if (scan.generator) ev.push(`Built with ${scan.generator}.`);
  if (instagram && !scan.instagramHandles.includes(instagram)) ev.push(`The site doesn't link to @${instagram}.`);
  if (!scan.ogImage) ev.push('No share image set, so links to the site look blank on social media.');
  return {
    id: 'brand',
    status: ev.length >= 2 ? 'warn' : 'pass',
    finding: 'We could only check the basics automatically. We look at the design itself in a personal review.',
    evidence: ev.length ? ev : ['No obvious signs of an outdated site.'],
  };
}

export function ruleChecks(scan: PageScan, speed: Speed, place: Place, instagram: string | null): Check[] {
  return [speedCheck(speed, scan), nextStepCheck(scan), googleCheck(scan, place), brandFallback(scan, instagram)];
}

const FALLBACK_FIXES: Record<CheckId, Fix> = {
  speed: { title: 'Make the homepage load faster on phones', why: 'Compress the big images and cut heavy scripts so it loads before people give up.' },
  next_step: { title: 'Put a Call or Book button at the top', why: 'One tap from the first screen turns visits into calls and bookings.' },
  google_match: { title: 'Match your Google listing and your site', why: 'Same hours, phone and address everywhere, so nobody wonders if you are still open.' },
  brand: { title: 'Bring the site up to date with your brand', why: 'Fresh photos, current logo and colors that match your Instagram build trust.' },
};

export function ruleReview(checks: Check[]): Review {
  const order: Status[] = ['fail', 'warn', 'pass'];
  const sorted = [...checks].sort((a, b) => order.indexOf(a.status) - order.indexOf(b.status));
  const fixes = sorted.filter((c) => c.status !== 'pass').slice(0, 3).map((c) => FALLBACK_FIXES[c.id]);
  const issues = checks.filter((c) => c.status !== 'pass').length;
  return {
    summary:
      issues === 0
        ? 'Your site passes all four checks. Nice work.'
        : `Your site shows ${issues} of the 4 warning signs. The fixes below would make the biggest difference.`,
    checks,
    fixes,
    writtenBy: 'rules',
  };
}

// ---------- Claude ---------------------------------------------------------

const SYSTEM = `You review small-business websites for 1818 Creative, a web design studio serving the 209 and Greater Sacramento. Visitors get this review after taking a four-point "website check" from an Instagram post:

01 Speed: is it slow on a phone?
02 Next step: can someone call, book, order or get directions in one tap from the top?
03 Google match: do the Google listing and the site agree on hours, phone, photos and info?
04 Brand: does it still look like the business, or does it look dated next to their Instagram?

You get measured facts and a rule-based status for checks 01-03, plus a phone-sized screenshot of the homepage when available. Keep the statuses for 01-03 as given. Judge 04 yourself from the screenshot: dated layout, low-quality or stock photos, cramped text, clashing colors, and an old copyright year are signs to flag. Without a screenshot, judge 04 only from the facts you have and say you could not see the design.

Write for a busy owner, not a developer: short sentences, no jargon (say "main content took 5.2 seconds to appear" rather than "LCP"). Be direct and specific to this site. Don't invent facts that aren't in the data. Don't oversell; the reader should feel helped, not pitched.`;

const SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['summary', 'checks', 'fixes'],
  properties: {
    summary: { type: 'string', description: 'Two or three sentences on the overall state of the site.' },
    checks: {
      type: 'array',
      description: 'Exactly four entries, in order: speed, next_step, google_match, brand.',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['id', 'status', 'finding', 'evidence'],
        properties: {
          id: { type: 'string', enum: ['speed', 'next_step', 'google_match', 'brand'] },
          status: { type: 'string', enum: ['pass', 'warn', 'fail'] },
          finding: { type: 'string', description: 'One or two sentences.' },
          evidence: { type: 'array', items: { type: 'string' }, description: 'Up to four short, concrete observations.' },
        },
      },
    },
    fixes: {
      type: 'array',
      description: 'Exactly three fixes, biggest impact first.',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['title', 'why'],
        properties: {
          title: { type: 'string', description: 'Short imperative, under 10 words.' },
          why: { type: 'string', description: 'One sentence on what it changes for the business.' },
        },
      },
    },
  },
} as const;

export async function claudeReview(opts: {
  apiKey: string | undefined;
  model: string;
  url: string;
  scan: PageScan;
  speed: Speed;
  place: Place;
  instagram: string | null;
  checks: Check[];
}): Promise<Review | null> {
  if (!opts.apiKey) return null;
  const client = new Anthropic({ apiKey: opts.apiKey, maxRetries: 1, timeout: 60_000 });

  const facts = {
    url: opts.url,
    final_url: opts.scan.finalUrl,
    page: { ...opts.scan, ok: undefined, error: undefined },
    mobile_speed: { ...opts.speed, screenshot: undefined },
    google_business_profile: opts.place.ok ? { ...opts.place, ok: undefined } : { unavailable: opts.place.error },
    instagram_handle_given: opts.instagram,
    rule_based_checks: opts.checks,
    current_year: new Date().getFullYear(),
  };

  const content: Anthropic.Beta.BetaContentBlockParam[] = [];
  if (opts.speed.screenshot) {
    content.push({ type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: opts.speed.screenshot } });
  }
  content.push({ type: 'text', text: `Website check data:\n${JSON.stringify(facts, null, 1)}` });

  try {
    const res = await client.beta.messages.create({
      model: opts.model,
      max_tokens: 16000,
      betas: ['server-side-fallback-2026-07-01'],
      fallbacks: 'default',
      output_config: { effort: 'medium', format: { type: 'json_schema', schema: SCHEMA } },
      system: SYSTEM,
      messages: [{ role: 'user', content }],
    });
    if (res.stop_reason === 'refusal' || res.stop_reason === 'max_tokens') return null;
    const text = res.content.find((b) => b.type === 'text');
    if (!text || text.type !== 'text') return null;
    const out = JSON.parse(text.text) as Omit<Review, 'writtenBy'>;

    // Keep the measured statuses for 01-03 even if the model drifted.
    const byId = new Map(out.checks.map((c) => [c.id, c]));
    const checks = opts.checks.map((rule) => {
      const c = byId.get(rule.id);
      if (!c) return rule;
      return {
        id: rule.id,
        status: rule.id === 'brand' ? c.status : rule.status,
        finding: c.finding,
        evidence: c.evidence?.length ? c.evidence.slice(0, 4) : rule.evidence,
      };
    });
    return { summary: out.summary, checks, fixes: out.fixes.slice(0, 3), writtenBy: 'claude' };
  } catch (e) {
    if (e instanceof Anthropic.RateLimitError) console.warn('Claude rate limited');
    else if (e instanceof Anthropic.APIError) console.error(`Claude API error ${e.status}: ${e.message}`);
    else console.error('Claude review failed', e);
    return null;
  }
}
