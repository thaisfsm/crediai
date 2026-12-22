"use server";

import { randomUUID } from "node:crypto";
import { and, eq, min, ne, sql } from "drizzle-orm";
import { revalidatePath } from "next/cache";
import { recordAdminAudit } from "@/lib/admin/audit";
import { withTenantContext, type TenantTransaction } from "@/lib/auth/guards";
import { bankAccounts, bankEntries, tenants } from "@/lib/db/schema";
import { parseBankAccount, parseBankEntry } from "@/lib/finance/bank-cashflow";
import { formatDate, formatMoney, todayIso } from "@/lib/finance/format";
import type { ActionResult } from "../actions";

// Fluxo de caixa por banco: extrato lançado à mão. Nada aqui grava em capital_movement, operações ou pagamentos. O tenant vem só da
// sessão, e a auditoria vai na mesma transação (sem a descrição do lançamento, texto livre que pode ter dado pessoal).
const field = (data: FormData, key: string, max: number) => String(data.get(key) ?? "").slice(0, max);
const newId = (prefix: string) => `${prefix}_${randomUUID().replaceAll("-", "")}`;
const directionLabel = { IN: "Entrada", OUT: "Saída" } as const;
const sameName = "Já existe um banco com esse nome. Use outro nome, por exemplo \"Itaú 2\".";
const accountNotFound = { ok: false, error: "Banco não encontrado. Recarregue a página." } as const;
const entryNotFound = { ok: false, error: "Lançamento não encontrado. Ele pode já ter sido excluído." } as const;

type Session = Parameters<typeof recordAdminAudit>[1];
type Context = { tenantId: string; session: Session };

async function audit(tx: TenantTransaction, { tenantId, session }: Context, event: Omit<Parameters<typeof recordAdminAudit>[2], "tenantId" | "tenantName">) {
  const tenant = await tx.query.tenants.findFirst({ where: eq(tenants.id, tenantId), columns: { name: true } });
  await recordAdminAudit(tx, session, { ...event, tenantId, tenantName: tenant?.name ?? null });
}

// Trava a conta: mudança da data do saldo inicial e lançamentos simultâneos não se cruzam.
async function lockAccount(tx: TenantTransaction, tenantId: string, id: string) {
  const [account] = await tx.select().from(bankAccounts).where(and(eq(bankAccounts.tenantId, tenantId), eq(bankAccounts.id, id))).for("update");
  return account;
}

async function lockEntry(tx: TenantTransaction, tenantId: string, id: string) {
  const [found] = await tx.select({ accountId: bankEntries.bankAccountId }).from(bankEntries).where(and(eq(bankEntries.tenantId, tenantId), eq(bankEntries.id, id)));
  const account = found && await lockAccount(tx, tenantId, found.accountId);
  if (!account) return null;
  const [entry] = await tx.select().from(bankEntries).where(and(eq(bankEntries.tenantId, tenantId), eq(bankEntries.id, id))).for("update");
  return entry ? { account, entry } : null;
}

const accountSnapshot = (row: { name: string; openingBalanceCents: number; openingDate: string }) => ({ name: row.name, openingBalanceCents: row.openingBalanceCents, openingDate: row.openingDate });
const entrySnapshot = (row: { direction: "IN" | "OUT"; amountCents: number; occurredAt: string }) => ({ direction: directionLabel[row.direction], amountCents: row.amountCents, occurredAt: row.occurredAt });

async function run(operation: (tx: TenantTransaction, context: Context) => Promise<ActionResult>) {
  const result = await withTenantContext<ActionResult>(operation);
  if (result.ok) revalidatePath("/fluxo-de-caixa");
  return result;
}

// Sem accountId cadastra; com accountId corrige nome, saldo inicial e data.
export async function saveBankAccountAction(data: FormData): Promise<ActionResult> {
  const accountId = field(data, "accountId", 80);
  const parsed = parseBankAccount({ name: field(data, "name", 200), openingBalance: field(data, "openingBalance", 40), openingDate: field(data, "openingDate", 10) }, todayIso());
  if (!parsed.ok) return parsed;
  const values = parsed.value;
  return run(async (tx, context) => {
    const { tenantId, session } = context;
    if (!accountId) {
      const id = newId("bnk");
      const inserted = await tx.insert(bankAccounts).values({ id, tenantId, ...values, createdByUserId: session.user.id }).onConflictDoNothing().returning({ id: bankAccounts.id });
      if (!inserted.length) return { ok: false, error: sameName };
      await audit(tx, context, { action: "BANK_ACCOUNT_CREATED", entity: "bank_account", entityId: id, description: `Banco cadastrado no Fluxo de caixa: ${values.name}`, after: accountSnapshot(values) });
      return { ok: true, message: `${values.name} cadastrado com saldo inicial de ${formatMoney(values.openingBalanceCents)}.` };
    }
    const account = await lockAccount(tx, tenantId, accountId);
    if (!account) return accountNotFound;
    const [repeated] = await tx.select({ id: bankAccounts.id }).from(bankAccounts)
      .where(and(eq(bankAccounts.tenantId, tenantId), ne(bankAccounts.id, accountId), sql`lower(${bankAccounts.name}) = lower(${values.name})`));
    if (repeated) return { ok: false, error: sameName };
    const [{ first }] = await tx.select({ first: min(bankEntries.occurredAt) }).from(bankEntries).where(and(eq(bankEntries.tenantId, tenantId), eq(bankEntries.bankAccountId, accountId)));
    if (first && values.openingDate > first) return { ok: false, error: `Já existe lançamento em ${formatDate(first)}: a data do saldo inicial não pode ser depois dele.` };
    await tx.update(bankAccounts).set({ ...values, updatedAt: new Date() }).where(and(eq(bankAccounts.tenantId, tenantId), eq(bankAccounts.id, accountId)));
    await audit(tx, context, { action: "BANK_ACCOUNT_UPDATED", entity: "bank_account", entityId: accountId, description: `Banco do Fluxo de caixa alterado: ${values.name}`, before: accountSnapshot(account), after: accountSnapshot(values) });
    return { ok: true, message: `${values.name} atualizado.` };
  });
}

