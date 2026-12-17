import "jsr:@supabase/functions-js/edge-runtime.d.ts";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  // Supabase JS v2 can send these headers during its browser preflight.
  "Access-Control-Allow-Headers": [
    "authorization",
    "x-client-info",
    "apikey",
    "content-type",
    "x-supabase-api-version",
    "x-supabase-client-platform",
    "x-supabase-client-platform-version",
    "x-supabase-client-runtime",
    "x-supabase-client-runtime-version",
    "x-requested-with",
  ].join(", "),
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Access-Control-Max-Age": "86400",
  "Vary": "Origin, Access-Control-Request-Headers",
};
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json", "Cache-Control": "no-store" },
  });

const COMPANY_ID = "8021a950-229c-4301-9ab9-24139e8f1ed9";
const COMPANY_CODE = "104";
const EXPECTED_BUYER_ID = "1496370419";
const ML_API = "https://api.mercadolibre.com";
const PAGE_SIZE = 50;
const MAX_PAGES = 100;

type MlOrder = {
  id: number | string;
  date_created?: string;
  date_closed?: string | null;
  date_last_updated?: string | null;
  status?: string | null;
  status_detail?: { code?: string | null; description?: string | null } | string | null;
  currency_id?: string | null;
  total_amount?: number | null;
  paid_amount?: number | null;
  pack_id?: number | string | null;
  buyer?: { id?: number | string } | null;
  seller?: { id?: number | string } | null;
  shipping?: { id?: number | string | null } | null;
  tags?: string[];
};

function validIso(value: unknown): value is string {
  return typeof value === "string" && !Number.isNaN(Date.parse(value)) &&
    /^\d{4}-\d{2}-\d{2}T/.test(value);
}

