import type { Database } from '@airstock/db';
import type { VerifiedIdentity } from './accounts.ts';
import { uuidv7 } from './ids.ts';
import { escapeHtml, type OutgoingEmail } from './operations/members.ts';

/**
 * Invite-only sign-up (ADR 0041). Signing in proves who someone is; only existing users, people
 * a shop invited, and people invited from the access list get an account. Everyone else is put
 * on the access list and waits for an invitation.
 */

export type SignupMode = 'invite' | 'open';

export type SignInOutcome =
  | { kind: 'user'; userId: string }
  | {
      kind: 'waiting';
      requestId: string;
      /** The first time this address asked: the admins hear about it once. */
      firstRequest: boolean;
      /** The "you are on the list" email already went out. */
      confirmationSent: boolean;
    };

/** Creates or updates the user when the person may have an account; otherwise records the request. */
export async function signInOrRequestAccess(
  db: Database,
  identity: VerifiedIdentity & { method: string },
  mode: SignupMode,
): Promise<SignInOutcome> {
  const [row] = await db.transaction({ shopId: null, userId: null }, (tx) =>
    tx.query<{
      user_id: string | null;
      request_id: string | null;
      first_request: boolean | null;
      confirmation_sent: boolean | null;
    }>('select * from sign_in_or_request_access($1, $2, $3, $4, $5, $6, $7)', [
      uuidv7(),
      identity.providerUserId,
      identity.email,
      identity.displayName ?? null,
      uuidv7(),
      identity.method,
      mode === 'open',
    ]),
  );
  if (row?.user_id) return { kind: 'user', userId: row.user_id };
  return {
    kind: 'waiting',
    requestId: row!.request_id!,
    firstRequest: row!.first_request === true,
    confirmationSent: row!.confirmation_sent === true,
  };
}

export interface AccessListEntry {
  id: string;
  email: string;
  displayName: string | null;
  method: string | null;
  status: 'waiting' | 'invited' | 'joined';
  requestCount: number;
  requestedAt: Date | null;
  lastRequestedAt: Date | null;
  invitedAt: Date | null;
  invitedByEmail: string | null;
  inviteSentAt: Date | null;
  joinedAt: Date | null;
}

export async function accessList(db: Database, limit = 500): Promise<AccessListEntry[]> {
  const rows = await db.transaction({ shopId: null, userId: null, readOnly: true }, (tx) =>
    tx.query<{
      id: string;
      email: string;
      display_name: string | null;
      method: string | null;
      status: AccessListEntry['status'];
      request_count: number;
      requested_at: Date | null;
      last_requested_at: Date | null;
      invited_at: Date | null;
      invited_by_email: string | null;
      invite_sent_at: Date | null;
      joined_at: Date | null;
    }>('select * from access_list($1)', [limit]),
  );
  return rows.map((r) => ({
    id: r.id,
    email: r.email,
    displayName: r.display_name,
    method: r.method,
    status: r.status,
    requestCount: r.request_count,
    requestedAt: r.requested_at,
    lastRequestedAt: r.last_requested_at,
    invitedAt: r.invited_at,
    invitedByEmail: r.invited_by_email,
    inviteSentAt: r.invite_sent_at,
    joinedAt: r.joined_at,
  }));
}

export type InviteOutcome = 'invited' | 'reinvited' | 'has_access';

/** Puts an address on the invited list. `has_access`: an account exists, nothing to send. */
export async function inviteToAirstock(
  db: Database,
  email: string,
  invitedBy: string,
): Promise<{ id: string | null; email: string; outcome: InviteOutcome }> {
  const [row] = await db.transaction({ shopId: null, userId: null }, (tx) =>
    tx.query<{ id: string | null; email: string; outcome: InviteOutcome }>(
      'select * from invite_to_airstock($1, $2, $3)',
      [uuidv7(), email, invitedBy],
    ),
  );
  return row!;
}

