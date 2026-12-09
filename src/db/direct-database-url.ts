/** Require an explicit direct connection URL and reject transaction poolers. */
export function resolveDirectDatabaseUrl(directDatabaseUrl?: string): string {
  const url = directDatabaseUrl?.trim();
  if (!url) {
    throw new Error('Set DIRECT_DATABASE_URL to a direct PostgreSQL connection URL.');
  }
  if (!/^postgres(?:ql)?:\/\//i.test(url) || !URL.canParse(url)) {
    throw new Error('DIRECT_DATABASE_URL must be a valid PostgreSQL connection URL.');
  }
  const hostname = new URL(url).hostname.toLowerCase();
  const firstLabel = hostname.split('.')[0] ?? '';
  if (hostname.endsWith('.neon.tech') && firstLabel.endsWith('-pooler')) {
    throw new Error('Set DIRECT_DATABASE_URL to a direct Neon connection URL (without -pooler).');
  }
  if (hostname.endsWith('.pooler.supabase.com')) {
    throw new Error('Set DIRECT_DATABASE_URL to a direct PostgreSQL connection URL (without a transaction pooler).');
  }
  return url;
}
