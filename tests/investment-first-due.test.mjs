import { test } from "node:test";
import assert from "node:assert/strict";
import { contractPaymentDates, contractScheduleItems, contractScheduleMismatch, contractScheduleMismatchText, scheduleTermsChanged } from "../src/lib/investors/rules.ts";
import { investmentPosition, scheduleLines } from "../src/lib/investors/position.ts";
import { buildObligations, payablesOverview } from "../src/lib/investors/payables.ts";
import { todayIso } from "../src/lib/finance/format.ts";

// Contrato do caso real (valores do Alan Kardec): contratação 13/11, dinheiro 18/11, início dos pagamentos 18/12, dia 18.
const alan = {
  startDate: "2026-12-18", maturityDate: "2027-11-18", dueDay: 18, paymentFrequency: "MONTHLY", installmentCount: 12, termCount: 12, termUnit: "MONTHS",
  yieldPaymentCents: 60000, amountCents: 2000000, redemptionRule: "AT_MATURITY", redemptionDays: null, contractedOn: "2026-11-13", investedOn: "2026-11-18",
};
// O cronograma que estava gravado (montado quando o início ainda era 13/11 e o dia 13).
const oldDates = ["2026-12-13", "2027-01-13", "2027-02-13", "2027-03-13", "2027-04-13", "2027-05-13", "2027-06-13", "2027-07-13", "2027-08-13", "2027-09-13", "2027-10-13", "2027-11-13"];
const oldItems = oldDates.map((dueDate, index) => ({ id: `ivs_${index}`, number: index + 1, dueDate, yieldCents: 60000, principalCents: index === 11 ? 2000000 : 0, description: null }));
const asItems = (values) => values.map((item, index) => ({ id: `new_${index}`, number: index + 1, description: null, ...item }));

test("FD1. Início dos pagamentos 18/12 (contrato de 13/11): 1º vencimento 18/12, nunca 13/12", () => {
  const items = contractScheduleItems(alan);
  assert.equal(items[0].dueDate, "2026-12-18");
  assert.ok(!items.some((item) => item.dueDate === "2026-12-13"), "13/12 não é vencimento");
  assert.ok(items.every((item) => item.dueDate >= alan.startDate), "nenhum vencimento antes do início");
  assert.ok(items.every((item) => item.dueDate > alan.contractedOn && item.dueDate > alan.investedOn), "contratação e recebimento não antecipam o 1º vencimento");
});

test("FD2. Mensais seguintes no dia 18, 12 parcelas, último em 18/11/2027 = vencimento do contrato", () => {
  const dates = contractScheduleItems(alan).map((item) => item.dueDate);
  assert.deepEqual(dates.slice(0, 3), ["2026-12-18", "2027-01-18", "2027-02-18"]);
  assert.equal(dates.length, 12);
  assert.ok(dates.every((date) => date.endsWith("-18")));
  assert.equal(dates.at(-1), "2027-11-18");
  assert.equal(dates.at(-1), alan.maturityDate);
  assert.deepEqual(contractPaymentDates(alan), dates, "PDF do contrato usa as mesmas datas");
  const items = contractScheduleItems(alan);
  assert.equal(items.reduce((total, item) => total + item.yieldCents, 0), 12 * 60000);
  assert.equal(items.reduce((total, item) => total + item.principalCents, 0), 2000000, "principal só uma vez, na última");
});

test("FD3. Antes de 18/12 nada vencido; depois de 18/12 sem pagamento vira vencido (datas puras, sem fuso)", () => {
  const items = asItems(contractScheduleItems(alan));
  for (const [today, overdue, next] of [["2026-12-13", 0, "2026-12-18"], ["2026-12-16", 0, "2026-12-18"], ["2026-12-18", 0, "2026-12-18"], ["2026-12-19", 1, "2026-12-18"], ["2027-01-19", 2, "2026-12-18"]]) {
    const lines = scheduleLines(items, [], "ACTIVE", today);
    const position = investmentPosition({ investment: { amountCents: 2000000, status: "ACTIVE", startDate: alan.startDate, maturityDate: alan.maturityDate }, lines, entryCents: null, priorContribution: false, today });
    assert.equal(position.overdueCount, overdue, `vencidas em ${today}`);
    assert.equal(position.nextDueDate, next);
    assert.equal(lines[0].status, overdue ? "VENCIDA" : "PREVISTA", `situação em ${today}`);
  }
  // "Hoje" é o dia de São Paulo: 18/12 às 23h30 em Brasília (02h30 UTC de 19/12) ainda é 18/12, não vencido.
  assert.equal(todayIso(new Date("2026-12-19T02:30:00Z")), "2026-12-18");
  assert.equal(todayIso(new Date("2026-12-19T03:00:00Z")), "2026-12-19");
});

