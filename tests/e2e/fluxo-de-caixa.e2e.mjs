// Fluxo de caixa por banco, de ponta a ponta (HTTP + banco + navegador):
//   * cadastro do banco, lançamentos, correção, exclusão e conferência do saldo pela tela, no desktop e no celular;
//   * envio repetido e simultâneo gravam uma vez; valores e datas inválidos não gravam; auditoria sem a descrição;
//   * outra carteira não vê, não lança, não altera e não exclui; nada financeiro da carteira muda.
// Só em ambiente LOCAL e DESCARTÁVEL, com os dados fictícios ten_fernando (A) e ten_roberio (B).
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
const SHOTS = process.env.E2E_SCREENSHOTS;
if (SHOTS) mkdirSync(SHOTS, { recursive: true });
const browser = await chromium.launch(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {});
after(async () => { await browser.close(); await sql.end(); });

const TODAY = new Intl.DateTimeFormat("en-CA", { timeZone: "America/Sao_Paulo", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());
const day = (offset) => { const date = new Date(`${TODAY}T00:00:00Z`); date.setUTCDate(date.getUTCDate() + offset); return date.toISOString().slice(0, 10); };
const br = (iso) => iso.split("-").reverse().join("/");
let lastLogin = 0;
async function login(email) {
  const wait = 11_000 - (Date.now() - lastLogin);
  if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));
  lastLogin = Date.now();
  const response = await fetch(`${BASE}/api/auth/sign-in/email`, { method: "POST", headers: { "content-type": "application/json", origin: BASE }, body: JSON.stringify({ email, password: process.env.E2E_PASSWORD ?? "Senha-Teste-Local-123" }) });
  assert.equal(response.status, 200, `login de ${email}`);
  return response.headers.getSetCookie().map((cookie) => cookie.split(";")[0]).join("; ");
}
async function action(cookie, name, fields) {
  const form = new FormData();
  for (const [key, value] of Object.entries(fields)) form.append(`_1_${key}`, value);
  form.append("0", '["$K1"]');
  const response = await fetch(`${BASE}/fluxo-de-caixa`, { method: "POST", redirect: "manual", headers: { cookie, "next-action": actionId(name), accept: "text/x-component", origin: BASE }, body: form });
  const result = (await response.text()).match(/^1:(\{.*\})$/m)?.[1];
  return result ? JSON.parse(result) : null;
}
async function open(cookie, path, mobile = false) {
  const context = await browser.newContext({ viewport: mobile ? { width: 390, height: 844 } : { width: 1440, height: 900 }, deviceScaleFactor: 2, locale: "pt-BR", extraHTTPHeaders: { cookie } });
  const page = await context.newPage();
  await page.goto(`${BASE}${path}`, { waitUntil: "networkidle" });
  return page;
}
const shot = async (page, name) => { if (SHOTS) await page.screenshot({ path: `${SHOTS}/${name}.png`, fullPage: true }); };
const count = (table, where = "true") => one(`select count(*)::int from ${table} where ${where}`);
const bankHash = () => one(`select md5(coalesce(string_agg(x, '|' order by x), '')) from (select row(a.*)::text x from bank_account a union all select row(e.*)::text from bank_entry e) t`);
// Tudo que é da carteira: não pode mudar com o Fluxo de caixa.
const walletHash = () => one(`select md5(string_agg(x, '|' order by x)) from (select 'p'||row(p.*)::text x from payment p union all select 'm'||row(m.*)::text from capital_movement m
  union all select 'o'||row(o.*)::text from loan_operation o union all select 'w'||row(w.*)::text from wallet w) t`);
const balance = (page, value) => page.locator(".metric-card", { hasText: "Saldo atual no sistema" }).locator(".metric-value", { hasText: value }).waitFor();

let fernando, roberio, walletBefore, accountId;
const opening = day(-10);
const entry = (fields = {}) => ({ accountId, direction: "IN", amount: "100,00", occurredAt: day(-3), description: "Teste", requestId: crypto.randomUUID(), ...fields });

