import { redirect } from "next/navigation";
import { DatabaseErrorState, databaseGate } from "@/app/database-error-state";
import { requireActiveAccount } from "@/lib/auth/guards";
import { loadBankCashflowPage } from "@/lib/finance/bank-cashflow-queries";
import { AppShell } from "../app-shell";
import { BankCashflowHome } from "./bank-cashflow-ui";

export const dynamic = "force-dynamic";

export default async function BankCashflowPage({ searchParams }: { searchParams: Promise<{ conta?: string; de?: string; ate?: string }> }) {
  const gate = await databaseGate();
  if (gate === "not_configured") redirect("/setup");
  if (gate !== "ok") return <DatabaseErrorState kind={gate} />;
  const { session, state } = await requireActiveAccount();
  // MASTER sem carteira própria só tem a administração global, como no dashboard.
  if (!session.user.tenantId) redirect(state.role === "SUPER_ADMIN" ? "/admin" : "/account-disabled");
  const data = await loadBankCashflowPage(await searchParams);
  return (
    <AppShell userId={session.user.id} userName={session.user.name} isSuperAdmin={state.role === "SUPER_ADMIN"} active="Fluxo de caixa" trail={[{ label: "Fluxo de caixa" }]}>
      <BankCashflowHome data={data} />
    </AppShell>
  );
}
