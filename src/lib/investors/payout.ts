// Para onde pagar o investidor (Contas a pagar > Registrar pagamento): regras puras, usadas no servidor e nos testes.
// Ordem: a conta escolhida no contrato, depois a conta preferida, as outras contas ativas e, por último, os dados
// bancários antigos da ficha do investidor. Contas arquivadas nunca aparecem. Repetições (mesma chave Pix ou mesma conta)
// aparecem uma vez só. A chave vai completa porque é para copiar e pagar; nunca entra em auditoria nem em log.
import { BANK_ACCOUNT_TYPES, PIX_KEY_TYPES, formatPixKey } from "../bank-account";
import { formatCpfCnpj } from "../finance/format";

export type PayoutAccountRow = {
  id: string; bankCode: string | null; bankName: string | null; branch: string | null; branchDigit: string | null; account: string | null; accountDigit: string | null;
  accountType: string | null; holderName: string | null; holderDocument: string | null; pixKeyType: string | null; pixKey: string | null; isPreferred: boolean; archivedAt: Date | string | null;
};
export type PayoutLegacy = {
  bankHolderName: string | null; bankHolderDocument: string | null; bankName: string | null; bankBranch: string | null; bankAccount: string | null; bankAccountType: string | null;
  pixKeyType: string | null; pixKey: string | null;
};
export type PayoutDestination = {
  key: string; label: string; pixKeyType: string | null; pixKeyTypeLabel: string | null; pixKey: string | null; pixKeyDisplay: string | null;
  bank: string | null; branch: string | null; account: string | null; accountType: string | null; holderName: string | null; holderDocument: string | null;
};

const label = <T extends string>(options: Record<T, string>, value: string | null) => (value && value in options ? options[value as T] : null);
const join = (value: string | null, digit: string | null) => (value ? `${value}${digit ? `-${digit}` : ""}` : null);

export function payoutDestinations({ contractAccountId, accounts, legacy }: { contractAccountId: string | null; accounts: PayoutAccountRow[]; legacy: PayoutLegacy | null }): PayoutDestination[] {
  const active = accounts.filter((account) => !account.archivedAt);
  const rank = (account: PayoutAccountRow) => (account.id === contractAccountId ? 0 : account.isPreferred ? 1 : 2);
  const ordered = [...active].sort((a, b) => rank(a) - rank(b));
  const result: PayoutDestination[] = ordered.map((account) => ({
    key: account.id,
    label: account.id === contractAccountId ? "Conta do contrato" : account.isPreferred ? "Conta preferida" : "Outra conta do investidor",
    pixKeyType: account.pixKeyType, pixKeyTypeLabel: label(PIX_KEY_TYPES, account.pixKeyType), pixKey: account.pixKey, pixKeyDisplay: formatPixKey(account.pixKeyType, account.pixKey),
    bank: account.bankCode && account.bankName && !account.bankName.startsWith(account.bankCode) ? `${account.bankCode} - ${account.bankName}` : account.bankName ?? account.bankCode,
    branch: join(account.branch, account.branchDigit), account: join(account.account, account.accountDigit), accountType: label(BANK_ACCOUNT_TYPES, account.accountType),
    holderName: account.holderName, holderDocument: account.holderDocument ? formatCpfCnpj(account.holderDocument) : null,
  }));
  if (legacy && (legacy.pixKey || legacy.bankAccount)) {
    result.push({
      key: "legacy", label: "Dados bancários da ficha",
      pixKeyType: legacy.pixKeyType, pixKeyTypeLabel: label(PIX_KEY_TYPES, legacy.pixKeyType), pixKey: legacy.pixKey, pixKeyDisplay: formatPixKey(legacy.pixKeyType, legacy.pixKey),
      bank: legacy.bankName, branch: legacy.bankBranch, account: legacy.bankAccount, accountType: label(BANK_ACCOUNT_TYPES, legacy.bankAccountType),
      holderName: legacy.bankHolderName, holderDocument: legacy.bankHolderDocument ? formatCpfCnpj(legacy.bankHolderDocument) : null,
    });
  }
  const seen = new Set<string>();
  return result.filter((destination) => {
    const id = destination.pixKey ? `pix:${destination.pixKey}` : `bank:${destination.bank ?? ""}:${destination.branch ?? ""}:${destination.account ?? ""}`;
    if (seen.has(id)) return false;
    seen.add(id);
    return true;
  });
}
