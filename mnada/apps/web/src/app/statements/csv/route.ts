import { type NextRequest } from 'next/server';
import { apiRaw } from '@/lib/api';

/** Hands the API's CSV to the browser unchanged, as a download. */
export async function GET(req: NextRequest) {
  const p = new URLSearchParams({ format: 'csv' });
  for (const k of ['from', 'to']) { const v = req.nextUrl.searchParams.get(k); if (v && /^\d{4}-\d{2}-\d{2}$/.test(v)) p.set(k, new Date(`${v}T00:00:00Z`).toISOString()); }
  const r = await apiRaw(`/v1/statements?${p.toString()}`);
  if (!r.ok) return new Response('Could not prepare the statement.', { status: r.status === 401 ? 401 : 502 });
  return new Response(r.body, { headers: { 'content-type': 'text/csv; charset=utf-8', 'content-disposition': 'attachment; filename="mnada-statement.csv"', 'cache-control': 'no-store' } });
}
