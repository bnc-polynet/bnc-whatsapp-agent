# Agente de triagem WhatsApp (BNC Polynet)

Backend em Cloudflare Workers (plano gratuito) que recebe mensagens do WhatsApp Cloud API, faz a triagem com o Claude e registra leads no Monday (quadro Leads - Prospecção).

## Status

- **Fase 1 (atual):** webhook com eco. Valida o webhook da Meta (GET), confere a assinatura `X-Hub-Signature-256` (POST) e responde "Eco: <mensagem>". Testado localmente com `wrangler dev`.
- Fase 2: agente de triagem (API do Claude)
- Fase 3: integração com o Monday
- Fase 4: número real (coexistência) e piloto

## Como publicar (quando as contas estiverem prontas)

1. `npm install`
2. Em `wrangler.toml`, preencher `GRAPH_API_VERSION` com a versão mostrada no painel do app da Meta.
3. Configurar os segredos (nunca no código):
   - `npx wrangler secret put WHATSAPP_TOKEN`
   - `npx wrangler secret put WHATSAPP_APP_SECRET`
   - `npx wrangler secret put WHATSAPP_VERIFY_TOKEN`
4. `npm run deploy` e usar `https://<seu-worker>.workers.dev/webhook` como URL de callback no painel da Meta, com o mesmo verify token.

## Teste local

Copie `.dev.vars.example` para `.dev.vars`, preencha e rode `npm run dev`.
