# 0041. Invite-only sign-up with an access list

**Status:** Accepted, 16 December 2026.

**Summary:** Anyone can still sign in with Google, Microsoft, or an emailed code, but only existing users, people a shop invited, and people invited from the access list get an account. Everyone else lands on a "You are on the list" page, gets one email saying an invitation will follow, and waits on the access list. Admins (the `PLATFORM_ADMINS` Worker secret) hear about each new request by email and invite people from `/admin/access`; the invited person signs in the same way and the account is created.

## Decision

- **Where the gate is.** After WorkOS has verified who signed in, `sign_in_or_request_access` decides in one statement: the person may have an account if a user exists with that WorkOS ID or email, a shop has a pending, unexpired member invitation for the address, or the access list has them as invited (or joined). Then the user is created or updated as before. Otherwise no user row is written and no session cookie is set; the address goes on `access_requests` (status `waiting`, counted on each try). Every path in (provider sign-in, held email verification, emailed code, the connect step for AI assistants) runs through it.
- **Emails.** The person gets "You are on the Airstock list" once (`confirmation_sent_at`). Each admin gets one email per new address with a link to the list. Invitations say to sign in at `/auth/login` with the invited address. Sends go straight to Resend from the request (there is no shop, so the shop outbox does not apply); a failed send is logged, and the request or invitation stays recorded. The admin page says when an invitation email failed so it can be sent again.
- **Admins.** `PLATFORM_ADMINS` is a comma-separated list of emails, kept as a Worker secret so the addresses stay out of the repository. Admins see an "Access list" link in the dashboard header. Anyone else, signed in or not, gets the same answer from `/admin/access` as from a page that does not exist. Invites are form posts with an HMAC token bound to the admin's user ID and this site's Origin; each is recorded as a platform audit event, `access.invited`.
- **Shop invitations still work.** A shop owner can invite staff without an admin: a pending member invitation is enough to sign in, and accepting it works as before.
- **Mode switch.** `SIGNUP_MODE=open` turns the gate off (anyone who signs in gets an account). Unset means invite-only. Tests run open except the access-list tests.

## Why

- Signing in first and deciding afterwards gives the owner a verified email for every request, with no form to fill in and no spam from addresses nobody owns.
- Keeping existing users and shop invitations working means turning this on locks nobody out.
- An environment list of admins needs no new roles in the database and no seed data.

## Revisit when

Requests arrive faster than an admin can read them (add bulk invites or an automatic rule), admins need to remove someone from the list, or sign-up opens to everyone (set `SIGNUP_MODE=open`).
