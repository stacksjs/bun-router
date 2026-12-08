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
  // RFC 9110 §5.6.3: OWS is SP (0x20) / HTAB (0x09) only — reject CR, LF, VT, FF, Unicode spaces
  let start = 0
  let end = header.length
  while (start < end && (header.charCodeAt(start) === 32 || header.charCodeAt(start) === 9)) start++
  while (end > start && (header.charCodeAt(end - 1) === 32 || header.charCodeAt(end - 1) === 9)) end--

  if (end - start < 8) // "bearer " (7) + at least 1 char
    return null

  if (header.slice(start, start + 6).toLowerCase() !== 'bearer' || header.charCodeAt(start + 6) !== 32)
    return null

  let tokStart = start + 7
  while (tokStart < end && header.charCodeAt(tokStart) === 32) tokStart++
  if (tokStart >= end)
    return null

  for (let i = tokStart; i < end; i++) {
    const ch = header.charCodeAt(i)
    if (ch < 0x21 || ch > 0x7E)
      return null
  }
  return header.slice(tokStart, end)
}
