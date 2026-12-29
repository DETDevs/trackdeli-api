/**
 * 457a — Quita la query string (?...) y fragmentos (#...) de una URL para evitar
 * registrar datos personales (cédulas, nombres, teléfonos en ?q=...) en logs y Sentry.
 */
export function stripUrlQuery(rawUrl: unknown): string {
  if (typeof rawUrl !== 'string' || !rawUrl) {
    return '';
  }
  const hashIdx = rawUrl.indexOf('#');
  const withoutHash = hashIdx >= 0 ? rawUrl.slice(0, hashIdx) : rawUrl;
  const queryIdx = withoutHash.indexOf('?');
  return queryIdx >= 0 ? withoutHash.slice(0, queryIdx) : withoutHash;
}
