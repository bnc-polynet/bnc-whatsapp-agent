# Agente de triagem WhatsApp (BNC Polynet)

Backend em Cloudflare Workers (plano gratuito) que recebe mensagens do WhatsApp Cloud API, faz a triagem com o Claude e registra leads no Monday (quadro Leads - Prospecção).

## Status

- Fase 1: webhook (verificação da Meta e assinatura `X-Hub-Signature-256`).
- **Fase 2 (atual):** agente de triagem com a API do Claude. Coleta nome, empresa, produto, quantidade e cidade/UF, chama `registrar_lead` e `repassar_ao_vendedor`, e para de responder depois do repasse. Conversas ficam no Workers KV por 7 dias. O roteiro fica em `src/prompt.ts` (a lista de produtos está vazia até o comercial preencher).
- Fase 3: integração com o Monday
- Fase 4: número real (coexistência) e piloto

## Como publicar (quando as contas estiverem prontas)

1. `npm install`
2. Em `wrangler.toml`, preencher `GRAPH_API_VERSION` com a versão mostrada no painel do app da Meta.
3. Configurar os segredos (nunca no código):
   - `npx wrangler secret put WHATSAPP_TOKEN`
   - `npx wrangler secret put WHATSAPP_APP_SECRET`
   - `npx wrangler secret put WHATSAPP_VERIFY_TOKEN`
   - `npx wrangler secret put ANTHROPIC_API_KEY`
   - Criar o KV: `npx wrangler kv namespace create CONVERSAS` e colocar o id em `wrangler.toml`
4. `npm run deploy` e usar `https://<seu-worker>.workers.dev/webhook` como URL de callback no painel da Meta, com o mesmo verify token.

## Teste local

Copie `.dev.vars.example` para `.dev.vars`, preencha e rode `npm run dev`.
