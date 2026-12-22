// Regras puras da auditoria administrativa (sem banco): nomes das ações, o que pode ser gravado e a diferença entre
// o antes e o depois. Usadas pelo registro (audit.ts), pela tela de Auditoria e pelos testes.

export const AUDIT_ACTIONS = {
  SAAS_CLIENT_CREATED: "Cliente SaaS criado",
  USER_CREATED: "Usuário criado",
  ADMIN_USER_CREATED: "Usuário administrativo criado",
  SAAS_CLIENT_UPDATED: "Dados do cliente SaaS alterados",
  SUBSCRIPTION_ACTIVATED: "Assinatura ativada",
  PLAN_CHANGED: "Plano alterado",
  COMMERCIAL_TERMS_CHANGED: "Condição comercial alterada",
  CONTRACTED_PRICE_CHANGED: "Valor contratado alterado",
  SUBSCRIPTION_PAYMENT_REGISTERED: "Mensalidade registrada como paga",
  SAAS_CLIENT_SUSPENDED: "Cliente SaaS suspenso",
  SAAS_CLIENT_REACTIVATED: "Cliente SaaS reativado",
  USER_BLOCKED: "Acesso bloqueado",
  USER_UNBLOCKED: "Acesso liberado",
  PASSWORD_RESET: "Senha redefinida",
  PLAN_CREATED: "Plano criado no catálogo",
  PLAN_UPDATED: "Plano do catálogo alterado",
  INVESTOR_CREATED: "Investidor cadastrado",
  INVESTOR_UPDATED: "Dados do investidor alterados",
  INVESTOR_STATUS_CHANGED: "Status do investidor alterado",
  INVESTMENT_CREATED: "Investimento cadastrado",
  INVESTMENT_UPDATED: "Dados do investimento alterados",
  INVESTMENT_STATUS_CHANGED: "Status do investimento alterado",
  INVESTMENT_DOCUMENT_UPLOADED: "Documento do investimento enviado",
  INVESTMENT_DOCUMENT_REPLACED: "Documento do investimento substituído",
  INVESTMENT_CONTRACTOR_UPDATED: "Dados da empresa contratante alterados",
  INVESTMENT_CONTRACT_GENERATED: "Contrato de investimento gerado",
  INVESTMENT_CONTRACT_SENT: "Contrato marcado como enviado para assinatura",
  INVESTMENT_SCHEDULE_UPDATED: "Cronograma de pagamentos ao investidor alterado",
  OPERATION_UPDATED: "Operação corrigida (sem pagamentos)",
  OPERATION_MARKED_DELINQUENT: "Contrato transferido para Inadimplentes",
  OPERATION_RETURNED_TO_PORTFOLIO: "Contrato voltou de Inadimplentes para a carteira",
  OPERATION_SETTLED_EARLY: "Empréstimo liquidado antecipadamente",
  PAYMENT_CONVERTED_TO_INTEREST: "Recebimento convertido para juros",
  OPERATION_INSTALLMENT_DEFERRED: "Parcela renegociada para o final do contrato",
  OPERATION_RENEGOTIATED: "Operações renegociadas em um novo contrato",
  FINANCE_MOVEMENT_REGISTERED: "Movimentação financeira registrada",
  BANK_ACCOUNT_CREATED: "Banco cadastrado no Fluxo de caixa",
  BANK_ACCOUNT_UPDATED: "Banco do Fluxo de caixa alterado",
  BANK_ACCOUNT_DELETED: "Banco do Fluxo de caixa excluído",
  BANK_ENTRY_CREATED: "Lançamento bancário registrado",
  BANK_ENTRY_UPDATED: "Lançamento bancário alterado",
  BANK_ENTRY_DELETED: "Lançamento bancário excluído",
  INVESTMENT_CAPITAL_ENTRY_REGISTERED: "Entrada do investimento registrada no capital",
  INVESTMENT_PAYMENT_REGISTERED: "Pagamento a investidor registrado (baixa)",
  INVESTMENT_PRIOR_CONTRIBUTION_DECLARED: "Aporte anterior indicado para contrato de investidor",
  WALLET_INITIAL_CAPITAL_CHANGED: "Capital inicial da carteira definido ou alterado",
  INVESTOR_BANK_ACCOUNT_CREATED: "Conta bancária do investidor cadastrada",
  INVESTOR_BANK_ACCOUNT_UPDATED: "Conta bancária do investidor alterada",
  INVESTOR_BANK_ACCOUNT_ARCHIVED: "Conta bancária do investidor retirada",
  INVESTOR_DOCUMENT_UPLOADED: "Documento do investidor enviado",
  INVESTOR_DOCUMENT_REMOVED: "Documento do investidor retirado",
  INVESTMENT_RENEWED: "Contrato de investimento renovado",
  INVESTMENT_SETTLED_EARLY: "Contrato de investimento liquidado antecipadamente",
  MANAGER_CREATED: "Gerente de contas cadastrado",
  MANAGER_UPDATED: "Gerente de contas alterado",
  MANAGER_CLIENT_LINKED: "Cliente indicado vinculado a gerente de contas",
  MANAGER_CLIENT_UNLINKED: "Cliente indicado desvinculado de gerente de contas",
  MANAGER_OPERATION_TRANSFERRED: "Contrato transferido para gerente de contas",
  MANAGER_COMMISSION_PAID: "Comissão paga a gerente de contas",
  MANAGER_COMMISSION_REVERSED: "Estorno de comissão paga a gerente de contas",
  MANAGER_COMMISSION_COMPOSITION_RECORDED: "Composição histórica de fechamento de comissão registrada",
  MANAGER_ADJUSTMENT_CREATED: "Lançamento no fechamento de comissão", MANAGER_ADJUSTMENT_DELETED: "Lançamento pendente de comissão excluído",
  MANAGER_ACCESS_CREATED: "Acesso de leitura criado para gerente de contas",
  MANAGER_PASSWORD_RESET: "Senha de gerente de contas redefinida",
  MANAGER_DELETED: "Gerente de contas excluído",
  CLIENT_REGISTERED_BY_MANAGER: "Cliente cadastrado por gerente de contas",
  OPERATION_REQUESTED_BY_MANAGER: "Pedido de operação enviado por gerente de contas",
  OPERATION_REQUEST_APPROVED: "Pedido de operação de gerente aprovado",
  CREDIT_PROPOSAL_REGISTERED: "Proposta de crédito cadastrada",
  CREDIT_PROPOSAL_MOVED: "Proposta de crédito movida na esteira",
  CREDIT_PROPOSAL_REJECTED: "Proposta de crédito reprovada",
  CREDIT_PROPOSAL_LINK_CHANGED: "Link de proposta alterado",
  CREDIT_PROPOSAL_REVIEWED: "Proposta de crédito conferida",
  CREDIT_PROPOSAL_ACCEPTED: "Oferta de crédito aceita pelo cliente",
  CREDIT_PROPOSAL_DECLINED: "Oferta de crédito recusada pelo cliente",
  CREDIT_PROPOSAL_FILL_LINK_CHANGED: "Link para o cliente completar a proposta alterado",
  CREDIT_PROPOSAL_CLIENT_DATA_SUBMITTED: "Cadastro completo enviado pelo cliente na proposta",
  CREDIT_POLICY_UPDATED: "Política de crédito alterada",
  OPERATION_PIX_CONFIRMED: "Pix de operação aprovada confirmado",
  OPERATION_REQUEST_REJECTED: "Pedido de operação de gerente reprovado",
} as const;
export type AuditAction = keyof typeof AUDIT_ACTIONS;

