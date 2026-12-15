import "jsr:@supabase/functions-js/edge-runtime.d.ts";

const headers = {
  "Content-Type": "text/html; charset=utf-8",
  "Cache-Control": "no-store",
};
const respond = (body: string, status = 200) => new Response(body, { status, headers });

Deno.serve(async (req: Request) => {
  try {
    const url = new URL(req.url);
    const code = url.searchParams.get("code");
    const state = url.searchParams.get("state");
    const error = url.searchParams.get("error");
    if (error) return respond("<h2>Autorização do Mercado Livre cancelada.</h2>", 400);
    if (!code || !state) return respond("<h2>Callback inválido: code/state ausentes.</h2>", 400);

    const supabaseUrl = Deno.env.get("SUPABASE_URL");
    const serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
    const appId = Deno.env.get("ML_104_APP_ID");
    const clientSecret = Deno.env.get("ML_104_CLIENT_SECRET");
    if (!supabaseUrl || !serviceKey || !appId || !clientSecret) {
      return respond("<h2>Configuração da integração indisponível.</h2>", 500);
    }

    const companyId = "8021a950-229c-4301-9ab9-24139e8f1ed9";
    const expectedBuyerId = "1496370419";
    const redirectUri = `${supabaseUrl}/functions/v1/ml-callback`;
    const apiHeaders = {
      apikey: serviceKey,
      Authorization: `Bearer ${serviceKey}`,
      "Content-Type": "application/json",
    };

    const stateResp = await fetch(
      `${supabaseUrl}/rest/v1/integracoes_ml_oauth_states?state=eq.${encodeURIComponent(state)}&select=id,empresa_id,expires_at,used_at,code_verifier&limit=1`,
      { headers: apiHeaders },
    );
    if (!stateResp.ok) return respond("<h2>Não foi possível validar a autorização.</h2>", 502);
    const oauthState = (await stateResp.json())?.[0];
    if (
      !oauthState ||
      oauthState.empresa_id !== companyId ||
      oauthState.used_at ||
      new Date(oauthState.expires_at).getTime() <= Date.now()
    ) return respond("<h2>Estado OAuth inválido ou expirado.</h2>", 400);
    if (!oauthState.code_verifier) return respond("<h2>Estado OAuth sem verificador PKCE.</h2>", 400);

    // Atomically claim the one-time OAuth state before exchanging the code.
    // A concurrent/replayed callback cannot persist a second account's credentials.
    const claimResp = await fetch(
      `${supabaseUrl}/rest/v1/integracoes_ml_oauth_states?id=eq.${encodeURIComponent(oauthState.id)}&used_at=is.null`,
      {
        method: "PATCH",
        headers: { ...apiHeaders, Prefer: "return=representation" },
        body: JSON.stringify({ used_at: new Date().toISOString(), code_verifier: null }),
      },
    );
    if (!claimResp.ok) return respond("<h2>Não foi possível reservar o estado desta autorização. Reinicie o processo.</h2>", 409);
    const claimed = await claimResp.json();
    if (!Array.isArray(claimed) || claimed.length !== 1) {
      return respond("<h2>Esta autorização já foi utilizada ou expirou. Reinicie o processo.</h2>", 409);
    }
    // Keep the verifier only in this request's memory; it is no longer reusable in the database.
    const codeVerifier = oauthState.code_verifier;

    const tokenResp = await fetch("https://api.mercadolibre.com/oauth/token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        client_id: appId,
        client_secret: clientSecret,
        code,
        redirect_uri: redirectUri,
        code_verifier: codeVerifier,
      }),
    });
    const raw = await tokenResp.text();
    let token: any = {};
    try { token = JSON.parse(raw); } catch {}
    if (!tokenResp.ok) return respond("<h2>O Mercado Livre recusou a autorização.</h2>", 502);

    const expiresIn = Number(token?.expires_in || 0);
    const scope = typeof token?.scope === "string" ? token.scope : "";
    if (
      !token?.access_token ||
      !token?.refresh_token ||
      !Number.isFinite(expiresIn) ||
      !Number.isInteger(expiresIn) ||
      expiresIn <= 0 ||
      !scope.split(/\s+/).includes("offline_access")
    ) {
      return respond("<h2>O Mercado Livre não concedeu a conexão offline esperada.</h2>", 502);
    }

    // Critical account binding: reject a different browser session/account BEFORE token persistence.
    const returnedBuyerId = String(token?.user_id ?? "");
    if (returnedBuyerId !== expectedBuyerId) {
      console.warn("ml-callback buyer mismatch", {
        company: "104",
        expected_buyer_id: expectedBuyerId,
        returned_buyer_id: returnedBuyerId || null,
      });
      return respond(
        "<h2>Conta Mercado Livre divergente.</h2><p>A empresa 104 exige a conta compradora configurada. Nenhum token foi salvo ou substituído. Saia da conta incorreta no Mercado Livre e refaça a autorização com a conta correta.</p>",
        409,
      );
    }

    const upsertResp = await fetch(
      `${supabaseUrl}/rest/v1/integracoes_ml_tokens?on_conflict=empresa_id`,
      {
        method: "POST",
        headers: { ...apiHeaders, Prefer: "resolution=merge-duplicates,return=minimal" },
        body: JSON.stringify({
          empresa_id: companyId,
          ml_user_id: returnedBuyerId,
          access_token: token.access_token,
          refresh_token: token.refresh_token,
          expires_at: new Date(Date.now() + expiresIn * 1000).toISOString(),
          scope,
          updated_at: new Date().toISOString(),
        }),
      },
    );
    if (!upsertResp.ok) return respond("<h2>Autorização recebida, mas não foi possível salvar a conexão.</h2>", 500);

    return respond("<h2>Mercado Livre conectado com sucesso à empresa 104.</h2><p>Conta compradora validada. Você pode fechar esta janela.</p>");
  } catch (err) {
    console.error("ml-callback unexpected error", {
      message: err instanceof Error ? err.message : "unknown",
    });
    return respond("<h2>Erro interno ao concluir a autorização.</h2>", 500);
  }
});