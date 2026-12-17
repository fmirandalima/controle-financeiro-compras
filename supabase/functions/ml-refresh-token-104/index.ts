import "jsr:@supabase/functions-js/edge-runtime.d.ts";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Cache-Control": "no-store",
};
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });

const COMPANY_ID = "8021a950-229c-4301-9ab9-24139e8f1ed9";
const COMPANY_CODE = "104";
const EXPECTED_BUYER_ID = "1496370419";
const ML_TOKEN_URL = "https://api.mercadolibre.com/oauth/token";
const REFRESH_LEASE_MS = 120_000;

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: corsHeaders });
  if (req.method !== "POST") return json({ error: "Método não permitido" }, 405);

  try {
    const authorization = req.headers.get("Authorization");
    if (!authorization?.startsWith("Bearer ")) return json({ error: "Não autenticado" }, 401);

    const supabaseUrl = Deno.env.get("SUPABASE_URL");
    const serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
    const appId = Deno.env.get("ML_104_APP_ID");
    const clientSecret = Deno.env.get("ML_104_CLIENT_SECRET");
    if (!supabaseUrl || !serviceKey || !appId || !clientSecret) {
      return json({ error: "Configuração da integração indisponível", code: "CONFIG_MISSING" }, 500);
    }

    const adminHeaders = {
      apikey: serviceKey,
      Authorization: `Bearer ${serviceKey}`,
      "Content-Type": "application/json",
    };

    const userResp = await fetch(`${supabaseUrl}/auth/v1/user`, {
      headers: { apikey: serviceKey, Authorization: authorization },
    });
    if (!userResp.ok) return json({ error: "Sessão inválida" }, 401);
    const user = await userResp.json();

    const profileResp = await fetch(
      `${supabaseUrl}/rest/v1/perfis?select=is_admin&id=eq.${encodeURIComponent(user.id)}&limit=1`,
      { headers: adminHeaders },
    );
    if (!profileResp.ok) return json({ error: "Falha ao validar perfil" }, 502);
    const profiles = await profileResp.json();
    if (!profiles?.[0]?.is_admin) return json({ error: "Apenas administrador pode renovar a conexão" }, 403);

    const tokenUrl = new URL(`${supabaseUrl}/rest/v1/integracoes_ml_tokens`);
    tokenUrl.searchParams.set("empresa_id", `eq.${COMPANY_ID}`);
    tokenUrl.searchParams.set("select", "ml_user_id,refresh_token,expires_at,updated_at");
    tokenUrl.searchParams.set("limit", "1");
    const readResp = await fetch(tokenUrl, { headers: adminHeaders });
    if (!readResp.ok) return json({ error: "Falha ao consultar conexão", code: "TOKEN_READ_FAILED" }, 502);
    const rows = await readResp.json();
    const row = rows?.[0];
    if (!row) return json({ error: "Empresa 104 não possui conexão cadastrada", code: "NOT_CONNECTED" }, 409);
    if (String(row.ml_user_id) !== EXPECTED_BUYER_ID) {
      return json({ error: "A conexão não pertence ao comprador configurado para a empresa 104", code: "ACCOUNT_MISMATCH" }, 409);
    }
    if (typeof row.refresh_token !== "string" || !row.refresh_token) {
      return json({ error: "Refresh token ausente; será necessária nova autorização OAuth", code: "REFRESH_TOKEN_MISSING" }, 409);
    }

    const expiresAtMs = row.expires_at ? Date.parse(row.expires_at) : 0;
    if (Number.isFinite(expiresAtMs) && expiresAtMs > Date.now() + 60_000) {
      return json({
        ok: true,
        renewed: false,
        code: "TOKEN_ALREADY_VALID",
        empresa: COMPANY_CODE,
        buyer_id: EXPECTED_BUYER_ID,
        expires_at: row.expires_at,
      });
    }

    const previousUpdatedAt = row.updated_at;
    if (!previousUpdatedAt || !Number.isFinite(Date.parse(previousUpdatedAt))) {
      return json({ error: "Metadados de controle da conexão inválidos", code: "INVALID_TOKEN_METADATA" }, 409);
    }
    if (Date.now() - Date.parse(previousUpdatedAt) < REFRESH_LEASE_MS) {
      return json({
        error: "Outra renovação pode estar em andamento. Aguarde dois minutos antes de tentar novamente.",
        code: "REFRESH_IN_PROGRESS",
      }, 409);
    }

    // Claim the expired credential row before consuming the one-time refresh token.
    // Compare-and-set on updated_at prevents two requests from claiming the same row.
    const claimUrl = new URL(`${supabaseUrl}/rest/v1/integracoes_ml_tokens`);
    claimUrl.searchParams.set("empresa_id", `eq.${COMPANY_ID}`);
    claimUrl.searchParams.set("updated_at", `eq.${previousUpdatedAt}`);
    const claimedAt = new Date().toISOString();
    const claimResp = await fetch(claimUrl, {
      method: "PATCH",
      headers: { ...adminHeaders, Prefer: "return=representation" },
      body: JSON.stringify({ updated_at: claimedAt }),
    });
    if (!claimResp.ok) return json({ error: "Não foi possível reservar a renovação", code: "REFRESH_CLAIM_FAILED" }, 502);
    const claimedRows = await claimResp.json();
    if (!Array.isArray(claimedRows) || claimedRows.length !== 1) {
      return json({ error: "A conexão foi alterada por outra operação; nenhuma renovação foi iniciada", code: "REFRESH_CLAIM_CONFLICT" }, 409);
    }

    const form = new URLSearchParams({
      grant_type: "refresh_token",
      client_id: appId,
      client_secret: clientSecret,
      refresh_token: row.refresh_token,
    });
    const mlResp = await fetch(ML_TOKEN_URL, {
      method: "POST",
      headers: { Accept: "application/json", "Content-Type": "application/x-www-form-urlencoded" },
      body: form,
    });
    if (!mlResp.ok) {
      // Never log or return the upstream body: it can contain credential-related data.
      console.error("ml-refresh-token-104 upstream rejection", { status: mlResp.status });
      return json({
        error: mlResp.status === 400
          ? "Mercado Livre rejeitou o refresh token. Pode ser necessário refazer o OAuth."
          : "Mercado Livre não concluiu a renovação.",
        code: mlResp.status === 400 ? "ML_REFRESH_REJECTED" : "ML_REFRESH_FAILED",
        upstream_status: mlResp.status,
      }, 502);
    }

    const token = await mlResp.json();
    const expiresIn = Number(token?.expires_in || 0);
    const scope = typeof token?.scope === "string" ? token.scope : "";
    if (
      typeof token?.access_token !== "string" || !token.access_token ||
      typeof token?.refresh_token !== "string" || !token.refresh_token ||
      !Number.isInteger(expiresIn) || expiresIn <= 0 ||
      String(token?.user_id ?? "") !== EXPECTED_BUYER_ID ||
      !scope.split(/\s+/).includes("offline_access")
    ) {
      console.error("ml-refresh-token-104 invalid token response", {
        buyer_matches: String(token?.user_id ?? "") === EXPECTED_BUYER_ID,
        expires_in_valid: Number.isInteger(expiresIn) && expiresIn > 0,
        offline_access: scope.split(/\s+/).includes("offline_access"),
      });
      return json({ error: "Resposta de renovação não passou nas validações; credenciais não foram substituídas", code: "ML_TOKEN_RESPONSE_INVALID" }, 502);
    }

    const newExpiresAt = new Date(Date.now() + expiresIn * 1000).toISOString();
    const updateUrl = new URL(`${supabaseUrl}/rest/v1/integracoes_ml_tokens`);
    updateUrl.searchParams.set("empresa_id", `eq.${COMPANY_ID}`);
    const updateBody = {
      ml_user_id: EXPECTED_BUYER_ID,
      access_token: token.access_token,
      refresh_token: token.refresh_token,
      expires_at: newExpiresAt,
      scope,
      updated_at: new Date().toISOString(),
    };

    // Persist the rotated pair together. A transient write failure is retried with
    // the same response payload; the Mercado Livre refresh endpoint is not called again.
    let persisted = false;
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        const saveResp = await fetch(updateUrl, {
          method: "PATCH",
          headers: { ...adminHeaders, Prefer: "return=minimal" },
          body: JSON.stringify(updateBody),
        });
        if (saveResp.ok) {
          persisted = true;
          break;
        }
        console.error("ml-refresh-token-104 credential persistence failed", { status: saveResp.status, attempt: attempt + 1 });
      } catch {
        console.error("ml-refresh-token-104 credential persistence network error", { attempt: attempt + 1 });
      }
    }
    if (!persisted) {
      // The newly issued credentials remain only in memory and are deliberately
      // never returned. Stop here and require operator recovery rather than risk
      // exposing either credential in a response or logs.
      return json({ error: "Mercado Livre renovou as credenciais, mas o Supabase não confirmou a gravação. Interrompido para recuperação segura.", code: "TOKEN_PERSISTENCE_UNCONFIRMED" }, 502);
    }

    return json({
      ok: true,
      renewed: true,
      empresa: COMPANY_CODE,
      buyer_id: EXPECTED_BUYER_ID,
      expires_at: newExpiresAt,
      scope_validated: true,
      rotated_refresh_token_saved: true,
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : "unknown";
    console.error("ml-refresh-token-104 internal error", { message });
    return json({ error: "Falha interna durante a renovação controlada", code: "INTERNAL_ERROR" }, 500);
  }
});
