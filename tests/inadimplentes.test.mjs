import { test } from "node:test";
import assert from "node:assert/strict";
import { buildPortfolio, summarizeOperations } from "../src/lib/finance/portfolio.ts";
import { delinquencyOverview } from "../src/lib/finance/delinquency.ts";
import { receivablesOverview } from "../src/lib/finance/receivables.ts";
import { profitabilityReport } from "../src/lib/finance/report.ts";

// Contrato transferido para Inadimplentes: sai dos totais da carteira e das cobranças; capital, pagamentos e dívida não mudam.
const TODAY = "2026-12-22";
// Caso do pedido: R$ 10.000 a 6% ao mês em 10 parcelas de R$ 1.600 (juros R$ 6.000).
const willian = (extra = {}) => ({
  id: "op_willian", clientId: "c_willian", clientName: "Willian", principalCents: 1_000_000, interestRateBps: 600, interestCents: 600_000, totalCents: 1_600_000,
  loanDate: "2026-09-17", dueDate: "2027-07-17", firstDueDate: "2026-10-17", modality: "INSTALLMENT", installmentCount: 10, installmentCents: 160_000,
  status: "OPEN", settledAt: null, calculationRule: "FIXED_INSTALLMENTS_SIMPLE_INTEREST_V1", createdAt: "2026-09-17T10:00:00Z", ...extra,
});
const other = { id: "op_outro", clientId: "c_outro", clientName: "Outro", principalCents: 100_000, interestRateBps: 1000, interestCents: 10_000, totalCents: 110_000,
  loanDate: "2026-12-01", dueDate: "2026-12-30", firstDueDate: "2026-12-30", status: "OPEN", settledAt: null, calculationRule: "RATE_PER_OPERATION_SINGLE_PAYMENT_V1", createdAt: "2026-12-01T10:00:00Z" };
const pay = (amountCents, paidAt) => ({ id: `p_${paidAt}`, operationId: "op_willian", clientName: "Willian", amountCents, paidAt, notes: null, createdAt: `${paidAt}T12:00:00Z` });
const build = (operation, payments = []) => buildPortfolio({ initialCapitalCents: 5_000_000, hasWallet: true, operations: [operation, other], payments, today: TODAY });

test("I1. R$ 10.000 de principal e R$ 6.000 de juros saem da carteira e aparecem em Inadimplentes", () => {
  const before = build(willian()).summary, after = build(willian({ delinquentOn: TODAY })).summary;
  assert.equal(before.lentCents - after.lentCents, 1_000_000);
  assert.equal(before.expectedInterestCents - after.expectedInterestCents, 600_000);
  assert.equal(before.receivableCents - after.receivableCents, 1_600_000);
  assert.deepEqual(after.delinquent, { count: 1, clientCount: 1, principalCents: 1_000_000, interestCents: 600_000, balanceCents: 1_600_000 });
  assert.deepEqual(before.delinquent, { count: 0, clientCount: 0, principalCents: 0, interestCents: 0, balanceCents: 0 });
  assert.equal(after.counts.active, 1);
  assert.equal(after.counts.overdue, 0);
});

test("I2. capital disponível, extrato do capital e valores recebidos não mudam com a transferência", () => {
  const payments = [pay(160_000, "2026-10-17")];
  const before = build(willian(), payments), after = build(willian({ delinquentOn: TODAY }), payments);
  for (const key of ["availableCents", "usedCapitalCents", "receivedCents", "receivedInterestCents", "receivedPrincipalCents"]) assert.equal(after.summary[key], before.summary[key], key);
  assert.deepEqual(after.capitalLedger, before.capitalLedger);
  // O que sai da carteira é exatamente o que entra em Inadimplentes, sem perder nem duplicar centavos.
  assert.equal(after.summary.lentCents + after.summary.delinquent.principalCents, before.summary.lentCents);
  assert.equal(after.summary.expectedInterestCents + after.summary.delinquent.interestCents, before.summary.expectedInterestCents);
  assert.equal(after.summary.receivableCents + after.summary.delinquent.balanceCents, before.summary.receivableCents);
});

test("I3. pagamento em Inadimplentes entra no capital e abate a dívida; quitado, sai de Inadimplentes", () => {
  const partial = build(willian({ delinquentOn: "2026-12-01" }), [pay(200_000, "2026-12-10")]).summary;
  assert.equal(partial.delinquent.balanceCents, 1_400_000);
  assert.equal(partial.receivableCents, 110_000);
  assert.equal(partial.availableCents, 5_000_000 - 1_100_000 + 200_000);
  const paid = build(willian({ delinquentOn: "2026-12-01", status: "PAID", settledAt: "2026-12-10" }), [pay(1_600_000, "2026-12-10")]).summary;
  assert.equal(paid.delinquent.count, 0);
  assert.equal(paid.counts.paid, 1);
});

test("I4. fora das Cobranças, dos próximos vencimentos, das contas a receber e da Gestão de inadimplência", () => {
  const portfolio = build(willian({ delinquentOn: TODAY }));
  assert.deepEqual(portfolio.chargeOrder, ["op_outro"]);
  assert.deepEqual(portfolio.upcoming.map((item) => item.id), ["op_outro"]);
  assert.equal(portfolio.charges["Em atraso"].length, 0);
  assert.equal(receivablesOverview(portfolio.operations, TODAY, portfolio.summary.receivableCents).overdueCents, 0);
  assert.equal(delinquencyOverview(portfolio.operations).operationCount, 0);
  // Continua na lista de operações (ficha do cliente e tela Inadimplentes) com a dívida inteira.
  const view = portfolio.operations.find((item) => item.id === "op_willian");
  assert.equal(view.delinquent, true);
  assert.equal(view.balanceCents, 1_600_000);
});

test("I5. gráfico: a carteira cai na data da transferência, sem mudar os dias anteriores", () => {
  const before = build(willian()).chart["7D"].values, after = build(willian({ delinquentOn: "2026-12-20" })).chart["7D"];
  after.dates.forEach((date, index) => assert.equal(after.values[index], before[index] - (date >= "2026-12-20" ? 1_600_000 : 0), date));
});

test("I6. relatório: filtro Inadimplentes separado de Em aberto e Em atraso", () => {
  const { operations } = build(willian({ delinquentOn: TODAY }));
  const ids = (status) => profitabilityReport(operations, { period: "CYCLE", from: "", to: "", status }, TODAY).clients.flatMap((client) => client.operations.map((item) => item.operation.id));
  assert.deepEqual(ids("DELINQUENT"), ["op_willian"]);
  assert.deepEqual(ids("OPEN"), ["op_outro"]);
  assert.deepEqual(ids("OVERDUE"), []);
  const total = summarizeOperations(operations);
  assert.equal(total.delinquentPrincipalCents, 1_000_000);
  assert.equal(total.delinquentInterestCents, 600_000);
});
