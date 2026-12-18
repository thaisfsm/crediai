// Contas a pagar > Registrar pagamento: chave Pix e dados bancários do investidor (para onde pagar).
import { test } from "node:test";
import assert from "node:assert/strict";
import { payoutDestinations } from "../src/lib/investors/payout.ts";

const account = (over) => ({ id: "a1", bankCode: null, bankName: null, branch: null, branchDigit: null, account: null, accountDigit: null, accountType: null, holderName: null, holderDocument: null, pixKeyType: null, pixKey: null, isPreferred: false, archivedAt: null, ...over });
const noLegacy = { bankHolderName: null, bankHolderDocument: null, bankName: null, bankBranch: null, bankAccount: null, bankAccountType: null, pixKeyType: null, pixKey: null };

test("PX1 conta do contrato vem primeiro, com tipo e chave completa para copiar", () => {
  const list = payoutDestinations({
    contractAccountId: "a2",
    accounts: [account({ id: "a1", isPreferred: true, pixKeyType: "EMAIL", pixKey: "alan@exemplo.com" }), account({ id: "a2", pixKeyType: "CPF", pixKey: "41179705858", bankCode: "341", bankName: "Itaú", branch: "1234", account: "56789", accountDigit: "0", accountType: "CHECKING", holderName: "Alan", holderDocument: "41179705858" })],
    legacy: noLegacy,
  });
  assert.equal(list.length, 2);
  assert.equal(list[0].label, "Conta do contrato");
  assert.equal(list[0].pixKeyTypeLabel, "CPF");
  assert.equal(list[0].pixKey, "41179705858");
  assert.equal(list[0].pixKeyDisplay, "411.797.058-58");
  assert.equal(list[0].bank, "341 - Itaú");
  assert.equal(list[0].account, "56789-0");
  assert.equal(list[0].accountType, "Conta corrente");
  assert.equal(list[1].label, "Conta preferida");
});

test("PX2 sem conta do contrato: preferida primeiro; arquivada nunca aparece", () => {
  const list = payoutDestinations({ contractAccountId: null, accounts: [account({ id: "x", pixKeyType: "PHONE", pixKey: "11999998888", archivedAt: new Date() }), account({ id: "b", pixKeyType: "RANDOM", pixKey: "123e4567-e89b-12d3-a456-426614174000" }), account({ id: "p", isPreferred: true, pixKeyType: "EMAIL", pixKey: "p@x.com" })], legacy: null });
  assert.deepEqual(list.map((d) => d.key), ["p", "b"]);
});

test("PX3 sem conta nova: usa a chave Pix antiga da ficha; repetida aparece uma vez", () => {
  const legacy = { ...noLegacy, pixKeyType: "EMAIL", pixKey: "alan@exemplo.com", bankName: "Nubank", bankAccount: "1234-5" };
  assert.equal(payoutDestinations({ contractAccountId: null, accounts: [], legacy })[0].label, "Dados bancários da ficha");
  const dup = payoutDestinations({ contractAccountId: null, accounts: [account({ pixKeyType: "EMAIL", pixKey: "alan@exemplo.com" })], legacy });
  assert.equal(dup.length, 1);
});

test("PX4 nada cadastrado: lista vazia (a tela mostra o aviso)", () => {
  assert.deepEqual(payoutDestinations({ contractAccountId: null, accounts: [], legacy: noLegacy }), []);
  assert.deepEqual(payoutDestinations({ contractAccountId: null, accounts: [], legacy: null }), []);
});
