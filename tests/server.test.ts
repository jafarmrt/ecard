import fs from 'fs';
import path from 'path';
import request from 'supertest';
import { beforeAll, describe, expect, it } from 'vitest';
import { PNG_1PX, setupTempDataDir } from './helpers';

// The data folder must be set before the server modules are loaded.
const tmp = setupTempDataDir();

let app: import('express').Express;
let db: typeof import('../src/server/db.ts').db;
let injectDynamicOpenGraph: typeof import('../src/server/app.ts').injectDynamicOpenGraph;
let cookie = '';

const auth = () => ({ Cookie: cookie });
const CONSENT = { consent: true };

async function login(password = 'test-admin-password') {
  const res = await request(app).post('/api/auth/login').send({ password });
  const setCookie = (res.headers['set-cookie'] as unknown as string[] | undefined)?.[0] || '';
  return { res, cookie: setCookie.split(';')[0] };
}

beforeAll(async () => {
  const appModule = await import('../src/server/app.ts');
  const dbModule = await import('../src/server/db.ts');
  app = appModule.createApp();
  injectDynamicOpenGraph = appModule.injectDynamicOpenGraph;
  db = dbModule.db;
  const first = await login();
  expect(first.res.status).toBe(200);
  cookie = first.cookie;
});

describe('admin authentication', () => {
  it.each(['roya1403', 'admin123', 'roya2026'])('rejects the old default password %s', async (password) => {
    expect((await login(password)).res.status).toBe(401);
  });

  it('uses an HttpOnly cookie and never returns the token to the page', async () => {
    const { res, cookie: c } = await login();
    expect(res.body.token).toBeUndefined();
    const header = (res.headers['set-cookie'] as unknown as string[])[0];
    expect(header).toMatch(/HttpOnly/);
    expect(header).toMatch(/SameSite=Strict/);
    expect(c).toMatch(/^roya_admin=roya_token_/);
  });

  it('refuses cookie-authenticated changes from another site', async () => {
    const res = await request(app)
      .put('/api/organization')
      .set(auth())
      .set('Origin', 'https://evil.example')
      .send({ slogan: 'x' });
    expect(res.status).toBe(403);
  });

  it('revokes the session on logout', async () => {
    const { cookie: c } = await login();
    expect((await request(app).post('/api/auth/check').set('Cookie', c)).body.valid).toBe(true);
    await request(app).post('/api/auth/logout').set('Cookie', c);
    expect((await request(app).post('/api/auth/check').set('Cookie', c)).body.valid).toBe(false);
  });

  it('requires 10 characters for a new password', async () => {
    const res = await request(app)
      .post('/api/auth/change-password')
      .set(auth())
      .send({ oldPassword: 'test-admin-password', newPassword: 'short-pw1' });
    expect(res.status).toBe(400);
  });
});

describe('profiles', () => {
  it('keeps the full list admin-only', async () => {
    expect((await request(app).get('/api/profiles')).status).toBe(401);
    const res = await request(app).get('/api/profiles').set(auth());
    expect(res.status).toBe(200);
    expect(res.body.profiles.length).toBeGreaterThan(0);
  });

  it('serves a public card without analytics or admin fields', async () => {
    const res = await request(app).get('/api/profiles/tajik');
    expect(res.status).toBe(200);
    expect(res.body.profile.id).toBe('amir-tajik');
    expect(res.body.profile.analytics).toBeUndefined();
    expect(res.body.profile.overrides).toBeUndefined();
    expect(res.body.profile.company).toBeTruthy(); // inherited from the organisation
  });

  it('rejects a duplicate slug instead of hijacking the existing card', async () => {
    const res = await request(app).post('/api/profiles').set(auth()).send({ id: 'new-person', slug: 'tajik', name: 'شخص جدید' });
    expect(res.status).toBe(409);
    expect((await request(app).get('/api/profiles/tajik')).body.profile.id).toBe('amir-tajik');
  });

  it('rejects reserved slugs', async () => {
    const res = await request(app).post('/api/profiles').set(auth()).send({ id: 'reserved-test', slug: 'api', name: 'تست' });
    expect(res.status).toBe(400);
  });

  it('creates a card and prefers an exact id over another card slug', async () => {
    const create = await request(app).post('/api/profiles').set(auth()).send({ id: 'sara', slug: 'sara-k', name: 'سارا', nameEn: 'Sara' });
    expect(create.status).toBe(201);
    const clash = await request(app).post('/api/profiles').set(auth()).send({ id: 'other', slug: 'sara', name: 'دیگر' });
    expect(clash.status).toBe(409);
    expect((await request(app).get('/api/profiles/sara')).body.profile.id).toBe('sara');
    expect((await request(app).get('/api/profiles/sara-k')).body.profile.id).toBe('sara');
  });

  it('does not let a client overwrite analytics', async () => {
    const res = await request(app).put('/api/profiles/sara').set(auth()).send({ name: 'سارا', slug: 'sara-k', analytics: { views: 99999 } });
    expect(res.status).toBe(200);
    expect(res.body.profile.analytics.views).toBe(0);
  });

  it('keeps an old short link working after the slug changes', async () => {
    const res = await request(app).put('/api/profiles/sara').set(auth()).send({ name: 'سارا', slug: 'sara-new' });
    expect(res.status).toBe(200);
    expect(res.body.profile.previousSlugs).toContain('sara-k');
    const old = await request(app).get('/api/profiles/sara-k');
    expect(old.body.profile.id).toBe('sara');
    expect(old.body.canonicalSlug).toBe('sara-new');
    // Nobody else can take the old link.
    const steal = await request(app).post('/api/profiles').set(auth()).send({ id: 'thief', slug: 'sara-k', name: 'x' });
    expect(steal.status).toBe(409);
  });
});

