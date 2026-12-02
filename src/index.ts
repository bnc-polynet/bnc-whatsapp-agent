/**
 * BNC Polynet - agente de triagem no WhatsApp.
 *
 * GET  /webhook  -> verificação do webhook pela Meta (hub.challenge)
 * POST /webhook  -> recebe eventos, valida a assinatura e responde com o agente de triagem
 */

import { responder, type AgentDeps, type Conversa } from "./agent";
import { CHAVE_FOLLOWUP, JANELA_MS, momentoDoFollowup, notaDeFollowup } from "./followup";
import { buscarProdutos, produtosParaAgente } from "./base";
import { cotarFrete, freteParaAgente, lerEmbalagem, normalizarCep } from "./frete";
import { contextoParaAgente, identificarCliente, paraEnvio, soDigitos, variacoes } from "./monday";

export interface Env {
  // Segredos (wrangler secret put ...), nunca no código
  WHATSAPP_TOKEN: string; // token de acesso (usuário do sistema)
  WHATSAPP_APP_SECRET: string; // segredo do app da Meta, para validar a assinatura
  WHATSAPP_VERIFY_TOKEN: string; // texto livre combinado com o painel da Meta
  ANTHROPIC_API_KEY: string; // chave da API do Claude
  MONDAY_API_TOKEN: string; // token pessoal da API do Monday (só leitura nesta fase)
  // Trava de teste: números (só dígitos, separados por vírgula) que o agente pode atender.
  // Vazio ou ausente = não atende ninguém. "*" = atende todos (só no piloto).
  ALLOWED_SENDERS?: string;
  SEM_PAUSA?: string; // testes: envia as partes sem pausa
  // Base ERP (Base by Asaas): chave de API. Ausente = consulta de preço desligada.
  BASE_API_KEY?: string;
  // SuperFrete: token da API. Ausente (ou sem CEP de origem e embalagem) = cálculo de frete desligado.
  SUPERFRETE_TOKEN?: string;
  // Armazenamento das conversas (Workers KV)
  CONVERSAS: KVNamespace;
  // Workers AI, para transcrever áudios (Whisper). Ausente = áudio não é transcrito.
  AI?: Ai;
  // Variáveis comuns (wrangler.toml)
  GRAPH_API_VERSION: string; // ex.: a versão exibida no painel do app
  MODEL: string; // modelo do Claude
  BASE_API_URL?: string; // sandbox ou produção do Base ERP
  SUPERFRETE_API_URL?: string; // produção https://api.superfrete.com, sandbox https://sandbox.superfrete.com
  SUPERFRETE_USER_AGENT?: string; // "Nome e versão (email para contato técnico)", exigido pela SuperFrete
  FRETE_CEP_ORIGEM?: string; // CEP de onde a mercadoria sai
  FRETE_BOBINA?: string; // embalagem de uma bobina: "peso_kg,altura_cm,largura_cm,comprimento_cm"
  FRETE_SERVICOS?: string; // códigos da SuperFrete, ex.: "2" (só Sedex)
  ANTHROPIC_BASE_URL?: string; // só para testes locais
  GRAPH_BASE_URL?: string; // só para testes locais
  MONDAY_BASE_URL?: string; // só para testes locais
}

interface IncomingMessage {
  from: string;
  id: string;
  type: string;
  text?: { body: string };
  audio?: { id: string; mime_type?: string };
}