test("FD4. Contas a pagar e indicadores usam as mesmas datas do cronograma corrigido", () => {
  const items = asItems(contractScheduleItems(alan)).map((item) => ({ ...item, investmentId: "ivt_a" }));
  const investments = [{ id: "ivt_a", investorId: "inv", investorName: "Investidor Teste", contractNumber: "X", status: "ACTIVE", startDate: alan.startDate, amountCents: 2000000,
    capitalEntryRule: "REQUIRED", hasEntry: true, hasPriorContribution: false, renewedFrom: null, originHasCapital: false, renewed: false, paymentMethod: "PIX" }];
  const before = buildObligations({ investments, items, payments: [], today: "2026-12-16" });
  assert.equal(before[0].dueDate, "2026-12-18");
  assert.equal(payablesOverview(before, "2026-12-16").overdueCount, 0, "16/12: nada vencido");
  const after = buildObligations({ investments, items, payments: [], today: "2026-12-19" });
  assert.equal(payablesOverview(after, "2026-12-19").overdueCount, 1, "19/12: rendimento de 18/12 vencido");
  // O cronograma antigo (dia 13) marcava vencido já em 16/12: é o erro que a correção elimina.
  const wrong = buildObligations({ investments, items: oldItems.map((item) => ({ ...item, investmentId: "ivt_a" })), payments: [], today: "2026-12-16" });
  assert.equal(payablesOverview(wrong, "2026-12-16").overdueCount, 1);
});

test("FD5. Cronograma gravado diferente do contrato é detectado; igual não", () => {
  const mismatch = contractScheduleMismatch(alan, oldItems);
  assert.ok(mismatch);
  assert.equal(mismatch.currentFirst, "2026-12-13");
  assert.equal(mismatch.expectedFirst, "2026-12-18");
  assert.equal(mismatch.expectedLast, "2027-11-18");
  assert.match(contractScheduleMismatchText(mismatch), /1º pagamento gravado é 13\/12\/2026, mas pelo contrato é 18\/12\/2026/);
  assert.equal(contractScheduleMismatch(alan, contractScheduleItems(alan)), null);
  assert.equal(contractScheduleMismatch(alan, []), null, "sem cronograma não há o que comparar");
  assert.equal(contractScheduleMismatch({ ...alan, yieldPaymentCents: null }, oldItems), null, "contrato incompleto não acusa divergência");
});

test("FD6. Outros contratos continuam iguais (início 13/05 dia 13; início 15/08 dia 25 com resgate em 15/07)", () => {
  const eder = { ...alan, startDate: "2026-05-13", maturityDate: "2027-04-13", dueDay: 13, yieldPaymentCents: 90000, amountCents: 3000000 };
  const dates = contractScheduleItems(eder).map((item) => item.dueDate);
  assert.equal(dates[0], "2026-05-13"); assert.equal(dates.at(-1), "2027-04-13"); assert.equal(dates.length, 12);
  const flex = { ...alan, startDate: "2026-08-15", maturityDate: "2027-07-15", dueDay: 25, yieldPaymentCents: 50000, amountCents: 1000000 };
  const items = contractScheduleItems(flex);
  assert.deepEqual(items.slice(0, 2).map((item) => item.dueDate), ["2026-08-15", "2026-09-25"], "1ª data livre (início), demais no dia combinado");
  assert.equal(items.filter((item) => item.yieldCents > 0).length, 12);
  assert.ok(items.some((item) => item.dueDate === "2027-07-15" && item.principalCents === 1000000), "principal na data do resgate");
  // Fim de mês: início 31/01, dia 31 → 28/02, 31/03.
  const endOfMonth = contractScheduleItems({ ...alan, startDate: "2027-01-31", dueDay: 31, maturityDate: null, installmentCount: 3 }).map((item) => item.dueDate);
  assert.deepEqual(endOfMonth, ["2027-01-31", "2027-02-28", "2027-03-31"]);
  // Trimestral: 4 pagamentos de 3 em 3 meses a partir do início.
  const quarterly = contractScheduleItems({ ...alan, paymentFrequency: "QUARTERLY", installmentCount: 4, maturityDate: "2027-09-18" }).map((item) => item.dueDate);
  assert.deepEqual(quarterly, ["2026-12-18", "2027-03-18", "2027-06-18", "2027-09-18"]);
});

