// The site is static files; this Worker exists for one thing: the Fastlog waitlist.
//   POST /api/waitlist            {email, who, service, lang}  -> {ok:true}
//   GET  /api/waitlist?key=...    -> {count, entries}   (only when the ADMIN_KEY secret is set)
// Everything else falls through to the static files.
import { DurableObject } from 'cloudflare:workers';

const MAX_ENTRIES = 5000; // ponytail: a hard cap instead of rate limiting; add Turnstile if bots find the form
const clip = (v, n) => String(v ?? '').trim().slice(0, n);
const json = (body, status = 200) => Response.json(body, { status, headers: { 'cache-control': 'no-store' } });

export function parseEntry(b) {
  const email = clip(b?.email, 200).toLowerCase();
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]{2,}$/.test(email)) return null;
  return { email, who: clip(b.who, 200), service: clip(b.service, 200), lang: clip(b.lang, 60) };
}

// One object holds the whole list: its storage is created by the migration in wrangler.toml,
// so there is no database or namespace to set up by hand.
export class Waitlist extends DurableObject {
  async add(entry) {
    const key = 'e:' + entry.email;
    if (await this.ctx.storage.get(key)) return 'dup'; // signing up twice is not an error and not a second entry
    const n = (await this.ctx.storage.get('n')) || 0;
    if (n >= MAX_ENTRIES) return 'full';
    await this.ctx.storage.put({ [key]: { ...entry, at: new Date().toISOString() }, n: n + 1 });
    return 'ok';
  }
  async all() {
    const entries = [...(await this.ctx.storage.list({ prefix: 'e:' })).values()];
    return { count: entries.length, entries: entries.sort((a, b) => a.at.localeCompare(b.at)) };
  }
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname !== '/api/waitlist') return env.ASSETS.fetch(request);
    const list = env.WAITLIST.get(env.WAITLIST.idFromName('fastlog'));

    if (request.method === 'GET') {
      // no key configured means no way to read the list from the web at all
      if (!env.ADMIN_KEY || url.searchParams.get('key') !== env.ADMIN_KEY) return json({ error: 'not found' }, 404);
      return json(await list.all());
    }
    if (request.method !== 'POST') return json({ error: 'method not allowed' }, 405);
    // a form on another site cannot post here on a visitor's behalf
    const origin = request.headers.get('origin');
    if (origin && new URL(origin).host !== url.host) return json({ error: 'forbidden' }, 403);
    if (Number(request.headers.get('content-length') || 0) > 4000) return json({ error: 'too large' }, 413);
    let body;
    try { body = await request.json(); } catch { return json({ error: 'bad request' }, 400); }
    if (body?.website) return json({ ok: true }); // honeypot field: bots fill it, people never see it
    const entry = parseEntry(body);
    if (!entry) return json({ error: 'Please enter a valid email address.' }, 400);
    const r = await list.add(entry);
    return r === 'full' ? json({ error: 'The list is full for now.' }, 503) : json({ ok: true });
  },
};
