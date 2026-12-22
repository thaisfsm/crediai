// Inadimplentes, de ponta a ponta (HTTP + banco + navegador): o contrato sai dos totais da carteira e fica na tela Inadimplentes.
//   * só a data da transferência muda (pagamentos, renovações e capital intactos), com auditoria; repetido e simultâneo gravam uma vez;
//   * outra carteira não transfere nem devolve; pagamento em Inadimplentes funciona; volta para a carteira; desktop e celular.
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
  const response = await fetch(`${BASE}/`, { method: "POST", headers: { cookie, "next-action": actionId(name), accept: "text/x-component", origin: BASE }, body: form });
  const result = (await response.text()).match(/^1:(\{.*\})$/m)?.[1];
  return result ? JSON.parse(result) : null;
}
const move = (cookie, delinquent, operationId = "op_will") => action(cookie, "setOperationDelinquentAction", { operationId, delinquent });
const delinquentOn = () => one(`select delinquent_on::text from loan_operation where id = 'op_will'`);
// Tudo que não pode mudar com a transferência: dinheiro, pagamentos, renovações e os termos de todos os contratos.
const moneyHash = () => one(`select md5(string_agg(x, '|' order by x)) from (select 'p'||row(p.*)::text x from payment p union all select 'm'||row(m.*)::text from capital_movement m
  union all select 'r'||row(r.*)::text from loan_renewal r union all select 'o'||(to_jsonb(o) - 'delinquent_on' - 'updated_at')::text from loan_operation o) t`);
const audits = () => one(`select count(*)::int from admin_audit_log where entity_id = 'op_will' and action in ('OPERATION_MARKED_DELINQUENT', 'OPERATION_RETURNED_TO_PORTFOLIO')`);

async function open(cookie, path, mobile = false) {
  const context = await browser.newContext({ viewport: mobile ? { width: 390, height: 844 } : { width: 1440, height: 900 }, locale: "pt-BR", extraHTTPHeaders: { cookie } });
  const page = await context.newPage();
  await page.goto(`${BASE}${path}`, { waitUntil: "networkidle" });
  return page;
}
const shot = async (page, name) => { if (SHOTS) await page.screenshot({ path: `${SHOTS}/${name}.png`, fullPage: true }); };
const cents = (text) => Number(text.replace(/\D/g, ""));
async function cards(cookie) {
  const page = await open(cookie, "/");
  const values = [];
  for (const label of ["Capital disponível", "Principal emprestado", "Total a receber", "Juros previstos"]) values.push(cents(await page.locator(`a.metric-card[aria-label^="${label}"] .metric-value`).innerText()));
  await page.context().close();
  return values;
}

let fernando, roberio, before, moneyBefore;
test("isolamento e recusas: outra carteira, valor inválido e contrato quitado não gravam nada", async () => {
  fernando = await login("fernando@teste.local"); roberio = await login("roberio@teste.local");
  await admin(`insert into account_manager(id, tenant_id, name, commission_bps) values ('mgr_inad', 'ten_fernando', 'Gerente Teste', 1000)`);
  before = await cards(fernando); moneyBefore = await moneyHash();
  assert.equal((await move(roberio, "yes")).ok, false);
  assert.equal((await move(fernando, "talvez")).ok, false);
  assert.equal((await move(fernando, "no")).ok, false);
  assert.equal((await move(fernando, "yes", "op_thais_open")).ok, false);
  assert.equal(await delinquentOn(), null);
  assert.equal(await audits(), 0);
});

test("pela tela: o botão transfere, os cards caem pelo valor exato e o capital disponível não muda", async () => {
  const page = await open(fernando, "/?tela=cobrancas");
  const row = page.locator("tr", { hasText: "Willian Teste" });
  await shot(page, "cobrancas-com-botao");
  await row.getByRole("button", { name: "Inadimplentes", exact: true }).click();
  await shot(page, "confirmacao");
  await page.getByRole("alertdialog").getByRole("button", { name: "Transferir", exact: true }).click();
  await row.waitFor({ state: "detached" });
  await page.getByRole("link", { name: "Inadimplentes", exact: true }).click();
  await page.locator("tr", { hasText: "Willian Teste" }).waitFor();
  await page.waitForTimeout(500);
  await shot(page, "inadimplentes-desktop");
  await page.context().close();
  const after = await cards(fernando);
  // 10 parcelas de R$ 1.600 com 5 pagas: faltam R$ 8.000 no total.
  assert.equal(after[0], before[0], "capital disponível");
  assert.equal(before[2] - after[2], 800_000, "total a receber");
  assert.equal(before[1] - after[1] + (before[3] - after[3]), 800_000, "principal + juros");
  assert.ok(before[1] > after[1] || before[3] > after[3]);
  assert.equal(await moneyHash(), moneyBefore);
  assert.equal(await audits(), 1);
});

test("repetido é recusado; outra carteira não devolve; na lista de Operações sai das Ativas", async () => {
  assert.equal((await move(fernando, "yes")).ok, false);
  assert.equal((await move(roberio, "no")).ok, false);
  assert.notEqual(await delinquentOn(), null);
  const page = await open(fernando, "/?tela=operacoes");
  assert.equal(await page.locator('section[aria-label="Lista de operações"] tbody tr', { hasText: "Willian Teste" }).count(), 0);
  await page.context().close();
  const mobile = await open(fernando, "/?tela=inadimplentes", true);
  assert.equal(await mobile.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true, "sem rolagem lateral");
  await shot(mobile, "inadimplentes-celular");
  await mobile.context().close();
});

test("pagamento em Inadimplentes entra no capital; a volta devolve o saldo restante à carteira", async () => {
  const paid = await action(fernando, "registerPaymentAction", { operationId: "op_will", amount: "1.600,00", paymentMode: "MANUAL" });
  assert.equal(paid?.ok, true, JSON.stringify(paid));
  const during = await cards(fernando);
  assert.equal(during[0], before[0] + 160_000);
  assert.equal(during[2], before[2] - 800_000);
  const results = await Promise.all([move(fernando, "no"), move(fernando, "no")]);
  assert.equal(results.filter((result) => result?.ok).length, 1, "simultâneos: só um grava");
  assert.equal(await delinquentOn(), null);
  assert.equal(await audits(), 2);
  const after = await cards(fernando);
  assert.equal(after[0], before[0] + 160_000);
  assert.equal(after[2], before[2] - 160_000);
});