export default {
  // Cron (wrangler.toml): manda os follow-ups que venceram
  async scheduled(_evento: ScheduledController, env: Env, ctx: ExecutionContext): Promise<void> {
    ctx.waitUntil(processarFollowups(env));
  },

  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname !== "/webhook") return new Response("Not found", { status: 404 });

    if (request.method === "GET") return verifyWebhook(url, env);

    if (request.method === "POST") {
      const raw = await request.text();
      const ok = await validSignature(raw, request.headers.get("x-hub-signature-256"), env.WHATSAPP_APP_SECRET);
      if (!ok) {
        console.warn("Webhook com assinatura inválida (confira WHATSAPP_APP_SECRET)");
        return new Response("Invalid signature", { status: 401 });
      }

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
  if (!secret || !header || !header.startsWith("sha256=")) return false;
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

const CONVERSA_TTL = 60 * 60 * 24 * 7; // 7 dias
const DEDUP_TTL = 60 * 60 * 24; // 1 dia

async function handlePayload(payload: any, env: Env): Promise<void> {
  for (const entry of payload?.entry ?? []) {
    for (const change of entry?.changes ?? []) {
      const value = change?.value;
      const phoneNumberId: string | undefined = value?.metadata?.phone_number_id;
      const messages: IncomingMessage[] = value?.messages ?? [];
      console.log("Evento recebido", JSON.stringify({ field: change?.field, mensagens: messages.length, status: value?.statuses?.length ?? 0 }));
      if (!phoneNumberId) continue;
      for (const msg of messages) {
        try {
          await handleMessage(env, phoneNumberId, msg);
        } catch (err) {
          const e = err as { status?: number; error?: unknown; message?: string };
          console.error("Erro ao processar mensagem", msg.id, JSON.stringify({ status: e?.status, erro: e?.error ?? e?.message ?? String(err) }));
        }
      }
    }
  }
}

async function handleMessage(env: Env, phoneNumberId: string, msg: IncomingMessage): Promise<void> {
  // Trava de teste: só atende quem está na lista
  if (!remetentePermitido(env.ALLOWED_SENDERS, msg.from)) {
    console.log("Remetente fora da lista de teste, ignorado");
    return;
  }

  // A Meta pode reenviar o mesmo evento; ignora mensagens já processadas
  const dedupKey = `msg:${msg.id}`;
  if (await env.CONVERSAS.get(dedupKey)) return;
  await env.CONVERSAS.put(dedupKey, "1", { expirationTtl: DEDUP_TTL });

  const convKey = `conv:${msg.from}`;

  // Comando de teste: "#reiniciar" apaga a conversa guardada. Só vale para números
  // listados um a um em ALLOWED_SENDERS (nunca pelo "*"), para clientes não usarem.
  if (msg.type === "text" && msg.text?.body?.trim().toLowerCase() === "#reiniciar" && numeroListado(env.ALLOWED_SENDERS, msg.from)) {
    await env.CONVERSAS.delete(convKey);
    await env.CONVERSAS.delete(CHAVE_FOLLOWUP + msg.from);
    console.log("Conversa reiniciada pelo comando de teste");
    await sendText(env, phoneNumberId, msg.from, "Conversa reiniciada. Pode começar de novo como se fosse um cliente.");
    return;
  }

  const conversa: Conversa = (await env.CONVERSAS.get<Conversa>(convKey, "json")) ?? {
    status: "triagem",
    messages: [],
    updatedAt: new Date().toISOString(),
  };

  // Depois do repasse, quem responde é o vendedor
  if (conversa.status === "repassado") return;

  // Áudio, imagem e arquivo não são lidos; o roteiro decide a resposta, para não repetir sempre o mesmo texto
  let texto = msg.type === "text" && msg.text?.body ? msg.text.body : descreverMidia(msg.type);
  if ((msg.type === "audio" || msg.type === "voice") && msg.audio?.id) {
    const transcricao = await transcreverAudio(env, msg.audio.id);
    if (transcricao) texto = `[Áudio do cliente, transcrito automaticamente:] ${transcricao}`;
  }
  conversa.ultimaDoClienteEm = new Date().toISOString();

  // Reconhece o cliente pelo número, uma vez por conversa
  if (!conversa.cliente) {
    try {
      conversa.cliente = await identificarCliente(
        { token: env.MONDAY_API_TOKEN, baseURL: env.MONDAY_BASE_URL },
        msg.from,
      );
    } catch (err) {
      console.error("Falha ao consultar o Monday", err);
      // Não guarda o erro, para tentar de novo na próxima mensagem
    }
  }

  const resposta = await responder(conversa, msg.from, texto, montarDeps(env, conversa));

  await env.CONVERSAS.put(convKey, JSON.stringify(conversa), { expirationTtl: CONVERSA_TTL });
  await agendarFollowup(env, phoneNumberId, msg.from, conversa);
  if (resposta) await enviarEmPartes(env, phoneNumberId, msg.from, resposta);
}

/** Dependências do agente (CRM, ERP, frete e repasse) para uma conversa. */
function montarDeps(env: Env, conversa: Conversa): AgentDeps {
  return {
    apiKey: env.ANTHROPIC_API_KEY,
    model: env.MODEL,
    baseURL: env.ANTHROPIC_BASE_URL,
    contextoCliente: contextoParaAgente(conversa.cliente ?? { encontrado: false, contatos: [], erro: "indisponível" }),
    // Fase 3: gravar no Monday (quadro Leads - Prospecção). Por ora, só registra no log.
    registrarLead: async (telefone, dados) => {
      console.log("registrar_lead", telefone, JSON.stringify(dados));
      return "Lead registrado.";
    },
    ...(env.BASE_API_KEY
      ? {
          consultarProdutos: async (termo: string) => {
            const produtos = await buscarProdutos({ apiKey: env.BASE_API_KEY!, baseURL: env.BASE_API_URL }, termo);
            console.log("consultar_produtos", { termo, encontrados: produtos.length });
            return produtosParaAgente(produtos);
          },
        }
      : {}),
    ...(freteLigado(env)
      ? {
          cotarFrete: async (cep: string, quantidadeKg: number) => {
            let opcoes;
            try {
              opcoes = await cotarFrete(
              {
                token: env.SUPERFRETE_TOKEN!,
                baseURL: env.SUPERFRETE_API_URL,
                userAgent: env.SUPERFRETE_USER_AGENT!,
                cepOrigem: env.FRETE_CEP_ORIGEM!,
                bobina: lerEmbalagem(env.FRETE_BOBINA)!,
                servicos: env.FRETE_SERVICOS,
              },
              cep,
              quantidadeKg,
            );
            } catch (err) {
              console.error("Falha ao consultar a SuperFrete", String(err));
              throw err;
            }
            console.log("cotar_frete", { cepPrefixo: normalizarCep(cep).slice(0, 5), quantidadeKg, opcoes: opcoes.length });
            return freteParaAgente(opcoes, quantidadeKg);
          },
        }
      : {}),
    repassar: async (telefone, natureza, resumo) => {
      const contato = conversa.cliente?.contatos[0];
      console.log("repassar_ao_vendedor", telefone, natureza, contato ? `${contato.nome} (${contato.id})` : "não identificado", resumo);
      return "Conversa repassada ao vendedor.";
    },
  };
}

/** Agenda (ou cancela) o follow-up da conversa, contando da última mensagem do cliente. */
async function agendarFollowup(env: Env, phoneNumberId: string, telefone: string, conversa: Conversa): Promise<void> {
  const chave = CHAVE_FOLLOWUP + telefone;
  const ultima = conversa.ultimaDoClienteEm ? Date.parse(conversa.ultimaDoClienteEm) : NaN;
  const quando = conversa.status === "triagem" && !isNaN(ultima) ? momentoDoFollowup(ultima) : null;
  if (quando === null) {
    await env.CONVERSAS.delete(chave);
    return;
  }
  await env.CONVERSAS.put(chave, "1", {
    expirationTtl: Math.ceil(JANELA_MS / 1000) + 3600,
    metadata: { quando, phoneNumberId },
  });
}

/** Cron: para cada follow-up vencido, gera uma mensagem contextual e envia (uma vez só). */
export async function processarFollowups(env: Env, agora: number = Date.now()): Promise<void> {
  const lista = await env.CONVERSAS.list<{ quando: number; phoneNumberId: string }>({ prefix: CHAVE_FOLLOWUP });
  for (const chave of lista.keys) {
    const meta = chave.metadata;
    if (!meta || meta.quando > agora) continue;
    const telefone = chave.name.slice(CHAVE_FOLLOWUP.length);
    await env.CONVERSAS.delete(chave.name); // um follow-up só, mesmo se algo falhar abaixo
    try {
      const convKey = `conv:${telefone}`;
      const conversa = await env.CONVERSAS.get<Conversa>(convKey, "json");
      const ultima = conversa?.ultimaDoClienteEm ? Date.parse(conversa.ultimaDoClienteEm) : NaN;
      if (!conversa || conversa.status !== "triagem" || isNaN(ultima)) continue;
      if (agora >= ultima + JANELA_MS) {
        console.log("Follow-up perdido: janela de 24h já fechou");
        continue;
      }
      const antes = conversa.messages.slice();
      const texto = await responder(conversa, telefone, notaDeFollowup(ultima, agora), montarDeps(env, conversa));
      if (!texto.trim() || texto.trim().toUpperCase() === "NADA") {
        conversa.messages = antes; // nada pendente: não guarda a instrução no histórico
        console.log("Follow-up dispensado: nada pendente na conversa");
      } else {
        await enviarEmPartes(env, meta.phoneNumberId, telefone, texto);
        console.log("Follow-up enviado");
      }
      await env.CONVERSAS.put(convKey, JSON.stringify(conversa), { expirationTtl: CONVERSA_TTL });
    } catch (err) {
      console.error("Falha no follow-up", String(err));
    }
  }
}

/** Baixa o áudio da Meta e transcreve com o Whisper (Workers AI). Falha = null. */
async function transcreverAudio(env: Env, mediaId: string): Promise<string | null> {
  if (!env.AI) return null;
  try {
    const graph = env.GRAPH_BASE_URL ?? "https://graph.facebook.com";
    const auth = { Authorization: `Bearer ${env.WHATSAPP_TOKEN}` };
    const info: any = await (await fetch(`${graph}/${env.GRAPH_API_VERSION}/${mediaId}`, { headers: auth })).json();
    if (!info?.url) throw new Error(`mídia sem url: ${JSON.stringify(info).slice(0, 200)}`);
    const bytes = new Uint8Array(await (await fetch(info.url, { headers: auth })).arrayBuffer());
    let bin = "";
    for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
    const res: any = await env.AI.run("@cf/openai/whisper-large-v3-turbo" as any, { audio: btoa(bin), language: "pt" } as any);
    const texto = String(res?.text ?? "").trim();
    console.log("Áudio transcrito", { caracteres: texto.length });
    return texto || null;
  } catch (err) {
    console.error("Falha ao transcrever áudio", String(err));
    return null;
  }
}


/**
 * Divide a resposta em mensagens curtas (separadas por linha em branco) e envia uma de cada vez,
 * com uma pausa proporcional ao tamanho, como alguém digitando no WhatsApp.
 */
export function dividirMensagens(texto: string, maximo = 6): string[] {
  const partes = texto
    .split(/\n\s*\n/)
    .map((p) => p.trim())
    .filter(Boolean);
  if (partes.length <= maximo) return partes;
  // Junta o excedente na última, para não mandar mensagens demais
  return [...partes.slice(0, maximo - 1), partes.slice(maximo - 1).join("\n\n")];
}

const PAUSA_MIN_MS = 800;
const PAUSA_MAX_MS = 3000;

async function enviarEmPartes(env: Env, phoneNumberId: string, to: string, texto: string): Promise<void> {
  const partes = dividirMensagens(texto);
  for (let i = 0; i < partes.length; i++) {
    if (i > 0) {
      const pausa = Math.min(PAUSA_MAX_MS, Math.max(PAUSA_MIN_MS, partes[i].length * 30));
      await new Promise((r) => setTimeout(r, env.SEM_PAUSA ? 0 : pausa));
    }
    await sendText(env, phoneNumberId, to, partes[i]);
  }
}

/** O frete só liga com token, CEP de origem, embalagem da bobina e contato técnico configurados. */
export function freteLigado(env: Env): boolean {
  return !!(env.SUPERFRETE_TOKEN && normalizarCep(env.FRETE_CEP_ORIGEM ?? "") && lerEmbalagem(env.FRETE_BOBINA) && env.SUPERFRETE_USER_AGENT);
}

function numeroListado(lista: string | undefined, from: string): boolean {
  const itens = (lista ?? "").split(",").map((x) => x.trim()).filter((x) => x && x !== "*");
  const alvo = variacoes(from);
  return itens.some((n) => [...variacoes(n)].some((v) => alvo.has(v)));
}

function remetentePermitido(lista: string | undefined, from: string): boolean {
  const itens = (lista ?? "").split(",").map((x) => x.trim()).filter(Boolean);
  if (itens.includes("*")) return true;
  const alvo = variacoes(from);
  return itens.some((n) => [...variacoes(n)].some((v) => alvo.has(v)));
}

async function sendText(env: Env, phoneNumberId: string, to: string, body: string): Promise<void> {
  // Tenta primeiro com o nono dígito; se a Meta recusar o destinatário (131030),
  // tenta as outras grafias do mesmo número (com e sem o 9) antes de desistir.
  const tentativas = [...new Set([paraEnvio(to), soDigitos(to), ...variacoes(to)])];
  for (const destino of tentativas) {
    const res = await fetch(`${env.GRAPH_BASE_URL ?? "https://graph.facebook.com"}/${env.GRAPH_API_VERSION}/${phoneNumberId}/messages`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${env.WHATSAPP_TOKEN}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ messaging_product: "whatsapp", to: destino, type: "text", text: { body } }),
    });
    if (res.ok) {
      console.log("Mensagem enviada", { recebidoDe: to, enviadoPara: destino });
      return;
    }
    const erro = await res.text();
    console.error("Falha ao enviar mensagem", res.status, { recebidoDe: to, enviadoPara: destino }, erro);
    if (!erro.includes("131030")) return;
  }
}

/** Texto que o agente recebe no lugar de uma mensagem que não é texto. */
export function descreverMidia(tipo: string): string {
  const nomes: Record<string, string> = {
    audio: "um áudio",
    voice: "um áudio",
    image: "uma imagem",
    document: "um arquivo",
    video: "um vídeo",
    sticker: "uma figurinha",
  };
  return `[O cliente enviou ${nomes[tipo] ?? "uma mensagem que não é texto"}, que você não consegue abrir.]`;
}