describe('organisation and branches', () => {
  it('tells the admin panel the official site address for NFC and QR links', async () => {
    const without = await request(app).get('/api/organization').set(auth());
    expect(without.body.publicOrigin).toBeNull();
    process.env.PUBLIC_ORIGIN = 'https://card.royaco.com/';
    try {
      const withOrigin = await request(app).get('/api/organization').set(auth()).set('Host', '192.168.1.10:3000');
      expect(withOrigin.body.publicOrigin).toBe('https://card.royaco.com');
    } finally {
      delete process.env.PUBLIC_ORIGIN;
    }
  });

  it('applies a company-wide change to every card that does not override it', async () => {
    const res = await request(app).put('/api/organization').set(auth()).send({ website: 'royaco.ir' });
    expect(res.status).toBe(200);
    expect(res.body.organization.websiteUrl).toBe('https://royaco.ir');
    const card = (await request(app).get('/api/profiles/sara-new')).body.profile;
    expect(card.website).toBe('royaco.ir');
  });

  it('lets one card override an inherited field', async () => {
    await request(app).put('/api/profiles/sara').set(auth()).send({ name: 'سارا', slug: 'sara-new', website: 'sara.example' });
    const list = (await request(app).get('/api/profiles').set(auth())).body.profiles;
    const sara = list.find((p: any) => p.id === 'sara');
    expect(sara.website).toBe('sara.example');
    expect(sara.overrides).toContain('website');
    const tajik = list.find((p: any) => p.id === 'amir-tajik');
    expect(tajik.website).toBe('royaco.ir');
  });

  it('moves cards to the address of a new branch', async () => {
    const created = await request(app)
      .post('/api/branches')
      .set(auth())
      .send({ name: 'شوروم غرب', address: 'سعادت‌آباد', landline: '021 1111 2222', mapLocation: { lat: 35.78, lng: 51.37 } });
    expect(created.status).toBe(201);
    const branchId = created.body.branch.id;
    await request(app).put('/api/profiles/sara').set(auth()).send({ name: 'سارا', slug: 'sara-new', branchId });
    const card = (await request(app).get('/api/profiles/sara-new')).body.profile;
    expect(card.address).toBe('سعادت‌آباد');
    expect(card.landline).toBe('021 1111 2222');
    expect(card.mapLocation.lat).toBeCloseTo(35.78);
  });
});

describe('archiving', () => {
  it('archives instead of deleting and sends visitors to the replacement card', async () => {
    await request(app).post('/api/profiles').set(auth()).send({ id: 'leaver', slug: 'leaver', name: 'همکار سابق' });
    const del = await request(app).delete('/api/profiles/leaver').set(auth());
    expect(del.status).toBe(200);
    expect(del.body.archived).toBe(true);
    // Without a replacement: the card is unavailable but the company info is shown.
    const gone = await request(app).get('/api/profiles/leaver');
    expect(gone.status).toBe(410);
    expect(gone.body.company.company).toBeTruthy();
    // With a replacement: visitors land on the colleague's card.
    await request(app).post('/api/profiles/leaver/archive').set(auth()).send({ redirectTo: 'amir-tajik' });
    const redirected = await request(app).get('/api/profiles/leaver');
    expect(redirected.status).toBe(200);
    expect(redirected.body.profile.id).toBe('amir-tajik');
    expect(redirected.body.replacedFrom.name).toBe('همکار سابق');
  });

  it('only deletes archived cards permanently', async () => {
    const active = await request(app).delete('/api/profiles/amir-tajik?permanent=1').set(auth());
    expect(active.status).toBe(409);
    const removed = await request(app).delete('/api/profiles/leaver?permanent=1').set(auth());
    expect(removed.status).toBe(200);
    expect((await request(app).get('/api/profiles/leaver')).status).toBe(404);
  });

  it('can bring an archived card back', async () => {
    await request(app).post('/api/profiles').set(auth()).send({ id: 'back', name: 'بازگشت' });
    await request(app).post('/api/profiles/back/archive').set(auth()).send({});
    expect((await request(app).get('/api/profiles/back')).status).toBe(410);
    await request(app).post('/api/profiles/back/restore').set(auth());
    expect((await request(app).get('/api/profiles/back')).status).toBe(200);
  });
});

