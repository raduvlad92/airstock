import { ensureUser, type OutgoingEmail, uuidv7 } from '@airstock/core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ownerQuery } from '../../../test/helpers.ts';
import { SESSION_COOKIE } from '../src/session.ts';
import type { WorkosUser } from '../src/workos.ts';
import {
  cookieHeader,
  cookiesFrom,
  json,
  PUBLIC_URL,
  signInAs,
  type TestApp,
  testApp,
} from './setup.ts';

// Invite-only sign-up (ADR 0041).

const ADMIN_EMAIL = `admin.${uuidv7().slice(-8)}@example.com`;
const sent: OutgoingEmail[] = [];
let failSends = false;
const sender = {
  async send(email: OutgoingEmail) {
    if (failSends) throw new Error('provider down');
    sent.push(email);
    return { id: `msg_${sent.length}` };
  },
};

let t: TestApp;
beforeAll(async () => {
  t = await testApp({ signup: 'invite', admins: [ADMIN_EMAIL], email: sender });
});
afterAll(() => t.close());

function person(
  email = `${uuidv7()}@example.com`,
  firstName: string | null = 'Ilinca',
): WorkosUser {
  return { id: `user_${uuidv7().replace(/-/g, '')}`, email, firstName, lastName: null };
}

/** Provider sign-in through the real routes; returns the callback response. */
async function signInWithGoogle(user: WorkosUser): Promise<Response> {
  const code = `code-${user.id}`;
  t.workos.addUser(code, user);
  const start = await t.app.request('/auth/oauth/google?return_to=%2Fapp');
  const state = new URL(start.headers.get('location')!).searchParams.get('state')!;
  return t.app.request(`/auth/callback?code=${code}&state=${state}`, {
    headers: { cookie: cookieHeader(cookiesFrom(start)) },
  });
}

async function accessRow(email: string) {
  const [row] = await ownerQuery<{
    status: string;
    request_count: number;
    method: string | null;
    display_name: string | null;
    confirmation_sent_at: Date | null;
    invite_sent_at: Date | null;
    user_id: string | null;
  }>('select * from access_requests where email_normalized = lower($1)', [email]);
  return row;
}

async function usersWithEmail(email: string) {
  const rows = await ownerQuery<{ id: string }>(
    'select id from users where lower(email) = lower($1)',
    [email],
  );
  return rows.length;
}

async function admin() {
  const user = person(ADMIN_EMAIL, 'Admin');
  await ensureUser(t.db, { providerUserId: user.id, email: user.email });
  return signInAs(t, user);
}

async function adminPage(cookie: string, query = '') {
  return t.app.request(`/admin/access${query}`, { headers: { cookie } });
}

async function invite(cookie: string, email: string, csrf?: string) {
  const token =
    csrf ?? /name="csrf" value="([^"]+)"/.exec(await (await adminPage(cookie)).text())![1]!;
  return t.app.request('/admin/access/invite', {
    method: 'POST',
    headers: {
      cookie,
      origin: PUBLIC_URL,
      'content-type': 'application/x-www-form-urlencoded',
    },
    body: new URLSearchParams({ csrf: token, email }),
  });
}