test("FD7. Só mudanças de datas, quantidade, valores ou resgate refazem o cronograma", () => {
  const before = { ...alan, startDate: "2026-12-17", dueDay: 13, maturityDate: "2027-11-17", investedOn: "2026-11-17" };
  assert.equal(scheduleTermsChanged(before, alan), true);
  assert.equal(scheduleTermsChanged(alan, { ...alan, notes: "x", paymentMethod: "TRANSFER", investedOn: "2026-11-20" }), false, "observação, forma de pagamento e data do dinheiro não mexem no cronograma");
  assert.equal(scheduleTermsChanged(alan, { ...alan, installmentCount: 6 }), true);
});

test("FD8. Sincronização: mesmas linhas mudam só de data, no próprio registro (sem obrigação nova)", async () => {
  const { scheduleSyncPlan } = await import("../src/lib/investors/rules.ts");
  const plan = scheduleSyncPlan(alan, oldItems, new Set());
  assert.equal(plan.kind, "dates");
  assert.equal(plan.updates.length, 12);
  assert.deepEqual(plan.updates.map((update) => update.id), oldItems.map((item) => item.id), "mesmos ids, nenhuma linha nova");
  assert.deepEqual(plan.updates[0], { id: "ivs_0", from: "2026-12-13", to: "2026-12-18" });
  assert.equal(plan.updates.at(-1).to, "2027-11-18");
  // Depois de aplicado, nada mais a fazer (repetir não duplica nem muda).
  const applied = oldItems.map((item, index) => ({ ...item, dueDate: plan.updates[index].to }));
  assert.equal(scheduleSyncPlan(alan, applied, new Set()).kind, "none");
});

test("FD9. Parcelas pagas (total ou parcial) nunca mudam de data; só as sem pagamento são alinhadas", async () => {
  const { scheduleSyncPlan } = await import("../src/lib/investors/rules.ts");
  const plan = scheduleSyncPlan(alan, oldItems, new Set(["ivs_0", "ivs_1"]));
  assert.equal(plan.kind, "dates");
  assert.deepEqual(plan.blocked.map((item) => item.id), ["ivs_0", "ivs_1"]);
  assert.equal(plan.updates.length, 10);
  assert.ok(!plan.updates.some((update) => update.id === "ivs_0" || update.id === "ivs_1"));
});

test("FD10. Quantidade ou valores diferentes: substitui sem pagamento; com pagamento não mexe", async () => {
  const { scheduleSyncPlan } = await import("../src/lib/investors/rules.ts");
  const eleven = { ...alan, installmentCount: 11, maturityDate: "2027-10-18" };
  const replace = scheduleSyncPlan(eleven, oldItems, new Set());
  assert.equal(replace.kind, "replace");
  assert.equal(replace.items.length, 11);
  assert.equal(replace.items[0].dueDate, "2026-12-18");
  assert.equal(scheduleSyncPlan(eleven, oldItems, new Set(["ivs_3"])).kind, "manual");
  assert.equal(scheduleSyncPlan({ ...alan, yieldPaymentCents: 70000 }, oldItems, new Set(["ivs_0"])).kind, "manual", "valor diferente com pagamento");
});

test("FD11. Todas as periodicidades do módulo: 1º vencimento = início, seguintes pelo passo, ids preservados", async () => {
  const { scheduleSyncPlan } = await import("../src/lib/investors/rules.ts");
  const cases = [["MONTHLY", 12, 1], ["QUARTERLY", 4, 3], ["SEMIANNUAL", 2, 6], ["YEARLY", 2, 12]];
  for (const [frequency, count, step] of cases) {
    const contract = { ...alan, paymentFrequency: frequency, installmentCount: count, maturityDate: null };
    const expected = contractScheduleItems(contract);
    assert.equal(expected.length, count, frequency);
    assert.equal(expected[0].dueDate, "2026-12-18", `${frequency}: 1º vencimento no início`);
    const month = (iso) => Number(iso.slice(0, 4)) * 12 + Number(iso.slice(5, 7));
    expected.slice(1).forEach((item, index) => assert.equal(month(item.dueDate) - month(expected[index].dueDate), step, `${frequency}: passo`));
    const stale = expected.map((item, index) => ({ ...item, id: `x${index}`, number: index + 1, dueDate: item.dueDate.replace(/-18$/, "-13") }));
    const plan = scheduleSyncPlan(contract, stale, new Set());
    assert.equal(plan.kind, "dates", frequency);
    assert.deepEqual(plan.updates.map((update) => update.to), expected.map((item) => item.dueDate));
  }
  // Pagamento único no vencimento: uma data, a do vencimento do contrato.
  const single = contractScheduleItems({ ...alan, paymentFrequency: "AT_MATURITY", installmentCount: 1 });
  assert.deepEqual(single.map((item) => [item.dueDate, item.yieldCents, item.principalCents]), [["2027-11-18", 60000, 2000000]]);
});