export const AUDIT_ENTITIES: Record<string, string> = {
  tenant: "Cliente SaaS", subscription: "Assinatura", user: "Usuário", plan: "Plano", subscription_charge: "Mensalidade",
  investor: "Investidor", investment: "Investimento", investment_document: "Documento do investimento",
  investment_contract: "Contrato gerado", investment_contractor: "Empresa contratante",
  capital_movement: "Movimentação financeira", wallet: "Carteira", investment_payment: "Pagamento a investidor",
  investor_bank_account: "Conta bancária do investidor", investor_document: "Documento do investidor",
  bank_account: "Banco (Fluxo de caixa)", bank_entry: "Lançamento bancário",
  account_manager: "Gerente de contas", account_manager_payout: "Comissão paga ao gerente", account_manager_adjustment: "Lançamento de comissão do gerente",
};

// Nunca gravar segredos: qualquer chave com estes nomes é descartada do antes/depois.
const SECRET_KEY = /pass(word)?|hash|token|secret/i;

export type AuditSnapshot = Record<string, unknown>;

// Copia só valores simples (texto, número, booleano, nulo, data), sem segredos e sem chaves indefinidas.
export function cleanSnapshot(values: Record<string, unknown> | null | undefined): AuditSnapshot | null {
  if (!values) return null;
  const result: AuditSnapshot = {};
  for (const [key, value] of Object.entries(values)) {
    if (SECRET_KEY.test(key) || value === undefined) continue;
    if (value instanceof Date) result[key] = value.toISOString();
    else if (value === null || ["string", "number", "boolean"].includes(typeof value)) result[key] = value;
  }
  return result;
}

