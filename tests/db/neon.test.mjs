import { PGlite } from "@electric-sql/pglite";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

// Testa o esquema e as políticas RLS do NEON (db/migrations) num Postgres em memória (PGlite).
// O usuário logado é informado como no site: set_config('request.jwt.claim.sub', ..., true) + papel authenticated.
// Uso: npm run test:db
const MIG = fileURLToPath(new URL("../../db/migrations/", import.meta.url));
const db = new PGlite();

let passed = 0;
const failures = [];
function record(name, ok, detail = "") {
  if (ok) passed++;
  else failures.push(`${name} ${detail}`);
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${ok ? "" : "  -> " + detail}`);
}

// ---- migrações do Neon (rodadas duas vezes: precisam ser idempotentes)
for (let round = 0; round < 2; round++) {
  for (const file of ["0001_base.sql", "0002_schema.sql", "0003_security.sql", "0005_recurrence_interval_weeks.sql", "0006_recurrence_alt_service.sql"]) {
    await db.exec(readFileSync(MIG + file, "utf8"));
  }
}
record("migrações 0001, 0002, 0003, 0005 e 0006 executam sem erro (e de novo, idempotentes)", true);

// ---- dados base (superusuária = papel de administração)
const U = {
  A: "00000000-0000-0000-0000-00000000000a",
  B: "00000000-0000-0000-0000-00000000000b",
  C: "00000000-0000-0000-0000-00000000000c", // sem salão
  D: "00000000-0000-0000-0000-00000000000d", // outro salão
};
const S1 = "10000000-0000-0000-0000-000000000001";
const S2 = "10000000-0000-0000-0000-000000000002";
const PA = "20000000-0000-0000-0000-00000000000a";
const PB = "20000000-0000-0000-0000-00000000000b";
const PD = "20000000-0000-0000-0000-00000000000d";

for (const [k, id] of Object.entries(U)) {
  await db.query(`insert into public."user" (id, name, email) values ($1, $2, $3)`, [id, `Pessoa ${k}`, `${k}@t.test`]);
}
await db.exec(`
  insert into public.salons (id, name) values ('${S1}', 'Salao 1'), ('${S2}', 'Salao 2');
  insert into public.salon_members (salon_id, user_id, role) values
    ('${S1}', '${U.A}', 'owner'), ('${S1}', '${U.B}', 'professional'), ('${S2}', '${U.D}', 'owner');
  insert into public.professionals (id, salon_id, user_id, display_name) values
    ('${PA}', '${S1}', '${U.A}', 'Ana'), ('${PB}', '${S1}', '${U.B}', 'Bia'), ('${PD}', '${S2}', '${U.D}', 'Dani');
`);

const prof = await db.query("select count(*)::int n from public.profiles");
record("trigger cria um profile para cada conta", prof.rows[0].n === 4, JSON.stringify(prof.rows));

// ---- helpers de papel
async function as(userId, fn) {
  await db.exec("reset role");
  await db.query("select set_config('request.jwt.claim.sub', $1, false)", [userId ?? ""]);
  await db.exec(userId ? "set role authenticated" : "set role anon");
  try {
    return await fn();
  } finally {
    await db.exec("reset role");
  }
}
async function expectError(name, fn, re) {
  try {
    await fn();
    record(name, false, "não deu erro");
  } catch (e) {
    record(name, re.test(e.message), `erro inesperado: ${e.message}`);
  }
}
async function rows(sql, params) {
  return (await db.query(sql, params)).rows;
}

// ---- dados de teste (como admin)
await db.exec(`
  insert into public.clients (id, salon_id, full_name, phone, created_by) values
    ('30000000-0000-0000-0000-000000000001', '${S1}', 'Cliente 1', '5511999990001', '${U.A}'),
    ('30000000-0000-0000-0000-000000000002', '${S2}', 'Cliente S2', '5511999990002', '${U.D}');
  insert into public.services (id, salon_id, professional_id, name, default_duration_minutes, default_price) values
    ('40000000-0000-0000-0000-00000000000a', '${S1}', '${PA}', 'Esmaltação (Ana)', 40, 50),
    ('40000000-0000-0000-0000-00000000000b', '${S1}', '${PB}', 'Alongamento (Bia)', 120, 180);
`);
const C1 = "30000000-0000-0000-0000-000000000001";
const CS2 = "30000000-0000-0000-0000-000000000002";
const SA = "40000000-0000-0000-0000-00000000000a";
const SB = "40000000-0000-0000-0000-00000000000b";

// ---- permissões: o papel do site (authenticated) lê as tabelas do salão; anon não tem nada
const TABLES = ["profiles","salons","salon_members","professionals","clients","services","recurrences","appointments","business_hours","blocked_times"];
for (const tb of TABLES) {
  const r = await rows("select has_table_privilege('authenticated', $1, 'select') a, has_table_privilege('anon', $1, 'select') b, has_table_privilege('authenticated', $1, 'truncate') t", ["public." + tb]);
  record("authenticated lê " + tb + "; anon não lê; ninguém do app apaga em massa", r[0].a === true && r[0].b === false && r[0].t === false, JSON.stringify(r[0]));
}
for (const tb of ["user", "session", "account", "verification"]) {
  const r = await rows("select has_table_privilege('anon', $1, 'select') b", ['public."' + tb + '"']);
  record("anon não lê a tabela de login " + tb, r[0].b === false, JSON.stringify(r[0]));
}

// ---- isolamento
await expectError("anon não lê clients", () => as(null, () => rows("select * from public.clients")), /permission denied/i);
await expectError("anon não lê appointments", () => as(null, () => rows("select * from public.appointments")), /permission denied/i);
record("A (salão 1) vê só clientes do salão 1", (await as(U.A, () => rows("select id from public.clients"))).length === 1);
record("D (salão 2) vê só clientes do salão 2", (await as(U.D, () => rows("select id from public.clients"))).length === 1);
record("C (sem salão) não vê nenhum cliente", (await as(U.C, () => rows("select id from public.clients"))).length === 0);
record("C não vê salões", (await as(U.C, () => rows("select id from public.salons"))).length === 0);
record("A vê só o salão 1 e seus 2 membros",
  (await as(U.A, () => rows("select id from public.salons"))).length === 1 &&
  (await as(U.A, () => rows("select user_id from public.salon_members"))).length === 2);
record("A vê os profiles de A e B, mas não o de D",
  (await as(U.A, () => rows("select id from public.profiles"))).length === 2);

// ---- clientes
await as(U.A, () => db.query(`insert into public.clients (salon_id, full_name, phone) values ($1, 'Nova', '5511988887777')`, [S1]));
record("A cadastra cliente no próprio salão (created_by = auth.uid())", true);
await expectError("A não cadastra cliente em outro salão",
  () => as(U.A, () => db.query(`insert into public.clients (salon_id, full_name, phone) values ($1, 'X', '5511988887777')`, [S2])), /row-level security/i);
await expectError("A não forja created_by",
  () => as(U.A, () => db.query(`insert into public.clients (salon_id, full_name, phone, created_by) values ($1, 'X', '5511988887777', $2)`, [S1, U.B])), /row-level security/i);
await expectError("telefone inválido é recusado",
  () => as(U.A, () => db.query(`insert into public.clients (salon_id, full_name, phone) values ($1, 'X', '123')`, [S1])), /check constraint/i);
await as(U.A, () => db.query(`insert into public.clients (salon_id, full_name, phone) values ($1, 'Dup', '5511999990001')`, [S1]));
record("telefone repetido NÃO é bloqueado (a aplicação avisa)", true);
await expectError("A não apaga cliente (sem DELETE)", () => as(U.A, () => db.query(`delete from public.clients where id = $1`, [C1])), /permission denied/i);
await as(U.B, () => db.query(`update public.clients set archived_at = now() where id = $1`, [C1]));
record("B pode arquivar cliente compartilhado",
  (await rows("select archived_at from public.clients where id = $1", [C1]))[0].archived_at !== null);
await expectError("D não altera cliente de outro salão (0 linhas)", async () => {
  const r = await as(U.D, () => db.query(`update public.clients set notes = 'hack' where id = $1`, [C1]));
  if (r.affectedRows === 0) throw new Error("0 linhas afetadas");
}, /0 linhas/);
await expectError("update não muda salon_id (coluna sem permissão)",
  () => as(U.A, () => db.query(`update public.clients set salon_id = $1 where id = $2`, [S2, C1])), /permission denied/i);

// ---- serviços individuais
await as(U.A, () => db.query(`insert into public.services (salon_id, professional_id, name, default_duration_minutes, default_price) values ($1,$2,'Spa',30,40)`, [S1, PA]));
record("A cria serviço para si mesma", true);
await expectError("A não cria serviço para B",
  () => as(U.A, () => db.query(`insert into public.services (salon_id, professional_id, name, default_duration_minutes, default_price) values ($1,$2,'Spa',30,40)`, [S1, PB])), /row-level security/i);
await expectError("B não altera serviço da A (0 linhas)", async () => {
  const r = await as(U.B, () => db.query(`update public.services set default_price = 1 where id = $1`, [SA]));
  if (r.affectedRows === 0) throw new Error("0 linhas afetadas");
}, /0 linhas/);
await as(U.A, () => db.query(`update public.services set default_price = 55 where id = $1`, [SA]));
record("A altera o preço do próprio serviço", (await rows("select default_price from public.services where id = $1", [SA]))[0].default_price === "55.00");
await expectError("preço negativo é recusado", () => db.query(`update public.services set default_price = -1 where id = $1`, [SA]), /check constraint/i);
await expectError("duração zero é recusada", () => db.query(`update public.services set default_duration_minutes = 0 where id = $1`, [SA]), /check constraint/i);
await expectError("A não apaga serviço (sem DELETE)", () => as(U.A, () => db.query(`delete from public.services where id = $1`, [SA])), /permission denied/i);

// ---- atendimentos
const T0 = "2026-11-10T13:00:00Z"; // 10:00 em São Paulo
const ins = (pro, svc, client, start, mins, price, extra = "") =>
  db.query(
    `insert into public.appointments (salon_id, professional_id, client_id, service_id, start_at, end_at, duration_minutes_at_booking, price_at_booking ${extra ? "," + extra.cols : ""})
     values ($1,$2,$3,$4,$5::timestamptz, $5::timestamptz + make_interval(mins => $6::int), $6::int, $7 ${extra ? "," + extra.vals : ""}) returning id`,
    [S1, pro, client, svc, start, mins, price],
  );
const apA = (await as(U.A, () => ins(PA, SA, C1, T0, 40, 55))).rows[0].id;
record("A cria atendimento para si (status inicial = aguardando confirmação)",
  (await rows("select status from public.appointments where id = $1", [apA]))[0].status === "awaiting_confirmation");
await as(U.B, () => ins(PB, SB, C1, T0, 120, 180));
record("B atende no MESMO horário que A (profissionais diferentes)", true);
await as(U.A, () => ins(PA, SA, C1, "2026-11-10T13:20:00Z", 40, 55));
record("mesma profissional com horário sobreposto NÃO é bloqueada (só aviso)", true);
await as(U.A, () => ins(PA, SA, C1, "2026-11-10T13:40:00Z", 40, 55));
record("atendimentos consecutivos (fim = início) são aceitos", true);
await expectError("serviço de outra profissional é recusado", () => as(U.A, () => ins(PA, SB, C1, T0, 120, 180)), /foreign key/i);
await expectError("cliente de outro salão é recusado", () => as(U.A, () => ins(PA, SA, CS2, T0, 40, 55)), /foreign key/i);
await expectError("fim incoerente com a duração é recusado",
  () => as(U.A, () => db.query(`insert into public.appointments (salon_id, professional_id, client_id, service_id, start_at, end_at, duration_minutes_at_booking, price_at_booking) values ($1,$2,$3,$4,$5::timestamptz, $5::timestamptz + interval '10 minutes', 40, 55)`, [S1, PA, C1, SA, T0])), /check constraint/i);
await expectError("fim antes do início é recusado",
  () => as(U.A, () => db.query(`insert into public.appointments (salon_id, professional_id, client_id, service_id, start_at, end_at, duration_minutes_at_booking, price_at_booking) values ($1,$2,$3,$4,$5::timestamptz, $5::timestamptz - interval '40 minutes', 40, 55)`, [S1, PA, C1, SA, T0])), /check constraint/i);
await expectError("status inválido é recusado",
  () => as(U.A, () => db.query(`update public.appointments set status = 'qualquer' where id = $1`, [apA])), /check constraint/i);
for (const st of ["confirmed", "completed", "no_show", "cancelled"]) {
  await as(U.A, () => db.query(`update public.appointments set status = $1 where id = $2`, [st, apA]));
}
record("os 5 status são aceitos (A atualiza o próprio atendimento)", true);
await expectError("B NÃO altera atendimento da A (0 linhas)", async () => {
  const r = await as(U.B, () => db.query(`update public.appointments set status = $1 where id = $2`, ["confirmed", apA]));
  if (r.affectedRows === 0) throw new Error("0 linhas afetadas");
}, /0 linhas/);
await expectError("B NÃO cria atendimento para a A", () => as(U.B, () => ins(PA, SA, C1, T0, 40, 55)), /row-level security/i);
await expectError("A NÃO passa o próprio atendimento para a B",
  () => as(U.A, () => db.query(`update public.appointments set professional_id = $1 where id = $2`, [PB, apA])), /row-level security|foreign key/i);
// agenda privada: cada profissional vê só os próprios atendimentos
record("B NÃO enxerga o atendimento da A (agenda privada)",
  (await as(U.B, () => rows("select id from public.appointments where id = $1", [apA]))).length === 0);
record("B não vê nenhum atendimento da A nem numa listagem geral",
  (await as(U.B, () => rows("select id from public.appointments where professional_id = $1", [PA]))).length === 0);
record("A enxerga o próprio atendimento",
  (await as(U.A, () => rows("select id from public.appointments where id = $1", [apA]))).length === 1);
record("A só vê atendimentos da própria profissional",
  (await as(U.A, () => rows("select distinct professional_id from public.appointments"))).every((r) => r.professional_id === PA));
record("clientes continuam compartilhados (B vê cliente cadastrada pela A)",
  (await as(U.B, () => rows("select id from public.clients where id = $1", [C1]))).length === 1);
record("serviços continuam compartilhados (B vê serviço da A)",
  (await as(U.B, () => rows("select id from public.services where id = $1", [SA]))).length === 1);
await as(U.A, () => db.query(`update public.appointments set status = 'cancelled' where id = $1`, [apA]));
record("cancelar sem motivo é permitido (cancellation_reason opcional)", true);
await expectError("D não altera atendimento de outro salão (0 linhas)", async () => {
  const r = await as(U.D, () => db.query(`update public.appointments set notes = 'x' where id = $1`, [apA]));
  if (r.affectedRows === 0) throw new Error("0 linhas afetadas");
}, /0 linhas/);
await expectError("A não apaga atendimento (sem DELETE)", () => as(U.A, () => db.query(`delete from public.appointments where id = $1`, [apA])), /permission denied/i);
await expectError("update não muda salon_id do atendimento", () => as(U.A, () => db.query(`update public.appointments set salon_id = $1 where id = $2`, [S2, apA])), /permission denied/i);
await expectError("update não muda created_by", () => as(U.A, () => db.query(`update public.appointments set created_by = $1 where id = $2`, [U.B, apA])), /permission denied/i);
await expectError("não forja created_by ao criar atendimento",
  () => as(U.A, () => db.query(`insert into public.appointments (salon_id, professional_id, client_id, service_id, start_at, end_at, duration_minutes_at_booking, price_at_booking, created_by) values ($1,$2,$3,$4,$5::timestamptz, $5::timestamptz + interval '40 minutes', 40, 55, $6)`, [S1, PA, C1, SA, T0, U.B])), /row-level security/i);
record("C (sem salão) não vê atendimentos", (await as(U.C, () => rows("select id from public.appointments"))).length === 0);
record("D não vê atendimentos do salão 1", (await as(U.D, () => rows("select id from public.appointments"))).length === 0);

// preço/duração congelados: mudar o serviço não altera o atendimento
await db.query(`update public.services set default_price = 99, default_duration_minutes = 90 where id = $1`, [SA]);
const frozen = (await rows("select price_at_booking p, duration_minutes_at_booking d from public.appointments where id = $1", [apA]))[0];
record("histórico preservado ao mudar o serviço", frozen.p === "55.00" && frozen.d === 40, JSON.stringify(frozen));

// ---- profissionais / membros
await expectError("A não altera o nome de exibição da B (0 linhas)", async () => {
  const r = await as(U.A, () => db.query(`update public.professionals set display_name = 'hack' where id = $1`, [PB]));
  if (r.affectedRows === 0) throw new Error("0 linhas afetadas");
}, /0 linhas/);
await as(U.A, () => db.query(`update public.professionals set display_name = 'Ana Paula' where id = $1`, [PA]));
record("A altera o próprio nome de exibição", true);
await expectError("A não troca o salão da profissional", () => as(U.A, () => db.query(`update public.professionals set salon_id = $1 where id = $2`, [S2, PA])), /permission denied/i);
await expectError("A não se promove nem cria membros", () => as(U.A, () => db.query(`insert into public.salon_members (salon_id, user_id) values ($1, $2)`, [S1, U.C])), /permission denied/i);
await expectError("A não altera o próprio papel", () => as(U.B, () => db.query(`update public.salon_members set role = 'owner' where user_id = $1`, [U.B])), /permission denied/i);
await expectError("A não cria salão", () => as(U.A, () => db.query(`insert into public.salons (name) values ('x')`)), /permission denied/i);
await expectError("profissional precisa ser membro do salão",
  () => db.query(`insert into public.professionals (salon_id, user_id, display_name) values ($1, $2, 'Intrusa')`, [S1, U.C]), /foreign key/i);

// ---- profiles
await as(U.A, () => db.query(`update public.profiles set full_name = 'Ana' where id = $1`, [U.A]));
record("A altera o próprio profile", true);
await expectError("A não altera o profile da B (0 linhas)", async () => {
  const r = await as(U.A, () => db.query(`update public.profiles set full_name = 'x' where id = $1`, [U.B]));
  if (r.affectedRows === 0) throw new Error("0 linhas afetadas");
}, /0 linhas/);

// ---- disponibilidade e bloqueios
await as(U.A, () => db.query(`insert into public.business_hours (salon_id, professional_id, weekday, start_time, end_time) values ($1,$2,1,'09:00','12:00'), ($1,$2,1,'13:00','18:00')`, [S1, PA]));
record("A cadastra duas janelas no mesmo dia (pausa = intervalo entre elas)", true);
await expectError("horário final antes do inicial é recusado",
  () => as(U.A, () => db.query(`insert into public.business_hours (salon_id, professional_id, weekday, start_time, end_time) values ($1,$2,2,'18:00','09:00')`, [S1, PA])), /check constraint/i);
await expectError("dia da semana inválido é recusado",
  () => as(U.A, () => db.query(`insert into public.business_hours (salon_id, professional_id, weekday, start_time, end_time) values ($1,$2,9,'09:00','10:00')`, [S1, PA])), /check constraint/i);
await expectError("A não define expediente da B",
  () => as(U.A, () => db.query(`insert into public.business_hours (salon_id, professional_id, weekday, start_time, end_time) values ($1,$2,1,'09:00','12:00')`, [S1, PB])), /row-level security/i);
record("B enxerga o expediente da A", (await as(U.B, () => rows("select id from public.business_hours"))).length === 2);
await as(U.A, () => db.query(`insert into public.blocked_times (salon_id, professional_id, kind, start_at, end_at) values ($1,$2,'vacation','2026-12-20T00:00:00Z','2027-01-05T00:00:00Z')`, [S1, PA]));
record("A cadastra férias", true);
await expectError("bloqueio com fim antes do início é recusado",
  () => as(U.A, () => db.query(`insert into public.blocked_times (salon_id, professional_id, start_at, end_at) values ($1,$2,'2026-12-20T10:00:00Z','2026-12-20T09:00:00Z')`, [S1, PA])), /check constraint/i);
await expectError("B não apaga bloqueio da A (0 linhas)", async () => {
  const r = await as(U.B, () => db.query(`delete from public.blocked_times`));
  if (r.affectedRows === 0) throw new Error("0 linhas afetadas");
}, /0 linhas/);
await as(U.A, () => db.query(`delete from public.blocked_times`));
record("A apaga o próprio bloqueio", (await rows("select 1 from public.blocked_times")).length === 0);

// ---- updated_at
const before = (await rows("select updated_at u from public.clients where id = $1", [C1]))[0].u;
await new Promise((r) => setTimeout(r, 20));
await db.query(`update public.clients set notes = 'n' where id = $1`, [C1]);
const after = (await rows("select updated_at u from public.clients where id = $1", [C1]))[0].u;
record("updated_at é atualizado automaticamente", after > before);

// ---- recorrência (regra privada da profissional + atendimentos gerados)
const recCols = "salon_id, professional_id, client_id, service_id, frequency, interval_days, start_date, start_time, duration_minutes, price, created_by, interval_weeks";
const newRec = (who, pro, svc, over = {}) => {
  const v = { frequency: "weekly", interval_days: null, start_date: "2026-11-10", start_time: "10:00", duration_minutes: 40, price: 50, interval_weeks: 1, ...over };
  return as(who, () => db.query(
    `insert into public.recurrences (${recCols}) values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12) returning id`,
    [S1, pro, C1, svc, v.frequency, v.interval_days, v.start_date, v.start_time, v.duration_minutes, v.price, who, v.interval_weeks],
  ));
};
const recA = (await newRec(U.A, PA, SA)).rows[0].id;
record("A cria uma recorrência semanal para a própria agenda", Boolean(recA));
record("a recorrência 'a cada X dias' exige o X", (await newRec(U.A, PA, SA, { frequency: "every_days", interval_days: 10 })).rows.length === 1);
record("mensal é aceita", (await newRec(U.A, PA, SA, { frequency: "monthly" })).rows.length === 1);

await expectError("'a cada X dias' sem X é recusada", () => newRec(U.A, PA, SA, { frequency: "every_days" }), /check constraint/i);
await expectError("semanal com X é recusada (X só vale em 'a cada X dias')", () => newRec(U.A, PA, SA, { interval_days: 7 }), /check constraint/i);
await expectError("X maior que 365 é recusado", () => newRec(U.A, PA, SA, { frequency: "every_days", interval_days: 366 }), /check constraint/i);
await expectError("X zero é recusado", () => newRec(U.A, PA, SA, { frequency: "every_days", interval_days: 0 }), /check constraint/i);
record("semanal a cada 2 semanas é aceita", (await newRec(U.A, PA, SA, { interval_weeks: 2 })).rows.length === 1);
record("semanal a cada 4 semanas é aceita", (await newRec(U.A, PA, SA, { interval_weeks: 4 })).rows.length === 1);
await expectError("semanal a cada 5 semanas é recusada", () => newRec(U.A, PA, SA, { interval_weeks: 5 }), /check constraint/i);
await expectError("intervalo de 0 semanas é recusado", () => newRec(U.A, PA, SA, { interval_weeks: 0 }), /check constraint/i);
await expectError("semanas só valem na semanal (mensal com 2 é recusada)", () => newRec(U.A, PA, SA, { frequency: "monthly", interval_weeks: 2 }), /check constraint/i);
{
  const { rows: legacy } = await as(U.A, () => db.query(
    "insert into public.recurrences (salon_id, professional_id, client_id, service_id, frequency, start_date, start_time, duration_minutes, price, created_by) values ($1, $2, $3, $4, 'weekly', '2026-11-10', '10:00', 40, 50, $5) returning interval_weeks",
    [S1, PA, C1, SA, U.A],
  ));
  record("sem informar as semanas, a recorrência fica 'toda semana' (1)", legacy[0]?.interval_weeks === 1);
}
{
  // dois serviços alternados (0006)
  const spaA = (await rows("select id from public.services where professional_id = $1 and name = 'Spa'", [PA]))[0].id;
  const altRec = (over) => {
    const v = { frequency: "weekly", alt: spaA, dur: 60, price: 80, ...over };
    return as(U.A, () => db.query(
      `insert into public.recurrences (salon_id, professional_id, client_id, service_id, frequency, interval_days, start_date, start_time, duration_minutes, price, created_by, alt_service_id, alt_duration_minutes, alt_price)
       values ($1, $2, $3, $4, $5, $6, '2026-11-10', '10:00', 40, 50, $7, $8, $9, $10) returning id`,
      [S1, PA, C1, SA, v.frequency, v.frequency === "every_days" ? 10 : null, U.A, v.alt, v.dur, v.price],
    ));
  };
  record("semanal alternando dois serviços da própria profissional é aceita", (await altRec()).rows.length === 1);
  await expectError("alternado sem duração e preço é recusado", () => altRec({ dur: null, price: null }), /check constraint/i);
  await expectError("alternar com o mesmo serviço é recusado", () => altRec({ alt: SA }), /check constraint/i);
  await expectError("alternância só na semanal (mensal é recusada)", () => altRec({ frequency: "monthly" }), /check constraint/i);
  await expectError("alternar com serviço da colega é recusado", () => altRec({ alt: SB }), /foreign key|violates/i);
}
await expectError("frequência desconhecida é recusada", () => newRec(U.A, PA, SA, { frequency: "diaria" }), /check constraint/i);
await expectError("duração zero é recusada", () => newRec(U.A, PA, SA, { duration_minutes: 0 }), /check constraint/i);
await expectError("preço negativo é recusado", () => newRec(U.A, PA, SA, { price: -1 }), /check constraint/i);
await expectError("fim antes do início é recusado", () => as(U.A, () => db.query(
  "insert into public.recurrences (salon_id, professional_id, client_id, service_id, frequency, start_date, end_date, start_time, duration_minutes, price, created_by) values ($1,$2,$3,$4,'weekly','2026-11-10','2026-11-01','10:00',40,50,$5)",
  [S1, PA, C1, SA, U.A])), /check constraint/i);

await expectError("B NÃO cria recorrência na agenda da A", () => newRec(U.B, PA, SA), /row-level security/i);
await expectError("B não usa o serviço da A na própria recorrência (serviço é de cada profissional)", () => newRec(U.B, PB, SA), /foreign key/i);
await expectError("A não cria recorrência em nome da B (created_by é de quem cria)", () => as(U.A, () => db.query(
  "insert into public.recurrences (salon_id, professional_id, client_id, service_id, frequency, start_date, start_time, duration_minutes, price, created_by) values ($1,$2,$3,$4,'weekly','2026-11-10','10:00',40,50,$5)",
  [S1, PB, C1, SB, U.A])), /row-level security/i);

const recB = (await newRec(U.B, PB, SB)).rows[0].id;
record("B cria a própria recorrência", Boolean(recB));
record("a recorrência é PRIVADA: B não vê a da A", (await as(U.B, () => rows("select id from public.recurrences where id = $1", [recA]))).length === 0);
record("a recorrência é PRIVADA: A não vê a da B", (await as(U.A, () => rows("select id from public.recurrences where id = $1", [recB]))).length === 0);
record("cada uma só vê as próprias", (await as(U.B, () => rows("select distinct professional_id from public.recurrences"))).every((r) => r.professional_id === PB));
record("C (sem salão) e D (outro salão) não veem recorrências",
  (await as(U.C, () => rows("select id from public.recurrences"))).length === 0 && (await as(U.D, () => rows("select id from public.recurrences"))).length === 0);
await expectError("anon não lê recorrências", () => as(null, () => rows("select * from public.recurrences")), /permission denied/i);

// alterações permitidas: encerrar, pular datas, fim, observações
await as(U.A, () => db.query("update public.recurrences set ended_at = now(), skipped_dates = array['2026-11-17']::date[], end_date = '2027-01-01', notes = 'x' where id = $1", [recA]));
record("A encerra, pula datas, define o fim e anota", (await rows("select ended_at is not null e, skipped_dates s from public.recurrences where id = $1", [recA]))[0].e === true);
await expectError("A não troca o horário da regra depois de criada (a regra muda criando outra)", () => as(U.A, () => db.query("update public.recurrences set start_time = '11:00' where id = $1", [recA])), /permission denied/i);
await expectError("A não troca a profissional da regra", () => as(U.A, () => db.query("update public.recurrences set professional_id = $1 where id = $2", [PB, recA])), /permission denied/i);
await expectError("B não altera a recorrência da A (0 linhas)", async () => {
  const r = await as(U.B, () => db.query("update public.recurrences set ended_at = now() where id = $1", [recA]));
  if (r.affectedRows === 0) throw new Error("0 linhas afetadas");
}, /0 linhas/);
await expectError("A não apaga recorrência (só encerra)", () => as(U.A, () => db.query("delete from public.recurrences where id = $1", [recA])), /permission denied/i);

// atendimentos gerados pela série
const recC = (await newRec(U.A, PA, SA)).rows[0].id;
const insRec = (rec, date, start, who = U.A, pro = PA) => as(who, () => ins(pro, SA, C1, start, 40, 50, { cols: "recurrence_id, occurrence_date", vals: `'${rec}', '${date}'` }));
const o1 = await insRec(recC, "2026-12-01", "2026-12-01T13:00:00Z");
record("A gera um atendimento ligado à série", o1.rows.length === 1);
await expectError("a mesma ocorrência (série + data) não duplica", () => insRec(recC, "2026-12-01", "2026-12-01T13:00:00Z"), /duplicate key|unique/i);
await expectError("mesma data com outro horário também não duplica", () => insRec(recC, "2026-12-01", "2026-12-01T17:00:00Z"), /duplicate key|unique/i);
const o2 = await insRec(recC, "2026-12-08", "2026-12-08T13:00:00Z");
record("outra data da mesma série é aceita", o2.rows.length === 1);
await as(U.A, () => db.query("update public.appointments set status = 'cancelled' where id = $1", [o2.rows[0].id]));
await expectError("dia cancelado continua ocupando a ocorrência: a reposição não o recria", () => insRec(recC, "2026-12-08", "2026-12-08T13:00:00Z"), /duplicate key|unique/i);
await expectError("série sem data de ocorrência é recusada", () => as(U.A, () => ins(PA, SA, C1, "2026-12-15T13:00:00Z", 40, 50, { cols: "recurrence_id", vals: `'${recC}'` })), /check constraint/i);
await expectError("data de ocorrência sem série é recusada", () => as(U.A, () => ins(PA, SA, C1, "2026-12-15T13:00:00Z", 40, 50, { cols: "occurrence_date", vals: "'2026-12-15'" })), /check constraint/i);
await expectError("atendimento da A não aponta para a série da B", () => insRec(recB, "2026-12-22", "2026-12-22T13:00:00Z"), /foreign key/i);
await expectError("A não troca o atendimento de série depois (coluna não é editável)", () => as(U.A, () => db.query("update public.appointments set recurrence_id = null, occurrence_date = null where id = $1", [o1.rows[0].id])), /permission denied/i);
record("B não vê atendimentos gerados da série da A", (await as(U.B, () => rows("select id from public.appointments where recurrence_id = $1", [recC]))).length === 0);
record("atendimentos avulsos continuam sem série (podem se repetir no mesmo horário)",
  (await as(U.A, () => ins(PA, SA, C1, "2026-12-29T13:00:00Z", 40, 50))).rows.length === 1 &&
  (await as(U.A, () => ins(PA, SA, C1, "2026-12-29T13:00:00Z", 40, 50))).rows.length === 1);
await expectError("não dá para apagar recorrência que já tem atendimentos (histórico preservado)", () => db.query("delete from public.recurrences where id = $1", [recC]), /foreign key|violates/i);
record("anon não acessa recurrences",
  (await rows("select has_table_privilege('anon', 'public.recurrences', 'select') b"))[0].b === false);

// ---- aniversário da cliente
const setBirth = (who, d, m, y) => as(who, () => db.query("update public.clients set birth_day = $1, birth_month = $2, birth_year = $3 where id = $4", [d, m, y, C1]));
const birth = async () => (await rows("select birth_day d, birth_month m, birth_year y from public.clients where id = $1", [C1]))[0];

record("cliente sem aniversário continua válida", (await birth()).d === null);
await setBirth(U.A, 15, 3, null);
record("A grava dia e mês (ano opcional)", JSON.stringify(await birth()) === JSON.stringify({ d: 15, m: 3, y: null }));
await setBirth(U.B, 29, 2, 2000);
record("B (colega) também edita o cadastro compartilhado, inclusive 29/02 em ano bissexto", JSON.stringify(await birth()) === JSON.stringify({ d: 29, m: 2, y: 2000 }));
await setBirth(U.A, 29, 2, null);
record("29/02 sem ano é aceito", (await birth()).d === 29);
for (const [d, m, y, why] of [
  [31, 2, null, "31/02"], [30, 2, null, "30/02"], [31, 4, null, "31/04"], [0, 5, null, "dia 0"], [10, 13, null, "mês 13"], [10, 0, null, "mês 0"],
  [29, 2, 2001, "29/02 em ano não bissexto"], [29, 2, 1900, "29/02 em 1900 (não bissexto)"], [10, 5, 1899, "ano 1899"], [10, 5, 2101, "ano 2101"],
]) {
  await expectError("recusa " + why, () => setBirth(U.A, d, m, y), /clients_birthday_valid|check constraint/i);
}
await expectError("recusa dia sem mês", () => as(U.A, () => db.query("update public.clients set birth_day = 10, birth_month = null, birth_year = null where id = $1", [C1])), /check constraint/i);
await expectError("recusa mês sem dia", () => as(U.A, () => db.query("update public.clients set birth_day = null, birth_month = 10, birth_year = null where id = $1", [C1])), /check constraint/i);
await expectError("recusa só o ano", () => as(U.A, () => db.query("update public.clients set birth_day = null, birth_month = null, birth_year = 1990 where id = $1", [C1])), /check constraint/i);
await setBirth(U.A, 29, 2, 2024);
record("29/02/2024 (bissexto) é aceito", (await birth()).y === 2024);
await expectError("anon não altera aniversário", () => as(null, () => db.query("update public.clients set birth_day = 1, birth_month = 1 where id = $1", [C1])), /permission denied/i);
await expectError("D (outro salão) não altera aniversário de cliente do salão 1", async () => {
  const r = await as(U.D, () => db.query("update public.clients set birth_day = 1, birth_month = 1 where id = $1", [C1]));
  if (r.affectedRows === 0) throw new Error("0 linhas afetadas");
}, /0 linhas/);
await db.query("update public.clients set birth_day = null, birth_month = null, birth_year = null where id = $1", [C1]);
const created = await as(U.A, () => db.query("insert into public.clients (salon_id, full_name, phone, created_by, birth_day, birth_month) values ($1, 'Nova com aniversário', '5511999990077', $2, 7, 9) returning id", [S1, U.A]));
record("cliente pode ser cadastrada já com aniversário", created.rows.length === 1);

// ---- cadastro com código de convite (conta criada pelo Better Auth + matrícula com o código)
const N = (n) => `00000000-0000-0000-0000-0000000001${String(n).padStart(2, "0")}`;
const newUser = (id, name) => db.query('insert into public."user" (id, name, email) values ($1, $2, $3)', [id, name, id + "@novo.test"]);
const enroll = (id, code) => as(id, () => db.query("select private.enroll_professional($1) as pro", [code]));
const check = (code) => as(U.C, () => rows("select private.check_invite_code($1) as ok", [code]));
const member = async (id) => (await rows("select p.display_name, m.role, p.salon_id from public.salon_members m join public.professionals p on p.user_id = m.user_id and p.salon_id = m.salon_id where m.user_id = $1", [id]));

await newUser(N(1), "Nova Pessoa");
record("toda conta nova ganha um profile com o nome do cadastro", (await rows("select full_name from public.profiles where id = $1", [N(1)]))[0]?.full_name === "Nova Pessoa");
await expectError("sem código configurado, a matrícula é recusada (falha fechada)", () => enroll(N(1), "qualquer-coisa"), /invalid_invite_code/);
record("sem código configurado, a conferência prévia também diz que não vale", (await check("qualquer-coisa"))[0].ok === false);
await expectError("código curto não pode ser definido", () => db.query("select private.set_invite_code('curto')"), /pelo menos 8/);
await db.query("select private.set_invite_code($1)", ["Convite-Teste-123"]);
record("o código é guardado só como hash (nunca em texto puro)",
  (await rows("select code_hash from private.invite_codes"))[0].code_hash.length === 64 &&
  !JSON.stringify(await rows("select * from private.invite_codes")).includes("Convite"));

record("conferência prévia: código errado não vale", (await check("errado-errado"))[0].ok === false);
record("conferência prévia: código certo vale (espaços e maiúsculas não importam)", (await check("  convite-TESTE-123 "))[0].ok === true);
await expectError("código errado não matricula", () => enroll(N(1), "errado-errado"), /invalid_invite_code/);
record("conta sem matrícula não é membro de nada", (await member(N(1))).length === 0);

await newUser(N(3), "  Maria Souza  ");
const pro3 = (await enroll(N(3), "  convite-TESTE-123 ")).rows[0].pro;
const m3 = await member(N(3));
record("código certo: entra no salão como profissional, com o nome informado (sem espaços nas pontas)",
  Boolean(pro3) && m3.length === 1 && m3[0].display_name === "Maria Souza" && m3[0].role === "professional" && m3[0].salon_id === S1, JSON.stringify(m3));
await expectError("não matricula duas vezes", () => enroll(N(3), "convite-teste-123"), /already_enrolled/);
record("a nova conta enxerga os clientes e serviços do salão",
  (await as(N(3), () => rows("select id from public.clients where id = $1", [C1]))).length === 1 &&
  (await as(N(3), () => rows("select id from public.services where id = $1", [SA]))).length === 1);
record("a nova conta NÃO enxerga atendimentos de ninguém (agenda privada)",
  (await as(N(3), () => rows("select id from public.appointments"))).length === 0);

await expectError("matrícula sem usuário logado é recusada", () => as(null, () => db.query("select private.enroll_professional('convite-teste-123')")), /permission denied|not_authenticated/i);
await newUser(N(4), "   ");
await expectError("nome em branco é recusado", () => enroll(N(4), "convite-teste-123"), /invalid_name/);
await newUser(N(5), "A");
await expectError("nome com 1 letra é recusado", () => enroll(N(5), "convite-teste-123"), /invalid_name/);
await newUser(N(6), "x".repeat(61));
await expectError("nome com mais de 60 caracteres é recusado", () => enroll(N(6), "convite-teste-123"), /invalid_name/);

await newUser(N(7), "Sem Convite");
record("sem matrícula: não lê clientes, serviços nem atendimentos",
  (await as(N(7), () => rows("select id from public.clients"))).length === 0 &&
  (await as(N(7), () => rows("select id from public.services"))).length === 0 &&
  (await as(N(7), () => rows("select id from public.appointments"))).length === 0);
await expectError("conta logada não se matricula escrevendo direto nas tabelas", () => as(N(7), () => db.query("insert into public.salon_members (salon_id, user_id) values ($1, $2)", [S1, N(7)])), /permission denied/i);

await expectError("anon não lê a tabela de códigos", () => as(null, () => rows("select * from private.invite_codes")), /permission denied/i);
await expectError("usuária logada não lê a tabela de códigos", () => as(N(3), () => rows("select * from private.invite_codes")), /permission denied/i);
await expectError("usuária logada não troca o código", () => as(N(3), () => rows("select private.set_invite_code('outro-codigo-123')")), /permission denied/i);

await db.query("select private.set_invite_code($1)", ["Outro-Codigo-456"]);
await newUser(N(8), "Antiga Convidada");
await expectError("depois de trocar o código, o antigo deixa de valer", () => enroll(N(8), "convite-teste-123"), /invalid_invite_code/);
await newUser(N(9), "Nova Convidada");
await enroll(N(9), "outro-codigo-456");
record("o código novo vale", (await member(N(9))).length === 1);

// ---- funções privadas não expostas ao anon
await expectError("anon não executa funções do schema private",
  () => as(null, () => rows(`select private.is_salon_member('${S1}')`)), /permission denied/i);

console.log(`\n${passed} verificações aprovadas, ${failures.length} falhas.`);
if (failures.length) {
  console.log(failures.join("\n"));
  process.exit(1);
}
