# Publicação na Vercel

Antes de publicar: `npm run lint`, `npx tsc --noEmit`, `npm test` e `npm run build` precisam passar, e o banco precisa
estar configurado (docs/BANCO.md). Os nomes de menus da Vercel mudam com o tempo; se algo estiver diferente, procure o
equivalente.

## 1. Projeto na Vercel
O projeto `nail-agenda` está ligado ao repositório do GitHub: cada push na `main` gera um deploy de produção.

## 2. Variáveis de ambiente
Em **Project Settings → Environment Variables**, cadastre **somente** estas, para Production (e Preview, se usar):

| Nome | Valor |
|---|---|
| `DATABASE_URL` | O mesmo do `.env.local` (usuário `nail_app`, pelo pooler). |
| `BETTER_AUTH_SECRET` | O mesmo do `.env.local`. |
| `BETTER_AUTH_URL` | O endereço público, ex.: `https://nail-agenda-three.vercel.app`. |
| `GOOGLE_GENERATIVE_AI_API_KEY` | Opcional: liga o agendamento por texto com IA. |

**Não cadastre** `NEON_OWNER_URL`, `NEON_TEST_OWNER_URL`, `TEST_DATABASE_URL` nem as `SEED_*`: são só para a sua máquina.
Depois de mudar uma variável, faça um novo deploy (Deployments → Redeploy).

## 3. Região das funções
O banco está em São Paulo. Para o app responder mais rápido, escolha a região **São Paulo (gru1)** em
**Project Settings → Functions → Function Region**.

## 4. Testar o endereço publicado
1. Abra o endereço no celular e entre com uma das contas.
2. Confira Início, Agenda, Clientes e Serviços.
3. Faça um atendimento de teste, confirme e cancele (e apague o cliente de teste arquivando-o).
4. Instale no celular (Menu → Configurações).

## 5. Depois de publicar
- Faça um `npm run backup` e guarde a pasta em local seguro.
- Para atualizar o app: push na `main` (ou `npx vercel --prod`).
- Se algo der errado, a Vercel permite voltar ao deploy anterior (Deployments → Instant Rollback).
