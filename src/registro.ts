/**
 * Registro das conversas do WhatsApp na linha do tempo (Emails & Activities) do contato no Monday.
 *
 * Mesmo formato do histórico importado do backup: um registro por contato por dia, com a
 * atividade personalizada "WhatsApp", título "WhatsApp DD/MM/AAAA (N mensagens)" e cada
 * mensagem numa linha "HH:MM Quem: texto". Anexos (imagem, áudio, vídeo, documento) vão
 * para a coluna "Arquivos WhatsApp" do contato no momento em que chegam.
 *
 * Como funciona:
 * 1. Cada mensagem (do cliente, digitada no celular da BNC ou enviada pela Poliana) é anotada
 *    no KV, na chave reg:<dia>:<número>.
 * 2. Uma rotina noturna (cron do Worker) grava os dias já encerrados no Monday, um registro por
 *    contato por dia, e apaga a anotação.
 *
 * Por que de madrugada e não a cada mensagem: um registro por dia é mais legível, e cada registro
 * criado na linha do tempo dispara a automação do quadro Contatos que cria um item em Atividades
 * (cada disparo consome uma ação de automação do plano).
 *
 * Números sem cadastro no Monday ficam guardados até 30 dias; se o contato for cadastrado nesse
 * prazo, o dia é gravado na rotina seguinte.
 */

import { BOARD_CONTATOS, gql, identificarCliente, paraEnvio, type MondayConfig } from "./monday";

export const ATIVIDADE_WHATSAPP = "1c749746-b18d-495d-b4bb-8bebb188dc55"; // atividade personalizada "WhatsApp"
export const COLUNA_ARQUIVOS = "file_mm9nnz3b"; // "Arquivos WhatsApp" no quadro Contatos

const REG_TTL = 60 * 60 * 24 * 30; // anotações de números sem cadastro esperam até 30 dias
const CACHE_CONTATO_TTL = 60 * 60 * 12; // número -> item do Monday
const DEDUP_TTL = 60 * 60 * 24;
const FUSO_MS = -3 * 60 * 60 * 1000; // horário de Brasília (sem horário de verão desde 2019)

export type Quem = "cliente" | "bnc" | "poliana";

export interface Linha {
  ts: string; // ISO, UTC
  quem: Quem;
  texto: string;
}

interface Anotacao {
  nome?: string; // nome do perfil do cliente no WhatsApp
  linhas: Linha[];
}

export interface RegistroEnv {
  CONVERSAS: KVNamespace;
  MONDAY_API_TOKEN: string;
  MONDAY_BASE_URL?: string;
  MONDAY_FILE_URL?: string; // só para testes locais
  WHATSAPP_TOKEN: string;
  GRAPH_API_VERSION: string;
  GRAPH_BASE_URL?: string;
  REGISTRO_PHONE_IDS?: string;
  COLUNA_ULTIMO_WHATSAPP?: string; // coluna de data "Último WhatsApp" no quadro Contatos
}

/** Mensagem como chega no webhook (recebida do cliente ou eco do celular da BNC). */
export interface MensagemWhatsApp {
  id: string;
  from?: string;
  to?: string;
  timestamp?: string; // segundos desde 1970
  type: string;
  text?: { body: string };
  image?: Midia;
  audio?: Midia;
  video?: Midia;
  document?: Midia & { filename?: string };
  sticker?: Midia;
  location?: { name?: string; address?: string; latitude?: number; longitude?: number };
  contacts?: { name?: { formatted_name?: string } }[];
  reaction?: { emoji?: string };
  button?: { text?: string };
  interactive?: { button_reply?: { title?: string }; list_reply?: { title?: string } };
}

interface Midia {
  id: string;
  mime_type?: string;
  caption?: string;
}

/** O registro só liga para os números da BNC (phone_number_id) listados em REGISTRO_PHONE_IDS. */
export function registroLigado(env: RegistroEnv, phoneNumberId: string): boolean {
  return (env.REGISTRO_PHONE_IDS ?? "")
    .split(",")
    .map((x) => x.trim())
    .includes(phoneNumberId);
}

const pad = (n: number) => String(n).padStart(2, "0");

function emBrasilia(d: Date): Date {
  return new Date(d.getTime() + FUSO_MS);
}

/** Dia no horário de Brasília, AAAA-MM-DD. */
export function diaBR(d: Date): string {
  const b = emBrasilia(d);
  return `${b.getUTCFullYear()}-${pad(b.getUTCMonth() + 1)}-${pad(b.getUTCDate())}`;
}

