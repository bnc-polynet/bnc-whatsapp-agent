/**
 * Cálculo aproximado de frete pela API da SuperFrete.
 * Documentação: https://superfrete.readme.io/reference/cotacao-de-frete
 *
 * Só cotação. Nada aqui cria frete, etiqueta ou cobrança na SuperFrete.
 */

type Fetcher = typeof fetch;

export interface Embalagem {
  peso: number; // kg
  altura: number; // cm
  largura: number; // cm
  comprimento: number; // cm
}

export interface FreteConfig {
  token: string;
  baseURL?: string; // produção: https://api.superfrete.com, sandbox: https://sandbox.superfrete.com
  userAgent: string; // a SuperFrete exige "Nome da aplicação e versão (email para contato)"
  cepOrigem: string;
  bobina: Embalagem; // uma bobina de 1 kg já embalada
  servicos?: string; // códigos separados por vírgula (1 PAC, 2 SEDEX, 17 Mini Envios, 3 Jadlog, 31 Loggi, 33 J&T)
  fetcher?: Fetcher;
}

export interface OpcaoFrete {
  servico: string;
  transportadora: string;
  preco: number;
  prazoMin: number | null;
  prazoMax: number | null;
}

/** CEP só com os 8 dígitos, ou vazio se não for um CEP. */
export function normalizarCep(cep: string): string {
  const d = (cep ?? "").replace(/\D/g, "");
  return d.length === 8 ? d : "";
}

/**
 * Lê a embalagem de uma bobina no formato "peso,altura,largura,comprimento"
 * (kg e cm, ponto como separador decimal). Devolve null se faltar algo.
 */
export function lerEmbalagem(valor: string | undefined): Embalagem | null {
  const partes = (valor ?? "").split(",").map((x) => Number(x.trim()));
  if (partes.length !== 4 || partes.some((n) => !isFinite(n) || n <= 0)) return null;
  const [peso, altura, largura, comprimento] = partes;
  return { peso, altura, largura, comprimento };
}

/** Bobinas de 1 kg necessárias para a quantidade pedida (arredonda para cima, mínimo 1). */
export function bobinasPara(quantidadeKg: number): number {
  return Math.max(1, Math.ceil(Number(quantidadeKg) || 0));
}

export async function cotarFrete(cfg: FreteConfig, cepDestino: string, quantidadeKg: number): Promise<OpcaoFrete[]> {
  const to = normalizarCep(cepDestino);
  if (!to) throw new Error("CEP de destino inválido");
  const base = (cfg.baseURL ?? "https://api.superfrete.com").replace(/\/$/, "");
  const res = await (cfg.fetcher ?? fetch)(`${base}/api/v0/calculator`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${cfg.token}`,
      "User-Agent": cfg.userAgent,
      Accept: "application/json",
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      from: { postal_code: normalizarCep(cfg.cepOrigem) },
      to: { postal_code: to },
      services: cfg.servicos || "1,2",
      options: { own_hand: false, receipt: false, insurance_value: 0, use_insurance_value: false },
      products: [
        {
          quantity: bobinasPara(quantidadeKg),
          weight: cfg.bobina.peso,
          height: cfg.bobina.altura,
          width: cfg.bobina.largura,
          length: cfg.bobina.comprimento,
        },
      ],
    }),
  });
  const json: any = await res.json().catch(() => null);
  if (!res.ok || !Array.isArray(json)) {
    throw new Error(`SuperFrete ${res.status}: ${JSON.stringify(json).slice(0, 300)}`);
  }
  return json
    .filter((o) => o && !o.has_error && !o.error && Number(o.price) > 0)
    .map((o) => ({
      servico: String(o.name ?? ""),
      transportadora: String(o.company?.name ?? ""),
      preco: Number(o.price),
      prazoMin: num(o.delivery_range?.min ?? o.delivery_time),
      prazoMax: num(o.delivery_range?.max ?? o.delivery_time),
    }))
    .sort((a, b) => a.preco - b.preco);
}

const num = (v: unknown) => (v === null || v === undefined || v === "" || isNaN(Number(v)) ? null : Number(v));
const brl = (v: number) => v.toLocaleString("pt-BR", { style: "currency", currency: "BRL" });

/** Texto para o agente com as opções, da mais barata para a mais cara. */
export function freteParaAgente(opcoes: OpcaoFrete[], quantidadeKg: number): string {
  if (opcoes.length === 0) {
    return "Nenhuma opção de frete voltou para esse CEP. Diga que vai verificar o frete e já retorna.";
  }
  const linhas = opcoes.slice(0, 4).map((o) => {
    const prazo =
      o.prazoMin === null ? "prazo não informado" : o.prazoMin === o.prazoMax || o.prazoMax === null ? `${o.prazoMin} ${o.prazoMin === 1 ? "dia" : "dias"}` : `${o.prazoMin} a ${o.prazoMax} dias`;
    return `- ${o.servico}${o.transportadora && !o.servico.toLowerCase().includes(o.transportadora.toLowerCase()) ? ` (${o.transportadora})` : ""}: ${brl(o.preco)}, ${prazo} após a postagem`;
  });
  return `Frete aproximado para ${bobinasPara(quantidadeKg)} bobina(s), sem seguro:\n${linhas.join("\n")}\nÉ uma estimativa; o valor final o comercial confirma na cotação.`;
}
