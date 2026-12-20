import { describe, expect, it } from 'vitest';
import { buildAndroidContactIntent, buildVCard, canUseAndroidContactIntent, escapeVCardText } from '../src/utils/vcardBuilder';
import { INITIAL_PROFILES } from '../src/data/defaultProfiles';
import { EmployeeProfile } from '../src/types';

const minimal = { id: 'p1', name: 'سارا', mobile: '0912 000 1111' } as EmployeeProfile;

describe('vCard builder', () => {
  it('escapes special characters', () => {
    expect(escapeVCardText('a,b;c\\d\ne')).toBe('a\\,b\\;c\\\\d\\ne');
  });

  it('never writes "undefined" for missing fields', () => {
    const v = buildVCard(minimal, { origin: 'https://card.royaco.com' });
    expect(v).not.toContain('undefined');
    expect(v).not.toContain('TITLE');
    expect(v).not.toContain('ADR');
    expect(v).toContain('TEL;TYPE=CELL,VOICE,PREF:09120001111');
    expect(v).toContain('URL;TYPE=WORK,PREF:https://card.royaco.com/p1');
  });

  it('does not invent a city or postal code', () => {
    const v = buildVCard({ ...minimal, address: 'اصفهان، خیابان چهارباغ' }, { origin: 'https://x' });
    expect(v).toContain('ADR;TYPE=WORK,POSTAL;CHARSET=UTF-8:;;اصفهان، خیابان چهارباغ;;;;ایران');
    expect(v).not.toContain('1939613111');
  });

  it('uses the instagram URL so the link matches the card', () => {
    const v = buildVCard(INITIAL_PROFILES[0], { origin: 'https://x' });
    expect(v).toContain('X-SOCIALPROFILE;TYPE=instagram:https://www.instagram.com/royaco');
  });
});

describe('Android contact intent', () => {
  const full = {
    ...minimal,
    landline: '۰۳۱-۳۲۲۲۰۰۰۰',
    email: 'sara@royaco.com',
    company: 'رویا طرح داخلی',
    title: 'کارشناس فروش',
  } as EmployeeProfile;

  it('opens the new-contact screen with the details filled in', () => {
    const url = buildAndroidContactIntent(full, { origin: 'https://card.royaco.com', fallbackUrl: 'https://card.royaco.com/api/vcard/p1' });
    expect(url.startsWith('intent:#Intent;action=android.intent.action.INSERT;type=vnd.android.cursor.dir/raw_contact;')).toBe(true);
    expect(url.endsWith(';end')).toBe(true);
    expect(url).toContain(`S.name=${encodeURIComponent('سارا')}`);
    expect(url).toContain('S.phone=09120001111;i.phone_type=2');
    expect(url).toContain('S.secondary_phone=03132220000;i.secondary_phone_type=3');
    expect(url).toContain('S.email=sara%40royaco.com;i.email_type=2');
    expect(url).toContain(`S.job_title=${encodeURIComponent('کارشناس فروش')}`);
    expect(url).toContain(`S.browser_fallback_url=${encodeURIComponent('https://card.royaco.com/api/vcard/p1')}`);
  });

  it('never breaks the intent with ; or # in a value', () => {
    const url = buildAndroidContactIntent({ ...full, title: 'فروش; بخش #2' }, { origin: 'https://x', fallbackUrl: 'https://x/v' });
    const body = url.slice('intent:#Intent;'.length, -';end'.length);
    expect(body).not.toContain('#');
    expect(body.split(';').every((p) => /^[A-Za-z._]+=/.test(p))).toBe(true);
  });

  it('uses the landline as the only phone when there is no mobile', () => {
    const url = buildAndroidContactIntent({ ...full, mobile: '' }, { origin: 'https://x', fallbackUrl: 'https://x/v' });
    expect(url).toContain('S.phone=03132220000;i.phone_type=3');
    expect(url).not.toContain('secondary_phone');
  });

  it('is used in Android Chrome but not in in-app browsers or iPhone', () => {
    const chrome = 'Mozilla/5.0 (Linux; Android 14; SM-A546E) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36';
    const webview = 'Mozilla/5.0 (Linux; Android 14; SM-A546E; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/131.0.0.0 Mobile Safari/537.36';
    const insta = chrome + ' Instagram 350.0.0.0';
    const iphone = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1';
    expect(canUseAndroidContactIntent(chrome)).toBe(true);
    expect(canUseAndroidContactIntent(webview)).toBe(false);
    expect(canUseAndroidContactIntent(insta)).toBe(false);
    expect(canUseAndroidContactIntent(iphone)).toBe(false);
  });
});