export function horaBR(iso: string): string {
  const b = emBrasilia(new Date(iso));
  return `${pad(b.getUTCHours())}:${pad(b.getUTCMinutes())}`;
}

function quandoDe(msg: MensagemWhatsApp): Date {
  const s = Number(msg.timestamp);
  return Number.isFinite(s) && s > 0 ? new Date(s * 1000) : new Date();
}

const EXTENSOES: Record<string, string> = {
  "image/jpeg": "jpg",
  "image/png": "png",
  "image/webp": "webp",
  "audio/ogg": "ogg",
  "audio/mpeg": "mp3",
  "audio/mp4": "m4a",
  "audio/aac": "aac",
  "audio/amr": "amr",
  "video/mp4": "mp4",
  "video/3gpp": "3gp",
  "application/pdf": "pdf",
};

const NOME_TIPO: Record<string, string> = {
  image: "imagem",
  audio: "áudio",
  video: "vídeo",
  document: "documento",
  sticker: "figurinha",
};

/**
 * Texto da linha e, quando houver, o anexo a guardar.
 * Figurinhas não são guardadas como arquivo.
 */
export function descrever(msg: MensagemWhatsApp): { texto: string; midia?: { id: string; nome: string; mime: string } } {
  const quando = quandoDe(msg);
  const b = emBrasilia(quando);
  const carimbo = `${diaBR(quando)}_${pad(b.getUTCHours())}${pad(b.getUTCMinutes())}`;

  switch (msg.type) {
    case "text":
      return { texto: msg.text?.body ?? "" };
    case "image":
    case "audio":
    case "video":
    case "document": {
      const m = (msg as any)[msg.type] as (Midia & { filename?: string }) | undefined;
      const tipo = NOME_TIPO[msg.type];
      if (!m?.id) return { texto: `[${tipo}]` };
      const mime = (m.mime_type ?? "").split(";")[0].trim();
      const ext = EXTENSOES[mime] ?? (mime.split("/")[1] || "bin");
      const nome = m.filename?.trim() || `${carimbo}_${tipo.normalize("NFD").replace(/[̀-ͯ]/g, "")}.${ext}`;
      const legenda = m.caption?.trim() ? ` ${m.caption.trim()}` : "";
      return { texto: `[${tipo}: ${nome}]${legenda}`, midia: { id: m.id, nome, mime: mime || "application/octet-stream" } };
    }
    case "sticker":
      return { texto: "[figurinha]" };
    case "location": {
      const l = msg.location;
      const desc = [l?.name, l?.address].filter(Boolean).join(", ");
      return { texto: `[localização${desc ? `: ${desc}` : ""}]` };
    }
    case "contacts":
      return { texto: `[contato${msg.contacts?.[0]?.name?.formatted_name ? `: ${msg.contacts[0].name.formatted_name}` : ""}]` };
    case "reaction":
      return { texto: `[reação ${msg.reaction?.emoji ?? ""}]`.replace(" ]", "]") };
    case "button":
      return { texto: msg.button?.text ?? "[botão]" };
    case "interactive":
      return { texto: msg.interactive?.button_reply?.title ?? msg.interactive?.list_reply?.title ?? "[resposta interativa]" };
    default:
      return { texto: `[${msg.type}]` };
  }
}

function cfgMonday(env: RegistroEnv): MondayConfig {
  return { token: env.MONDAY_API_TOKEN, baseURL: env.MONDAY_BASE_URL };
}

/**
 * Item do contato no Monday para este número, com cache no KV.
 * Se o número aparece em mais de um contato, usa o cadastro mais antigo (menor id),
 * a mesma regra do histórico importado.
 */
export async function itemDoContato(env: RegistroEnv, numero: string): Promise<string | null> {
  const chave = `cli:${paraEnvio(numero)}`;
  const cache = await env.CONVERSAS.get(chave);
  if (cache !== null) return cache || null;
  const id = await identificarCliente(cfgMonday(env), numero);
  const ids = id.contatos.map((c) => c.id).sort((a, b) => (BigInt(a) < BigInt(b) ? -1 : 1));
  const item = ids[0] ?? "";
  await env.CONVERSAS.put(chave, item, { expirationTtl: CACHE_CONTATO_TTL });
  return item || null;
}