describe('leads', () => {
  it('validates the mobile number, name and consent', async () => {
    const bad = await request(app).post('/api/leads').send({ profileId: 'amir-tajik', customerName: 'علی', customerMobile: '123', ...CONSENT });
    expect(bad.status).toBe(400);
    const longName = await request(app)
      .post('/api/leads')
      .send({ profileId: 'amir-tajik', customerName: 'x'.repeat(500), customerMobile: '09121234567', ...CONSENT });
    expect(longName.status).toBe(400);
    const noConsent = await request(app).post('/api/leads').send({ profileId: 'amir-tajik', customerName: 'علی', customerMobile: '09121234567' });
    expect(noConsent.status).toBe(400);
    const badTopic = await request(app)
      .post('/api/leads')
      .send({ profileId: 'amir-tajik', customerName: 'علی', customerMobile: '09121234567', topic: 'هک', ...CONSENT });
    expect(badTopic.status).toBe(400);
  });

  it('normalises the number, stores topic and consent and keeps the right employee', async () => {
    const res = await request(app)
      .post('/api/leads')
      .send({ profileId: 'sara', customerName: 'علی رضایی', customerMobile: '+98 912 123 4567', topic: 'استعلام قیمت', source: 'qr', ...CONSENT });
    expect(res.status).toBe(201);
    expect(res.body.lead.customerMobile).toBeUndefined(); // the public reply does not echo data
    const leads = (await request(app).get('/api/leads').set(auth())).body.leads;
    const lead = leads.find((l: any) => l.id === res.body.lead.id);
    expect(lead.customerMobile).toBe('09121234567');
    expect(lead.profileId).toBe('sara');
    expect(lead.topic).toBe('استعلام قیمت');
    expect(lead.consentAt).toBeTruthy();
    expect(lead.source).toBe('qr');
  });

  it('does not attribute a lead for an unknown card to someone else', async () => {
    const res = await request(app).post('/api/leads').send({ profileId: 'nobody', customerName: 'مهمان', customerMobile: '09351234567', ...CONSENT });
    expect(res.status).toBe(201);
    const leads = (await request(app).get('/api/leads').set(auth())).body.leads;
    expect(leads.find((l: any) => l.id === res.body.lead.id).profileId).toBe('');
  });

  it('merges a repeated request from the same number for the same card into one', async () => {
    const send = (note: string) =>
      request(app).post('/api/leads').send({ profileId: 'sara', customerName: 'تکراری', customerMobile: '09127776655', note, ...CONSENT });
    const first = await send('بار اول');
    const second = await send('بار دوم');
    expect(second.status).toBe(201);
    expect(second.body.lead.id).toBe(first.body.lead.id);
    const leads = (await request(app).get('/api/leads').set(auth())).body.leads.filter((l: any) => l.customerMobile === '09127776655');
    expect(leads).toHaveLength(1);
    expect(leads[0].note).toBe('بار اول\nبار دوم');
  });

  it('tracks the follow-up of a request and reopens it when the customer asks again', async () => {
    const send = () =>
      request(app).post('/api/leads').send({ profileId: 'sara', customerName: 'پیگیری', customerMobile: '09125554433', ...CONSENT });
    const created = await send();
    const id = created.body.lead.id;
    let lead = (await request(app).get('/api/leads').set(auth())).body.leads.find((l: any) => l.id === id);
    expect(lead.status).toBe('new');
    expect((await request(app).get('/api/analytics/summary').set(auth())).body.summary.newLeads).toBeGreaterThan(0);

    const upd = await request(app).put(`/api/leads/${id}`).set(auth()).send({ status: 'closed', followupNote: 'پیش‌فاکتور فرستاده شد' });
    expect(upd.status).toBe(200);
    expect(upd.body.lead.status).toBe('closed');
    expect(upd.body.lead.followupNote).toBe('پیش‌فاکتور فرستاده شد');
    expect((await request(app).put(`/api/leads/${id}`).set(auth()).send({ status: 'hacked' })).status).toBe(400);
    expect((await request(app).put(`/api/leads/${id}`).send({ status: 'new' })).status).toBe(401);
    expect((await request(app).put('/api/leads/nope').set(auth()).send({ status: 'new' })).status).toBe(404);

    await send();
    lead = (await request(app).get('/api/leads').set(auth())).body.leads.find((l: any) => l.id === id);
    expect(lead.status).toBe('new');
    expect(lead.followupNote).toBe('پیش‌فاکتور فرستاده شد');
  });

  it('silently drops honeypot submissions', async () => {
    const before = (await request(app).get('/api/leads').set(auth())).body.count;
    const res = await request(app)
      .post('/api/leads')
      .send({ profileId: 'sara', customerName: 'ربات', customerMobile: '09121234567', website: 'spam', ...CONSENT });
    expect(res.status).toBe(201);
    expect((await request(app).get('/api/leads').set(auth())).body.count).toBe(before);
  });
});

