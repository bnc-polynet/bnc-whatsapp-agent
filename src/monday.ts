/**
 * Consulta ao Monday CRM para reconhecer quem está escrevendo no WhatsApp.
 *
 * Quadro Contatos (9421034356): procura o número nas colunas "WhatsApp ID" e "Telefone".
 * Quadro Clientes (9421034326): traz nome, tipo, cidade e UF da empresa vinculada ao contato.
 *
 * Só leitura. Nada aqui grava no Monday.
 */

export const BOARD_CONTATOS = "9421034356";
export const BOARD_CLIENTES = "9421034326";

const COL_CONTATO = {
  whatsappId: "text_mm2qqm7q",
  telefone: "contact_phone",
  tipo: "status",
  empresa: "contact_account",
  cargo: "title5",
};

const COL_CLIENTE = {
  tipo: "status",
  cidade: "headquarters_loc",
  uf: "text_mm0zdeff",
};

export interface ContatoMonday {
  id: string;
  nome: string;
  tipo: string;
  cargo: string;
  empresa?: { id: string; nome: string; tipo: string; cidade: string; uf: string };
}

export interface Identificacao {
  encontrado: boolean;
  contatos: ContatoMonday[]; // mais de um quando o número aparece em contatos diferentes
  erro?: string;
}

/** Só os dígitos. */
export function soDigitos(valor: string): string {
  return (valor ?? "").replace(/\D/g, "");
}

/**
 * Variações de um número brasileiro: com e sem o 55, com e sem o nono dígito do celular.
 * A Meta às vezes entrega o número sem o nono dígito, e o Monday pode estar com ou sem.
 */
export function variacoes(numero: string): Set<string> {
  const d = soDigitos(numero);
  const out = new Set<string>();
  if (!d) return out;
  const comPais = d.startsWith("55") && d.length >= 12 ? d : d.length === 10 || d.length === 11 ? "55" + d : d;
  out.add(comPais);
  if (comPais.startsWith("55")) {
    const ddd = comPais.slice(2, 4);
    const resto = comPais.slice(4);
    if (resto.length === 8 && /^[6-9]/.test(resto)) out.add(`55${ddd}9${resto}`); // sem o nono dígito -> com
    if (resto.length === 9 && resto.startsWith("9")) out.add(`55${ddd}${resto.slice(1)}`); // com -> sem
  }
  return out;
}

/**
 * Número no formato de envio: celular brasileiro sempre com o nono dígito.
 * A Meta entrega alguns números do Brasil sem o 9 (ex.: 554791770570), mas a lista de
 * destinatários do número de teste só aceita o número como foi cadastrado (com o 9).
 */
export function paraEnvio(numero: string): string {
  const d = soDigitos(numero);
  if (d.length === 12 && d.startsWith("55") && /^[6-9]/.test(d.slice(4))) return `${d.slice(0, 4)}9${d.slice(4)}`;
  return d;
}

type Fetcher = typeof fetch;

export interface MondayConfig {
  token: string;
  baseURL?: string; // só para testes locais
  fetcher?: Fetcher;
}

export async function gql<T>(cfg: MondayConfig, query: string, variables: Record<string, unknown>): Promise<T> {
  const res = await (cfg.fetcher ?? fetch)(cfg.baseURL ?? "https://api.monday.com/v2", {
    method: "POST",
    headers: { Authorization: cfg.token, "Content-Type": "application/json" },
    body: JSON.stringify({ query, variables }),
  });
  const json: any = await res.json().catch(() => ({}));
  if (!res.ok || json.errors?.length || json.error_message) {
    throw new Error(`Monday ${res.status}: ${JSON.stringify(json.errors ?? json.error_message ?? json).slice(0, 300)}`);
  }
  return json.data as T;
}

const Q_CONTATOS = `query ($board: [ID!], $cursor: String, $cols: [String!]) {
  boards(ids: $board) {
    items_page(limit: 500, cursor: $cursor) {
      cursor
      items { id name column_values(ids: $cols) { id text ... on BoardRelationValue { linked_item_ids } } }
    }
  }
}`;

const Q_CONTATOS_NEXT = `query ($cursor: String!, $cols: [String!]) {
  next_items_page(limit: 500, cursor: $cursor) {
    cursor
    items { id name column_values(ids: $cols) { id text ... on BoardRelationValue { linked_item_ids } } }
  }
}`;