// Campos que mudaram entre o antes e o depois (os iguais ficam de fora).
export function changedFields(before: AuditSnapshot | null, after: AuditSnapshot | null) {
  const keys = new Set([...Object.keys(before ?? {}), ...Object.keys(after ?? {})]);
  return [...keys].filter((key) => (before?.[key] ?? null) !== (after?.[key] ?? null)).sort();
}

// Primeiro endereço de x-forwarded-for (o cliente; os seguintes são proxies), ou x-real-ip.
export function clientIp(forwardedFor: string | null, realIp: string | null) {
  const first = forwardedFor?.split(",")[0]?.trim();
  const ip = first || realIp?.trim() || null;
  return ip ? ip.slice(0, 64) : null;
}

export const AUDIT_FIELD_LABELS: Record<string, string> = {
  name: "Nome", email: "E-mail", tenantName: "Nome do ambiente", contactPhone: "Telefone", status: "Status", planId: "Plano", planName: "Plano",
  contractedPriceCents: "Valor contratado (centavos)", commercialCondition: "Condição comercial", activatedAt: "Data de ativação",
  firstDueDate: "Primeiro vencimento", nextDueDate: "Próximo vencimento", graceDays: "Tolerância (dias)", expiresAt: "Fim do teste",
  active: "Acesso liberado", mustChangePassword: "Precisa trocar a senha", role: "Papel", priceInCents: "Preço padrão (centavos)",
  description: "Descrição", dueDate: "Vencimento", amountCents: "Valor (centavos)", paidAt: "Pago em", sessionsClosed: "Sessões encerradas",
  document: "CPF/CNPJ", birthDate: "Data de nascimento", phone: "Telefone", whatsapp: "WhatsApp", instagram: "Instagram", facebook: "Facebook", tiktok: "TikTok", notes: "Observações",
  investorId: "Investidor", investorName: "Investidor", agreedRateBps: "Taxa combinada (pontos-base)", ratePeriod: "Período da taxa",
  startDate: "Início", maturityDate: "Vencimento do contrato", dueDay: "Dia de vencimento", kind: "Tipo de documento", fileName: "Arquivo",
  contentType: "Formato", sizeBytes: "Tamanho (bytes)", replacedDocumentId: "Documento substituído",
  address: "Endereço", legalName: "Razão social", representativeName: "Representante legal", representativeDocument: "CPF do representante",
  confirmed: "Dados confirmados", version: "Versão do contrato", contractId: "Contrato gerado", sha256: "Hash do arquivo (SHA-256)",
  templateVersion: "Modelo", includesNotes: "Observações no contrato", signedContractKept: "Contrato assinado mantido", sent: "Enviado para assinatura",
  contractVersion: "Versão assinada",
  direction: "Entrada ou saída", category: "Categoria", occurredAt: "Data da movimentação", cycleNumber: "Ciclo da carteira",
  initialCapitalCents: "Capital inicial (centavos)", openingBalanceCents: "Saldo inicial (centavos)", openingDate: "Data do saldo inicial",
};