Deno.serve(async (req: Request) => {
  // Preflight must be answered before auth, database access, or upstream calls.
  if (req.method === "OPTIONS") {
    return new Response(null, { status: 204, headers: corsHeaders });
  }
  if (req.method !== "POST") return json({ error: "Método não permitido" }, 405);

  try {
    const authorization = req.headers.get("Authorization");
    if (!authorization?.startsWith("Bearer ")) return json({ error: "Não autenticado" }, 401);

    const supabaseUrl = Deno.env.get("SUPABASE_URL");
    const serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
    if (!supabaseUrl || !serviceKey) return json({ error: "Configuração indisponível" }, 500);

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
    if (!profiles?.[0]?.is_admin) return json({ error: "Apenas administrador pode consultar a prévia" }, 403);

    const body = await req.json().catch(() => null);
    const from = body?.from;
    const to = body?.to;
    if (!validIso(from) || !validIso(to) || Date.parse(from) >= Date.parse(to)) {
      return json({ error: "Informe from e to em ISO-8601; to deve ser posterior a from." }, 400);
    }
    if (Date.parse(to) - Date.parse(from) > 366 * 24 * 60 * 60 * 1000) {
      return json({ error: "Intervalo máximo permitido: 366 dias." }, 400);
    }

    const tokenResp = await fetch(
      `${supabaseUrl}/rest/v1/integracoes_ml_tokens?empresa_id=eq.${COMPANY_ID}&select=ml_user_id,access_token,expires_at&limit=1`,
      { headers: adminHeaders },
    );
    if (!tokenResp.ok) return json({ error: "Não foi possível consultar credenciais da integração" }, 502);
    const tokenRows = await tokenResp.json();
    const tokenRow = tokenRows?.[0];
    if (!tokenRow) return json({ error: "Conta Mercado Livre não conectada", code: "NOT_CONNECTED" }, 409);
    if (String(tokenRow.ml_user_id) !== EXPECTED_BUYER_ID) {
      return json({ error: "A conta conectada não corresponde ao comprador configurado para a empresa 104.", code: "ACCOUNT_MISMATCH" }, 409);
    }
    if (!tokenRow.expires_at || Date.parse(tokenRow.expires_at) <= Date.now()) {
      return json({
        error: "Token expirado. A prévia foi interrompida; nenhuma renovação automática foi tentada.",
        code: "TOKEN_EXPIRED",
        expires_at: tokenRow.expires_at,
      }, 409);
    }

    // Verify the identity represented by the stored access token before querying orders.
    // This is a read-only call and never exposes the token.
    const identityResp = await fetch(`${ML_API}/users/me`, {
      headers: { Authorization: `Bearer ${tokenRow.access_token}`, Accept: "application/json" },
    });
    if (!identityResp.ok) {
      const identityBody = await identityResp.json().catch(() => ({}));
      const upstreamMessage = typeof identityBody?.message === "string"
        ? identityBody.message.slice(0, 240)
        : null;
      return json({
        error: "O Mercado Livre recusou a validação da identidade do token.",
        code: "ML_IDENTITY_CHECK_FAILED",
        upstream_status: identityResp.status,
        upstream_message: upstreamMessage,
      }, 502);
    }
    const identity = await identityResp.json();
    const actualUserId = String(identity?.id ?? "");
    if (!actualUserId || actualUserId !== EXPECTED_BUYER_ID) {
      return json({
        error: "A identidade do token não corresponde à conta compradora configurada para a empresa 104.",
        code: "ML_TOKEN_ACCOUNT_MISMATCH",
        expected_buyer_id: EXPECTED_BUYER_ID,
        actual_user_id: actualUserId || null,
      }, 409);
    }

    const allOrders: MlOrder[] = [];
    let offset = 0;
    let reportedTotal: number | null = null;
    let pages = 0;

    while (pages < MAX_PAGES) {
      const url = new URL(`${ML_API}/orders/search`);
      url.searchParams.set("buyer", EXPECTED_BUYER_ID);
      url.searchParams.set("order.date_created.from", from);
      url.searchParams.set("order.date_created.to", to);
      url.searchParams.set("sort", "date_asc");
      url.searchParams.set("limit", String(PAGE_SIZE));
      url.searchParams.set("offset", String(offset));

      const mlResp = await fetch(url, {
        headers: { Authorization: `Bearer ${tokenRow.access_token}`, Accept: "application/json" },
      });
      if (mlResp.status === 401) {
        return json({ error: "Mercado Livre rejeitou o access token. Nenhuma renovação automática foi tentada.", code: "ML_TOKEN_REJECTED" }, 409);
      }
      if (!mlResp.ok) {
        const upstreamBody = await mlResp.json().catch(() => ({}));
        const upstreamMessage = typeof upstreamBody?.message === "string"
          ? upstreamBody.message.slice(0, 240)
          : null;
        const cause = Array.isArray(upstreamBody?.cause)
          ? upstreamBody.cause.slice(0, 3).map((item: { code?: string; message?: string }) => ({
              code: typeof item?.code === "string" ? item.code.slice(0, 80) : null,
              message: typeof item?.message === "string" ? item.message.slice(0, 180) : null,
            }))
          : [];
        return json({
          error: "Falha na consulta ao Mercado Livre",
          code: "ML_ORDERS_SEARCH_REJECTED",
          upstream_status: mlResp.status,
          upstream_message: upstreamMessage,
          upstream_cause: cause,
          verified_user_id: EXPECTED_BUYER_ID,
        }, 502);
      }

      const payload = await mlResp.json();
      const results: MlOrder[] = Array.isArray(payload?.results) ? payload.results : [];
      // The buyer filter is a server-side selector, but bind every returned order
      // to the configured buyer again before it can appear in the preview.
      const wrongBuyer = results.find(
        (order) => String(order?.buyer?.id ?? "") !== EXPECTED_BUYER_ID,
      );
      if (wrongBuyer) {
        return json({
          error: "A API retornou um pedido associado a outro comprador. A prévia foi interrompida.",
          code: "BUYER_MISMATCH",
        }, 502);
      }
      const malformedOrder = results.find(
        (order) => order?.id === undefined || order?.id === null ||
          !validIso(order?.date_created),
      );
      if (malformedOrder) {
        return json({
          error: "A API retornou um pedido sem identificador ou data de criação válida. A prévia foi interrompida.",
          code: "MALFORMED_ORDER",
        }, 502);
      }
      reportedTotal = Number.isFinite(payload?.paging?.total) ? Number(payload.paging.total) : null;
      allOrders.push(...results);
      pages += 1;

      if (results.length < PAGE_SIZE || (reportedTotal !== null && allOrders.length >= reportedTotal)) break;
      offset += results.length;
    }

    if (
      pages >= MAX_PAGES &&
      (reportedTotal === null ? allOrders.length % PAGE_SIZE === 0 : allOrders.length < reportedTotal)
    ) {
      return json({ error: "Limite de paginação atingido; prévia incompleta descartada.", code: "PAGINATION_LIMIT" }, 502);
    }

    const startMs = Date.parse(from);
    const endMs = Date.parse(to);
    const inRange = allOrders.filter((order) => {
      const created = Date.parse(order.date_created ?? "");
      return Number.isFinite(created) && created >= startMs && created < endMs;
    });

    const existing = new Map<string, { data_compra: string; status_conferencia: string }>();
    const orderIds = [...new Set(inRange.map((order) => String(order.id)))];
    for (let i = 0; i < orderIds.length; i += 100) {
      const chunk = orderIds.slice(i, i + 100);
      if (chunk.length === 0) continue;
      const inFilter = `(${chunk.join(",")})`;
      const existingResp = await fetch(
        `${supabaseUrl}/rest/v1/compras_ml?empresa_id=eq.${COMPANY_ID}&select=ml_order_id,data_compra,status_conferencia&ml_order_id=in.${encodeURIComponent(inFilter)}&limit=1000`,
        { headers: adminHeaders },
      );
      if (!existingResp.ok) return json({ error: "Falha ao consultar pedidos já cadastrados" }, 502);
      const existingRows = await existingResp.json();
      for (const row of existingRows ?? []) {
        if (row.ml_order_id) existing.set(String(row.ml_order_id), row);
      }
    }

    const seen = new Set<string>();
    const preview = inRange.map((order) => {
      const id = String(order.id);
      const duplicateInResponse = seen.has(id);
      seen.add(id);
      const current = existing.get(id);
      const statusDetail = typeof order.status_detail === "object" && order.status_detail
        ? order.status_detail.description ?? order.status_detail.code ?? null
        : order.status_detail ?? null;
      return {
        ml_order_id: id,
        date_created: order.date_created ?? null,
        date_closed: order.date_closed ?? null,
        date_last_updated: order.date_last_updated ?? null,
        status: order.status ?? null,
        status_detail: statusDetail,
        buyer_id: String(order.buyer?.id ?? ""),
        seller_id: order.seller?.id ? String(order.seller.id) : null,
        pack_id: order.pack_id ? String(order.pack_id) : null,
        shipping_id: order.shipping?.id ? String(order.shipping.id) : null,
        currency_id: order.currency_id ?? null,
        total_amount: order.total_amount ?? null,
        paid_amount: order.paid_amount ?? null,
        tags: Array.isArray(order.tags) ? order.tags.join(",") : null,
        classification: duplicateInResponse ? "DUPLICADO_NA_RESPOSTA" : current ? "EXISTENTE" : "NOVO",
        current_status_conferencia: current?.status_conferencia ?? null,
      };
    });

    return json({
      mode: "DRY_RUN",
      company: COMPANY_CODE,
      buyer_id: EXPECTED_BUYER_ID,
      period: { from, to_exclusive: to, timezone_note: "Enviar timestamps ISO-8601 com offset -03:00 para horário de Brasília." },
      summary: {
        api_reported_total: reportedTotal,
        pages_consulted: pages,
        api_records_received: allOrders.length,
        records_in_period: preview.length,
        new_records: preview.filter((x) => x.classification === "NOVO").length,
        existing_records: preview.filter((x) => x.classification === "EXISTENTE").length,
        repeated_in_response: preview.filter((x) => x.classification === "DUPLICADO_NA_RESPOSTA").length,
      },
      preview,
      writes_performed: false,
      refresh_attempted: false,
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : "unknown";
    // Do not log credentials, request headers, or upstream response bodies.
    console.error("ml-sync-preview error", { message });
    return json({
      error: "Não foi possível concluir a prévia por uma falha interna de comunicação.",
      code: "PREVIEW_INTERNAL_ERROR",
    }, 500);
  }
});
