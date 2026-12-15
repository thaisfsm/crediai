// Converter para juros (Histórico de pagamentos), de ponta a ponta (HTTP + banco + navegador). Caso de 15/12/2026: R$ 400 e
// R$ 200 lançados como "Amortização do principal" que eram juros, convertidos em qualquer ordem (não só o mais recente).
//   * mesmo pagamento (id, valor, data, observação); só a classificação muda, com reclassificação auditada (antes no motivo);
//   * capital e outros tenants intactos; recusas sem gravar; envios simultâneos gravam uma vez; tela no desktop e no celular.
// Só em ambiente LOCAL e DESCARTÁVEL, com os dados fictícios ten_roberio (A) e ten_fernando (B).
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, readFileSync } from "node:fs";
import postgres from "postgres";

const BASE = process.env.E2E_BASE_URL ?? "http://localhost:3000";
if (!/^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(BASE)) throw new Error("Teste destrutivo: só roda em localhost.");
const databaseUrl = process.env.E2E_DATABASE_URL;
if (!databaseUrl || !/@(localhost|127\.0\.0\.1)[:/]/.test(databaseUrl)) throw new Error("E2E_DATABASE_URL precisa apontar para um banco local.");
const { chromium } = await import(process.env.PLAYWRIGHT_MODULE ?? "playwright");
const sql = postgres(databaseUrl, { max: 1, onnotice: () => {} });
const admin = async (query) => sql.begin(async (tx) => { await tx`select set_config('app.crediai_role', 'SUPER_ADMIN', true)`; return tx.unsafe(query); });
const one = async (query) => Object.values((await admin(query))[0] ?? {})[0];
const manifest = JSON.parse(readFileSync(".next/server/server-reference-manifest.json", "utf8")).node;
const actionId = (name) => Object.entries(manifest).find(([, value]) => value.exportedName === name)?.[0] ?? assert.fail(`ação ${name} não encontrada no build`);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const SHOTS = process.env.E2E_SCREENSHOTS;
if (SHOTS) mkdirSync(SHOTS, { recursive: true });
const browser = await chromium.launch(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {});
after(async () => { await browser.close(); await sql.end(); });