describe('invite-only sign-up (ADR 0041)', () => {
  it('puts a new person on the list instead of creating an account, and emails them once', async () => {
    const newcomer = person();
    const res = await signInWithGoogle(newcomer);
    expect(res.status).toBe(200);
    const page = await res.text();
    expect(page).toContain('You are on the list');
    expect(page).toContain(newcomer.email);
    // No session and no account.
    expect(cookiesFrom(res)[SESSION_COOKIE]).toBeUndefined();
    expect(await usersWithEmail(newcomer.email)).toBe(0);
    const row = await accessRow(newcomer.email);
    expect(row).toMatchObject({
      status: 'waiting',
      request_count: 1,
      method: 'google',
      display_name: 'Ilinca',
    });
    expect(row?.confirmation_sent_at).not.toBeNull();

    const toThem = sent.filter((m) => m.to === newcomer.email);
    expect(toThem).toHaveLength(1);
    expect(toThem[0]!.subject).toBe('You are on the Airstock list');
    expect(toThem[0]!.text).toContain(`We will email ${newcomer.email}`);
    const toAdmin = sent.filter((m) => m.to === ADMIN_EMAIL && m.text.includes(newcomer.email));
    expect(toAdmin).toHaveLength(1);
    expect(toAdmin[0]!.text).toContain(`${PUBLIC_URL}/admin/access`);

    // Trying again: still waiting, counted, and nobody is emailed a second time.
    const again = await signInWithGoogle(newcomer);
    expect(again.status).toBe(200);
    expect(cookiesFrom(again)[SESSION_COOKIE]).toBeUndefined();
    expect((await accessRow(newcomer.email))?.request_count).toBe(2);
    expect(sent.filter((m) => m.text.includes(newcomer.email))).toHaveLength(2);
  });

  it('puts someone signing in with an emailed code on the list too', async () => {
    const newcomer = person(`code.${uuidv7().slice(-6)}@example.com`, null);
    t.workos.addUser(`code-${newcomer.id}`, newcomer);
    const send = await t.app.request('/auth/magic/send', {
      method: 'POST',
      headers: { origin: PUBLIC_URL, 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ email: newcomer.email, return_to: '/app' }),
    });
    const verify = await t.app.request('/auth/magic/verify', {
      method: 'POST',
      headers: {
        origin: PUBLIC_URL,
        cookie: cookieHeader(cookiesFrom(send)),
        'content-type': 'application/x-www-form-urlencoded',
      },
      body: new URLSearchParams({ code: '123456' }),
    });
    expect(verify.status).toBe(200);
    expect(await verify.text()).toContain('You are on the list');
    expect(cookiesFrom(verify)[SESSION_COOKIE]).toBeUndefined();
    expect(await accessRow(newcomer.email)).toMatchObject({
      status: 'waiting',
      method: 'email_code',
      display_name: null,
    });
    // Without a name, the email greets them plainly.
    expect(sent.find((m) => m.to === newcomer.email)?.text.startsWith('Hi,')).toBe(true);
  });

  it('keeps signing in existing users and people a shop invited', async () => {
    // An account from before the list existed.
    const existing = person();
    await ensureUser(t.db, { providerUserId: existing.id, email: existing.email });
    const res = await signInWithGoogle(existing);
    expect(res.status).toBe(303);
    expect(res.headers.get('location')).toBe('/app');
    expect(cookiesFrom(res)[SESSION_COOKIE]).toBeTruthy();

    // A shop owner invites a teammate who has no account: the invitation lets them in.
    const owner = await signInAs(t, existing);
    const shop = await json(
      await t.app.request('/api/v1/shops', {
        method: 'POST',
        headers: {
          cookie: owner.cookie,
          origin: PUBLIC_URL,
          'x-airstock-request': '1',
          'content-type': 'application/json',
        },
        body: JSON.stringify({ name: 'Team shop', currency: 'EUR', timezone: 'Europe/Berlin' }),
      }),
    );
    const teammate = person();
    const invited = await t.app.request(`/api/v1/shops/${shop.shopId}/invitations`, {
      method: 'POST',
      headers: {
        cookie: owner.cookie,
        origin: PUBLIC_URL,
        'x-airstock-request': '1',
        'content-type': 'application/json',
        'idempotency-key': uuidv7(),
      },
      body: JSON.stringify({ email: teammate.email, role: 'viewer' }),
    });
    expect(invited.status).toBe(201);
    const joined = await signInWithGoogle(teammate);
    expect(joined.status).toBe(303);
    expect(await usersWithEmail(teammate.email)).toBe(1);
    expect(await accessRow(teammate.email)).toBeUndefined();
  });

  it('lets admins invite from the list; the invited person then gets an account', async () => {
    const waiting = person();
    await signInWithGoogle(waiting);
    const { cookie } = await admin();

    const page = await adminPage(cookie);
    expect(page.status).toBe(200);
    const body = await page.text();
    expect(body).toContain('Access list');
    expect(body).toContain(waiting.email);

    const res = await invite(cookie, waiting.email);
    expect(res.status).toBe(303);
    expect(res.headers.get('location')).toBe(
      `/admin/access?notice=invited&email=${encodeURIComponent(waiting.email)}`,
    );
    const mail = sent.filter(
      (m) => m.to === waiting.email && m.subject === 'Your Airstock invitation',
    );
    expect(mail).toHaveLength(1);
    expect(mail[0]!.text).toContain(`${PUBLIC_URL}/auth/login`);
    expect(await accessRow(waiting.email)).toMatchObject({ status: 'invited' });
    const event = t.sink.events.find(
      (e) =>
        e.action === 'access.invited' &&
        (e.changes as { email?: string } | null)?.email === waiting.email,
    );
    expect(event).toMatchObject({ shop_id: null, target_type: 'access_request' });

    const joined = await signInWithGoogle(waiting);
    expect(joined.status).toBe(303);
    expect(cookiesFrom(joined)[SESSION_COOKIE]).toBeTruthy();
    const row = await accessRow(waiting.email);
    expect(row?.status).toBe('joined');
    expect(row?.user_id).toBeTruthy();
    expect(await usersWithEmail(waiting.email)).toBe(1);
  });

  it('invites a typed address before they ask, resends, and skips people with an account', async () => {
    const { cookie } = await admin();
    const email = `Typed.${uuidv7().slice(-6)}@Example.com`;
    const first = await invite(cookie, email);
    expect(first.headers.get('location')).toContain('notice=invited');
    expect(await accessRow(email)).toMatchObject({ status: 'invited', method: null });

    const again = await invite(cookie, email);
    expect(again.headers.get('location')).toContain('notice=reinvited');
    const shown = await adminPage(cookie, '?notice=reinvited&email=x%40y.com');
    expect(await shown.text()).toContain('Invitation sent to x@y.com again.');

    const member = person();
    await ensureUser(t.db, { providerUserId: member.id, email: member.email });
    const has = await invite(cookie, member.email);
    expect(has.headers.get('location')).toContain('notice=has_access');
    expect(sent.some((m) => m.to === member.email)).toBe(false);

    const bad = await invite(cookie, 'not an email');
    expect(bad.headers.get('location')).toContain('notice=invalid');

    // A provider outage leaves the invitation in place and says so.
    failSends = true;
    try {
      const failed = await invite(cookie, `down.${uuidv7().slice(-6)}@example.com`);
      expect(failed.headers.get('location')).toContain('notice=email_failed');
    } finally {
      failSends = false;
    }

    // The typed address signs in and is let in.
    const typed = await signInWithGoogle(person(email.toLowerCase()));
    expect(typed.status).toBe(303);
  });

  it('shows the list only to admins and refuses forged invites', async () => {
    const signedOut = await adminPage('');
    expect(signedOut.status).toBe(302);
    expect(signedOut.headers.get('location')).toBe('/auth/login?return_to=%2Fadmin%2Faccess');

    const regular = person();
    await ensureUser(t.db, { providerUserId: regular.id, email: regular.email });
    const { cookie: regularCookie } = await signInAs(t, regular);
    expect((await adminPage(regularCookie)).status).toBe(404);
    const sneaky = await t.app.request('/admin/access/invite', {
      method: 'POST',
      headers: {
        cookie: regularCookie,
        origin: PUBLIC_URL,
        'content-type': 'application/x-www-form-urlencoded',
      },
      body: new URLSearchParams({ csrf: 'x', email: 'friend@example.com' }),
    });
    expect(sneaky.status).toBe(404);

    const { cookie } = await admin();
    const forged = await invite(cookie, 'friend@example.com', 'wrong');
    expect(forged.status).toBe(403);
    const crossSite = await t.app.request('/admin/access/invite', {
      method: 'POST',
      headers: {
        cookie,
        origin: 'https://evil.example',
        'content-type': 'application/x-www-form-urlencoded',
      },
      body: new URLSearchParams({ csrf: 'x', email: 'friend@example.com' }),
    });
    expect(crossSite.status).toBe(403);
    expect(await accessRow('friend@example.com')).toBeUndefined();
  });
});
