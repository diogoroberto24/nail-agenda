# Banco de dados (Neon) — passo a passo

O app usa um Postgres no **Neon** (plano gratuito, região São Paulo). O login é feito pelo **Better Auth**, uma
biblioteca que roda dentro do próprio site e guarda as contas no mesmo banco. As regras de segurança (RLS) ficam
no banco: a cada operação, o servidor informa quem está logado e o Postgres só deixa ver e alterar o que é dela.

**Regra de ouro:** nenhuma senha ou endereço de conexão vai para o chat ou para o git. Na Vercel entram só as três
variáveis do passo 4. Se algo vazar, gere uma senha nova (veja "Trocar senhas").

## 1. Projeto no Neon
Crie um projeto (Postgres 18, região São Paulo). Não é preciso ligar o "Neon Auth": o login é do Better Auth.

## 2. Endereço do dono do banco
No painel do Neon, **Connect**: copie a conexão **direta** (sem `-pooler`) do usuário dono (`neondb_owner`) e
coloque no `.env.local` como `NEON_OWNER_URL=...`. Esse endereço tem poder total: fica **só na sua máquina**.

## 3. Criar tabelas, usuário do site e banco de testes
```bash
npm run neon:setup
```
O comando:
- aplica as migrações de `db/migrations/` (0001 a 0004) no banco principal e no banco de testes `nail_agenda_testes`;
- cria o usuário restrito do site, `nail_app` (sem superusuário e sem BYPASSRLS, então as regras de segurança
  valem para ele);
- grava no `.env.local`, sem mostrar senhas: `DATABASE_URL`, `BETTER_AUTH_SECRET`, `BETTER_AUTH_URL`
  (`http://localhost:3000`), `TEST_DATABASE_URL` e `NEON_TEST_OWNER_URL`.

Pode rodar de novo sem estragar nada. `npm run neon:setup -- --rotate` gera uma senha nova para o `nail_app`.

## 4. Variáveis
| Nome | O que é | Onde fica |
|---|---|---|
| `NEON_OWNER_URL` | Dono do banco (conexão direta) | Só na sua máquina |
| `DATABASE_URL` | Usuário `nail_app`, pelo pooler | `.env.local` e **Vercel** |
| `BETTER_AUTH_SECRET` | Chave que assina as sessões | `.env.local` e **Vercel** |
| `BETTER_AUTH_URL` | Endereço do site | Local: `http://localhost:3000`; **Vercel**: o endereço público |
| `NEON_TEST_OWNER_URL`, `TEST_DATABASE_URL` | Banco de testes | Só na sua máquina |
| `GOOGLE_GENERATIVE_AI_API_KEY` | Agendamento por texto com IA (opcional) | `.env.local` e, se quiser, Vercel |
| `SEED_*` | Contas criadas pelo `npm run seed` | Só na sua máquina |

## 5. Código de convite
Quem se cadastra em `/cadastro` precisa do código de convite. Para definir ou trocar, no **SQL Editor** do Neon
(que entra como dono do banco):
```sql
select private.set_invite_code('escolha-um-codigo-aqui');
```
Use 8 caracteres ou mais. O banco guarda só o hash: ninguém consegue ler o código depois.

## 6. Contas iniciais (opcional)
Num banco novo, preencha no `.env.local` os campos `SEED_*` (nome do salão; nome, e-mail e senha de cada
profissional, senhas com 8 caracteres ou mais) e rode `npm run seed`. Pode repetir sem duplicar nada.
Depois, as profissionais podem trocar nome, senha e e-mail em **Menu → Perfil**.

## 7. Rodar o app
```bash
npm run dev
```
Abra http://localhost:3000 e entre com uma das contas.

## Trocar senhas
- Usuário do site (`nail_app`): `npm run neon:setup -- --rotate` e copie o novo `DATABASE_URL` para a Vercel (novo deploy).
- Dono do banco: troque no painel do Neon (Roles) e atualize o `NEON_OWNER_URL`.
- `BETTER_AUTH_SECRET`: trocar desconecta todo mundo (todas entram de novo com a senha de sempre).

## Senhas antigas
As contas criadas na época do Supabase guardam a senha em bcrypt; o login aceita esse formato e as senhas
novas usam o padrão do Better Auth (scrypt). Não é preciso fazer nada.

## Observações do plano gratuito
O Neon não pausa o projeto por inatividade: o banco "dorme" depois de alguns minutos sem uso e acorda sozinho
no primeiro acesso (a primeira tela pode demorar um pouco mais). Faça `npm run backup` com regularidade.
