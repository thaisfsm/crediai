// Primeiro vencimento dos investimentos pela data de início dos pagamentos (caso real: contratação 13/11, dinheiro 18/11,
// início dos pagamentos 18/12, dia 18, mensal, 12 parcelas), de ponta a ponta (HTTP + banco), SÓ com dados fictícios em
// banco LOCAL descartável:
//   * cadastro com contratação e recebimento antes do início: 1º vencimento = início (18/12), nunca o dia da contratação;
//   * contrato editado (início e dia mudam) com o cronograma antigo gravado: refeito pelo contrato novo na mesma edição;
//   * cronograma antigo gravado diferente do contrato (como estava em produção): a tela aponta a diferença e o botão
//     "Refazer cronograma pelo contrato" corrige, sem mexer em capital, baixas nem valores; clique repetido não duplica;
//   * contrato com pagamento registrado: nada é refeito (edição e botão recusam), pagamento intacto;
//   * isolamento: outra carteira não refaz nem vê o cronograma da carteira A.
//   E2E_DATABASE_URL=postgres://dono:senha@127.0.0.1:5432/crediai node --test tests/e2e/primeiro-vencimento-investimento.e2e.mjs
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import postgres from "postgres";

const BASE = process.env.E2E_BASE_URL ?? "http://localhost:3000";
if (!/^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(BASE)) throw new Error("Teste destrutivo: só roda em localhost.");
const databaseUrl = process.env.E2E_DATABASE_URL;
if (!databaseUrl || !/@(localhost|127\.0\.0\.1)[:/]/.test(databaseUrl)) throw new Error("E2E_DATABASE_URL precisa apontar para um banco local.");
const sql = postgres(databaseUrl, { max: 1, onnotice: () => {} });
const admin = async (query) => sql.begin(async (tx) => { await tx`select set_config('app.crediai_role', 'SUPER_ADMIN', true)`; return tx.unsafe(query); });
const one = async (query) => Object.values((await admin(query))[0] ?? {})[0];
const manifest = JSON.parse(readFileSync(".next/server/server-reference-manifest.json", "utf8")).node;
const actionId = (name) => Object.entries(manifest).find(([, value]) => value.exportedName === name)?.[0] ?? assert.fail(`ação ${name} não encontrada no build`);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const text = (html) => html.replace(/<[^>]+>/g, " ").replace(/&nbsp;| /g, " ").replace(/&#x27;/g, "'").replace(/&quot;/g, '"').replace(/&amp;/g, "&").replace(/\s+/g, " ");
const TODAY = new Intl.DateTimeFormat("en-CA", { timeZone: "America/Sao_Paulo", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());
const daysAgo = (days) => { const date = new Date(`${TODAY}T00:00:00Z`); date.setUTCDate(date.getUTCDate() - days); return date.toISOString().slice(0, 10); };
const br = (iso) => `${iso.slice(8, 10)}/${iso.slice(5, 7)}/${iso.slice(0, 4)}`;
after(async () => { await sql.end(); });

let lastLogin = 0;
async function login(email) {
  const wait = 11_000 - (Date.now() - lastLogin);
  if (wait > 0) await sleep(wait);
  lastLogin = Date.now();
  const response = await fetch(`${BASE}/api/auth/sign-in/email`, { method: "POST", headers: { "content-type": "application/json", origin: BASE }, body: JSON.stringify({ email, password: process.env.E2E_PASSWORD ?? "Senha-Teste-Local-123" }) });
  assert.equal(response.status, 200, `login de ${email}`);
  return response.headers.getSetCookie().map((cookie) => cookie.split(";")[0]).join("; ");
}
async function action(cookie, name, fields, path = "/contas-a-pagar") {
  const form = new FormData();
  for (const [key, value] of Object.entries(fields)) form.append(`_1_${key}`, value);
  form.append("0", '["$K1"]');
  const response = await fetch(`${BASE}${path}`, { method: "POST", redirect: "manual", headers: { cookie, "next-action": actionId(name), accept: "text/x-component", origin: BASE }, body: form });
  const result = (await response.text()).match(/^1:(\{.*\})$/m)?.[1];
  return result ? JSON.parse(result) : null;
}
const investorAction = (cookie, name, fields) => action(cookie, name, fields, "/investidores");
const page = async (cookie, path) => {
  const response = await fetch(`${BASE}${path}`, { redirect: "manual", headers: cookie ? { cookie } : {} });
  return { status: response.status, html: response.status === 200 ? text(await response.text()) : "" };
};
let counter = 0;
const requestId = () => `e2e-cf-${Date.now()}-${++counter}-abcdef`;
const available = async (tenantId) => Number(await one(`select w.initial_capital_cents
  + coalesce((select sum(case when m.kind in ('CONTRIBUTION','OTHER_INCOME') then m.amount_cents else -m.amount_cents end) from capital_movement m where m.tenant_id = w.tenant_id and m.cycle_number = w.cycle_number), 0)
  - coalesce((select sum(o.principal_cents) from loan_operation o where o.tenant_id = w.tenant_id and o.cycle_number = w.cycle_number and o.status <> 'CANCELED'), 0)
  + coalesce((select sum(p.amount_cents) from payment p join loan_operation o on o.id = p.operation_id where p.tenant_id = w.tenant_id and o.cycle_number = w.cycle_number), 0)
  from wallet w where w.tenant_id = '${tenantId}'`));
const count = (table, where) => one(`select count(*)::int from ${table} where ${where}`);
// CPF fictício válido (dígitos verificadores calculados).
const cpf = (base) => {
  const digits = base.split("").map(Number);
  for (const size of [9, 10]) { const sum = digits.slice(0, size).reduce((total, digit, index) => total + digit * (size + 1 - index), 0); digits.push(((sum * 10) % 11) % 10); }
  return digits.join("");
};

const datesOf = async (investmentId) => (await admin(`select due_date::text d, yield_cents::int y, principal_cents::int p from investment_schedule_item where investment_id = '${investmentId}' order by due_date, number`)).map((row) => `${row.d}:${row.y}:${row.p}`);
// Datas relativas a hoje (o teste não depende do calendário): contratação há 33 dias, dinheiro há 28, início em 2 dias.
const CONTRACTED = daysAgo(33), RECEIVED = daysAgo(28);
const START = (() => { const date = new Date(`${TODAY}T00:00:00Z`); date.setUTCDate(date.getUTCDate() + 2); return date.toISOString().slice(0, 10); })();
const DAY = Number(START.slice(8, 10));
const addMonths = (iso, months) => { const [y, m] = iso.split("-").map(Number); const index = y * 12 + m - 1 + months, ty = Math.floor(index / 12), tm = index % 12; const last = new Date(Date.UTC(ty, tm + 1, 0)).getUTCDate(); return `${ty}-${String(tm + 1).padStart(2, "0")}-${String(Math.min(DAY, last)).padStart(2, "0")}`; };
const MATURITY = addMonths(START, 11);
const expected = Array.from({ length: 12 }, (_, index) => `${addMonths(START, index)}:60000:${index === 11 ? 2000000 : 0}`);
const contract = (investorId, extra = {}) => ({ investorId, amount: "20.000,00", rate: "3", ratePeriod: "MONTHLY", contractedOn: CONTRACTED, investedOn: RECEIVED, startDate: START, maturityDate: MATURITY,
  dueDay: String(DAY), paymentFrequency: "MONTHLY", installmentCount: "12", termCount: "12", termUnit: "MONTHS", yieldPayment: "600,00", redemptionRule: "AT_MATURITY", paymentMethod: "PIX", ...extra });
const ids = {};
let robério, fernando;

test("PV1. Cadastro: 1º vencimento na data de início dos pagamentos, 12 mensais, último = vencimento do contrato", async () => {
  robério = await login("roberio@teste.local");
  const investor = await investorAction(robério, "createInvestorAction", { personType: "PF", document: cpf("318462975"), name: "Alan Fictício" });
  assert.equal(investor?.ok, true, JSON.stringify(investor));
  ids.investor = investor.id;
  const created = await investorAction(robério, "createInvestmentAction", contract(ids.investor, { contractNumber: "PV-1" }));
  assert.equal(created?.ok, true, JSON.stringify(created));
  ids.contract = created.id;
  const dates = await datesOf(ids.contract);
  assert.deepEqual(dates, expected);
  assert.equal(dates[0].slice(0, 10), START, "1º vencimento = início dos pagamentos");
  assert.ok(dates.every((row) => row.slice(0, 10) > CONTRACTED && row.slice(0, 10) > RECEIVED), "contratação e recebimento não antecipam");
  assert.equal(dates.at(-1).slice(0, 10), MATURITY);
  const { html } = await page(robério, `/investidores/investimentos/${ids.contract}`);
  assert.match(html, /Nenhuma vencida/, "antes do início não aparece atrasado");
  assert.match(html, new RegExp(`Próximo vencimento em aberto ${br(START)}`));
  assert.doesNotMatch(html, /não segue o contrato/);
});

test("PV2. Edição do início/dia refaz o cronograma sem pagamento (era o erro: continuava no dia antigo)", async () => {
  // Estado de partida igual ao de produção: contrato cadastrado com início = contratação e dia da contratação.
  const old = await investorAction(robério, "createInvestmentAction", contract(ids.investor, { contractNumber: "PV-2", startDate: CONTRACTED, dueDay: CONTRACTED.slice(8, 10), maturityDate: "" }));
  assert.equal(old?.ok, true, JSON.stringify(old));
  ids.edited = old.id;
  assert.equal((await datesOf(ids.edited))[0].slice(0, 10), CONTRACTED);
  const before = await count("investment_revision", `investment_id = '${ids.edited}'`);
  const idsBefore = (await admin(`select string_agg(id, ',' order by number) x from investment_schedule_item where investment_id = '${ids.edited}'`))[0].x;
  const updated = await investorAction(robério, "updateInvestmentAction", { investmentId: ids.edited, ...contract(ids.investor, { status: "ACTIVE" }) });
  assert.equal(updated?.ok, true, JSON.stringify(updated));
  assert.match(updated.message, /Cronograma atualizado pelo contrato: 12 pagamentos/);
  assert.deepEqual(await datesOf(ids.edited), expected);
  assert.equal((await admin(`select string_agg(id, ',' order by number) x from investment_schedule_item where investment_id = '${ids.edited}'`))[0].x, idsBefore, "mesmas obrigações (mesmo id), nenhuma criada");
  assert.equal(await count("investment_revision", `investment_id = '${ids.edited}' and kind = 'SCHEDULE' and description like 'Cronograma atualizado pelo contrato alterado (12 datas atualizadas)%'`), 1);
  // A mesma edição repetida não muda nem duplica nada.
  assert.equal((await investorAction(robério, "updateInvestmentAction", { investmentId: ids.edited, ...contract(ids.investor, { status: "ACTIVE" }) }))?.ok, true);
  assert.deepEqual(await datesOf(ids.edited), expected);
  assert.equal(await count("investment_schedule_item", `investment_id = '${ids.edited}'`), 12);
  assert.equal(await count("investment_revision", `investment_id = '${ids.edited}' and kind = 'SCHEDULE' and description like 'Cronograma atualizado%'`), 1);
  assert.ok(await count("investment_revision", `investment_id = '${ids.edited}'`) >= before + 2, "histórico do contrato e do cronograma");
  // Editar só a observação não mexe no cronograma.
  const ids1 = await admin(`select string_agg(id, ',' order by id) x from investment_schedule_item where investment_id = '${ids.edited}'`);
  assert.equal((await investorAction(robério, "updateInvestmentAction", { investmentId: ids.edited, ...contract(ids.investor, { status: "ACTIVE", notes: "só observação" }) }))?.ok, true);
  assert.equal((await admin(`select string_agg(id, ',' order by id) x from investment_schedule_item where investment_id = '${ids.edited}'`))[0].x, ids1[0].x);
});

test("PV3. Cronograma antigo gravado (dia da contratação) é apontado e refeito pelo botão, uma vez só, sem tocar no capital", async () => {
  // Simula o estado de produção: cronograma montado antes da troca do início (linhas no dia da contratação, um mês depois).
  const shift = DAY === Number(CONTRACTED.slice(8, 10)) ? 1 : 0;
  await admin(`update investment_schedule_item set due_date = due_date - interval '${5 + shift} days' where investment_id = '${ids.contract}'`);
  const wrong = await datesOf(ids.contract);
  const capital = await available("ten_roberio");
  const { html } = await page(robério, `/investidores/investimentos/${ids.contract}`);
  assert.match(html, /não segue o contrato/);
  assert.match(html, new RegExp(`pelo contrato é ${br(START)}`));
  assert.match(html, /Refazer cronograma pelo contrato/);
  const seen = await one(`select count(*)::int from investment_schedule_item where investment_id = '${ids.contract}'`);
  assert.equal(seen, 12);
  // A versão vista vem da página: sem ela, nada é gravado.
  assert.match((await investorAction(robério, "rebuildInvestmentScheduleFromContractAction", { investmentId: ids.contract, seen: "x" }))?.error, /mudou desde que você abriu/);
  assert.deepEqual(await datesOf(ids.contract), wrong);
  const version = html.match(/Refazer cronograma pelo contrato/) && (await fetch(`${BASE}/investidores/investimentos/${ids.contract}`, { headers: { cookie: robério } }).then((r) => r.text())).match(/name="seen" value="([^"]+)"/)?.[1];
  assert.ok(version, "versão do cronograma na página");
  const [first, second] = await Promise.all([
    investorAction(robério, "rebuildInvestmentScheduleFromContractAction", { investmentId: ids.contract, seen: version }),
    investorAction(robério, "rebuildInvestmentScheduleFromContractAction", { investmentId: ids.contract, seen: version }),
  ]);
  assert.equal([first, second].filter((result) => result?.ok).length, 1, `um só refaz: ${JSON.stringify([first, second])}`);
  assert.deepEqual(await datesOf(ids.contract), expected);
  assert.equal(await available("ten_roberio"), capital, "capital intacto");
  assert.equal(await count("investment_payment", `investment_id = '${ids.contract}'`), 0);
  assert.equal(await count("investment_schedule_item", `investment_id = '${ids.contract}'`), 12, "sem obrigação duplicada");
  const after = await page(robério, `/investidores/investimentos/${ids.contract}`);
  assert.doesNotMatch(after.html, /não segue o contrato/);
  assert.match(after.html, /Nenhuma vencida/);
  // Contas a pagar mostra o rendimento no dia do início, não antes.
  const payables = await page(robério, `/contas-a-pagar`);
  assert.match(payables.html, /Vencidas R\$ 0,00 Nada em atraso/);
  assert.match(payables.html, /Próximos 7 dias R\$ 1\.200,00 2 obrigações/, "o 1º rendimento dos dois contratos (dia do início) está entre os próximos");
  const overdueTab = await page(robério, `/contas-a-pagar?aba=vencidos`);
  assert.doesNotMatch(overdueTab.html, /Alan Fictício .{0,80}Contrato PV-1/, "nada do contrato em Vencidos");
  const nextTab = await page(robério, `/contas-a-pagar?aba=proximos`);
  assert.match(nextTab.html, new RegExp(`Contrato PV-1 · parcela 1 ${br(START)}`));
  assert.doesNotMatch(nextTab.html, new RegExp(br(wrong[0].slice(0, 10))), "data antiga não aparece");
  // Dashboard: mesmo resumo, sem vencidas e com o rendimento do Alan entre os próximos compromissos.
  const dashboard = await page(robério, "/");
  assert.doesNotMatch(dashboard.html, /obrigaç(ão|ões) vencidas? contin/);
  assert.match(dashboard.html, /Próximos compromissos .{0,200}Alan Fictício/);
});

test("PV4. Com pagamento registrado nada é refeito; pagamento e capital intactos; outra carteira não refaz", async () => {
  const contribution = await action(robério, "registerContributionAction", { amount: "50.000,00", occurredAt: TODAY, notes: "" }, "/");
  assert.equal(contribution?.ok, true, JSON.stringify(contribution));
  // Contrato com início já passado (pagamentos começaram), para registrar uma baixa real.
  const pastStart = daysAgo(20), pastDay = pastStart.slice(8, 10);
  const pastContract = (extra = {}) => contract(ids.investor, { startDate: pastStart, dueDay: pastDay, maturityDate: "", ...extra });
  const created = await investorAction(robério, "createInvestmentAction", pastContract({ contractNumber: "PV-4" }));
  assert.equal(created?.ok, true, JSON.stringify(created));
  ids.edited = created.id;
  const entry = await action(robério, "registerInvestmentEntryAction", { investmentId: ids.edited, amountCents: "2000000", enteredOn: RECEIVED, confirm: "1", confirmBeforeCycle: "1", requestId: requestId() });
  assert.equal(entry?.ok, true, JSON.stringify(entry));
  const firstItem = await one(`select id from investment_schedule_item where investment_id = '${ids.edited}' order by due_date limit 1`);
  const paid = await action(robério, "registerInvestmentPaymentAction", { scheduleItemId: firstItem, kind: "YIELD", amount: "600,00", paidOn: TODAY, method: "PIX", reference: "", notes: "", requestId: requestId() });
  assert.equal(paid?.ok, true, JSON.stringify(paid));
  const payments = await admin(`select row(p.*)::text x from investment_payment p where investment_id = '${ids.edited}'`);
  const capital = await available("ten_roberio");
  // Linhas que não seguem o contrato (simuladas no banco) + pagamento: a edição de dados não refaz e avisa; o botão recusa.
  await admin(`update investment_schedule_item set due_date = due_date + interval '1 day' where investment_id = '${ids.edited}' and id <> '${firstItem}'`);
  const changed = await datesOf(ids.edited);
  const edit = await investorAction(robério, "updateInvestmentAction", { investmentId: ids.edited, ...pastContract({ status: "ACTIVE", installmentCount: "11", termCount: "11" }) });
  assert.equal(edit?.ok, true, JSON.stringify(edit));
  assert.match(edit.message, /há pagamentos registrados: as linhas não foram alteradas/);
  assert.deepEqual(await datesOf(ids.edited), changed);
  const html = await fetch(`${BASE}/investidores/investimentos/${ids.edited}`, { headers: { cookie: robério } }).then((r) => r.text());
  const version = html.match(/name="seen" value="([^"]+)"/)?.[1] ?? "";
  assert.match(text(html), /Há pagamentos registrados neste contrato/);
  assert.match((await investorAction(robério, "rebuildInvestmentScheduleFromContractAction", { investmentId: ids.edited, seen: version }))?.error ?? "", /pagamentos registrados|mudou desde/);
  assert.deepEqual(await datesOf(ids.edited), changed);
  assert.deepEqual(await admin(`select row(p.*)::text x from investment_payment p where investment_id = '${ids.edited}'`), payments, "pagamento não duplicado nem alterado");
  assert.equal(await available("ten_roberio"), capital);
  // Outra carteira: não vê e não refaz.
  fernando = await login("fernando@teste.local");
  assert.notEqual((await page(fernando, `/investidores/investimentos/${ids.contract}`)).status, 200);
  const forged = await investorAction(fernando, "rebuildInvestmentScheduleFromContractAction", { investmentId: ids.contract, seen: "" });
  assert.equal(forged?.ok, false);
  assert.match(forged.error, /não encontrado/);
  assert.deepEqual(await datesOf(ids.contract), expected);
});

