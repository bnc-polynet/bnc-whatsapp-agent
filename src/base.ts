/**
 * Consulta ao Base ERP (Base by Asaas): produtos, preço de venda e saldo em estoque.
 * Só leitura. Documentação: https://docs.baseerp.com.br
 *
 * Os guias usam /api/v1 e a referência usa /api/v2; tenta v2 e, se a rota não existir, v1.
 */

type Fetcher = typeof fetch;

export interface BaseConfig {
  apiKey: string;
  baseURL?: string; // produção: https://api.baseerp.com.br, sandbox: https://api-sandbox.baseerp.com.br
  fetcher?: Fetcher;
}

export interface ProdutoBase {
  id: string;
  nome: string;
  codigo: string;
  unidade: string;
  preco: number | null;
  estoque: number | null;
}

async function listar(cfg: BaseConfig, params: Record<string, string>): Promise<any[]> {
  const base = (cfg.baseURL ?? "https://api.baseerp.com.br").replace(/\/$/, "");
  const qs = new URLSearchParams({ ...params, page: "0", size: "20" }).toString();
  for (const versao of ["v2", "v1"]) {
    const res = await (cfg.fetcher ?? fetch)(`${base}/api/${versao}/products?${qs}`, {
      headers: { access_token: cfg.apiKey, Accept: "application/json" },
    });
    if (res.status === 404 && versao === "v2") continue;
    const json: any = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(`Base ${res.status}: ${JSON.stringify(json).slice(0, 300)}`);
    return Array.isArray(json?.content) ? json.content : Array.isArray(json?.data) ? json.data : [];
  }
  return [];
}

const num = (v: unknown) => (v === null || v === undefined || v === "" || isNaN(Number(v)) ? null : Number(v));

/** Procura produtos pelo código e, se nada vier, pelo nome. Ignora excluídos. */
export async function buscarProdutos(cfg: BaseConfig, termo: string): Promise<ProdutoBase[]> {
  const t = (termo ?? "").trim();
  // Procura primeiro pelo código (ex.: FCE2026) e fica só com o código exato, se houver
  let itens: any[] = [];
  if (t && /^[A-Za-z0-9._\/-]+$/.test(t)) {
    itens = await listar(cfg, { code: t });
    itens = itens.filter((p) => String(p?.code ?? "").toUpperCase() === t.toUpperCase());
  }
  if (itens.length === 0) itens = t ? await listar(cfg, { name: t }) : await listar(cfg, {});
  return itens
    .filter((p) => !p?.deleted)
    .map((p) => ({
      id: String(p.id),
      nome: String(p.name ?? ""),
      codigo: String(p.code ?? ""),
      unidade: String(p.unit ?? ""),
      preco: num(p.salePrice),
      estoque: num(p.stockBalance),
    }));
}

const brl = (v: number) => v.toLocaleString("pt-BR", { style: "currency", currency: "BRL" });

/** Texto para o agente. Não expõe a quantidade exata em estoque, só se há saldo. */
export function produtosParaAgente(produtos: ProdutoBase[]): string {
  if (produtos.length === 0) return "Nenhum produto encontrado no ERP com esse termo. Tente outro termo (ex.: titânio, NiCr, cobre) ou diga que o vendedor confirma.";
  return produtos
    .slice(0, 10)
    .map((p) => {
      const preco = p.preco !== null ? `${brl(p.preco)}/${p.unidade || "un"}` : "sem preço cadastrado";
      const disp = p.estoque === null ? "disponibilidade não informada" : p.estoque > 0 ? "com saldo em estoque" : "sem saldo em estoque";
      return `- ${p.nome} (código ${p.codigo}): ${preco}; ${disp}`;
    })
    .join("\n");
}
