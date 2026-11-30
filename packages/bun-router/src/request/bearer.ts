/**
 * The token in an `Authorization: Bearer <token>` header, or `null`.
 *
 * The scheme name is case-insensitive (RFC 9110 section 11.1), one or more
 * spaces separate it from the token, and the token itself must be a single
 * non-whitespace printable ASCII token (no internal spaces, CR/LF, or NUL).
 */
export function parseBearerToken(header: string | null | undefined): string | null {
  if (!header)
    return null
  const match = /^bearer +([^\s\x00-\x1f\x7f]+)$/i.exec(header.trim())
  return match ? match[1]! : null
}
