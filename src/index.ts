/**
 * BNC Polynet - agente de triagem no WhatsApp (Fase 1: esqueleto com eco).
 *
 * GET  /webhook  -> verificação do webhook pela Meta (hub.challenge)
 * POST /webhook  -> recebe eventos; valida a assinatura e responde com eco
 */

export interface Env {
  // Segredos (wrangler secret put ...), nunca no código
  WHATSAPP_TOKEN: string; // token de acesso (usuário do sistema)
  WHATSAPP_APP_SECRET: string; // segredo do app da Meta, para validar a assinatura
  WHATSAPP_VERIFY_TOKEN: string; // texto livre combinado com o painel da Meta
  // Variáveis comuns (wrangler.toml)
  GRAPH_API_VERSION: string; // ex.: a versão exibida no painel do app
}

interface IncomingMessage {
  from: string;
  id: string;
  type: string;
  text?: { body: string };
}

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname !== "/webhook") return new Response("Not found", { status: 404 });

    if (request.method === "GET") return verifyWebhook(url, env);

    if (request.method === "POST") {
      const raw = await request.text();
      const ok = await validSignature(raw, request.headers.get("x-hub-signature-256"), env.WHATSAPP_APP_SECRET);
      if (!ok) return new Response("Invalid signature", { status: 401 });

      let payload: any;
      try {
        payload = JSON.parse(raw);
      } catch {
        return new Response("Bad JSON", { status: 400 });
      }

      // Responde 200 rápido para a Meta e processa em segundo plano
      ctx.waitUntil(handlePayload(payload, env));
      return new Response("OK", { status: 200 });
    }

    return new Response("Method not allowed", { status: 405 });
  },
};

function verifyWebhook(url: URL, env: Env): Response {
  const mode = url.searchParams.get("hub.mode");
  const token = url.searchParams.get("hub.verify_token");
  const challenge = url.searchParams.get("hub.challenge");
  if (mode === "subscribe" && token === env.WHATSAPP_VERIFY_TOKEN && challenge) {
    return new Response(challenge, { status: 200 });
  }
  return new Response("Forbidden", { status: 403 });
}

async function validSignature(body: string, header: string | null, secret: string): Promise<boolean> {
  if (!header || !header.startsWith("sha256=")) return false;
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(body));
  const expected = "sha256=" + [...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, "0")).join("");
  return timingSafeEqual(expected, header);
}

function timingSafeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

async function handlePayload(payload: any, env: Env): Promise<void> {
  for (const entry of payload?.entry ?? []) {
    for (const change of entry?.changes ?? []) {
      const value = change?.value;
      const phoneNumberId: string | undefined = value?.metadata?.phone_number_id;
      const messages: IncomingMessage[] = value?.messages ?? [];
      if (!phoneNumberId) continue;
      for (const msg of messages) {
        if (msg.type === "text" && msg.text?.body) {
          await sendText(env, phoneNumberId, msg.from, `Eco: ${msg.text.body}`);
        }
      }
    }
  }
}

async function sendText(env: Env, phoneNumberId: string, to: string, body: string): Promise<void> {
  const res = await fetch(`https://graph.facebook.com/${env.GRAPH_API_VERSION}/${phoneNumberId}/messages`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${env.WHATSAPP_TOKEN}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ messaging_product: "whatsapp", to, type: "text", text: { body } }),
  });
  if (!res.ok) console.error("Falha ao enviar mensagem", res.status, await res.text());
}
