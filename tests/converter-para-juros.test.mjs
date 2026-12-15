// Converter para juros (15/12/2026): R$ 400 em 11/12 e R$ 200 em 14/12 lançados como "Amortização do principal" que eram juros.
import { test } from "node:test";
import assert from "node:assert/strict";
import { operationLedger, planInterestConversion } from "../src/lib/finance/rules.ts";

const terms = (extra = {}) => ({ modality: "SINGLE", frequency: "MONTHLY", principalCents: 200000, interestRateBps: 3000, interestCents: 60000, firstDueDate: "2026-12-10",
  installmentCount: null, installmentCents: null, renewals: [], paymentOrder: "PRINCIPAL_FIRST", ...extra });
const pay = (id, amountCents, paidAt, mode = "PRINCIPAL_AMORTIZATION", allocationOrder = "PRINCIPAL_FIRST") => ({ id, amountCents, paidAt, createdAt: `${paidAt}T12:00:00Z`, mode, allocationOrder, period: null });
const caso = () => [pay("p400", 40000, "2026-12-11"), pay("p200", 20000, "2026-12-14")];
const apply = (payments, plan, id) => payments.map((p) => (p.id === id ? { ...p, mode: plan.mode, allocationOrder: plan.allocationOrder, period: null } : p));

test("CJ1. o de R$ 400 (não é o mais recente) vira juros: principal volta, o de R$ 200 não muda", () => {
  const t = terms(), payments = caso();
  const before = operationLedger(t, payments, "2026-12-15");
  assert.equal(before.principalPaidCents, 60000); assert.equal(before.interestPaidCents, 0); assert.equal(before.balanceCents, 200000);
  const plan = planInterestConversion(t, payments, "p400", "2026-12-15");
  assert.equal(plan.ok, true, plan.error);
  assert.equal(plan.item.interestCents, 40000); assert.equal(plan.item.principalCents, 0);
  assert.equal(plan.after.interestPaidCents, 40000); assert.equal(plan.after.principalPaidCents, 20000);
  assert.equal(plan.after.principalRemainingCents, 180000); assert.equal(plan.after.balanceCents, 200000);
  assert.equal(plan.after.paidCents, before.paidCents, "nenhum centavo a mais ou a menos");
  const saved = operationLedger(t, apply(payments, plan, "p400"), "2026-12-15");
  assert.deepEqual(saved.items.map((i) => [i.id, i.interestCents, i.principalCents]), plan.after.items.map((i) => [i.id, i.interestCents, i.principalCents]));
});

test("CJ2. os dois convertidos: juros R$ 600 do 1º período pagos, principal R$ 2.000 intacto, período seguinte abre no vencimento", () => {
  const t = terms();
  let payments = caso();
  const first = planInterestConversion(t, payments, "p400", "2026-12-15"); payments = apply(payments, first, "p400");
  const second = planInterestConversion(t, payments, "p200", "2026-12-15");
  assert.equal(second.ok, true, second.error);
  assert.equal(second.after.interestPaidCents, 60000); assert.equal(second.after.principalPaidCents, 0); assert.equal(second.after.principalRemainingCents, 200000);
  assert.equal(second.after.periodViews[0].status, "PAID_RENEWED"); assert.equal(second.after.periodDueDate, "2027-01-10");
  assert.equal(second.after.state, "ACTIVE");
  // Ordem inversa dá o mesmo resultado.
  let rev = caso();
  const a = planInterestConversion(t, rev, "p200", "2026-12-15"); assert.equal(a.ok, true, a.error); rev = apply(rev, a, "p200");
  const b = planInterestConversion(t, rev, "p400", "2026-12-15"); assert.equal(b.ok, true, b.error);
  assert.equal(b.after.balanceCents, second.after.balanceCents); assert.equal(b.after.interestPaidCents, 60000);
});

test("CJ3. valor acima dos juros pendentes: só o excedente continua no principal", () => {
  const t = terms(), payments = [pay("big", 100000, "2026-12-11")];
  const plan = planInterestConversion(t, payments, "big", "2026-12-15");
  assert.equal(plan.ok, true, plan.error); assert.equal(plan.item.interestCents, 60000); assert.equal(plan.item.principalCents, 40000);
});

test("CJ4. recusas: mudaria outro recebimento, já juros, renovação, parcelado, liquidação, inexistente", () => {
  const t = terms();
  // Posterior de juros primeiro que perderia juros para este.
  const p = [pay("a", 40000, "2026-12-11"), pay("b", 40000, "2026-12-14", "MANUAL", "INTEREST_FIRST")];
  assert.match(planInterestConversion(t, p, "a", "2026-12-15").error, /mudaria a divisão do recebimento de 400\.00 em 14\/12\/2026/);
  assert.match(planInterestConversion(t, p, "b", "2026-12-15").error, /já está todo como juros/);
  const ren = terms({ renewals: [{ paymentId: "r", periodNumber: 2, previousDueDate: "2026-12-10", newDueDate: "2027-01-10", principalBaseCents: 200000, interestCents: 60000 }] });
  assert.match(planInterestConversion(ren, [pay("r", 60000, "2026-12-10", "INTEREST_ONLY_RENEWAL")], "r", "2026-12-15").error, /Só amortização/);
  assert.match(planInterestConversion(terms({ modality: "INSTALLMENT", installmentCount: 3, installmentCents: 90000 }), caso(), "p400", "2026-12-15").error, /pagamento único/);
  assert.match(planInterestConversion(terms({ settlementPaymentId: "p200" }), caso(), "p400", "2026-12-15").error, /liquidada/);
  assert.match(planInterestConversion(t, caso(), "x", "2026-12-15").error, /não encontrado/);
  // Sem juros pendentes na data (já pagos antes): continua principal.
  const paid = [pay("j", 60000, "2026-12-05", "MANUAL", "INTEREST_FIRST"), pay("k", 10000, "2026-12-06")];
  assert.match(planInterestConversion(t, paid, "k", "2026-12-07").error, /não havia juros a receber/);
});
