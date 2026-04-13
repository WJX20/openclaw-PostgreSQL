/**
 * Shared utility functions for memory-pgvector.
 */

import crypto from "node:crypto";

export function hashText(value: string): string {
  return crypto.createHash("sha256").update(value).digest("hex");
}

export function escapeIdent(ident: string): string {
  return `"${ident.replace(/"/g, '""')}"`;
}
