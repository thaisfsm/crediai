import { test } from "node:test";
import assert from "node:assert/strict";
import { bankStatement, parseBankAccount, parseBankEntry, parseSignedMoneyToCents } from "../src/lib/finance/bank-cashflow.ts";

const TODAY = "2026-12-22";

test("saldo com sinal: aceita negativo, recusa texto", () => {
  assert.equal(parseSignedMoneyToCents("1.500,00"), 150_000);
  assert.equal(parseSignedMoneyToCents("-1.500,00"), -150_000);
  assert.equal(parseSignedMoneyToCents("R$ -10,5"), -1_050);
  assert.equal(parseSignedMoneyToCents("0,00"), 0);
  assert.ok(Object.is(parseSignedMoneyToCents("-0"), 0));
  for (const value of ["", "-", "abc", "--5", "1,234"]) assert.equal(parseSignedMoneyToCents(value), null, value);
});

test("banco: nome, saldo inicial e data conferidos", () => {
  const valid = { name: "  Itaú   PJ ", openingBalance: "-200,00", openingDate: "2026-12-01" };
  assert.deepEqual(parseBankAccount(valid, TODAY), { ok: true, value: { name: "Itaú PJ", openingBalanceCents: -20_000, openingDate: "2026-12-01" } });
  for (const change of [{ name: " " }, { name: "x".repeat(81) }, { openingBalance: "" }, { openingDate: "2026-02-30" }, { openingDate: "2026-12-23" }]) assert.equal(parseBankAccount({ ...valid, ...change }, TODAY).ok, false, JSON.stringify(change));
});

test("lançamento: tipo, valor, data entre o saldo inicial e hoje, descrição", () => {
  const valid = { direction: "OUT", amount: "1.234,56", occurredAt: "2026-12-10", description: " Tarifa  do banco " };
  const limits = { today: TODAY, openingDate: "2026-12-01" };
  assert.deepEqual(parseBankEntry(valid, limits), { ok: true, value: { direction: "OUT", amountCents: 123_456, occurredAt: "2026-12-10", description: "Tarifa do banco" } });
  for (const change of [{ direction: "X" }, { amount: "0" }, { amount: "-5" }, { amount: "abc" }, { occurredAt: "2026-11-30" }, { occurredAt: "2026-12-23" }, { description: " " }, { description: "x".repeat(201) }]) {
    assert.equal(parseBankEntry({ ...valid, ...change }, limits).ok, false, JSON.stringify(change));
  }
  assert.equal(parseBankEntry({ ...valid, occurredAt: "2026-12-01" }, limits).ok, true);
});

test("extrato: saldo após cada linha usa a conta inteira; o período só filtra as linhas e os totais", () => {
  const entries = [
    { id: "a", direction: "IN", amountCents: 50_000, occurredAt: "2026-11-10", description: "a" },
    { id: "b", direction: "OUT", amountCents: 20_000, occurredAt: "2026-12-05", description: "b" },
    { id: "c", direction: "IN", amountCents: 1, occurredAt: "2026-12-05", description: "c" },
    { id: "d", direction: "OUT", amountCents: 100_000, occurredAt: "2026-12-20", description: "d" },
  ];
  const result = bankStatement(10_000, entries, { from: "2026-12-01", to: "2026-12-10" });
  assert.deepEqual(result.rows.map((row) => [row.id, row.balanceCents]), [["c", 40_001], ["b", 40_000]]);
  assert.equal(result.previousCents, 60_000);
  assert.equal(result.inflowsCents, 1);
  assert.equal(result.outflowsCents, 20_000);
  assert.equal(result.balanceCents, -59_999);
  assert.deepEqual(bankStatement(700, [], { from: TODAY, to: TODAY }), { rows: [], previousCents: 700, inflowsCents: 0, outflowsCents: 0, balanceCents: 700 });
});