test("pela tela: cadastra o Itaú, lança entrada e saída e o saldo confere", async () => {
  fernando = await login("fernando@teste.local"); roberio = await login("roberio@teste.local");
  walletBefore = await walletHash();
  const page = await open(fernando, "/financeiro");
  await page.getByRole("link", { name: "Fluxo de caixa", exact: true }).click();
  await page.waitForURL("**/fluxo-de-caixa");
  await shot(page, "1-cadastrar-banco");
  await page.getByLabel("Nome do banco").fill("Itaú");
  await page.getByLabel("Saldo inicial (R$)").fill("1000");
  await page.getByLabel("Data do saldo inicial").fill(br(opening));
  await page.keyboard.press("Escape");
  await page.getByRole("button", { name: "Cadastrar banco" }).click();
  await balance(page, "1.000,00");
  accountId = await one(`select id from bank_account where tenant_id = 'ten_fernando'`);

  await page.getByRole("button", { name: "Novo lançamento" }).click();
  const form = page.getByRole("region", { name: "Novo lançamento" });
  await form.getByLabel("Data", { exact: true }).fill(br(day(-5)));
  await page.keyboard.press("Escape");
  await form.getByLabel("Valor (R$)").fill("2500,50");
  await form.getByLabel("Descrição").fill("PIX recebido Maria");
  await form.getByRole("button", { name: "Lançar" }).click();
  await balance(page, "3.500,50");
  // O formulário continua aberto, limpo e com a mesma data, para o próximo lançamento.
  assert.equal(await form.getByLabel("Valor (R$)").inputValue(), "");
  assert.equal(await form.getByLabel("Data", { exact: true }).inputValue(), br(day(-5)));
  await form.getByLabel("Tipo").selectOption("OUT");
  await form.getByLabel("Valor (R$)").fill("500,50");
  await form.getByLabel("Descrição").fill("PIX enviado aluguel");
  await form.getByRole("button", { name: "Lançar" }).click();
  await balance(page, "3.000,00");

  const check = page.getByRole("region", { name: "Conferir saldo com o banco" });
  await check.getByLabel("Saldo no banco (R$)").fill("2.900,00");
  await check.getByText("Diferença de R$ 100,00: o banco tem menos").waitFor();
  await check.getByLabel("Saldo no banco (R$)").fill("3.000,00");
  await check.getByText("Saldo confere").waitFor();
  await page.goto(`${BASE}/fluxo-de-caixa?de=${opening}&ate=${TODAY}`, { waitUntil: "networkidle" });
  assert.equal(await page.getByRole("table", { name: "Lançamentos do banco" }).locator("tbody tr").count(), 2);
  await shot(page, "2-extrato-desktop");
  await page.context().close();
});

test("editar e excluir pela tela recalculam o saldo", async () => {
  const page = await open(fernando, `/fluxo-de-caixa?de=${opening}&ate=${TODAY}`);
  await page.locator("tr", { hasText: "aluguel" }).getByRole("button", { name: "Editar" }).click();
  const form = page.getByRole("region", { name: "Editar lançamento" });
  await form.getByLabel("Valor (R$)").fill("600,50");
  await form.getByRole("button", { name: "Salvar lançamento" }).click();
  await balance(page, "2.900,00");
  await page.locator("tr", { hasText: "Maria" }).getByRole("button", { name: "Excluir" }).click();
  await page.getByRole("alertdialog").getByRole("button", { name: "Excluir", exact: true }).click();
  await balance(page, "399,50");
  await page.context().close();
  assert.equal(await count("bank_entry"), 1);
});

