# Agente de triagem WhatsApp (BNC Polynet)

Backend em Cloudflare Workers (plano gratuito) que recebe mensagens do WhatsApp Cloud API, faz a triagem com o Claude e registra leads no Monday (quadro Leads - Prospecção).

## Status

- Fase 1: webhook (verificação da Meta e assinatura `X-Hub-Signature-256`).
- **Fase 2 (atual):** agente com a API do Claude, em três passos conversacionais:
  1. **Quem é:** na primeira mensagem, consulta o quadro Contatos do Monday (colunas "WhatsApp ID" e "Telefone", com e sem o 55 e o nono dígito) e a empresa vinculada no quadro Clientes. Só leitura (`src/monday.ts`).
  2. **Por que escreveu:** descobre a natureza do contato (nova cotação, pedido em andamento, pós-venda, financeiro, fornecedor, pediu pessoa, outro). Em nova cotação, coleta produto, quantidade e cidade/UF.
  3. **Repasse:** chama `registrar_lead` (só em nova cotação) e `repassar_ao_vendedor` com a natureza, e para de responder depois do repasse.
  Conversas ficam no Workers KV por 7 dias. O roteiro e as naturezas ficam em `src/prompt.ts` (a lista de produtos está vazia até o comercial preencher).
- **Frete aproximado (SuperFrete):** ferramenta `cotar_frete` (`src/frete.ts`), só cotação, nada é contratado. Liga quando houver o segredo `SUPERFRETE_TOKEN` e as variáveis `FRETE_CEP_ORIGEM`, `FRETE_BOBINA` e `SUPERFRETE_USER_AGENT` preenchidas no `wrangler.toml`.
- **Registro das conversas no Monday** (`src/registro.ts`): cada mensagem do cliente, digitada no celular da BNC (eco da coexistência, campo `smb_message_echoes`) ou enviada pela Poliana é anotada no KV. Uma rotina da madrugada (cron, 00h a 02h40 de Brasília) grava os dias encerrados na linha do tempo do contato no quadro Contatos, um registro por contato por dia, com a atividade "WhatsApp" (mesmo formato do histórico importado). Anexos vão na hora para a coluna "Arquivos WhatsApp". Liga ao preencher `REGISTRO_PHONE_IDS` no `wrangler.toml` com o phone_number_id do número da BNC. Números sem cadastro esperam até 30 dias por um contato no Monday. Com `COLUNA_ULTIMO_WHATSAPP` preenchida (id de uma coluna de data do Contatos), cada registro gravado também atualiza essa data, o que faz a "Última atualização" do item se mover.
- Fase 3: gravar no Monday (Leads - Prospecção) e avisar o vendedor
- Fase 4: número real (coexistência) e piloto

## Como publicar (quando as contas estiverem prontas)

1. `npm install`
2. Em `wrangler.toml`, preencher `GRAPH_API_VERSION` com a versão mostrada no painel do app da Meta.
3. Configurar os segredos (nunca no código):
   - `npx wrangler secret put WHATSAPP_TOKEN`
   - `npx wrangler secret put WHATSAPP_APP_SECRET`
   - `npx wrangler secret put WHATSAPP_VERIFY_TOKEN`
   - `npx wrangler secret put ANTHROPIC_API_KEY`
   - `npx wrangler secret put MONDAY_API_TOKEN`
   - `ALLOWED_SENDERS` (segredo): números que o agente pode atender, separados por vírgula. Vazio = ninguém; `*` = todos (só no piloto) (token pessoal da API do Monday, em Avatar > Developers > My access tokens)
   - Para testar de novo do zero, mande `#reiniciar` de um número listado em `ALLOWED_SENDERS` (não vale para quem entra pelo `*`).
   - Criar o KV: `npx wrangler kv namespace create CONVERSAS` e colocar o id em `wrangler.toml`
4. `npm run deploy` e usar `https://<seu-worker>.workers.dev/webhook` como URL de callback no painel da Meta, com o mesmo verify token.

## Teste local

Copie `.dev.vars.example` para `.dev.vars`, preencha e rode `npm run dev`.
