import type { AuditEvent, OutboxMessage, WebhookDeliveryMessage } from '@airstock/core';
import type { JobMessage } from './shopify.ts';

/** One queue message: a single event (Phase 0) or every event of one send (ADR 0011). */
export type AuditMessage = AuditEvent | { events: AuditEvent[] };

export interface Env {
  HYPERDRIVE: Hyperdrive;
  AUDIT_QUEUE: Queue<AuditMessage>;
  JOBS_QUEUE: Queue<OutboxMessage | JobMessage | WebhookDeliveryMessage>;
  FILES: R2Bucket;
  /**
   * Cloudflare Images: shrinks pictures uploaded by web address over MCP and makes their
   * thumbnail and display image (free up to 5,000 transformations a month).
   */
  IMAGES?: ImagesBinding;
  /** MCP OAuth settings; /mcp answers 503 until they are set (plan M5). */
  MCP_ISSUER?: string;
  MCP_AUDIENCE?: string;
  MCP_JWKS_URL?: string;
  MCP_GRANT_CLAIM?: string;
  MCP_RESOURCE_URL?: string;
  MCP_AUTHORIZATION_SERVER?: string;
  /** Enables /internal/smoke for staging measurements (plan M1). */
  SMOKE_SECRET?: string;
  /** Public origin, such as https://airstock.deletecookies.dev. */
  PUBLIC_URL?: string;
  WORKOS_CLIENT_ID?: string;
  WORKOS_API_KEY?: string;
  /** Seals the session and sign-in flow cookies. */
  SESSION_SECRET?: string;
  /**
   * `open` lets anyone who signs in create an account. Unset or anything else: invite-only, and
   * people without an invitation go on the access list (ADR 0041).
   */
  SIGNUP_MODE?: string;
  /**
   * Comma-separated emails of the people who manage the access list at /admin/access and hear
   * about each new request. A secret, so the addresses stay out of the repository.
   */
  PLATFORM_ADMINS?: string;
  /** Shopify app client secret (plan M6). */
  SHOPIFY_API_SECRET?: string;
  SHOPIFY_CLIENT_ID?: string;
  /** 32 random bytes, Base64: encrypts stored Shopify tokens. */
  SHOPIFY_TOKEN_KEY?: string;
  /** Names the token key, stored next to each ciphertext so the key can rotate. */
  SHOPIFY_TOKEN_KEY_ID?: string;
  /** 32 random bytes, Base64: encrypts stored Amazon refresh tokens (ADR 0039). Amazon is off until it is set. */
  AMAZON_TOKEN_KEY?: string;
  /** Names the Amazon token key, stored next to each ciphertext so the key can rotate. */
  AMAZON_TOKEN_KEY_ID?: string;
  /**
   * Airstock's Selling Partner API app (Solution Provider Portal). Without it, sellers connect
   * with their own private app (self-authorization).
   */
  AMAZON_APP_ID?: string;
  AMAZON_LWA_CLIENT_ID?: string;
  /** The app's Login with Amazon client secret. */
  AMAZON_LWA_CLIENT_SECRET?: string;
  /** "1" while the app is a draft: Seller Central then authorizes it with version=beta. */
  AMAZON_APP_BETA?: string;
  /** Resend API key with sending access to the EMAIL_FROM domain (plan M7, ADR 0009). */
  RESEND_API_KEY?: string;
  /** Sender, for example: Airstock <invites@mail.airstock.example>. */
  EMAIL_FROM?: string;
  /**
   * `members` limits email to addresses of the shop's own members (staging: test suppliers never
   * get mail); unset or `any` sends to any address, such as a supplier's.
   */
  EMAIL_RECIPIENTS?: string;
  /** The static assets: the PDF fonts for purchase orders (ADR 0019). */
  ASSETS?: Fetcher;
  /** This Worker, bound to itself: the jobs consumer runs batches through its fetch handler. */
  SELF?: Fetcher;
  /** Authenticates the jobs consumer's calls to /internal/jobs. */
  INTERNAL_SECRET?: string;
  /** Signs short-lived media links (ADR 0015); media uploads and links are off until it is set. */
  MEDIA_SIGNING_KEY?: string;
  /** 32 random bytes, Base64: encrypts stored webhook signing secrets (D14). Webhooks are off until it is set. */
  WEBHOOK_SECRET_KEY?: string;
  /** Names the webhook secret key, stored next to each ciphertext so the key can rotate. */
  WEBHOOK_SECRET_KEY_ID?: string;
  /** Workers Rate Limiting bindings (ADR 0011); limits are in wrangler.jsonc. */
  RATE_LIMIT_SESSION?: RateLimit;
  RATE_LIMIT_API?: RateLimit;
  RATE_LIMIT_MCP?: RateLimit;
  RATE_LIMIT_CLIENT_EVENTS?: RateLimit;
}
