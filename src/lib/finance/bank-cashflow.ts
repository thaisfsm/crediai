// Fluxo de caixa por banco: regras puras (sem banco de dados) do extrato manual de cada conta bancária.
//
// É um controle à parte, para o saldo do sistema bater com o do banco: não entra no capital disponível, no Financeiro nem
// em nenhum total da carteira. Saldo = saldo inicial + entradas − saídas; nunca é gravado, sempre recalculado.
import { DESCRIPTION_MAX } from "./cashflow";
import { formatDate, isIsoDate, parseMoneyToCents } from "./format";

export type BankDirection = "IN" | "OUT";
export const BANK_NAME_MAX = 80;
const MAX_CENTS = 100_000_000_000; // mesmo limite técnico das outras telas (R$ 1 bilhão)

type Parsed<T> = { ok: true; value: T } | { ok: false; error: string };
const oneLine = (value: string) => value.trim().replace(/\s+/g, " ");

// Saldo de banco pode ser negativo (cheque especial): aceita o sinal de menos na frente ("-1.500,00" ou "R$ -1.500,00").
export function parseSignedMoneyToCents(input: string) {
  const clean = input.replace(/[R$\s]/g, "").replace(/^[−–]/, "-");
  const cents = parseMoneyToCents(clean.replace(/^-/, ""));
  if (cents === null) return null;
  return clean.startsWith("-") && cents !== 0 ? -cents : cents;
}

export const formatSignedInput = (cents: number) => (cents / 100).toLocaleString("pt-BR", { minimumFractionDigits: 2, maximumFractionDigits: 2 });

export function parseBankAccount(input: { name: string; openingBalance: string; openingDate: string }, today: string): Parsed<{ name: string; openingBalanceCents: number; openingDate: string }> {
  const name = oneLine(input.name);
  if (!name) return { ok: false, error: "Informe o nome do banco, por exemplo Itaú." };
  if (name.length > BANK_NAME_MAX) return { ok: false, error: `O nome do banco pode ter até ${BANK_NAME_MAX} caracteres.` };
  const openingBalanceCents = parseSignedMoneyToCents(input.openingBalance);
  if (openingBalanceCents === null) return { ok: false, error: "Informe o saldo inicial em reais, por exemplo 1.500,00 (use 0,00 se a conta começou zerada)." };
  if (Math.abs(openingBalanceCents) > MAX_CENTS) return { ok: false, error: "Saldo inicial acima do limite permitido. Confira o número digitado." };
  if (!isIsoDate(input.openingDate)) return { ok: false, error: "Informe uma data válida para o saldo inicial." };
  if (input.openingDate > today) return { ok: false, error: "A data do saldo inicial não pode ser depois de hoje." };
  return { ok: true, value: { name, openingBalanceCents, openingDate: input.openingDate } };
}

export function parseBankEntry(input: { direction: string; amount: string; occurredAt: string; description: string }, { today, openingDate }: { today: string; openingDate: string }):
  Parsed<{ direction: BankDirection; amountCents: number; occurredAt: string; description: string }> {
  if (input.direction !== "IN" && input.direction !== "OUT") return { ok: false, error: "Escolha se é uma entrada ou uma saída." };
  if (input.amount.trim().startsWith("-")) return { ok: false, error: "Informe o valor sem sinal de menos. O tipo (entrada ou saída) já define se ele soma ou subtrai." };
  const amountCents = parseMoneyToCents(input.amount);
  if (amountCents === null) return { ok: false, error: "Informe o valor em reais, por exemplo 1.500,00." };
  if (amountCents <= 0) return { ok: false, error: "O valor precisa ser maior que zero." };
  if (amountCents > MAX_CENTS) return { ok: false, error: "Valor acima do limite permitido. Confira o número digitado." };
  if (!isIsoDate(input.occurredAt)) return { ok: false, error: "Informe uma data válida." };
  if (input.occurredAt > today) return { ok: false, error: "A data não pode ser depois de hoje." };
  if (input.occurredAt < openingDate) return { ok: false, error: `A data não pode ser anterior ao saldo inicial do banco (${formatDate(openingDate)}), porque esse saldo já inclui o que aconteceu antes.` };
  const description = oneLine(input.description);
  if (!description) return { ok: false, error: "Descreva o lançamento como está no extrato, por exemplo \"PIX recebido Maria\"." };
  if (description.length > DESCRIPTION_MAX) return { ok: false, error: `A descrição pode ter até ${DESCRIPTION_MAX} caracteres.` };
  return { ok: true, value: { direction: input.direction, amountCents, occurredAt: input.occurredAt, description } };
}

export type BankEntry = { id: string; direction: BankDirection; amountCents: number; occurredAt: string; description: string };
const signed = (entry: Pick<BankEntry, "direction" | "amountCents">) => (entry.direction === "IN" ? entry.amountCents : -entry.amountCents);

// Extrato do período, do mais novo para o mais antigo. entries vem em ordem cronológica (no mesmo dia, a ordem em que foram
// lançados); o saldo após cada linha considera todos os lançamentos da conta, não só os do período.
export function bankStatement<T extends BankEntry>(openingBalanceCents: number, entries: T[], period: { from: string; to: string }) {
  let balanceCents = openingBalanceCents;
  let previousCents = openingBalanceCents;
  let inflowsCents = 0;
  let outflowsCents = 0;
  const rows: (T & { balanceCents: number })[] = [];
  for (const entry of entries) {
    balanceCents += signed(entry);
    if (entry.occurredAt < period.from) previousCents = balanceCents;
    if (entry.occurredAt < period.from || entry.occurredAt > period.to) continue;
    if (entry.direction === "IN") inflowsCents += entry.amountCents; else outflowsCents += entry.amountCents;
    rows.push({ ...entry, balanceCents });
  }
  return { rows: rows.reverse(), previousCents, inflowsCents, outflowsCents, balanceCents };
}
