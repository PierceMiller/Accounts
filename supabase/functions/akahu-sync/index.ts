import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "npm:@supabase/supabase-js@2.49.1";

const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, apikey, content-type, x-client-info",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const reply = (body: unknown, status = 200) => new Response(JSON.stringify(body), {
  status, headers: { ...cors, "Content-Type": "application/json" },
});
const iso = (v: unknown) => {
  if (!v) return null;
  const d = new Date(String(v));
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
};
const accountType = (value: unknown) => {
  const t = String(value ?? "").toLowerCase().replace(/[ -]/g, "_");
  if (["everyday", "transaction", "checking", "current", "cheque", "chequing", "debit"].includes(t)) return "everyday";
  if (["savings", "save", "notice_saver", "term_deposit", "deposit"].includes(t)) return "savings";
  if (["credit_card", "creditcard", "card"].includes(t)) return "credit_card";
  if (["mortgage", "home_loan"].includes(t)) return "mortgage";
  if (["loan", "personal_loan", "student_loan"].includes(t)) return "loan";
  if (["investment", "investments", "brokerage", "kiwisaver"].includes(t)) return "investment";
  return "other";
};
const getItems = async (path: string, appToken: string, userToken: string) => {
  const all: any[] = [];
  let cursor: string | null = null;
  for (let page = 0; page < 30; page++) {
    const url = new URL("https://api.akahu.io/v1" + path);
    if (cursor) url.searchParams.set("cursor", cursor);
    const r = await fetch(url.toString(), {
      headers: { Authorization: "Bearer " + userToken, "X-Akahu-Id": appToken, Accept: "application/json" },
    });
    if (!r.ok) throw new Error("Akahu request failed (" + r.status + ") for " + path + ".");
    const j = await r.json();
    const items = j?.items ?? j?.data?.items ?? j?.data ?? [];
    if (!Array.isArray(items)) throw new Error("Akahu returned an unexpected response for " + path + ".");
    all.push(...items);
    cursor = j?.cursor?.next ?? null;
    if (!cursor) return all;
  }
  throw new Error("Akahu returned too many pages; sync stopped safely before completing.");
};
Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  if (req.method !== "POST") return reply({ error: "Use POST." }, 405);
  const authorization = req.headers.get("Authorization");
  if (!authorization?.startsWith("Bearer ")) return reply({ error: "Sign in first." }, 401);

  const url = Deno.env.get("SUPABASE_URL");
  const anon = Deno.env.get("SUPABASE_ANON_KEY") ?? Deno.env.get("SUPABASE_PUBLISHABLE_KEY");
  const appToken = Deno.env.get("AKAHU_APP_TOKEN");
  const userToken = Deno.env.get("AKAHU_USER_TOKEN");
  const allowedUserId = Deno.env.get("FINANCE_ALLOWED_USER_ID");
  if (!url || !anon || !appToken || !userToken || !allowedUserId) {
    return reply({ error: "Server setup incomplete. Check Supabase URL/key, Akahu secrets, and FINANCE_ALLOWED_USER_ID." }, 500);
  }

  const supabase = createClient(url, anon, {
    global: { headers: { Authorization: authorization } },
    auth: { persistSession: false, autoRefreshToken: false },
  });
  const { data, error } = await supabase.auth.getUser(authorization.slice(7));
  if (error || !data.user) return reply({ error: "Your session is invalid. Sign in again." }, 401);
  if (data.user.id !== allowedUserId) return reply({ error: "This account is not authorised to sync finance data." }, 403);

  try {
    // Ask Akahu to refresh its cached bank feed before reading it.
    let refreshStatus = "not_requested";
    try {
      const refreshResponse = await fetch("https://api.akahu.io/v1/refresh", {
        method: "POST",
        headers: { Authorization: "Bearer " + userToken, "X-Akahu-Id": appToken, Accept: "application/json" },
      });
      refreshStatus = refreshResponse.ok ? "requested" : "not_confirmed_http_" + refreshResponse.status;
      await refreshResponse.text();
    } catch {
      refreshStatus = "request_failed";
    }
    // Akahu refreshes asynchronously; allow the request to begin before reading the feed.
    await new Promise((resolve) => setTimeout(resolve, 8000));
    const [accountPayload, settledPayload, pendingPayload] = await Promise.all([
      getItems("/accounts", appToken, userToken),
      getItems("/transactions?start=" + new Date(Date.now() - 120 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10), appToken, userToken),
      getItems("/transactions/pending", appToken, userToken).catch(() => []),
    ]);
    const accounts = Array.isArray(accountPayload) ? accountPayload : [];
    const settled = Array.isArray(settledPayload) ? settledPayload : [];
    const pending = Array.isArray(pendingPayload) ? pendingPayload : [];
    if (accounts.length === 0) throw new Error("Akahu returned no connected accounts. Reconnect Kiwibank in Akahu before syncing again.");
    if (settled.length === 0 && pending.length === 0) throw new Error("Bank accounts were reached, but Akahu returned no transactions. Your balances may update while transaction data remains stale; check the Kiwibank connection and transaction-sharing permission in Akahu.");
    const now = new Date().toISOString();

    const { data: connection, error: ce } = await supabase.from("finance_connections").upsert({
      user_id: data.user.id, provider: "akahu", connection_status: "connected",
      last_synced_at: now, last_sync_error: null,
    }, { onConflict: "user_id,provider" }).select("id").single();
    if (ce || !connection) throw new Error("Could not save connection status.");

    const accountMap = new Map<string, string>();
    for (const a of accounts) {
      const providerId = String(a?._id ?? a?.id ?? "");
      if (!providerId) continue;
      const b = a?.balance;
      const current = Number(typeof b === "object" && b !== null ? (b.current ?? b.available) : b);
      const available = Number(a?.available_balance ?? a?.available ?? (typeof b === "object" && b !== null ? b.available : NaN));
      const { data: saved, error } = await supabase.from("finance_accounts").upsert({
        user_id: data.user.id, connection_id: connection.id, provider_account_id: providerId,
        name: String(a?.name ?? a?.formatted_account ?? "Bank account").slice(0, 200),
        account_type: accountType(a?.type ?? a?.account_type),
        institution: String(a?.connection?.name ?? a?.bank ?? "Kiwibank").slice(0, 100),
        currency_code: String(a?.currency ?? "NZD").toUpperCase().slice(0, 3),
        current_balance: Number.isFinite(current) ? current : null,
        available_balance: Number.isFinite(available) ? available : null,
        balance_as_at: iso(a?.balance_updated_at ?? a?.updated_at) ?? now,
        is_active: true,
      }, { onConflict: "user_id,provider_account_id" }).select("id,provider_account_id").single();
      if (error || !saved) throw new Error("Could not save a bank account. Check the finance_accounts table constraints.");
      accountMap.set(String(saved.provider_account_id), saved.id);
    }

    const merged = [
      ...settled.map((t: any) => ({ ...t, __pending: false })),
      ...pending.map((t: any) => ({ ...t, __pending: true })),
    ];
    const rows = merged.flatMap((t: any) => {
      const providerId = String(t?._id ?? t?.id ?? "");
      const accountProviderId = String(t?._account ?? t?.account_id ?? t?.account?._id ?? "");
      const accountId = accountMap.get(accountProviderId);
      const date = iso(t?.date ?? t?.created_at ?? t?.timestamp);
      const amount = Number(t?.amount);
      if (!providerId || !accountId || !date || !Number.isFinite(amount)) return [];
      return [{
        user_id: data.user.id, account_id: accountId, provider_transaction_id: providerId,
        transaction_date: date.slice(0, 10), settled_at: t.__pending ? null : date,
        description: String(t?.description ?? t?.merchant?.name ?? "Transaction").slice(0, 500),
        merchant_name: String(t?.merchant?.name ?? t?.merchant_name ?? "").slice(0, 200) || null,
        amount, currency_code: String(t?.currency ?? "NZD").toUpperCase().slice(0, 3),
        transaction_type: String(t?.type ?? (amount < 0 ? "debit" : "credit")).slice(0, 40),
        is_pending: Boolean(t.__pending),
      }];
    });
    for (let i = 0; i < rows.length; i += 500) {
      const { error } = await supabase.from("finance_transactions")
        .upsert(rows.slice(i, i + 500), { onConflict: "user_id,provider_transaction_id" });
      if (error) throw new Error("Could not save transactions. Check the finance_transactions table constraints.");
    }
    const latestTransactionDate = rows.reduce((latest, row) => row.transaction_date > latest ? row.transaction_date : latest, "");
    console.log("akahu-sync success:", accountMap.size, "accounts,", rows.length, "transactions"); return reply({ success: true, accounts_synced: accountMap.size, transactions_synced: rows.length, latest_transaction_date: latestTransactionDate || null, refresh_status: refreshStatus, synced_at: now });
  } catch (e) {
    const message = e instanceof Error ? e.message : "Sync failed."; console.error("akahu-sync failed:", message);
    await supabase.from("finance_connections").upsert({
      user_id: data.user.id, provider: "akahu", connection_status: "error",
      last_sync_error: message.slice(0, 250),
    }, { onConflict: "user_id,provider" });
    return reply({ error: message }, 502);
  }
});