const Q_EMPRESAS = `query ($ids: [ID!], $cols: [String!]) {
  items(ids: $ids) { id name column_values(ids: $cols) { id text } }
}`;

interface Item {
  id: string;
  name: string;
  column_values: { id: string; text: string | null; linked_item_ids?: string[] }[];
}

const valor = (item: Item, col: string) => item.column_values.find((c) => c.id === col);

/**
 * Procura o número no quadro Contatos. O quadro é pequeno (centenas de itens),
 * então lê os campos de telefone de todos e compara aqui, com as variações do número.
 */
export async function identificarCliente(cfg: MondayConfig, telefoneWhatsApp: string): Promise<Identificacao> {
  const alvo = variacoes(telefoneWhatsApp);
  if (alvo.size === 0) return { encontrado: false, contatos: [] };

  const cols = Object.values(COL_CONTATO);
  const achados: Item[] = [];
  let data = await gql<any>(cfg, Q_CONTATOS, { board: [BOARD_CONTATOS], cursor: null, cols });
  let page = data?.boards?.[0]?.items_page;
  for (let guard = 0; page && guard < 20; guard++) {
    for (const item of page.items as Item[]) {
      const numeros = [valor(item, COL_CONTATO.whatsappId)?.text, valor(item, COL_CONTATO.telefone)?.text];
      const bate = numeros.some((n) => n && [...variacoes(n)].some((v) => alvo.has(v)));
      if (bate) achados.push(item);
    }
    if (!page.cursor) break;
    data = await gql<any>(cfg, Q_CONTATOS_NEXT, { cursor: page.cursor, cols });
    page = data?.next_items_page;
  }

  if (achados.length === 0) return { encontrado: false, contatos: [] };

  const idsEmpresas = [...new Set(achados.flatMap((i) => valor(i, COL_CONTATO.empresa)?.linked_item_ids ?? []))];
  const empresas = new Map<string, Item>();
  if (idsEmpresas.length > 0) {
    const d = await gql<{ items: Item[] }>(cfg, Q_EMPRESAS, { ids: idsEmpresas, cols: Object.values(COL_CLIENTE) });
    for (const e of d.items ?? []) empresas.set(String(e.id), e);
  }

  const contatos: ContatoMonday[] = achados.map((i) => {
    const empId = valor(i, COL_CONTATO.empresa)?.linked_item_ids?.[0];
    const emp = empId ? empresas.get(String(empId)) : undefined;
    return {
      id: String(i.id),
      nome: i.name,
      tipo: valor(i, COL_CONTATO.tipo)?.text ?? "",
      cargo: valor(i, COL_CONTATO.cargo)?.text ?? "",
      ...(emp
        ? {
            empresa: {
              id: String(emp.id),
              nome: emp.name,
              tipo: valor(emp, COL_CLIENTE.tipo)?.text ?? "",
              cidade: valor(emp, COL_CLIENTE.cidade)?.text ?? "",
              uf: valor(emp, COL_CLIENTE.uf)?.text ?? "",
            },
          }
        : {}),
    };
  });
  return { encontrado: true, contatos };
}

/** Texto curto para o agente, com o que o CRM sabe sobre quem escreve. */
export function contextoParaAgente(id: Identificacao): string {
  if (id.erro) {
    return "Não foi possível consultar o CRM agora. Trate como contato não identificado e não mencione o CRM.";
  }
  if (!id.encontrado) {
    return "Este número não está cadastrado no CRM. Trate como contato novo.";
  }
  const linhas = id.contatos.slice(0, 3).map((c) => {
    const partes = [`Contato: ${c.nome}`];
    if (c.tipo) partes.push(`tipo no CRM: ${c.tipo}`);
    if (c.cargo) partes.push(`cargo: ${c.cargo}`);
    if (c.empresa) {
      const local = [c.empresa.cidade, c.empresa.uf].filter(Boolean).join("/");
      partes.push(`empresa: ${c.empresa.nome}${c.empresa.tipo ? ` (${c.empresa.tipo})` : ""}${local ? `, ${local}` : ""}`);
    }
    return "- " + partes.join("; ");
  });
  const aviso =
    id.contatos.length > 1
      ? "\nO número aparece em mais de um cadastro. Confirme com naturalidade com quem está falando antes de usar o nome."
      : "";
  return `Este número já está no CRM:\n${linhas.join("\n")}${aviso}`;
}