describe('vCard', () => {
  it('works for a card with only a name and never prints "undefined"', async () => {
    await request(app).post('/api/profiles').set(auth()).send({ id: 'minimal', name: 'حداقلی' });
    const res = await request(app).get('/api/vcard/minimal');
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toContain('text/vcard');
    expect(res.text).toContain('FN;CHARSET=UTF-8:حداقلی');
    expect(res.text).not.toContain('undefined');
    expect(res.text).not.toMatch(/^TITLE/m);
  });
});

describe('analytics', () => {
  it('stores dated events with source and device and ignores link-preview bots', async () => {
    const iphone = 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X)';
    expect((await request(app).post('/api/analytics/sara/event').set('User-Agent', iphone).send({ event: 'instagram' })).status).toBe(200);
    expect((await request(app).post('/api/analytics/sara/event').set('User-Agent', iphone).send({ event: 'view', source: 'nfc' })).status).toBe(200);
    expect((await request(app).post('/api/analytics/sara/event').set('User-Agent', 'TelegramBot (like TwitterBot)').send({ event: 'view' })).status).toBe(200);
    expect((await request(app).post('/api/analytics/sara/event').send({ event: 'hack' })).status).toBe(400);

    const summary = (await request(app).get('/api/analytics/summary').set(auth())).body.summary;
    expect(summary.totalInstagramClicks).toBe(1);
    expect(summary.totalViews).toBe(1); // the bot was not counted
    expect(summary.totalNfcTaps).toBe(1);

    const series = (await request(app).get('/api/analytics/timeseries?profileId=sara').set(auth())).body;
    const tehranToday = new Date(Date.now() + 210 * 60 * 1000).toISOString().slice(0, 10);
    const today = series.days.find((d: any) => d.day === tehranToday);
    expect(today.views).toBe(1);
    expect(today.interactions).toBe(1);
    expect(series.bySource).toEqual([{ source: 'nfc', device: 'ios', n: 1 }]);
  });

  it('returns a row for every day in the range, including quiet days', async () => {
    const res = await request(app).get('/api/analytics/timeseries?from=2026-01-01&to=2026-01-07').set(auth());
    expect(res.body.days.map((d: any) => d.day)).toEqual([
      '2026-01-01',
      '2026-01-02',
      '2026-01-03',
      '2026-01-04',
      '2026-01-05',
      '2026-01-06',
      '2026-01-07',
    ]);
    expect(res.body.days.every((d: any) => d.views === 0)).toBe(true);
  });
});

describe('uploads', () => {
  it('stores an uploaded image as optimised WebP (raw body)', async () => {
    const png = Buffer.from(PNG_1PX.split(',')[1], 'base64');
    const res = await request(app)
      .post('/api/upload-image?type=avatar&profileId=sara')
      .set(auth())
      .set('Content-Type', 'image/png')
      .send(png);
    expect(res.status).toBe(200);
    expect(res.body.url).toMatch(/^\/uploads\/images\/avatar-sara-.+\.webp$/);
  });

  it('still accepts the old base64 JSON upload', async () => {
    const res = await request(app).post('/api/upload-image').set(auth()).send({ fileData: PNG_1PX, type: 'logo' });
    expect(res.status).toBe(200);
  });

  it('rejects SVG and files that only pretend to be images', async () => {
    const svg = 'data:image/svg+xml;base64,' + Buffer.from('<svg onload="alert(1)"></svg>').toString('base64');
    expect((await request(app).post('/api/upload-image').set(auth()).send({ fileData: svg })).status).toBe(400);
    const fake = Buffer.from('<script>alert(1)</script>'.repeat(3));
    expect((await request(app).post('/api/upload-image').set(auth()).set('Content-Type', 'image/png').send(fake)).status).toBe(400);
  });

  it('rejects a fake PDF', async () => {
    const res = await request(app)
      .post('/api/upload-pdf?fileName=x.pdf')
      .set(auth())
      .set('Content-Type', 'application/pdf')
      .send(Buffer.from('<html></html>'));
    expect(res.status).toBe(400);
  });

  it('lets one card have its own catalog PDF that company-wide saves do not replace', async () => {
    const pdf = Buffer.from('%PDF-1.4\n%test card catalog\n');
    const own = (await request(app).post('/api/upload-pdf?fileName=sara.pdf').set(auth()).set('Content-Type', 'application/pdf').send(pdf)).body.url;
    expect(own).toMatch(/^\/uploads\/catalog-.*sara\.pdf$/);
    await request(app).put('/api/profiles/sara').set(auth()).send({ name: 'سارا', slug: 'sara-new', catalogPdfUrl: own });

    const card = (await request(app).get('/api/profiles/sara-new')).body.profile;
    expect(card.catalogPdfUrl).toBe(own);
    expect(card.catalogSizeBytes).toBe(pdf.length);
    const others = (await request(app).get('/api/profiles').set(auth())).body.profiles.filter((p: any) => p.id !== 'sara');
    expect(others.every((p: any) => p.catalogPdfUrl !== own)).toBe(true);

    // Saving the company with "apply to all cards" keeps the card's own PDF.
    const companyPdf = (await request(app).post('/api/upload-pdf?fileName=company.pdf').set(auth()).set('Content-Type', 'application/pdf').send(pdf)).body.url;
    await request(app).put('/api/organization').set(auth()).send({ catalogPdfUrl: companyPdf, clearOverrides: true });
    expect((await request(app).get('/api/profiles/sara-new')).body.profile.catalogPdfUrl).toBe(own);
    expect((await request(app).get('/api/profiles/amir-tajik')).body.profile.catalogPdfUrl).toBe(companyPdf);
    expect(db.cleanupUploads(0)).not.toContain(own);

    // Clearing it sends the card back to the company catalog.
    await request(app).put('/api/profiles/sara').set(auth()).send({ name: 'سارا', slug: 'sara-new', catalogPdfUrl: '' });
    const back = (await request(app).get('/api/profiles').set(auth())).body.profiles.find((p: any) => p.id === 'sara');
    expect(back.catalogPdfUrl).toBe(companyPdf);
    expect(back.overrides).not.toContain('catalogPdfUrl');
  });

  it('removes uploaded files that no card uses', async () => {
    const png = Buffer.from(PNG_1PX.split(',')[1], 'base64');
    const used = (await request(app).post('/api/upload-image?profileId=back').set(auth()).set('Content-Type', 'image/png').send(png)).body.url;
    const unused = (await request(app).post('/api/upload-image?profileId=tmp').set(auth()).set('Content-Type', 'image/png').send(png)).body.url;
    await request(app).put('/api/profiles/back').set(auth()).send({ name: 'بازگشت', avatarUrl: used });
    const removed = db.cleanupUploads(0);
    expect(removed).toContain(unused);
    expect(removed).not.toContain(used);
  });
});

