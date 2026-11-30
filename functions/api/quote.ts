// Cloudflare Pages Function: POST /api/quote
//
// Receives the quote form submission, filters spam, validates, and forwards the
// 11 form fields to the GoHighLevel inbound webhook. The webhook URL lives in the
// encrypted Cloudflare Pages secret GHL_WEBHOOK_URL, so it never ships in the
// browser bundle and can be rotated without a redeploy.
//
// Responds 2xx only when GHL accepted the lead. The form relies on that: any
// non-2xx keeps the visitor on the form with an error and a phone fallback.

interface Env {
  GHL_WEBHOOK_URL?: string;
}

type Context = {
  request: Request;
  env: Env;
};

// Keys the GHL workflow maps. Must match QuoteFormPlaceholder's FormState.
const FIELD_LIMITS = {
  first_name: 100,
  last_name: 100,
  phone: 40,
  email: 254,
  city: 100,
  service_requested: 100,
  property_type: 50,
  cleaning_frequency: 50,
  timeline: 50,
  details: 4000,
  preferred_contact_method: 50,
} as const;

type FieldKey = keyof typeof FIELD_LIMITS;

const MAX_BODY_BYTES = 16 * 1024;
const FORWARD_TIMEOUT_MS = 10000;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function json(body: Record<string, unknown>, status: number): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'Content-Type': 'application/json',
      'Cache-Control': 'no-store',
    },
  });
}

function isSameOrigin(request: Request): boolean {
  const origin = request.headers.get('Origin');
  if (!origin) return true; // non-browser callers carry no Origin; other checks still apply
  try {
    return new URL(origin).host === new URL(request.url).host;
  } catch {
    return false;
  }
}

export async function onRequestPost({ request, env }: Context): Promise<Response> {
  if (!isSameOrigin(request)) {
    return json({ ok: false, error: 'forbidden' }, 403);
  }

  const declaredLength = Number(request.headers.get('Content-Length') ?? 0);
  if (declaredLength > MAX_BODY_BYTES) {
    return json({ ok: false, error: 'too_large' }, 413);
  }

  let raw: unknown;
  try {
    const text = await request.text();
    if (text.length > MAX_BODY_BYTES) {
      return json({ ok: false, error: 'too_large' }, 413);
    }
    raw = JSON.parse(text);
  } catch {
    return json({ ok: false, error: 'invalid_json' }, 400);
  }
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    return json({ ok: false, error: 'invalid_body' }, 400);
  }
  const input = raw as Record<string, unknown>;

  // Honeypot: real visitors never see or fill this field. Pretend success so
  // bots get no signal to adapt to, and do not forward anything to GHL.
  if (typeof input.website === 'string' && input.website.trim() !== '') {
    return json({ ok: true }, 200);
  }

  // Forward only the known keys, as trimmed, length-capped strings.
  const payload = {} as Record<FieldKey, string>;
  for (const key of Object.keys(FIELD_LIMITS) as FieldKey[]) {
    const value = input[key];
    payload[key] =
      typeof value === 'string' ? value.trim().slice(0, FIELD_LIMITS[key]) : '';
  }

  if (!payload.first_name || !payload.last_name || !payload.phone) {
    return json({ ok: false, error: 'missing_required' }, 400);
  }
  if (!EMAIL_RE.test(payload.email)) {
    return json({ ok: false, error: 'invalid_email' }, 400);
  }

  const webhookUrl = env.GHL_WEBHOOK_URL;
  if (!webhookUrl) {
    console.error('quote: GHL_WEBHOOK_URL is not configured');
    return json({ ok: false, error: 'not_configured' }, 500);
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), FORWARD_TIMEOUT_MS);
  try {
    const res = await fetch(webhookUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      signal: controller.signal,
    });
    if (!res.ok) {
      console.error(`quote: GHL webhook responded ${res.status}`);
      return json({ ok: false, error: 'upstream_error' }, 502);
    }
  } catch (err) {
    console.error('quote: GHL webhook request failed', err);
    return json({ ok: false, error: 'upstream_unreachable' }, 502);
  } finally {
    clearTimeout(timer);
  }

  return json({ ok: true }, 200);
}

// Anything other than POST is not supported.
export async function onRequest(): Promise<Response> {
  return new Response('Method Not Allowed', {
    status: 405,
    headers: { Allow: 'POST' },
  });
}