test("PV5. Pagamento parcial: a parcela paga fica com a data original; as demais são alinhadas no próprio registro", async () => {
  const pastStart = daysAgo(10), pastDay = pastStart.slice(8, 10);
  const terms = contract(ids.investor, { startDate: pastStart, dueDay: pastDay, maturityDate: "", investedOn: RECEIVED });
  const created = await investorAction(robério, "createInvestmentAction", { ...terms, contractNumber: "PV-5" });
  assert.equal(created?.ok, true, JSON.stringify(created));
  const contractId = created.id;
  assert.equal((await action(robério, "registerInvestmentEntryAction", { investmentId: contractId, amountCents: "2000000", enteredOn: RECEIVED, confirm: "1", confirmBeforeCycle: "1", requestId: requestId() }))?.ok, true);
  const firstItem = await one(`select id from investment_schedule_item where investment_id = '${contractId}' order by due_date limit 1`);
  assert.equal((await action(robério, "registerInvestmentPaymentAction", { scheduleItemId: firstItem, kind: "YIELD", amount: "300,00", paidOn: TODAY, method: "PIX", reference: "", notes: "", requestId: requestId() }))?.ok, true);
  const expectedDates = await datesOf(contractId);
  const payments = await admin(`select row(p.*)::text x from investment_payment p where investment_id = '${contractId}' order by id`);
  const capital = await available("ten_roberio");
  const idsBefore = (await admin(`select string_agg(id, ',' order by number) x from investment_schedule_item where investment_id = '${contractId}'`))[0].x;
  // Cronograma antigo: todas as linhas 2 dias antes (inclusive a paga parcialmente).
  await admin(`update investment_schedule_item set due_date = due_date - 2 where investment_id = '${contractId}'`);
  const html = await fetch(`${BASE}/investidores/investimentos/${contractId}`, { headers: { cookie: robério } }).then((r) => r.text());
  assert.match(text(html), /1 parcela já paga mantém a data original/);
  const version = html.match(/name="seen" value="([^"]+)"/)?.[1];
  assert.ok(version);
  const result = await investorAction(robério, "rebuildInvestmentScheduleFromContractAction", { investmentId: contractId, seen: version });
  assert.equal(result?.ok, true, JSON.stringify(result));
  assert.match(result.message, /11 datas alteradas\. 1 parcela já paga ficou com a data original/);
  const now = await datesOf(contractId);
  assert.notEqual(now[0], expectedDates[0], "parcela paga parcialmente não muda de data");
  assert.deepEqual(now.slice(1), expectedDates.slice(1), "demais alinhadas ao contrato");
  assert.equal((await admin(`select string_agg(id, ',' order by number) x from investment_schedule_item where investment_id = '${contractId}'`))[0].x, idsBefore, "mesmos registros");
  assert.deepEqual(await admin(`select row(p.*)::text x from investment_payment p where investment_id = '${contractId}' order by id`), payments, "pagamento intacto");
  assert.equal(await available("ten_roberio"), capital, "capital intacto");
  // Repetir: só a paga diverge → nada a gravar.
  const html2 = await fetch(`${BASE}/investidores/investimentos/${contractId}`, { headers: { cookie: robério } }).then((r) => r.text());
  const again = await investorAction(robério, "rebuildInvestmentScheduleFromContractAction", { investmentId: contractId, seen: html2.match(/name="seen" value="([^"]+)"/)?.[1] ?? "" });
  assert.equal(again?.ok, false);
  assert.deepEqual(await datesOf(contractId), now);
});
