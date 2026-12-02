/**
 * Follow-up quando o cliente para de responder.
 *
 * Regra do Stefano (2026-12-02): um único follow-up contextual, o mais tarde possível dentro
 * da janela de 24 horas da Meta (depois dela só com modelo aprovado), e só em horário comercial.
 */

const MIN = 60_000;
const H = 60 * MIN;

export const JANELA_MS = 24 * H;
export const MARGEM_MS = 45 * MIN; // folga antes de a janela fechar (o cron roda a cada 15 min)
export const ESPERA_MINIMA_MS = 1 * H; // não cobra quem acabou de ficar em silêncio
export const INICIO_COMERCIAL = 8; // horário de Brasília
export const FIM_COMERCIAL = 18;
const PASSO_MS = 15 * MIN;
const FUSO_BRASILIA_MS = -3 * H; // Brasília não tem horário de verão desde 2019

/** Segunda a sexta, das 8h às 18h em Brasília. Feriados não são considerados. */
export function emHorarioComercial(ms: number): boolean {
  const d = new Date(ms + FUSO_BRASILIA_MS);
  const dia = d.getUTCDay();
  const hora = d.getUTCHours() + d.getUTCMinutes() / 60;
  return dia >= 1 && dia <= 5 && hora >= INICIO_COMERCIAL && hora < FIM_COMERCIAL;
}

/**
 * Momento do follow-up: o último horário comercial antes de a janela de 24h fechar,
 * pelo menos 1h depois da última mensagem do cliente. Sem horário possível, devolve null.
 */
export function momentoDoFollowup(ultimaDoClienteMs: number): number | null {
  const limite = ultimaDoClienteMs + JANELA_MS - MARGEM_MS;
  const minimo = ultimaDoClienteMs + ESPERA_MINIMA_MS;
  for (let t = limite; t >= minimo; t -= PASSO_MS) {
    if (emHorarioComercial(t)) return t;
  }
  return null;
}

/** Instrução que o agente recebe no lugar de uma mensagem do cliente, na hora do follow-up. */
export function notaDeFollowup(ultimaDoClienteMs: number, agoraMs: number): string {
  const horas = Math.round((agoraMs - ultimaDoClienteMs) / H);
  return `[O cliente não responde há cerca de ${horas} horas. Escreva um único follow-up curto, como a equipe faria: retome o que ficou pendente na conversa com outras palavras e, se for pedir uma informação, explique para que ela serve. Não repita uma pergunta que você já fez, não cobre e não diga que ele não respondeu. Se for outro dia, cumprimente conforme o horário. Se a conversa já tinha terminado ou não há nada pendente, responda apenas NADA.]`;
}

export const CHAVE_FOLLOWUP = "followup:";
