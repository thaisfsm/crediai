"use server";

// Leituras sob pedido de Contas a pagar (não alteram nada). Tenant só da sessão (withTenantContext) e filtro explícito
// de tenant_id além do RLS: contrato de outra carteira responde como inexistente.
import { and, eq } from "drizzle-orm";
import { withTenantContext } from "@/lib/auth/guards";
import { investmentScheduleItems, investments, investorBankAccounts, investors } from "@/lib/db/schema";
import { payoutDestinations, type PayoutDestination } from "@/lib/investors/payout";

// Chave Pix e dados bancários do investidor da parcela, para pagar direto da janela "Registrar pagamento".
export async function loadObligationPayoutAction(scheduleItemId: string): Promise<{ ok: true; destinations: PayoutDestination[] } | { ok: false; error: string }> {
  const itemId = String(scheduleItemId ?? "").trim().slice(0, 80);
  if (!itemId) return { ok: false, error: "Parcela inválida." };
  return withTenantContext(async (tx, { tenantId }) => {
    const [row] = await tx.select({ investorId: investments.investorId, bankAccountId: investments.bankAccountId }).from(investmentScheduleItems)
      .innerJoin(investments, and(eq(investments.id, investmentScheduleItems.investmentId), eq(investments.tenantId, investmentScheduleItems.tenantId)))
      .where(and(eq(investmentScheduleItems.id, itemId), eq(investmentScheduleItems.tenantId, tenantId)));
    if (!row) return { ok: false as const, error: "Parcela não encontrada." };
    const accounts = await tx.select().from(investorBankAccounts)
      .where(and(eq(investorBankAccounts.tenantId, tenantId), eq(investorBankAccounts.investorId, row.investorId)));
    const [legacy] = await tx.select({
      bankHolderName: investors.bankHolderName, bankHolderDocument: investors.bankHolderDocument, bankName: investors.bankName, bankBranch: investors.bankBranch,
      bankAccount: investors.bankAccount, bankAccountType: investors.bankAccountType, pixKeyType: investors.pixKeyType, pixKey: investors.pixKey,
    }).from(investors).where(and(eq(investors.id, row.investorId), eq(investors.tenantId, tenantId)));
    return { ok: true as const, destinations: payoutDestinations({ contractAccountId: row.bankAccountId, accounts, legacy: legacy ?? null }) };
  });
}