test("repetido e simultâneo gravam uma vez; inválidos não gravam", async () => {
  const same = entry();
  const results = await Promise.all([action(fernando, "saveBankEntryAction", same), action(fernando, "saveBankEntryAction", same)]);
  assert.deepEqual(results.map((result) => result?.ok), [true, true]);
  assert.equal(await count("bank_entry"), 2);
  const before = await bankHash();
  assert.equal((await action(fernando, "saveBankEntryAction", { ...same, amount: "1,00" })).ok, false);
  for (const change of [{ amount: "0" }, { amount: "-5" }, { direction: "X" }, { occurredAt: day(-11) }, { occurredAt: day(1) }, { description: " " }, { requestId: "x" }]) {
    assert.equal((await action(fernando, "saveBankEntryAction", entry(change))).ok, false, JSON.stringify(change));
  }
  assert.equal((await action(fernando, "saveBankAccountAction", { name: "ITAÚ", openingBalance: "0", openingDate: opening })).ok, false, "nome repetido");
  assert.equal((await action(fernando, "saveBankAccountAction", { accountId, name: "Itaú", openingBalance: "0", openingDate: TODAY })).ok, false, "data depois do 1º lançamento");
  assert.equal((await action(fernando, "deleteBankAccountAction", { accountId })).ok, false, "banco com lançamentos");
  assert.equal(await bankHash(), before);
});

test("isolamento: outra carteira não vê, não lança, não altera e não exclui", async () => {
  const before = await bankHash();
  const entryId = await one(`select id from bank_entry limit 1`);
  for (const [name, fields] of [
    ["saveBankEntryAction", entry()], ["saveBankEntryAction", { ...entry(), entryId }], ["deleteBankEntryAction", { entryId }],
    ["saveBankAccountAction", { accountId, name: "Invasão", openingBalance: "0", openingDate: opening }], ["deleteBankAccountAction", { accountId }],
  ]) assert.equal((await action(roberio, name, fields))?.ok, false, name);
  assert.equal(await bankHash(), before);
  const html = await (await fetch(`${BASE}/fluxo-de-caixa?conta=${accountId}`, { headers: { cookie: roberio } })).text();
  assert.ok(!html.includes("aluguel"));
  assert.ok(html.includes("Cadastrar banco") && !html.includes("Novo lançamento"), "sem nenhum banco para a outra carteira");
  const anonymous = await fetch(`${BASE}/fluxo-de-caixa`, { redirect: "manual" });
  assert.ok(!(await anonymous.text()).includes("aluguel"));
  // A outra carteira pode ter o seu próprio Itaú.
  assert.equal((await action(roberio, "saveBankAccountAction", { name: "Itaú", openingBalance: "-50,00", openingDate: opening })).ok, true);
  // O banco também recusa lançamento de um tenant na conta do outro.
  await assert.rejects(admin(`insert into bank_entry(id, tenant_id, bank_account_id, direction, amount_cents, occurred_at, description, idempotency_key) values ('x', 'ten_roberio', '${accountId}', 'IN', 1, '${TODAY}', 'x', 'x')`), /bank_entry_account_same_tenant_fk/);
});

test("celular sem rolagem lateral; auditoria sem a descrição; nada da carteira mudou", async () => {
  const mobile = await open(fernando, `/fluxo-de-caixa?de=${opening}&ate=${TODAY}`, true);
  assert.equal(await mobile.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true, "sem rolagem lateral");
  await shot(mobile, "3-extrato-celular");
  await mobile.context().close();
  const logs = await admin(`select action, row(l.*)::text as line from admin_audit_log l where tenant_id = 'ten_fernando' and entity in ('bank_account', 'bank_entry')`);
  assert.deepEqual(logs.map((log) => log.action).sort(), ["BANK_ACCOUNT_CREATED", "BANK_ENTRY_CREATED", "BANK_ENTRY_CREATED", "BANK_ENTRY_CREATED", "BANK_ENTRY_DELETED", "BANK_ENTRY_UPDATED"]);
  assert.ok(logs.every((log) => !/Maria|aluguel/.test(log.line)));
  assert.equal(await walletHash(), walletBefore);
});