describe('backup and restore', () => {
  it('never contains credentials', async () => {
    const res = await request(app).get('/api/backup').set(auth());
    expect(res.status).toBe(200);
    const text = JSON.stringify(res.body);
    expect(text).not.toMatch(/admin_hash|adminSalt|adminPasswordHash|session_secret|sessionSecret/);
    expect(res.body.organization).toBeTruthy();
    expect(Array.isArray(res.body.branches)).toBe(true);
  });

  it('previews, keeps a safety copy, then restores', async () => {
    const backup = (await request(app).get('/api/backup').set(auth())).body;
    const smaller = { ...backup, profiles: backup.profiles.filter((p: any) => p.id !== 'minimal') };
    const preview = (await request(app).post('/api/restore/preview').set(auth()).send(smaller)).body.preview;
    expect(preview.valid).toBe(true);
    expect(preview.removed).toEqual(['minimal']);

    const res = await request(app).post('/api/restore').set(auth()).send(smaller);
    expect(res.status).toBe(200);
    expect(res.body.safetyCopy).toMatch(/^roya-pre-restore-.*\.db$/);
    expect(fs.existsSync(path.join(tmp, 'data', 'backups', res.body.safetyCopy))).toBe(true);
    expect((await request(app).get('/api/profiles/minimal')).status).toBe(404);
    expect((await request(app).get('/api/profiles/sara-k')).body.profile.id).toBe('sara'); // old links survive
  });

  it('refuses a broken backup', async () => {
    const res = await request(app).post('/api/restore').set(auth()).send({ profiles: [{ id: '../x', name: 1 }] });
    expect(res.status).toBe(400);
  });

  it('the old reset button is gone', async () => {
    expect((await request(app).post('/api/profiles/reset').set(auth())).status).toBe(404);
  });
});

describe('admin tools', () => {
  it('reports system health and writes the audit log', async () => {
    const health = (await request(app).get('/api/admin/health').set(auth())).body.health;
    expect(health.version).toBeTruthy();
    expect(health.profiles).toBeGreaterThan(0);
    expect(health.databaseBytes).toBeGreaterThan(0);
    expect(health.lastBackupAt).toBeTruthy(); // the pre-restore copy
    const log = (await request(app).get('/api/audit').set(auth())).body;
    const actions = log.entries.map((e: any) => `${e.action}:${e.entity}`);
    expect(actions).toContain('restore:backup');
    expect(actions).toContain('archive:profile');
    expect(actions).toContain('login:session');
  });
});

describe('pages', () => {
  const tpl = () => fs.readFileSync(path.resolve('index.html'), 'utf-8');
  const fakeReq = (url: string) =>
    ({ path: url, originalUrl: url, query: {}, headers: { host: 'card.test' }, protocol: 'https', get: () => 'card.test' }) as any;

  it('returns 404 for an unknown card and fills Open Graph for a known one', () => {
    expect(injectDynamicOpenGraph(tpl(), fakeReq('/no-such-card')).status).toBe(404);
    const known = injectDynamicOpenGraph(tpl(), fakeReq('/tajik'));
    expect(known.status).toBe(200);
    expect(known.html).toContain('<meta property="og:title" content="امیر تاجیک');
    expect(known.html).toContain('/api/og/amir-tajik.png');
  });

  it('serves the admin panel page instead of a "card not found" 404', () => {
    expect(injectDynamicOpenGraph(tpl(), fakeReq('/admin')).status).toBe(200);
  });

  it('renders a 1200x630 link preview image', async () => {
    const res = await request(app).get('/api/og/amir-tajik.png');
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toBe('image/png');
    const sharp = (await import('sharp')).default;
    const meta = await sharp(res.body).metadata();
    expect([meta.width, meta.height]).toEqual([1200, 630]);
  });

  it('returns JSON for unknown API routes', async () => {
    const res = await request(app).get('/api/nope');
    expect(res.status).toBe(404);
    expect(res.body.success).toBe(false);
  });

  it('sends basic security headers', async () => {
    const res = await request(app).get('/api/health');
    expect(res.headers['x-content-type-options']).toBe('nosniff');
  });
});

