import "server-only";
import { and, asc, eq, sql } from "drizzle-orm";
import { withTenantContext } from "@/lib/auth/guards";
import { bankAccounts, bankEntries } from "@/lib/db/schema";
import { bankStatement } from "./bank-cashflow";
import { parseFinanceFilters, presetPeriods } from "./cashflow";
import { todayIso } from "./format";

// Página Fluxo de caixa: o tenant vem só da sessão. Uma conta de outro tenant no endereço é ignorada (abre a primeira).
export async function loadBankCashflowPage(search: { conta?: string; de?: string; ate?: string }) {
  return withTenantContext(async (tx, { tenantId }) => {
    const today = todayIso();
    const accounts = await tx.select({ id: bankAccounts.id, name: bankAccounts.name, openingBalanceCents: bankAccounts.openingBalanceCents, openingDate: bankAccounts.openingDate })
      .from(bankAccounts).where(eq(bankAccounts.tenantId, tenantId)).orderBy(asc(bankAccounts.createdAt), asc(bankAccounts.id));
    const movements = await tx.select({ accountId: bankEntries.bankAccountId, netCents: sql<string>`sum(case when ${bankEntries.direction} = 'IN' then ${bankEntries.amountCents} else -${bankEntries.amountCents} end)` })
      .from(bankEntries).where(eq(bankEntries.tenantId, tenantId)).groupBy(bankEntries.bankAccountId);
    const net = new Map(movements.map((row) => [row.accountId, Number(row.netCents)]));
    const banks = accounts.map((account) => ({ ...account, balanceCents: account.openingBalanceCents + (net.get(account.id) ?? 0) }));
    const selected = banks.find((bank) => bank.id === search.conta) ?? banks[0] ?? null;
    const { month, lastMonth, last30, cycle } = presetPeriods(today, selected?.openingDate ?? null);
    const { from, to } = parseFinanceFilters({ de: search.de, ate: search.ate }, today, null);
    const entries = selected ? await tx.select({ id: bankEntries.id, direction: bankEntries.direction, amountCents: bankEntries.amountCents, occurredAt: bankEntries.occurredAt, description: bankEntries.description })
      .from(bankEntries).where(and(eq(bankEntries.tenantId, tenantId), eq(bankEntries.bankAccountId, selected.id)))
      .orderBy(asc(bankEntries.occurredAt), asc(bankEntries.createdAt), asc(bankEntries.id)) : [];
    return {
      today, banks, selected, period: { from, to }, presets: [month, lastMonth, last30, { ...cycle, label: "Desde o saldo inicial" }],
      entryCount: entries.length, statement: bankStatement(selected?.openingBalanceCents ?? 0, entries, { from, to }),
    };
  });
}

export type BankCashflowPageData = Awaited<ReturnType<typeof loadBankCashflowPage>>;