const TODAY = new Intl.DateTimeFormat("en-CA", { timeZone: "America/Sao_Paulo", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());
const day = (offset) => { const date = new Date(`${TODAY}T00:00:00Z`); date.setUTCDate(date.getUTCDate() + offset); return date.toISOString().slice(0, 10); };

let lastLogin = 0;
const spaced = async () => { const wait = 11_000 - (Date.now() - lastLogin); if (wait > 0) await sleep(wait); lastLogin = Date.now(); };
async function login(email) {
  await spaced();
  const response = await fetch(`${BASE}/api/auth/sign-in/email`, { method: "POST", headers: { "content-type": "application/json", origin: BASE }, body: JSON.stringify({ email, password: process.env.E2E_PASSWORD ?? "Senha-Teste-Local-123" }) });
  assert.equal(response.status, 200, `login de ${email}`);
  return response.headers.getSetCookie().map((cookie) => cookie.split(";")[0]).join("; ");
}
async function action(cookie, name, fields) {
  const form = new FormData();
  for (const [key, value] of Object.entries(fields)) form.append(`_1_${key}`, value);
  form.append("0", '["$K1"]');
  const response = await fetch(`${BASE}/`, { method: "POST", headers: { cookie, "next-action": actionId(name), accept: "text/x-component", origin: BASE }, body: form });
  const result = (await response.text()).match(/^1:(\{.*\})$/m)?.[1];
  return result ? JSON.parse(result) : null;
}
const dataHash = () => one(`select md5(string_agg(x, '|' order by x)) from (select 'o'||row(o.*)::text x from loan_operation o union all select 'p'||row(p.*)::text from payment p
  union all select 'r'||row(r.*)::text from loan_renewal r union all select 'm'||row(m.*)::text from capital_movement m) t`);
const otherTenants = () => one(`select md5(string_agg(x, '|' order by x)) from (select 'o'||row(o.*)::text x from loan_operation o where tenant_id <> 'ten_roberio'
  union all select 'p'||row(p.*)::text from payment p where tenant_id <> 'ten_roberio' union all select 'r'||row(r.*)::text from loan_renewal r where tenant_id <> 'ten_roberio') t`);
const capitalHash = () => one(`select md5(coalesce(string_agg(row(m.*)::text, '|' order by m.id), '')) from capital_movement m`);
const paymentsSum = async () => Number(await one(`select sum(amount_cents) from payment where tenant_id = 'ten_roberio'`));

let robério, fernando, othersBefore;
const createSingle = async (clientId) => {
  const created = await action(robério, "createOperationAction", { clientId, modality: "SINGLE", frequency: "MONTHLY", principal: "2.000,00", rate: "30", loanDate: day(-35), dueDate: day(-5) });
  assert.equal(created?.ok, true, JSON.stringify(created));
  return one(`select id from loan_operation where client_id = '${clientId}'`);
};
const amortize = async (operationId, paidAt, amount) => {
  const result = await action(robério, "registerPaymentAction", { operationId, paidAt, paymentMode: "PRINCIPAL_AMORTIZATION", amount });
  assert.equal(result?.ok, true, JSON.stringify(result));
  return one(`select id from payment where operation_id = '${operationId}' order by created_at desc limit 1`);
};
const convert = (paymentId, who = robério, confirm = "yes") => action(who, "convertPaymentToInterestAction", { paymentId, ...(confirm ? { confirm } : {}) });
const row = (paymentId) => admin(`select id, amount_cents::int a, paid_at::text d, notes, payment_mode m, allocation_order o, interest_period_number p from payment where id = '${paymentId}'`).then((r) => r[0]);
const addClient = (id, name) => admin(`insert into client(id, tenant_id, name) values ('${id}', 'ten_roberio', '${name}')`);

test("preparação: R$ 2.000 a 30% com R$ 400 e R$ 200 lançados como amortização do principal", async () => {
  await admin(`update wallet set initial_capital_cents = 4000000, created_at = now() - interval '2000 days', cycle_started_at = now() - interval '2000 days' where tenant_id = 'ten_roberio'`);
  await addClient("c_e2e_cj_a", "Converter Juros A"); await addClient("c_e2e_cj_b", "Converter Juros B");
  robério = await login("roberio@teste.local");
  fernando = await login("fernando@teste.local");
  othersBefore = await otherTenants();
});

let opA, p400, p200;
test("CJE1. recusas sem gravar: sem confirmação e outro tenant", async () => {
  opA = await createSingle("c_e2e_cj_a");
  p400 = await amortize(opA, day(-4), "400,00"); p200 = await amortize(opA, day(-1), "200,00");
  const hash = await dataHash();
  const noConfirm = await convert(p400, robério, null);
  assert.equal(noConfirm?.ok, false); assert.match(noConfirm.error, /Confirme/);
  const other = await convert(p400, fernando);
  assert.equal(other?.ok, false); assert.match(other.error, /não encontrado/);
  assert.equal(await dataHash(), hash, "nada gravado");
});

test("CJE2. o de R$ 400 (não é o mais recente) vira juros: mesmo pagamento, reclassificação com o antes, auditoria, capital intacto", async () => {
  const before = await row(p400), capital = await capitalHash(), sum = await paymentsSum();
  const result = await convert(p400);
  assert.equal(result?.ok, true, JSON.stringify(result));
  assert.match(result.message, /convertido para juros \(R\$\s?400,00\)\. Principal em aberto: R\$\s?1\.800,00\. Saldo em aberto: R\$\s?2\.000,00/);
  const after = await row(p400);
  assert.deepEqual([after.id, after.a, after.d, after.notes, after.p], [before.id, before.a, before.d, before.notes, null]);
  assert.deepEqual([before.m, after.m, after.o], ["PRINCIPAL_AMORTIZATION", "MANUAL", "INTEREST_FIRST"]);
  const [rec] = await admin(`select previous_mode a, new_mode b, new_allocation_order c, reason r, authorized_by e from payment_reclassification where payment_id = '${p400}'`);
  assert.deepEqual([rec.a, rec.b, rec.c, rec.e], ["PRINCIPAL_AMORTIZATION", "MANUAL", "INTEREST_FIRST", "Robério Santos"]);
  assert.match(rec.r, /R\$\s?400,00 em .*antes Amortização do principal \(juros R\$\s?0,00, principal R\$\s?400,00\), depois juros R\$\s?400,00, principal R\$\s?0,00/);
  assert.equal(await one(`select count(*)::int from admin_audit_log where action = 'PAYMENT_CONVERTED_TO_INTEREST' and entity_id = '${opA}' and after->>'paymentId' = '${p400}'`), 1);
  assert.equal(await one(`select count(*)::int from loan_renewal where operation_id = '${opA}'`), 0, "sem renovação gravada");
  assert.equal(await capitalHash(), capital, "capital: nenhum lançamento novo"); assert.equal(await paymentsSum(), sum, "nenhum centavo a mais ou a menos");
  assert.equal((await row(p200)).m, "PRINCIPAL_AMORTIZATION", "o outro recebimento não muda");
});

test("CJE3. o de R$ 200 também: depois nenhum dos dois converte de novo; outros tenants intactos", async () => {
  const result = await convert(p200);
  assert.equal(result?.ok, true, JSON.stringify(result));
  assert.match(result.message, /Principal em aberto: R\$\s?2\.000,00/);
  for (const id of [p400, p200]) { const again = await convert(id); assert.equal(again?.ok, false); assert.match(again.error, /já está todo como juros/); }
  assert.equal(await one(`select count(*)::int from payment_reclassification where payment_id in ('${p400}', '${p200}')`), 2);
  assert.equal(await otherTenants(), othersBefore, "outros tenants intactos");
});

test("CJE4. envios simultâneos gravam uma conversão só", async () => {
  const opB = await createSingle("c_e2e_cj_b");
  const pB = await amortize(opB, day(-2), "300,00");
  const results = await Promise.all([1, 2, 3].map(() => convert(pB)));
  assert.equal(results.filter((r) => r?.ok).length, 1, JSON.stringify(results));
  assert.equal(await one(`select count(*)::int from payment_reclassification where payment_id = '${pB}'`), 1);
});

test("CJE5. tela: botão Converter para juros em cada recebimento do histórico, prévia, confirmação e histórico (desktop e celular)", async () => {
  await addClient("c_e2e_cj_t", "Converter Juros Tela");
  const opT = await createSingle("c_e2e_cj_t");
  await amortize(opT, day(-4), "400,00"); await amortize(opT, day(-1), "200,00");
  for (const [name, viewport, value] of [["desktop", { width: 1366, height: 900 }, "400,00"], ["celular", { width: 390, height: 844 }, "200,00"]]) {
    const context = await browser.newContext({ viewport });
    const page = await context.newPage();
    await spaced();
    await page.goto(`${BASE}/login`);
    await page.getByLabel("E-mail").fill("roberio@teste.local");
    await page.getByLabel("Senha").fill(process.env.E2E_PASSWORD ?? "Senha-Teste-Local-123");
    await page.getByRole("button", { name: /Entrar/ }).click();
    await page.waitForURL((url) => !url.pathname.startsWith("/login"), { timeout: 20_000 });
    const panel = await panelOf(page, "Converter Juros Tela");
    const item = panel.locator(".payment-history li", { hasText: `R$ ${value}` }).first();
    await item.getByRole("button", { name: "Converter para juros" }).click();
    const form = item.getByTestId("convert-interest-form");
    await form.waitFor();
    const text = (await form.textContent()).replace(/\s/g, " ");
    assert.match(text, /hoje: Amortização do principal/);
    assert.match(text, name === "desktop" ? /Principal em aberto após\s?R\$\s?1\.800,00/ : /Principal em aberto após\s?R\$\s?2\.000,00/);
    assert.equal(await form.getByRole("button", { name: "Converter para juros" }).isDisabled(), true, "só com confirmação");
    await form.getByRole("checkbox").check();
    await form.scrollIntoViewIfNeeded();
    if (SHOTS) await page.screenshot({ path: `${SHOTS}/converter-para-juros-previa-${name}.png`, fullPage: false });
    await form.getByRole("button", { name: "Converter para juros" }).click();
    await item.getByTestId("payment-reclassification").waitFor({ timeout: 20_000 });
    assert.match(await item.textContent(), /Pagamento de juros|Juros \/ Renovação/);
    assert.equal(await item.getByRole("button", { name: "Converter para juros" }).count(), 0, "depois de convertido o botão some");
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
    assert.ok(overflow <= 1, `sem rolagem lateral (${overflow})`);
    await item.scrollIntoViewIfNeeded();
    if (SHOTS) await page.screenshot({ path: `${SHOTS}/converter-para-juros-historico-${name}.png`, fullPage: false });
    await context.close();
  }
  assert.equal(await one(`select count(*)::int from payment where operation_id = (select id from loan_operation where client_id = 'c_e2e_cj_t') and payment_mode = 'MANUAL' and allocation_order = 'INTEREST_FIRST'`), 2);
});

test("CJE6. banco (papel sem BYPASSRLS): a carteira só grava reclassificação dos próprios pagamentos", async () => {
  const appUrl = databaseUrl.replace(/\/\/[^@]+@/, "//crediai_app:app_local_pw@");
  const app = postgres(appUrl, { max: 1, onnotice: () => {} });
  try {
    const insert = (tenant) => app.begin(async (tx) => {
      await tx`select set_config('app.crediai_role', 'TENANT_USER', true), set_config('app.tenant_id', ${tenant}, true)`;
      await tx.unsafe(`insert into payment_reclassification(id, tenant_id, payment_id, previous_mode, new_mode, reason, authorized_by) values ('rec_cj6_${tenant}', 'ten_roberio', '${p400}', 'MANUAL', 'MANUAL', 'teste de política da carteira', 'teste')`);
    });
    await assert.rejects(insert("ten_fernando"), /row-level security|política|policy/, "outro tenant não grava");
    await insert("ten_roberio");
    assert.equal(await one(`select count(*)::int from payment_reclassification where id = 'rec_cj6_ten_roberio'`), 1);
  } finally { await app.end(); }
});

const panelOf = async (page, client) => {
  await page.goto(`${BASE}/?tela=cobrancas`);
  await page.locator("main .table-panel table.data-table > tbody > tr", { hasText: client }).getByRole("button", { name: "Registrar pagamento" }).click();
  const panel = page.getByRole("dialog", { name: `Pagamentos de ${client}` });
  await panel.waitFor();
  return panel;
};
