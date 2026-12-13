import type { CallerKind } from './caller.ts';

/**
 * Granular permissions. Checks always name a permission, never a role, so roles can change
 * without touching the UI, API, or MCP (PRD 2.3). The starter roles are a proposal.
 */
export const PERMISSIONS = [
  'shop.read',
  'shop.manage',
  'catalog.read',
  'catalog.write',
  /** Create, change, and archive fields, options, and families; see restricted fields. */
  'catalog.schema.manage',
  /** See supplier costs and other cost values. */
  'costs.read',
  'storage.read',
  'storage.manage',
  /** See and change warehouse contracts, fees, and rates. */
  'storage.commercial.read',
  'inventory.read',
  'inventory.receive',
  'inventory.reserve',
  /** Ship reserved units: lowers on hand and reserved together (PRD 6.3). */
  'inventory.fulfill',
  /** Create, dispatch, receive, and resolve transfers between locations (PRD 6.4). */
  'inventory.transfer',
  /**
   * Correct stock with an audited adjustment and a reason, change conditions, and reverse
   * adjustments (PRD 6.6), such as the repair of a stock check problem.
   */
  'inventory.adjust',
  /** Build pick lists and record picks; picks never change stock (PRD 6.10). */
  'picking.run',
  /** Run count sessions; submitting posts count corrections (PRD 6.6). */
  'inventory.count',
  /** Create, authorize, receive, and inspect returns (PRD 6.5). */
  'returns.manage',
  'activity.read',
  'credentials.manage',
  'connections.manage',
  'members.manage',
  /** Records what a connected sales channel reports, such as a Shopify order. */
  'integrations.sync',
  'imports.run',
  'exports.run',
  /** Create and change outgoing webhook subscriptions, and see their deliveries (D14). */
  'webhooks.manage',
  /** Draft, send, close, and cancel purchase orders, and set reorder rules (D11). */
  'purchasing.manage',
  /** Acknowledge alerts (D12). Seeing alerts needs inventory.read, within the location scope. */
  'alerts.manage',
  /**
   * Run the standard reports and saved reports (PRD 3.5), within the location scope; cost and
   * value columns also need costs.read.
   */
  'reports.run',
  /** Share saved reports with the shop, and change or delete shared ones (D15). */
  'reports.manage',
] as const;
export type Permission = (typeof PERMISSIONS)[number];

export const ROLES = [
  'owner',
  'manager',
  'catalog_editor',
  'inventory_operator',
  'viewer',
] as const;
export type Role = (typeof ROLES)[number];

const READ: Permission[] = [
  'shop.read',
  'catalog.read',
  'storage.read',
  'inventory.read',
  'activity.read',
  // Every role that reads inventory runs reports (D15).
  'reports.run',
];

export const ROLE_PERMISSIONS: Record<Role, ReadonlySet<Permission>> = {
  owner: new Set(PERMISSIONS),
  // Managers hold every new Phase 1 permission too (schema, costs, commercial terms, imports).
  manager: new Set(PERMISSIONS.filter((p) => p !== 'shop.manage')),
  catalog_editor: new Set([...READ, 'catalog.write', 'imports.run', 'exports.run']),
  inventory_operator: new Set([
    ...READ,
    'inventory.receive',
    'inventory.reserve',
    'inventory.fulfill',
    'inventory.transfer',
    'inventory.adjust',
    'picking.run',
    'inventory.count',
    'returns.manage',
  ]),
  viewer: new Set(READ),
};

/**
 * What a non-interactive credential (API credential or MCP connection) was granted. The
 * effective access is the intersection with the member's permissions (PRD 9.4).
 * `session` is never grantable: operations that need it are interactive-only.
 */
export const CONNECTION_SCOPES = [
  'shop:read',
  'catalog:read',
  'catalog:write',
  'storage:read',
  'storage:write',
  'inventory:read',
  'inventory:write',
  'activity:read',
  'webhooks:manage',
] as const;
export type ConnectionScope = (typeof CONNECTION_SCOPES)[number];

/** What each scope allows, as the consent page and the dashboard name it. */
export const CONNECTION_SCOPE_LABELS: Record<ConnectionScope, string> = {
  'shop:read': 'See the shop and your role',
  'catalog:read': 'Read items and variants',
  'catalog:write': 'Create and change items',
  'storage:read': 'Read warehouses and locations',
  'storage:write': 'Create and change warehouses and locations',
  'inventory:read': 'Read stock and availability',
  'inventory:write': 'Receive and reserve stock',
  'activity:read': 'Read the activity history',
  'webhooks:manage': 'Manage webhooks and see their deliveries',
};

/**
 * Why a credential without the scope was refused, and how the person adds it. An assistant
 * passes this on, so it names the fix: access is chosen at consent and cannot be raised from
 * the connection itself.
 */
export function scopeRefusal(kind: CallerKind, scope: ConnectionScope): string {
  const label = CONNECTION_SCOPE_LABELS[scope];
  if (kind === 'connection') {
    return `This connection was not granted the ${scope} scope (${label}). Only the person can add it: in their AI assistant, disconnect Airstock, connect it again, and tick "${label}" on the Airstock consent page. The new connection replaces this one.`;
  }
  if (kind === 'api_credential') {
    return `This API credential was not granted the ${scope} scope (${label}). Create a credential with that access under Integrations, API credentials.`;
  }
  return `This connection was not granted the ${scope} scope.`;
}

/**
 * Scopes an MCP connection can be granted. Webhook subscriptions are managed in the dashboard
 * and the API only, so a connected AI client cannot open a channel that sends shop data out (D14).
 */
export type McpConnectionScope = Exclude<ConnectionScope, 'webhooks:manage'>;
export const MCP_CONNECTION_SCOPES: readonly McpConnectionScope[] = CONNECTION_SCOPES.filter(
  (s): s is McpConnectionScope => s !== 'webhooks:manage',
);
export type RequiredScope = ConnectionScope | 'session';

/** The permissions a member actually has: an explicit set for connectors, else the role's. */
export function effectivePermissions(membership: {
  role: Role;
  permissions?: ReadonlySet<Permission>;
}): ReadonlySet<Permission> {
  return membership.permissions ?? ROLE_PERMISSIONS[membership.role];
}

export function isRole(value: string): value is Role {
  return (ROLES as readonly string[]).includes(value);
}
