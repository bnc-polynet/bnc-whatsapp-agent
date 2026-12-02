import Anthropic from "@anthropic-ai/sdk";
import { systemPrompt, NATUREZAS } from "./prompt";
import type { Identificacao } from "./monday";

type MessageParam = Anthropic.Beta.Messages.BetaMessageParam;
type Tool = Anthropic.Beta.Messages.BetaTool;

export interface Conversa {
  status: "triagem" | "repassado";
  messages: MessageParam[];
  lead?: Record<string, string>;
  cliente?: Identificacao; // resultado da consulta ao Monday, feita uma vez por conversa
  ultimaDoClienteEm?: string; // última mensagem do cliente (abre a janela de 24h da Meta)
  updatedAt: string;
}

export interface AgentDeps {
  apiKey: string;
  baseURL?: string; // só para testes locais
  model: string;
  contextoCliente: string; // o que o CRM sabe sobre quem escreve
  registrarLead: (telefone: string, dados: Record<string, string>) => Promise<string>;
  repassar: (telefone: string, natureza: string, resumo: string) => Promise<string>;
  // Consulta de preço e estoque no ERP (Base). Ausente = ferramenta desligada.
  consultarProdutos?: (termo: string) => Promise<string>;
  // Frete aproximado (SuperFrete). Ausente = ferramenta desligada.
  cotarFrete?: (cep: string, quantidadeKg: number) => Promise<string>;
}

const TOOLS: Tool[] = [
  {
    name: "registrar_lead",
    description:
      "Registra um pedido de cotação no CRM. Use só quando a natureza do contato for nova_cotacao, uma vez, antes de repassar.",
    strict: true,
    input_schema: {
      type: "object",
      additionalProperties: false,
      properties: {
        nome: { type: "string", description: "Nome do contato, ou vazio" },
        empresa: { type: "string", description: "Empresa, ou vazio" },
        cnpj: { type: "string", description: "CNPJ informado pelo cliente, ou vazio" },
        produto: { type: "string", description: "Tipo e diâmetro do fio, nas palavras do cliente" },
        quantidade: { type: "string", description: "Quantidade em kg ou bobinas, ou vazio" },
        cidade_uf: { type: "string", description: "Endereço ou cidade e UF de entrega, ou vazio" },
        urgencia: { type: "string", description: "Urgência ou prazo desejado, ou vazio" },
        resumo: { type: "string", description: "Resumo da conversa em até 3 frases" },
      },
      required: ["nome", "empresa", "cnpj", "produto", "quantidade", "cidade_uf", "urgencia", "resumo"],
    },
  },
  {
    name: "repassar_ao_vendedor",
    description:
      "Passa a conversa para um vendedor humano. Depois disso o assistente para de responder este cliente.",
    strict: true,
    input_schema: {
      type: "object",
      additionalProperties: false,
      properties: {
        natureza: {
          type: "string",
          enum: NATUREZAS.map((n) => n.id),
          description: "A natureza do contato que você identificou na conversa",
        },
        resumo: { type: "string", description: "O que o vendedor precisa saber, em até 3 frases" },
      },
      required: ["natureza", "resumo"],
    },
  },
];

const TOOL_CONSULTA: Tool = {
  name: "consultar_produtos",
  description:
    "Consulta no ERP os produtos da Polynet com preço de venda atual e se há saldo em estoque. Use quando o cliente perguntar preço ou disponibilidade, ou para confirmar o nome do produto.",
  strict: true,
  input_schema: {
    type: "object",
    additionalProperties: false,
    properties: {
      termo: { type: "string", description: "Código do produto no Base (ex.: FCE2026, FRC2026, NiCr80/20) ou parte do nome. Vazio lista todos." },
    },
    required: ["termo"],
  },
};

const TOOL_FRETE: Tool = {
  name: "cotar_frete",
  description:
    "Calcula o frete aproximado (Correios e transportadoras) do nosso depósito até o CEP do cliente, para a quantidade em kg. Cada bobina tem 1 kg. Use quando o cliente perguntar o frete e você já souber o CEP de entrega e a quantidade.",
  strict: true,
  input_schema: {
    type: "object",
    additionalProperties: false,
    properties: {
      cep: { type: "string", description: "CEP de entrega informado pelo cliente (8 dígitos)" },
      quantidade_kg: { type: "number", description: "Quantidade em kg (uma bobina = 1 kg)" },
    },
    required: ["cep", "quantidade_kg"],
  },
};

const MAX_ITERACOES = 5;