/** Acrescenta uma linha na anotação do dia. */
export async function anotar(env: RegistroEnv, numeroCliente: string, linha: Linha, nome?: string): Promise<void> {
  const chave = `reg:${diaBR(new Date(linha.ts))}:${paraEnvio(numeroCliente)}`;
  const atual = (await env.CONVERSAS.get<Anotacao>(chave, "json")) ?? { linhas: [] };
  if (nome && !atual.nome) atual.nome = nome;
  atual.linhas.push(linha);
  await env.CONVERSAS.put(chave, JSON.stringify(atual), { expirationTtl: REG_TTL });
}

/**
 * Anota uma mensagem recebida do cliente (quem = "cliente") ou digitada no celular da BNC
 * (eco da coexistência, quem = "bnc") e guarda o anexo, se houver.
 */
export async function registrarMensagem(
  env: RegistroEnv,
  msg: MensagemWhatsApp,
  numeroCliente: string,
  quem: Quem,
  nome?: string,
): Promise<void> {
  const dedup = `regmsg:${msg.id}`;
  if (await env.CONVERSAS.get(dedup)) return;
  await env.CONVERSAS.put(dedup, "1", { expirationTtl: DEDUP_TTL });

  const { texto, midia } = descrever(msg);
  let linha = texto;
  if (midia) {
    try {
      const item = await itemDoContato(env, numeroCliente);
      if (item) await guardarAnexo(env, midia, item);
      else linha += " (arquivo não guardado: número sem cadastro no Monday)";
    } catch (err) {
      console.error("Falha ao guardar anexo no Monday", msg.id, String(err));
      linha += " (arquivo não guardado: falha no envio)";
    }
  }
  await anotar(env, numeroCliente, { ts: quandoDe(msg).toISOString(), quem, texto: linha }, nome);
}

/** Baixa o anexo da Meta e envia para a coluna de arquivos do contato. */
async function guardarAnexo(env: RegistroEnv, midia: { id: string; nome: string; mime: string }, item: string): Promise<void> {
  const graph = env.GRAPH_BASE_URL ?? "https://graph.facebook.com";
  const auth = { Authorization: `Bearer ${env.WHATSAPP_TOKEN}` };
  const meta = await fetch(`${graph}/${env.GRAPH_API_VERSION}/${midia.id}`, { headers: auth });
  if (!meta.ok) throw new Error(`Meta mídia ${meta.status}: ${(await meta.text()).slice(0, 200)}`);
  const { url } = (await meta.json()) as { url?: string };
  if (!url) throw new Error("Meta não devolveu a URL da mídia");
  const arq = await fetch(url, { headers: auth });
  if (!arq.ok) throw new Error(`Download da mídia ${arq.status}`);
  const bytes = await arq.arrayBuffer();

  const form = new FormData();
  form.append(
    "query",
    `mutation ($file: File!) { add_file_to_column (item_id: ${Number(item)}, column_id: "${COLUNA_ARQUIVOS}", file: $file) { id } }`,
  );
  form.append("map", JSON.stringify({ arquivo: "variables.file" }));
  form.append("arquivo", new Blob([bytes], { type: midia.mime }), midia.nome);
  const res = await fetch(env.MONDAY_FILE_URL ?? "https://api.monday.com/v2/file", {
    method: "POST",
    headers: { Authorization: env.MONDAY_API_TOKEN },
    body: form,
  });
  const json: any = await res.json().catch(() => ({}));
  if (!res.ok || json.errors?.length || json.error_message) {
    throw new Error(`Monday arquivo ${res.status}: ${JSON.stringify(json.errors ?? json.error_message ?? json).slice(0, 200)}`);
  }
}