describe('analytics details', () => {
  it('does not count a logged-in admin opening a card', async () => {
    const before = (await request(app).get('/api/analytics/summary').set(auth())).body.summary.totalViews;
    const res = await request(app).post('/api/analytics/sara/event').set(auth()).send({ event: 'view' });
    expect(res.body.ignored).toBe(true);
    expect((await request(app).get('/api/analytics/summary').set(auth())).body.summary.totalViews).toBe(before);
  });

  it('groups days by Tehran time and compares cards over the same range', async () => {
    const dbModule = await import('../src/server/db.ts');
    // 22:00 UTC on 1 Feb is already 2 Feb in Tehran.
    expect(dbModule.tehranDay(new Date('2026-02-01T22:00:00Z'))).toBe('2026-02-02');
    expect(dbModule.tehranDayStartUtc('2026-02-02')).toBe('2026-02-01T20:30:00.000Z');

    await request(app).post('/api/analytics/sara/event').set('User-Agent', 'Mozilla/5.0 (Linux; Android 14)').send({ event: 'view' });
    const res = await request(app).get('/api/analytics/timeseries?days=7').set(auth());
    expect(res.body.days).toHaveLength(7);
    const sara = res.body.byProfile.find((r: any) => r.profileId === 'sara');
    expect(sara.views).toBeGreaterThan(0);
  });
});

describe('public card extras', () => {
  it('opens the vCard inline for iPhone and reports the catalog size', async () => {
    const inline = await request(app).get('/api/vcard/sara?inline=1');
    expect(inline.status).toBe(200);
    expect(inline.headers['content-disposition']).toMatch(/^inline/);
    expect((await request(app).get('/api/vcard/sara')).headers['content-disposition']).toMatch(/^attachment/);
    const card = await request(app).get('/api/profiles/sara');
    if (card.body.profile.catalogPdfUrl === '/roya-catalog.pdf') expect(card.body.profile.catalogSizeBytes).toBeGreaterThan(0);
  });
});