export async function deleteBankAccountAction(data: FormData): Promise<ActionResult> {
  const accountId = field(data, "accountId", 80);
  return run(async (tx, context) => {
    const { tenantId } = context;
    const account = await lockAccount(tx, tenantId, accountId);
    if (!account) return accountNotFound;
    const [entry] = await tx.select({ id: bankEntries.id }).from(bankEntries).where(and(eq(bankEntries.tenantId, tenantId), eq(bankEntries.bankAccountId, accountId))).limit(1);
    if (entry) return { ok: false, error: "Este banco tem lançamentos. Exclua os lançamentos antes de excluir o banco." };
    await tx.delete(bankAccounts).where(and(eq(bankAccounts.tenantId, tenantId), eq(bankAccounts.id, accountId)));
    await audit(tx, context, { action: "BANK_ACCOUNT_DELETED", entity: "bank_account", entityId: accountId, description: `Banco do Fluxo de caixa excluído: ${account.name}`, before: accountSnapshot(account) });
    return { ok: true, message: `${account.name} excluído.` };
  });
}

// Sem entryId lança; com entryId corrige o lançamento (que continua no mesmo banco).
export async function saveBankEntryAction(data: FormData): Promise<ActionResult> {
  const entryId = field(data, "entryId", 80);
  const accountId = field(data, "accountId", 80);
  const requestId = field(data, "requestId", 80);
  const input = { direction: field(data, "direction", 10), amount: field(data, "amount", 40), occurredAt: field(data, "occurredAt", 10), description: field(data, "description", 400) };
  return run(async (tx, context) => {
    const { tenantId, session } = context;
    if (entryId) {
      const found = await lockEntry(tx, tenantId, entryId);
      if (!found) return entryNotFound;
      const parsed = parseBankEntry(input, { today: todayIso(), openingDate: found.account.openingDate });
      if (!parsed.ok) return parsed;
      await tx.update(bankEntries).set({ ...parsed.value, updatedAt: new Date() }).where(and(eq(bankEntries.tenantId, tenantId), eq(bankEntries.id, entryId)));
      await audit(tx, context, { action: "BANK_ENTRY_UPDATED", entity: "bank_entry", entityId: entryId, description: `Lançamento bancário alterado: ${found.account.name}`, before: entrySnapshot(found.entry), after: entrySnapshot(parsed.value) });
      return { ok: true, message: "Lançamento atualizado." };
    }
    const account = await lockAccount(tx, tenantId, accountId);
    if (!account) return accountNotFound;
    const parsed = parseBankEntry(input, { today: todayIso(), openingDate: account.openingDate });
    if (!parsed.ok) return parsed;
    if (!/^[A-Za-z0-9-]{16,64}$/.test(requestId)) return { ok: false, error: "Formulário expirado. Recarregue a página e tente de novo." };
    const id = newId("bne");
    const inserted = await tx.insert(bankEntries).values({ id, tenantId, bankAccountId: accountId, ...parsed.value, idempotencyKey: requestId, createdByUserId: session.user.id })
      .onConflictDoNothing().returning({ id: bankEntries.id });
    if (!inserted.length) {
      // Mesmo envio repetido: nada é gravado de novo. Com outros dados na mesma chave, o formulário é antigo.
      const [saved] = await tx.select().from(bankEntries).where(and(eq(bankEntries.tenantId, tenantId), eq(bankEntries.idempotencyKey, requestId)));
      const same = saved?.bankAccountId === accountId && saved.direction === parsed.value.direction && saved.amountCents === parsed.value.amountCents && saved.occurredAt === parsed.value.occurredAt && saved.description === parsed.value.description;
      return same ? { ok: true, message: "Este lançamento já estava registrado. Nada foi lançado em dobro." }
        : { ok: false, error: "Este formulário já registrou um lançamento com outros dados. Confira o extrato e abra o formulário de novo." };
    }
    await audit(tx, context, { action: "BANK_ENTRY_CREATED", entity: "bank_entry", entityId: id, description: `Lançamento bancário registrado: ${account.name}`, after: entrySnapshot(parsed.value) });
    return { ok: true, message: `${directionLabel[parsed.value.direction]} de ${formatMoney(parsed.value.amountCents)} lançada em ${formatDate(parsed.value.occurredAt)}.` };
  });
}

export async function deleteBankEntryAction(data: FormData): Promise<ActionResult> {
  const entryId = field(data, "entryId", 80);
  return run(async (tx, context) => {
    const { tenantId } = context;
    const found = await lockEntry(tx, tenantId, entryId);
    if (!found) return entryNotFound;
    await tx.delete(bankEntries).where(and(eq(bankEntries.tenantId, tenantId), eq(bankEntries.id, entryId)));
    await audit(tx, context, { action: "BANK_ENTRY_DELETED", entity: "bank_entry", entityId: entryId, description: `Lançamento bancário excluído: ${found.account.name}`, before: entrySnapshot(found.entry) });
    return { ok: true, message: "Lançamento excluído." };
  });
}