function escaparHtml(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

const ROTULO: Record<Quem, string> = { cliente: "", bnc: "BNC", poliana: "BNC (Poliana)" };

/** Título, resumo e conteúdo do registro do dia, no formato do histórico importado. */
export function montarRegistro(dia: string, anot: Anotacao): { titulo: string; resumo: string; conteudo: string; timestamp: string } {
  const linhas = [...anot.linhas].sort((a, b) => a.ts.localeCompare(b.ts));
  const [a, m, d] = dia.split("-");
  const nomeCliente = anot.nome?.trim() || "Cliente";
  const conteudo = linhas
    .map((l) => {
      const quem = l.quem === "cliente" ? nomeCliente : ROTULO[l.quem];
      return `<p><b>${horaBR(l.ts)} ${escaparHtml(quem)}:</b> ${escaparHtml(l.texto).replace(/\n/g, "<br>")}</p>`;
    })
    .join("");
  const primeira = linhas.find((l) => l.texto.trim())?.texto ?? "";
  return {
    titulo: `WhatsApp ${d}/${m}/${a} (${linhas.length} ${linhas.length === 1 ? "mensagem" : "mensagens"})`,
    resumo: primeira.slice(0, 150),
    conteudo,
    timestamp: linhas[0]?.ts ?? `${dia}T12:00:00.000Z`,
  };
}

const M_TIMELINE = `mutation ($item: ID!, $act: String!, $t: String!, $ts: ISO8601DateTime!, $s: String, $c: String) {
  create_timeline_item(item_id: $item, custom_activity_id: $act, title: $t, timestamp: $ts, summary: $s, content: $c) { id }
}`;

const MAX_GRAVACOES = 25; // registros criados por execução da rotina
const M_DATA = `mutation ($board: ID!, $item: ID!, $col: String!, $v: JSON!) {
  change_column_value(board_id: $board, item_id: $item, column_id: $col, value: $v) { id }
}`;

/**
 * Atualiza a coluna de data "Último WhatsApp" do contato. A linha do tempo não mexe na
 * coluna "Última atualização" do Monday; alterar uma coluna mexe, e ainda deixa o quadro
 * ordenável pela conversa mais recente. Os dias são gravados em ordem, então o último vence.
 * Uma falha aqui não desfaz o registro já gravado.
 */
async function marcarUltimoWhatsApp(env: RegistroEnv, item: string, dia: string): Promise<void> {
  if (!env.COLUNA_ULTIMO_WHATSAPP) return;
  try {
    await gql(cfgMonday(env), M_DATA, {
      board: BOARD_CONTATOS,
      item,
      col: env.COLUNA_ULTIMO_WHATSAPP,
      v: JSON.stringify({ date: dia }),
    });
  } catch (err) {
    console.error("Falha ao atualizar Último WhatsApp", item, String(err));
  }
}

const MAX_CONSULTAS = 8; // números novos procurados no Monday por execução

/**
 * Rotina noturna: grava no Monday os dias já encerrados (antes de hoje, no horário de Brasília).
 * Roda várias vezes durante a madrugada para não estourar o limite de chamadas de cada execução.
 */
export async function gravarDiasEncerrados(env: RegistroEnv, agora = new Date()): Promise<{ gravados: number; semCadastro: number; restantes: number }> {
  const hoje = diaBR(agora);
  const chaves: string[] = [];
  let cursor: string | undefined;
  do {
    const lista = await env.CONVERSAS.list({ prefix: "reg:", cursor });
    for (const k of lista.keys) {
      const dia = k.name.split(":")[1];
      if (dia < hoje) chaves.push(k.name);
    }
    cursor = lista.list_complete ? undefined : lista.cursor;
  } while (cursor);
  chaves.sort();

  let gravados = 0;
  let consultas = 0;
  let semCadastro = 0;
  for (const chave of chaves) {
    if (gravados >= MAX_GRAVACOES) break;
    const [, dia, numero] = chave.split(":");
    const emCache = (await env.CONVERSAS.get(`cli:${numero}`)) !== null;
    if (!emCache) {
      if (consultas >= MAX_CONSULTAS) continue;
      consultas++;
    }
    let item: string | null;
    try {
      item = await itemDoContato(env, numero);
    } catch (err) {
      console.error("Falha ao procurar o contato no Monday", String(err));
      continue;
    }
    if (!item) {
      semCadastro++;
      continue; // espera até 30 dias por um cadastro
    }
    const anot = await env.CONVERSAS.get<Anotacao>(chave, "json");
    if (!anot?.linhas?.length) {
      await env.CONVERSAS.delete(chave);
      continue;
    }
    const r = montarRegistro(dia, anot);
    try {
      await gql(cfgMonday(env), M_TIMELINE, {
        item,
        act: ATIVIDADE_WHATSAPP,
        t: r.titulo,
        ts: r.timestamp,
        s: r.resumo,
        c: r.conteudo,
      });
    } catch (err) {
      console.error("Falha ao gravar o dia no Monday", dia, String(err));
      if (String(err).includes("DAILY_LIMIT_EXCEEDED")) break;
      continue;
    }
    await env.CONVERSAS.delete(chave);
    gravados++;
    await marcarUltimoWhatsApp(env, item, dia);
  }
  const restantes = chaves.length - gravados - semCadastro;
  console.log("Registro no Monday", JSON.stringify({ gravados, semCadastro, restantes }));
  return { gravados, semCadastro, restantes };
}