export async function markAccessEmailSent(
  db: Database,
  id: string,
  kind: 'confirmation' | 'invite',
): Promise<void> {
  await db.transaction({ shopId: null, userId: null }, (tx) =>
    tx.query('select mark_access_email_sent($1, $2)', [id, kind]),
  );
}

const SHELL = (body: string) =>
  `<!doctype html><html><body style="font-family:system-ui,-apple-system,Segoe UI,sans-serif;color:#1d1c1a;line-height:1.5">${body}</body></html>`;
const BUTTON = (href: string, label: string) =>
  `<p><a href="${escapeHtml(href)}" style="display:inline-block;padding:10px 16px;background:#1f5f4a;color:#fff;border-radius:8px;text-decoration:none">${escapeHtml(label)}</a></p>`;

/** To the person who asked: they are on the list and an invitation will follow. */
export function accessRequestedEmail(input: {
  requestId: string;
  email: string;
  name: string | null;
}): OutgoingEmail {
  const hello = input.name ? `Hi ${input.name},` : 'Hi,';
  const text = [
    hello,
    '',
    'Thanks for signing up for Airstock. We are letting people in by invitation for now, and you are on the list.',
    `We will email ${input.email} as soon as your invitation is ready. Then sign in the same way and you are in.`,
    '',
    'Airstock',
  ].join('\n');
  const html = SHELL(
    `<p>${escapeHtml(hello)}</p>
<p>Thanks for signing up for Airstock. We are letting people in by invitation for now, and you are on the list.</p>
<p>We will email <strong>${escapeHtml(input.email)}</strong> as soon as your invitation is ready. Then sign in the same way and you are in.</p>
<p style="color:#6b6862;font-size:14px">Airstock</p>`,
  );
  return {
    to: input.email,
    subject: 'You are on the Airstock list',
    text,
    html,
    idempotencyKey: `access-request/${input.requestId}`,
    tags: { kind: 'access_requested' },
  };
}

/** To the admins: someone new asked to join. */
export function accessRequestAdminEmail(input: {
  to: string;
  requestId: string;
  email: string;
  name: string | null;
  method: string;
  adminUrl: string;
}): OutgoingEmail {
  const who = input.name ? `${input.name} (${input.email})` : input.email;
  const text = [
    `${who} asked to join Airstock (signed in with ${input.method}).`,
    '',
    `Invite them: ${input.adminUrl}`,
  ].join('\n');
  const html = SHELL(
    `<p><strong>${escapeHtml(who)}</strong> asked to join Airstock (signed in with ${escapeHtml(input.method)}).</p>
${BUTTON(input.adminUrl, 'Open the access list')}`,
  );
  return {
    to: input.to,
    subject: `Airstock access request: ${input.email}`,
    text,
    html,
    idempotencyKey: `access-request-admin/${input.requestId}/${input.to}`,
    tags: { kind: 'access_request_admin' },
  };
}

/** The invitation: sign in with this address and the account is created. */
export function accessInviteEmail(input: {
  requestId: string;
  email: string;
  signInUrl: string;
  /** Changes on each resend, so a resend is not swallowed by the provider's idempotency. */
  sendKey: string;
}): OutgoingEmail {
  const text = [
    'Your Airstock invitation is ready.',
    '',
    `Sign in: ${input.signInUrl}`,
    '',
    `Use this email address (${input.email}): continue with Google or Microsoft, or get a one-time code by email.`,
  ].join('\n');
  const html = SHELL(
    `<p>Your Airstock invitation is ready.</p>
${BUTTON(input.signInUrl, 'Sign in to Airstock')}
<p style="color:#6b6862;font-size:14px">Use this email address (${escapeHtml(input.email)}): continue with Google or Microsoft, or get a one-time code by email.</p>`,
  );
  return {
    to: input.email,
    subject: 'Your Airstock invitation',
    text,
    html,
    idempotencyKey: `access-invite/${input.requestId}/${input.sendKey}`,
    tags: { kind: 'access_invite' },
  };
}