describe('employee self edit', () => {
  const PROFILE = { id: 'neda', name: 'ندا احمدی', title: 'کارشناس فروش', mobile: '09121112233', whatsapp: '09121112233', email: 'old@royaco.com' };

  async function setup() {
    await request(app).post('/api/profiles').set(auth()).send(PROFILE);
    const link = await request(app).post('/api/profiles/neda/edit-link').set(auth());
    expect(link.status).toBe(201);
    return String(link.body.url).split('#')[1];
  }

  it('needs a valid private link and only admins can create one', async () => {
    expect((await request(app).post('/api/profiles/neda/edit-link')).status).toBe(401);
    expect((await request(app).get('/api/self-edit')).status).toBe(404);
    expect((await request(app).get('/api/self-edit').set('X-Edit-Token', 'x'.repeat(32))).status).toBe(404);
    const token = await setup();
    const res = await request(app).get('/api/self-edit').set('X-Edit-Token', token);
    expect(res.status).toBe(200);
    expect(res.headers['x-robots-tag']).toMatch(/noindex/);
    expect(res.body.card.name).toBe(PROFILE.name);
    expect(res.body.card.values.email).toBe('old@royaco.com');
    // Only the hash is stored, never the link itself.
    const links = (await request(app).get('/api/edit-requests').set(auth())).body.links;
    expect(JSON.stringify(links)).not.toContain(token);
  });

  it('keeps changes pending until an admin approves them', async () => {
    const token = await setup();
    const sent = await request(app)
      .post('/api/self-edit')
      .set('X-Edit-Token', token)
      .send({ email: 'Neda@RoyaCo.com', instagram: 'https://www.instagram.com/neda.design/', whatsapp: '۰۹۳۵ ۱۲۳ ۴۵۶۷', name: 'hacker', photo: PNG_1PX });
    expect(sent.status).toBe(201);
    const pending = sent.body.card.pending;
    expect(pending.changes).toMatchObject({ email: 'neda@royaco.com', instagram: 'neda.design', whatsapp: '09351234567' });
    expect(pending.changes.avatarUrl).toMatch(/^\/uploads\//);
    expect(pending.changes.name).toBeUndefined();

    // Not live yet.
    expect((await request(app).get('/api/profiles/neda')).body.profile.email).toBe('old@royaco.com');
    expect((await request(app).get('/api/analytics/summary').set(auth())).body.summary.pendingEdits).toBeGreaterThan(0);
    // The photo is kept while the request waits.
    expect(db.referencedUploads().has(pending.changes.avatarUrl)).toBe(true);

    const approved = await request(app).post(`/api/edit-requests/${pending.id}/approve`).set(auth());
    expect(approved.status).toBe(200);
    const card = (await request(app).get('/api/profiles/neda')).body.profile;
    expect(card.email).toBe('neda@royaco.com');
    expect(card.whatsapp).toBe('09351234567');
    expect(card.instagramUrl).toBe('https://www.instagram.com/neda.design');
    expect(card.avatarUrl).toBe(pending.changes.avatarUrl);
    expect(card.name).toBe(PROFILE.name);
    expect((await request(app).post(`/api/edit-requests/${pending.id}/reject`).set(auth())).status).toBe(409);
  });

  it('rejects invalid values, empty changes, and a rejected request changes nothing', async () => {
    const token = await setup();
    expect((await request(app).post('/api/self-edit').set('X-Edit-Token', token).send({ email: 'not-an-email' })).status).toBe(400);
    expect((await request(app).post('/api/self-edit').set('X-Edit-Token', token).send({ whatsapp: '123' })).status).toBe(400);
    const current = (await request(app).get('/api/self-edit').set('X-Edit-Token', token)).body.card.values;
    expect((await request(app).post('/api/self-edit').set('X-Edit-Token', token).send({ email: current.email })).status).toBe(400);
    // The same number written differently is not a change.
    const spaced = current.whatsapp.replace(/^(\d{4})(\d{3})(\d{4})$/, '$1 $2 $3');
    expect((await request(app).post('/api/self-edit').set('X-Edit-Token', token).send({ whatsapp: spaced })).status).toBe(400);

    // A newer request replaces the one still waiting.
    await request(app).post('/api/self-edit').set('X-Edit-Token', token).send({ email: 'first@royaco.com' });
    const second = await request(app).post('/api/self-edit').set('X-Edit-Token', token).send({ email: 'second@royaco.com' });
    const waiting = (await request(app).get('/api/edit-requests').set(auth())).body.requests.filter(
      (r: any) => r.profileId === 'neda' && r.status === 'pending'
    );
    expect(waiting).toHaveLength(1);
    expect(waiting[0].changes.email).toBe('second@royaco.com');

    await request(app).post(`/api/edit-requests/${second.body.card.pending.id}/reject`).set(auth());
    expect((await request(app).get('/api/profiles/neda')).body.profile.email).toBe(current.email);
  });

  it('a new link replaces the old one, and links can be revoked', async () => {
    const first = await setup();
    const second = await setup();
    expect((await request(app).get('/api/self-edit').set('X-Edit-Token', first)).status).toBe(404);
    expect((await request(app).get('/api/self-edit').set('X-Edit-Token', second)).status).toBe(200);
    await request(app).delete('/api/profiles/neda/edit-link').set(auth());
    expect((await request(app).get('/api/self-edit').set('X-Edit-Token', second)).status).toBe(404);
  });

  it('an empty Instagram goes back to the company page', async () => {
    const token = await setup();
    const sent = await request(app).post('/api/self-edit').set('X-Edit-Token', token).send({ instagram: '' });
    await request(app).post(`/api/edit-requests/${sent.body.card.pending.id}/approve`).set(auth());
    const card = (await request(app).get('/api/profiles/neda')).body.profile;
    const org = (await request(app).get('/api/organization').set(auth())).body.organization;
    expect(card.instagramUrl).toBe(org.instagramUrl);
  });
});

describe('phase 5: follow-up, privacy and reports', () => {
  it('keeps the campaign of a request and reports campaigns and the previous period', async () => {
    await request(app).post('/api/analytics/sara/event').set('User-Agent', 'Mozilla/5.0 (Linux; Android 14)').send({ event: 'view', campaign: 'Expo-1405' });
    const lead = await request(app)
      .post('/api/leads')
      .set('X-Forwarded-For', '10.5.0.50')
      .send({ profileId: 'sara', customerName: 'مشتری نمایشگاه', customerMobile: '09127770001', campaign: 'Expo-1405', ...CONSENT });
    expect(lead.status).toBe(201);
    const leads = (await request(app).get('/api/leads').set(auth())).body.leads;
    expect(leads.find((l: any) => l.customerMobile === '09127770001').campaign).toBe('expo-1405');

    const res = await request(app).get('/api/analytics/timeseries?days=7').set(auth());
    expect(res.body.totals.views).toBeGreaterThan(0);
    expect(res.body.totals.leads).toBeGreaterThan(0);
    expect(res.body.previous).toMatchObject({ views: expect.any(Number) });
    // The previous period ends the day before this one starts.
    expect(Date.parse(res.body.from) - Date.parse(res.body.previous.to)).toBe(86400000);
    expect(res.body.byCampaign.find((c: any) => c.campaign === 'expo-1405')).toMatchObject({ views: 1, leads: 1 });
  });

  it('counts requests nobody answered for 48 hours', async () => {
    const before = (await request(app).get('/api/analytics/summary').set(auth())).body.summary.overdueLeads;
    await request(app).post('/api/leads').set('X-Forwarded-For', '10.5.0.51').send({ profileId: 'sara', customerName: 'مشتری قدیمی', customerMobile: '09125554433', ...CONSENT });
    const id = (await request(app).get('/api/leads').set(auth())).body.leads.find((l: any) => l.customerMobile === '09125554433').id;
    const sqlite = await import('../src/server/sqlite.ts');
    const conn = sqlite.openDatabase(sqlite.getDbPath(process.env.DATA_DIR!));
    conn.prepare('UPDATE leads SET created_at = ? WHERE id = ?').run(new Date(Date.now() - 50 * 3600000).toISOString(), id);
    conn.close();
    expect((await request(app).get('/api/analytics/summary').set(auth())).body.summary.overdueLeads).toBe(before + 1);
    await request(app).put(`/api/leads/${id}`).set(auth()).send({ status: 'contacted' });
    expect((await request(app).get('/api/analytics/summary').set(auth())).body.summary.overdueLeads).toBe(before);
  });

  it('deletes every request of a customer who asks, and only admins can', async () => {
    await request(app).post('/api/leads').set('X-Forwarded-For', '10.5.0.52').send({ profileId: 'sara', customerName: 'حذفم کنید', customerMobile: '09123334455', ...CONSENT });
    expect((await request(app).post('/api/leads/purge').send({ mobile: '09123334455' })).status).toBe(401);
    expect((await request(app).post('/api/leads/purge').set(auth()).send({ mobile: '123' })).status).toBe(400);
    expect((await request(app).post('/api/leads/purge').set(auth()).send({ closedOlderThanDays: 5 })).status).toBe(400);
    const res = await request(app).post('/api/leads/purge').set(auth()).send({ mobile: '۰۹۱۲۳۳۳۴۴۵۵' });
    expect(res.body.removed).toBe(1);
    const leads = (await request(app).get('/api/leads').set(auth())).body.leads;
    expect(leads.some((l: any) => l.customerMobile === '09123334455')).toBe(false);
  });

  it('keeps the printed-card status and NFC serial private', async () => {
    const card = (await request(app).get('/api/profiles').set(auth())).body.profiles.find((p: any) => p.id === 'sara');
    const saved = await request(app)
      .put('/api/profiles/sara')
      .set(auth())
      .send({ ...card, physicalCard: 'delivered', nfcTagSerial: ' 04:A2:3B:11 ' });
    expect(saved.body.profile).toMatchObject({ physicalCard: 'delivered', nfcTagSerial: '04:A2:3B:11' });
    const pub = (await request(app).get('/api/profiles/sara')).body.profile;
    expect(pub.physicalCard).toBeUndefined();
    expect(pub.nfcTagSerial).toBeUndefined();
    const bad = await request(app).put('/api/profiles/sara').set(auth()).send({ ...card, physicalCard: 'stolen' });
    expect(bad.body.profile.physicalCard).toBeUndefined();
  });
});

describe('phase 6: working hours and project photos', () => {
  it('shows the branch working hours on its cards', async () => {
    const branch = (await request(app).get('/api/branches').set(auth())).body.branches[0];
    const saved = await request(app)
      .put(`/api/branches/${branch.id}`)
      .set(auth())
      .send({ ...branch, workingHours: 'شنبه تا چهارشنبه ۹ تا ۱۸' });
    expect(saved.status).toBe(200);
    const card = (await request(app).get('/api/profiles').set(auth())).body.profiles.find((p: any) => p.branchId === branch.id && p.status === 'active');
    const pub = (await request(app).get(`/api/profiles/${card.id}`)).body.profile;
    expect(pub.workingHours).toBe('شنبه تا چهارشنبه ۹ تا ۱۸');
  });

  it('keeps only uploaded photos in the gallery and shows them on every card', async () => {
    const upload = await request(app).post('/api/upload-image?type=gallery').set(auth()).set('Content-Type', 'image/png').send(Buffer.from(PNG_1PX.split(',')[1], 'base64'));
    expect(upload.status).toBe(200);
    const url = upload.body.url;
    const res = await request(app)
      .put('/api/organization')
      .set(auth())
      .send({ gallery: [url, 'https://evil.example/x.jpg', 'javascript:alert(1)'] });
    expect(res.body.organization.gallery).toEqual([url]);
    expect((await request(app).get('/api/profiles/sara')).body.profile.gallery).toEqual([url]);
    expect(db.referencedUploads().has(url)).toBe(true);

    // Saving a card does not copy the gallery into it.
    const card = (await request(app).get('/api/profiles').set(auth())).body.profiles.find((p: any) => p.id === 'sara');
    await request(app).put('/api/profiles/sara').set(auth()).send(card);
    await request(app).put('/api/organization').set(auth()).send({ gallery: [] });
    expect((await request(app).get('/api/profiles/sara')).body.profile.gallery).toEqual([]);
  });
});
