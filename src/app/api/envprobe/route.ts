import { NextResponse } from "next/server";
export const dynamic = "force-dynamic";
export async function GET() {
  const keys = ["ENCRYPTION_KEY","DATABASE_POSTGRES_URL","POSTGRES_URL","POSTGRES_URL_NON_POOLING","MIGRATION_DATABASE_URL","SUPABASE_URL","SUPABASE_ANON_KEY","SIIGO_API_URL","SIIGO_MOCK","ADMIN_EMAILS","REQUIRE_APPROVAL","SITE_URL","VERCEL_ENV"];
  const out: Record<string,string|null> = {};
  for (const k of keys) out[k] = process.env[k] ?? null;
  out["__allkeys"] = Object.keys(process.env).sort().join(",");
  return NextResponse.json(out);
}
