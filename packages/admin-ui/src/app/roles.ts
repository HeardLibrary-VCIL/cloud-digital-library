import type { Role } from '../api/client.js';

/** Cognito groups, lowest to highest (ADR 0019): viewer reads, editor writes, admin deletes. */
const ORDER: readonly Role[] = ['viewer', 'editor', 'admin'];

/** Whether `role` includes the rights of `minimum`. */
export function hasRole(role: Role | null | undefined, minimum: Role): boolean {
  return role !== null && role !== undefined && ORDER.indexOf(role) >= ORDER.indexOf(minimum);
}