/** Processa uma mensagem do cliente e devolve o texto a enviar (ou vazio). */
export async function responder(
  conversa: Conversa,
  telefone: string,
  texto: string,
  deps: AgentDeps,
): Promise<string> {
  const client = new Anthropic({ apiKey: deps.apiKey, ...(deps.baseURL ? { baseURL: deps.baseURL } : {}) });
  conversa.messages = limparHistorico(conversa.messages);
  conversa.messages.push({ role: "user", content: texto });

  const respostas: string[] = [];
  for (let i = 0; i < MAX_ITERACOES; i++) {
    const response = await client.beta.messages.create({
      model: deps.model,
      max_tokens: 2000,
      betas: ["server-side-fallback-2026-07-01"],
      fallbacks: "default",
      output_config: { effort: "low" },
      system: [
        { type: "text", text: systemPrompt({ comERP: !!deps.consultarProdutos, comFrete: !!deps.cotarFrete }), cache_control: { type: "ephemeral" } },
        { type: "text", text: `Agora em Brasília: ${agoraEmBrasilia()}.\nContexto do CRM sobre quem está escrevendo:\n${deps.contextoCliente}` },
      ],
      tools: [...TOOLS, ...(deps.consultarProdutos ? [TOOL_CONSULTA] : []), ...(deps.cotarFrete ? [TOOL_FRETE] : [])],
      messages: conversa.messages,
    });

    if (response.stop_reason === "refusal") {
      // Não guarda a recusa no histórico; repassa a conversa para um humano
      conversa.status = "repassado";
      await deps.repassar(telefone, "outro", "O assistente não pôde continuar esta conversa.");
      return "Vou verificar e já te retorno.";
    }

    conversa.messages.push({ role: "assistant", content: response.content });
    for (const block of response.content) {
      if (block.type === "text" && block.text.trim()) respostas.push(block.text.trim());
    }

    const toolUses = response.content.filter(
      (b): b is Anthropic.Beta.Messages.BetaToolUseBlock => b.type === "tool_use",
    );
    if (response.stop_reason !== "tool_use" || toolUses.length === 0) break;

    const results: Anthropic.Beta.Messages.BetaToolResultBlockParam[] = [];
    for (const tu of toolUses) {
      const input = (tu.input ?? {}) as Record<string, string>;
      let content: string;
      try {
        if (tu.name === "registrar_lead") {
          conversa.lead = input;
          content = await deps.registrarLead(telefone, input);
        } else if (tu.name === "consultar_produtos" && deps.consultarProdutos) {
          content = await deps.consultarProdutos(input.termo ?? "");
        } else if (tu.name === "cotar_frete" && deps.cotarFrete) {
          const args = tu.input as { cep?: string; quantidade_kg?: number };
          content = await deps.cotarFrete(args.cep ?? "", Number(args.quantidade_kg) || 1);
        } else if (tu.name === "repassar_ao_vendedor") {
          conversa.status = "repassado";
          content = await deps.repassar(telefone, input.natureza ?? "outro", input.resumo ?? "");
        } else {
          content = `Ferramenta desconhecida: ${tu.name}`;
        }
        results.push({ type: "tool_result", tool_use_id: tu.id, content });
      } catch (err) {
        results.push({ type: "tool_result", tool_use_id: tu.id, content: String(err), is_error: true });
      }
    }
    conversa.messages.push({ role: "user", content: results });
  }

  conversa.updatedAt = new Date().toISOString();
  return respostas.join("\n\n");
}

/** Dia da semana e hora em Brasília, para a saudação certa (bom dia, boa tarde, boa noite). */
export function agoraEmBrasilia(data: Date = new Date()): string {
  return new Intl.DateTimeFormat("pt-BR", {
    timeZone: "America/Sao_Paulo",
    weekday: "long",
    hour: "2-digit",
    minute: "2-digit",
  }).format(data);
}

/**
 * Deixa no histórico das respostas anteriores só texto e chamadas de ferramenta.
 * Blocos como raciocínio (thinking) ficam presos ao modelo que os gerou e podem ser
 * recusados pela API quando a conversa continua em outro modelo (fallback).
 */
export function limparHistorico(messages: MessageParam[]): MessageParam[] {
  const limpas: MessageParam[] = [];
  for (const m of messages) {
    if (m.role !== "assistant" || typeof m.content === "string") {
      limpas.push(m);
      continue;
    }
    const content = (m.content as any[]).filter((b) => b?.type === "text" || b?.type === "tool_use");
    if (content.length > 0) limpas.push({ role: "assistant", content });
  }
  return limpas;
}
