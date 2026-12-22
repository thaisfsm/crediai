// Consolida a carteira do tenant a partir das linhas do banco. Funções puras: sem acesso a banco.
import { addDays, daysBetween, formatDate, initialsOf, shortDate, todayIso } from "./format";
import type { ClientProfile } from "./client-profile";
import type { ChartSeries } from "./chart";
import { interestModeOf, operationLedger, paymentLabel, type AllocationOrder, type Frequency, type PaymentMode, type PendingPeriod, type PeriodView, type LedgerPeriod, type LedgerTerms, type PaymentKind, type ScheduleItem } from "./rules";

export type OperationStatus = "OPEN" | "PAID" | "CANCELED" | "RENEGOTIATED";

export type ClientRecord = ClientProfile & { id: string; name: string; document: string | null; phone: string | null; notes: string | null; onlineCasinoBettor: boolean; archivedAt: string | null; createdAt: string };
export type DeferralRecord = { id: string; originalNumber: number; originalDueDate: string; originalAmountCents: number; additionCents: number; newDueDate: string; newAmountCents: number; reason: string | null; createdAt: string };
export type OperationCorrection = { id: string; reason: string; changes: { field: string; before: string | null; after: string | null }[]; editedAt: string; editedBy: string | null };
export type OperationRecord = {
  id: string; clientId: string; clientName: string; principalCents: number; interestRateBps: number; interestCents: number; totalCents: number;
  loanDate: string; dueDate: string; status: OperationStatus; settledAt: string | null; calculationRule: string; createdAt: string;
  // Operação RENEGOTIATED: contrato novo para onde foi, data, e o principal/juros em aberto que levou para ele.
  renegotiatedIntoId?: string | null; renegotiatedOn?: string | null; renegotiatedAt?: string | null;
  renegotiatedPrincipalCents?: number | null; renegotiatedInterestCents?: number | null;
  // Liquidação antecipada: pagamento final negociado, saldo que a operação tinha antes dele e desconto (juros não cobrados).
  settlementPaymentId?: string | null; settlementBalanceCents?: number | null; settlementDiscountCents?: number | null;
  paymentOrder?: "INTEREST_FIRST" | "PRINCIPAL_FIRST";
  // Data em que o contrato foi transferido para Inadimplentes (null = na carteira).
  delinquentOn?: string | null;
  // Para operação excluída (CANCELED): quando foi excluída. Só ela usa este campo.
  updatedAt?: string;
  // Ciclo da carteira em que a operação foi feita (só preenchido no relatório com todos os ciclos).
  cycleNumber?: number;
  // Renovações por pagamento só dos juros. interestCents/totalCents acima são sempre os do período original.
  renewals?: RenewalRecord[];
  // Parcelas jogadas para o final (só empréstimo parcelado), em ordem de criação.
  deferrals?: DeferralRecord[];
  // Modalidade: pagamento único (padrão) ou parcelado com parcela fixa.
  modality?: OperationModality; installmentCount?: number | null; installmentCents?: number | null; firstDueDate?: string | null; customDueDates?: string[] | null; customAmounts?: number[] | null;
  // Periodicidade do pagamento único (mensal, quinzenal ou diário). Operações antigas: mensal.
  frequency?: Frequency;
  // Correções feitas antes de qualquer pagamento (Etapa G), mais antiga primeiro.
  corrections?: OperationCorrection[];
};
export type OperationModality = "SINGLE" | "INSTALLMENT";
// Renovação de período: o pagamento que a gerou, o vencimento antes e depois e os juros do novo período.
export type RenewalRecord = { id: string; paymentId: string; periodNumber: number; previousDueDate: string; newDueDate: string; principalBaseCents: number; interestCents: number; createdAt: string };
// Correção feita em um pagamento: valores de antes e de depois.
export type PaymentRevisionRecord = { id: string; previousAmountCents: number; previousPaidAt: string; amountCents: number; paidAt: string; editedAt: string; editedBy: string | null };
// Reclassificação do tipo de um pagamento (ex.: Converter para juros): o motivo guarda valor, data e divisão de antes.
export type PaymentReclassificationRecord = { id: string; reason: string; createdAt: string; authorizedBy: string };
// mode/allocationOrder: modalidade e ordem de apropriação gravadas no pagamento (0054); null nos pagamentos anteriores.
export type PaymentRecord = { id: string; operationId: string; clientName: string; amountCents: number; paidAt: string; notes: string | null; createdAt: string; revisions?: PaymentRevisionRecord[]; reclassifications?: PaymentReclassificationRecord[]; mode?: PaymentMode | null; allocationOrder?: AllocationOrder | null; period?: number | null;
  // Multa recebida junto com o pagamento (receita de multa, fora do extrato do contrato; ver penalty.ts). 0 = sem multa.
  penaltyCents?: number };
// renewedPeriod: o período que este pagamento renovou (pagamento somente de juros), com o novo vencimento.
export type AllocatedPayment = PaymentRecord & { interestCents: number; principalCents: number; kind: PaymentKind; renewedPeriod: LedgerPeriod | null };
export type CapitalMovementKind = "CONTRIBUTION" | "WITHDRAWAL" | "CONTRIBUTION_REVERSAL" | "OTHER_INCOME";
// category/description/source/createdByUserId: lançamentos do módulo Financeiro (os antigos, da tela Capital, não têm).
export type CapitalMovementRecord = {
  id: string; kind: CapitalMovementKind; amountCents: number; occurredAt: string; notes: string | null; reversedMovementId: string | null; createdAt: string;
  category?: string | null; description?: string | null; source?: string; createdByUserId?: string | null;
  // Receita de multa: o pagamento de operação ao qual esta entrada pertence (chave pen-<id>, penalty.ts).
  penaltyPaymentId?: string | null;
  // Movimento ligado a multa (penalty.ts): receita ativa, receita estornada ou a saída do estorno.
  penaltyRole?: "PENALTY" | "PENALTY_VOIDED" | "PENALTY_REVERSAL" | null;
};

// Extrato do capital: cada linha soma (+) ou tira (−) do capital disponível; o saldo final é o capital disponível atual.
export type CapitalLedgerKind = "INITIAL" | "CONTRIBUTION" | "CONTRIBUTION_REVERSAL" | "WITHDRAWAL" | "OTHER_INCOME" | "LOAN" | "LOAN_CANCELED" | "RENEGOTIATION" | "PAYMENT";
// reversible/reversed: só para aportes (botão "Estornar aporte" e marca de estornado). Os demais campos opcionais são
// a origem de cada linha, usada pelo extrato do módulo Financeiro (cashflow.ts).
export type CapitalLedgerEntry = {
  key: string; kind: CapitalLedgerKind; date: string; description: string; amountCents: number; balanceCents: number; movementId?: string; reversed?: boolean;
  category?: string | null; notes?: string | null; source?: string; createdByUserId?: string | null; operationCode?: string; principalCents?: number; interestCents?: number;
  penaltyPaymentId?: string | null; penaltyRole?: "PENALTY" | "PENALTY_VOIDED" | "PENALTY_REVERSAL" | null;
};
export const capitalLedgerLabels: Record<CapitalLedgerKind, string> = {
  INITIAL: "Capital inicial", CONTRIBUTION: "Aporte", CONTRIBUTION_REVERSAL: "Estorno de aporte", WITHDRAWAL: "Retirada", OTHER_INCOME: "Outra entrada",
  LOAN: "Capital utilizado em operação", LOAN_CANCELED: "Operação excluída", RENEGOTIATION: "Principal levado à renegociação", PAYMENT: "Valor recebido de operação",
};

export type OperationState = "ACTIVE" | "DUE_TODAY" | "OVERDUE" | "PAID" | "CANCELED" | "RENEGOTIATED";
export type OperationView = Omit<OperationRecord, "renewals" | "deferrals"> & {
  // Na visão, interestCents e totalCents são os contratados até agora (período original + renovações); os do
  // período original ficam em originalInterestCents e originalTotalCents.
  originalInterestCents: number; originalTotalCents: number; renewals: RenewalRecord[]; renewalCount: number;
  // Período atual (1 = original), seus juros e o primeiro vencimento combinado.
  periodNumber: number; periodInterestCents: number; originalDueDate: string;
  // Vencimento do período atual e os juros pendentes período a período (mais antigo primeiro; vazio sem pendência).
  periodDueDate: string; pendingPeriods: PendingPeriod[]; periodViews: PeriodView[];
  modality: OperationModality; frequency: Frequency;
  // Parcelado e diário: as parcelas com o que já foi pago em cada uma e a próxima em aberto (null quando tudo foi pago).
  installments: ScheduleItem[]; nextInstallment: ScheduleItem | null;
  // Obrigações ativas do cronograma (a parcela renegociada fica só no histórico) e as renegociações feitas.
  installmentTotal: number; deferrals: DeferralRecord[];
  // Mensal e quinzenal: os períodos (o 1º é o do contrato; os seguintes vieram de renovações).
  periods: LedgerPeriod[];
  // Próximo vencimento: no pagamento único é o vencimento do período atual; no parcelado/diário, o da próxima parcela.
  nextDueDate: string;
  // Só para ordenar a lista de operações: a primeira obrigação ainda em aberto (parcela não totalmente paga ou período
  // atual com saldo), igual ao nextDueDate do extrato; null quando não resta nada em aberto (quitada).
  nextOpenDueDate: string | null;
  // Próximo valor a cobrar (juros do período ou a próxima parcela) e os termos usados pelas prévias da tela.
  amountDueCents: number; ledgerTerms: LedgerTerms;
  code: string; paidCents: number; interestPaidCents: number; principalPaidCents: number; penaltyReceivedCents: number; interestRemainingCents: number; principalRemainingCents: number;
  balanceCents: number; state: OperationState; daysUntilDue: number; payments: AllocatedPayment[];
  // Em aberto e transferida para Inadimplentes: o cliente continua devendo, mas ela fica fora dos totais e das cobranças da carteira.
  delinquent: boolean;
  // Tempo da operação: do empréstimo até hoje (ou até a quitação) e em quantos meses diferentes houve pagamento.
  elapsedUntil: string; paymentMonths: number;
  // Rastreio da renegociação: códigos das operações que originaram este contrato e o código do contrato novo que substituiu esta.
  renegotiatedFrom: { id: string; code: string; principalCents: number; interestCents: number }[]; renegotiatedIntoCode: string | null;
};

// Totais de um conjunto de operações (um cliente ou a carteira). Só usa pagamentos registrados:
// juros recebidos são juros realizados; juros restantes das operações em aberto ainda são só previstos.
// Principal "novo" de uma operação: o de um contrato de renegociação já saiu do caixa nas operações antigas, então só
// conta o que passa do principal levado delas (normalmente zero). Assim emprestado − recuperado = principal em aberto.
export const newPrincipalCents = (operation: Pick<OperationView, "principalCents" | "renegotiatedFrom">) =>
  operation.principalCents - (operation.renegotiatedFrom ?? []).reduce((total, from) => total + from.principalCents, 0);

// Operação que conta na carteira: em aberto e não transferida para Inadimplentes.
export const inActivePortfolio = (operation: Pick<OperationView, "status" | "delinquent">) => operation.status === "OPEN" && !operation.delinquent;

export function summarizeOperations(operations: OperationView[]) {
  const sum = (pick: (operation: OperationView) => number) => operations.reduce((total, operation) => total + pick(operation), 0);
  const open = operations.filter((operation) => operation.status === "OPEN");
  return {
    operationCount: operations.length,
    openCount: open.length,
    paidCount: operations.filter((operation) => operation.status === "PAID").length,
    overdueCount: open.filter((operation) => operation.state === "OVERDUE").length,
    principalCents: sum(newPrincipalCents),
    interestCents: sum((operation) => operation.interestCents),
    renewalCount: sum((operation) => operation.renewalCount),
    totalCents: sum((operation) => operation.totalCents),
    originalTotalCents: sum((operation) => operation.originalTotalCents),
    paidCents: sum((operation) => operation.paidCents),
    interestPaidCents: sum((operation) => operation.interestPaidCents),
    principalPaidCents: sum((operation) => operation.principalPaidCents),
    principalRemainingCents: sum((operation) => operation.principalRemainingCents),
    interestRemainingCents: sum((operation) => operation.interestRemainingCents),
    balanceCents: sum((operation) => operation.balanceCents),
    // Parte dos valores em aberto acima que está em Inadimplentes.
    delinquentCount: operations.filter((operation) => operation.delinquent).length,
    delinquentPrincipalCents: sum((operation) => (operation.delinquent ? operation.principalRemainingCents : 0)),
    delinquentInterestCents: sum((operation) => (operation.delinquent ? operation.interestRemainingCents : 0)),
    paymentCount: sum((operation) => operation.payments.length),
    firstLoanDate: operations.reduce<string | null>((first, operation) => (first === null || operation.loanDate < first ? operation.loanDate : first), null),
  };
}
export type OperationsSummary = ReturnType<typeof summarizeOperations>;

export type ChargeTone = "due" | "late" | "received";
export type ChargeItem = { key: string; operationId: string; clientName: string; initials: string; color: string; detail: string; amountCents: number; status: string; tone: ChargeTone };
export type ChargeFilter = "Hoje" | "Amanhã" | "Próximas" | "Em atraso" | "Histórico";
export type ChartPeriod = "7D" | "30D" | "90D";

const avatarColors = ["mint", "violet", "peach", "sky"];
function colorFor(value: string) {
  let hash = 0;
  for (const char of value) hash = (hash * 31 + char.charCodeAt(0)) >>> 0;
  return avatarColors[hash % avatarColors.length];
}

export function operationCode(id: string) {
  return `OP-${id.replace(/^op_/, "").slice(0, 6).toUpperCase()}`;
}

function relativeDue(days: number) {
  if (days === 0) return "Vence hoje";
  if (days === 1) return "Amanhã";
  if (days > 1) return `Em ${days} dias`;
  return days === -1 ? "Atrasado há 1 dia" : `Atrasado há ${-days} dias`;
}

function relativePaid(paidAt: string, today: string) {
  const days = daysBetween(paidAt, today);
  if (days === 0) return "Recebido hoje";
  if (days === 1) return "Recebido ontem";
  return `Recebido em ${shortDate(paidAt)}`;
}

// Vencimento original (o primeiro combinado): first_due_date; nas operações antigas de pagamento único, o vencimento
// antes da primeira renovação; sem renovação, o vencimento gravado. Usado na carteira e nos Registros da plataforma.
export function originalDueDateOf(firstDueDate: string | null | undefined, firstRenewalPreviousDueDate: string | null | undefined, dueDate: string) {
  return firstDueDate ?? firstRenewalPreviousDueDate ?? dueDate;
}

// Ordem da lista "Operações da carteira": pela próxima obrigação em aberto, da mais antiga (inclusive vencida) para a
// mais distante; empate pela criação e pelo id. Sem obrigação em aberto (quitadas) vão para o fim, das mais recentes
// para as mais antigas. Só ordena: não muda vencimento, situação nem valor de nenhuma operação.
export function compareByNextOpenDue(a: Pick<OperationView, "nextOpenDueDate" | "createdAt" | "id" | "loanDate">, b: Pick<OperationView, "nextOpenDueDate" | "createdAt" | "id" | "loanDate">) {
  if (a.nextOpenDueDate && b.nextOpenDueDate) return a.nextOpenDueDate.localeCompare(b.nextOpenDueDate) || a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id);
  if (a.nextOpenDueDate) return -1;
  if (b.nextOpenDueDate) return 1;
  return b.loanDate.localeCompare(a.loanDate) || b.createdAt.localeCompare(a.createdAt) || a.id.localeCompare(b.id);
}

// Ordem das Cobranças (todas as abas): pela mesma próxima obrigação em aberto (nextOpenDueDate, vinda do extrato em
// rules.ts), da vencida há mais tempo para a mais distante; empate pelo nome do cliente e pelo id da operação. Sem
// obrigação em aberto vai para o fim. Só ordena: não muda vencimento, situação nem valor.
export function compareCharges(a: Pick<OperationView, "nextOpenDueDate" | "clientName" | "id">, b: Pick<OperationView, "nextOpenDueDate" | "clientName" | "id">) {
  if (a.nextOpenDueDate !== b.nextOpenDueDate) {
    if (!a.nextOpenDueDate) return 1;
    if (!b.nextOpenDueDate) return -1;
    return a.nextOpenDueDate.localeCompare(b.nextOpenDueDate);
  }
  return a.clientName.localeCompare(b.clientName, "pt-BR") || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
}

// Recebe só os dados do ciclo atual da carteira (operações, pagamentos e movimentos de capital); ciclos encerrados
// pelo "Zerar carteira" ficam no banco e não entram nos cards.
export function buildPortfolio({ initialCapitalCents, hasWallet, walletCreatedOn = null, cycleNumber = 1, capitalMovements = [], operations, payments, today }: {
  initialCapitalCents: number; hasWallet: boolean; walletCreatedOn?: string | null; cycleNumber?: number; capitalMovements?: CapitalMovementRecord[];
  operations: OperationRecord[]; payments: PaymentRecord[]; today: string;
}) {
  const paymentsByOperation = new Map<string, PaymentRecord[]>();
  for (const payment of payments) paymentsByOperation.set(payment.operationId, [...(paymentsByOperation.get(payment.operationId) ?? []), payment]);

  const views: OperationView[] = operations.map(({ renewals: renewalRows = [], deferrals: deferralRows = [], ...operation }) => {
    const renewals = [...renewalRows].sort((a, b) => a.periodNumber - b.periodNumber);
    const modality: OperationModality = operation.modality ?? "SINGLE";
    const frequency: Frequency = operation.frequency ?? "MONTHLY";
    // Primeiro vencimento combinado. Operações antigas de pagamento único não o gravavam: é o vencimento antes da
    // primeira renovação registrada ou, sem renovação registrada, o vencimento gravado.
    const originalDueDate = originalDueDateOf(operation.firstDueDate, renewals.find((renewal) => renewal.periodNumber === 2)?.previousDueDate, operation.dueDate);
    const ledgerTerms: LedgerTerms = {
      modality, frequency, interestMode: interestModeOf(operation.calculationRule), principalCents: operation.principalCents, interestRateBps: operation.interestRateBps, interestCents: operation.interestCents,
      firstDueDate: originalDueDate, installmentCount: operation.installmentCount ?? null, installmentCents: operation.installmentCents ?? null, customDueDates: operation.customDueDates ?? null, customAmounts: operation.customAmounts ?? null, renewals,
      settlementPaymentId: operation.settlementPaymentId ?? null, paymentOrder: operation.paymentOrder === "PRINCIPAL_FIRST" ? "PRINCIPAL_FIRST" : "INTEREST_FIRST",
      deferrals: deferralRows.map((item) => ({ originalNumber: item.originalNumber, additionCents: item.additionCents, newDueDate: item.newDueDate, newAmountCents: item.newAmountCents })),
    };
    // Toda a conta (juros/principal de cada pagamento, período, vencimento, saldo e situação) vem do extrato em rules.ts.
    const ledger = operationLedger(ledgerTerms, paymentsByOperation.get(operation.id) ?? [], today);
    const open = operation.status === "OPEN";
    const state: OperationState = operation.status === "PAID" ? "PAID" : operation.status === "CANCELED" ? "CANCELED" : operation.status === "RENEGOTIATED" ? "RENEGOTIATED" : ledger.state === "PAID" ? "ACTIVE" : ledger.state;
    const daysUntilDue = open ? ledger.daysUntilDue : daysBetween(today, ledger.nextDueDate);
    return {
      ...operation, code: operationCode(operation.id), state, daysUntilDue, delinquent: open && Boolean(operation.delinquentOn),
      interestCents: ledger.interestCents, totalCents: ledger.totalCents, originalInterestCents: operation.interestCents, originalTotalCents: operation.totalCents,
      renewals, renewalCount: ledger.renewalCount, periodNumber: ledger.periodNumber, modality, frequency, periods: ledger.periods,
      installments: ledger.schedule, installmentTotal: ledger.schedule.filter((item) => item.state !== "DEFERRED").length, deferrals: deferralRows, nextInstallment: ledger.nextItem, nextDueDate: ledger.nextDueDate,
      nextOpenDueDate: open && ledger.balanceCents > 0 ? ledger.nextItem?.dueDate ?? ledger.nextDueDate : null,
      periodInterestCents: ledger.periodInterestCents, periodDueDate: ledger.periodDueDate, pendingPeriods: open ? ledger.pendingPeriods : [], periodViews: ledger.periodViews, originalDueDate, amountDueCents: open ? ledger.amountDueCents : 0, ledgerTerms,
      paidCents: ledger.paidCents, interestPaidCents: ledger.interestPaidCents, principalPaidCents: ledger.principalPaidCents,
      // Multas recebidas: receita à parte, nunca somada a paidCents, juros, principal ou saldo.
      penaltyReceivedCents: ledger.items.reduce((total, payment) => total + (payment.penaltyCents ?? 0), 0),
      interestRemainingCents: open ? ledger.interestRemainingCents : 0,
      principalRemainingCents: open ? ledger.principalRemainingCents : 0,
      balanceCents: open ? ledger.balanceCents : 0,
      payments: [...ledger.items].reverse(),
      elapsedUntil: operation.status === "PAID" && operation.settledAt ? operation.settledAt : today,
      paymentMonths: new Set(ledger.items.map((payment) => payment.paidAt.slice(0, 7))).size,
      renegotiatedFrom: [], renegotiatedIntoCode: null,
    };
  });

  for (const view of views) {
    view.renegotiatedFrom = views.filter((other) => other.status === "RENEGOTIATED" && other.renegotiatedIntoId === view.id)
      .map((other) => ({ id: other.id, code: other.code, principalCents: other.renegotiatedPrincipalCents ?? 0, interestCents: other.renegotiatedInterestCents ?? 0 }));
    view.renegotiatedIntoCode = view.renegotiatedIntoId ? operationCode(view.renegotiatedIntoId) : null;
  }
  const live = views.filter((operation) => operation.status !== "CANCELED");
  // "open" é a carteira: as operações em Inadimplentes saem dos cards, das cobranças e dos vencimentos (o capital não muda).
  const open = views.filter(inActivePortfolio);
  const delinquent = views.filter((operation) => operation.delinquent);
  // Cobranças: operações em aberto com obrigação pendente, na ordem de cobrança. Uma operação em aberto sem saldo não
  // entra em Hoje/Amanhã/Próximas/Em atraso nem nos contadores; em "Em aberto" fica no fim (chargeOrder).
  const byDue = open.filter((operation) => operation.nextOpenDueDate !== null).sort(compareCharges);
  const sum = (values: number[]) => values.reduce((total, value) => total + value, 0);

  // Caixa: entra com o capital inicial, os aportes e as outras entradas manuais, sai com retiradas (salário, sócio,
  // despesas, impostos e outras saídas do Financeiro), estornos de aporte e o principal das operações, e volta com cada
  // pagamento recebido (principal e juros). Juros ainda não recebidos nunca entram no capital disponível.
  const movementTotal = (kind: CapitalMovementKind) => sum(capitalMovements.filter((movement) => movement.kind === kind).map((movement) => movement.amountCents));
  const contributionsCents = movementTotal("CONTRIBUTION") - movementTotal("CONTRIBUTION_REVERSAL");
  const withdrawalsCents = movementTotal("WITHDRAWAL");
  const otherIncomeCents = movementTotal("OTHER_INCOME");
  const usedCapitalCents = sum(live.map((operation) => operation.principalCents));
  const receivedCents = sum(payments.map((payment) => payment.amountCents));
  // Renegociação: o principal em aberto das operações antigas volta ao caixa e sai de novo no contrato novo (líquido zero).
  const renegotiatedCents = sum(views.filter((operation) => operation.status === "RENEGOTIATED").map((operation) => operation.renegotiatedPrincipalCents ?? 0));
  const summary = {
    hasWallet,
    cycleNumber,
    // Carteira nova ou ciclo recém-aberto: pede o capital inicial no dashboard e na tela Capital.
    needsInitialCapital: !hasWallet || (initialCapitalCents === 0 && operations.length === 0 && capitalMovements.length === 0),
    initialCapitalCents,
    contributionsCents,
    // Aportes lançados (brutos) e estornos de aporte, para mostrar separados na tela Capital.
    grossContributionsCents: movementTotal("CONTRIBUTION"),
    reversalsCents: movementTotal("CONTRIBUTION_REVERSAL"),
    withdrawalsCents,
    otherIncomeCents,
    investedCents: initialCapitalCents + contributionsCents,
    usedCapitalCents,
    availableCents: initialCapitalCents + contributionsCents + otherIncomeCents - withdrawalsCents - usedCapitalCents + receivedCents + renegotiatedCents,
    // Principal que ainda não voltou: disponível + emprestado = capital aportado + juros recebidos.
    lentCents: sum(open.map((operation) => operation.principalRemainingCents)),
    receivableCents: sum(open.map((operation) => operation.balanceCents)),
    // Juros que ainda faltam receber nas operações em aberto (os já recebidos ficam em receivedInterestCents).
    expectedInterestCents: sum(open.map((operation) => operation.interestRemainingCents)),
    receivedInterestCents: sum(views.map((operation) => operation.interestPaidCents)),
    receivedPrincipalCents: sum(views.map((operation) => operation.principalPaidCents)),
    receivedCents,
    delinquent: {
      count: delinquent.length, clientCount: new Set(delinquent.map((operation) => operation.clientId)).size,
      principalCents: sum(delinquent.map((operation) => operation.principalRemainingCents)),
      interestCents: sum(delinquent.map((operation) => operation.interestRemainingCents)),
      balanceCents: sum(delinquent.map((operation) => operation.balanceCents)),
    },
    counts: {
      total: live.length - delinquent.length,
      active: open.length,
      paid: views.filter((operation) => operation.status === "PAID").length,
      dueToday: byDue.filter((operation) => operation.daysUntilDue === 0).length,
      overdue: byDue.filter((operation) => operation.daysUntilDue < 0).length,
    },
  };

  const toCharge = (operation: OperationView): ChargeItem => ({
    key: operation.id, operationId: operation.id, clientName: operation.clientName, initials: initialsOf(operation.clientName), color: colorFor(operation.clientId),
    detail: operation.nextInstallment
      ? `Op. #${operation.code} · Parcela ${operation.nextInstallment.number}/${operation.installmentTotal} · Vence ${formatDate(operation.nextDueDate)}`
      : `Op. #${operation.code}${operation.periodNumber > 1 ? ` · ${operation.periodNumber}º período` : ""} · Vence ${formatDate(operation.nextDueDate)}`,
    amountCents: operation.nextInstallment ? operation.nextInstallment.remainingCents : operation.balanceCents,
    status: relativeDue(operation.daysUntilDue), tone: operation.daysUntilDue < 0 ? "late" : "due",
  });
  const operationById = new Map(views.map((operation) => [operation.id, operation]));
  const allocated = views.flatMap((operation) => operation.payments);
  const history: ChargeItem[] = allocated.sort((a, b) => b.paidAt.localeCompare(a.paidAt) || b.createdAt.localeCompare(a.createdAt)).slice(0, 20).map((payment) => {
    const operation = operationById.get(payment.operationId);
    return {
      key: payment.id, operationId: payment.operationId, clientName: payment.clientName, initials: initialsOf(payment.clientName), color: colorFor(operation?.clientId ?? payment.clientName),
      detail: `Op. #${operationCode(payment.operationId)} · ${paymentLabel(payment)} · Pago em ${formatDate(payment.paidAt)}`, amountCents: payment.amountCents,
      status: relativePaid(payment.paidAt, today), tone: "received",
    };
  });
  const charges: Record<ChargeFilter, ChargeItem[]> = {
    Hoje: byDue.filter((operation) => operation.daysUntilDue === 0).map(toCharge),
    Amanhã: byDue.filter((operation) => operation.daysUntilDue === 1).map(toCharge),
    Próximas: byDue.filter((operation) => operation.daysUntilDue >= 1 && operation.daysUntilDue <= 7).map(toCharge),
    "Em atraso": byDue.filter((operation) => operation.daysUntilDue < 0).map(toCharge),
    Histórico: history,
  };
  const upcoming = byDue.filter((operation) => operation.daysUntilDue >= 0).slice(0, 4);

  // Saldo a receber da carteira no fim de cada dia, usando só datas registradas.
  const receivableAt = (day: string) => sum(live.map((operation) => {
    if (operation.loanDate > day) return 0;
    if (operation.status === "PAID" && operation.settledAt && operation.settledAt <= day) return 0;
    if (operation.status === "RENEGOTIATED" && operation.renegotiatedOn && operation.renegotiatedOn <= day) return 0;
    if (operation.delinquentOn && operation.delinquentOn <= day) return 0;
    const paid = sum(payments.filter((payment) => payment.operationId === operation.id && payment.paidAt <= day).map((payment) => payment.amountCents));
    // Os juros de um período renovado só passam a ser devidos a partir da renovação (pagamento ou vencimento).
    const renewed = sum(operation.periods.filter((period) => period.number > 1 && (period.openedOn ?? today) <= day).map((period) => period.interestCents));
    return Math.max(operation.originalTotalCents + renewed - paid, 0);
  }));
  const series = (spanDays: number, points: number) => {
    const days = Array.from({ length: points }, (_, index) => addDays(today, -Math.round(spanDays - (spanDays * index) / (points - 1))));
    return { dates: days, labels: days.map(shortDate), values: days.map(receivableAt) };
  };
  const chart: Record<ChartPeriod, ChartSeries> = { "7D": series(6, 7), "30D": series(30, 7), "90D": series(90, 7) };

  const reversedIds = new Set(capitalMovements.map((movement) => movement.reversedMovementId).filter(Boolean));
  const movementDescription = (movement: CapitalMovementRecord) => movement.description ?? movement.notes
    ?? (movement.kind === "WITHDRAWAL" ? "Retirada de capital" : movement.kind === "CONTRIBUTION" ? "Aporte de capital" : movement.kind === "OTHER_INCOME" ? "Outra entrada" : "Estorno de aporte");
  const canceled = views.filter((operation) => operation.status === "CANCELED");
  // Divisão de cada pagamento entre principal e juros (a mesma do extrato da operação), para o Financeiro.
  const allocationById = new Map(views.flatMap((operation) => operation.payments).map((payment) => [payment.id, payment]));
  const movements: Omit<CapitalLedgerEntry, "balanceCents">[] = ([
    ...capitalMovements.map((movement) => ({
      key: movement.id, kind: movement.kind, date: movement.occurredAt, description: movementDescription(movement), order: movement.createdAt,
      // O valor gravado é sempre positivo; o sinal vem do tipo (só aporte e outras entradas somam).
      amountCents: movement.kind === "CONTRIBUTION" || movement.kind === "OTHER_INCOME" ? movement.amountCents : -movement.amountCents,
      category: movement.category ?? null, notes: movement.description ? movement.notes : null, source: movement.source ?? "CAPITAL", createdByUserId: movement.createdByUserId ?? null,
      ...(movement.penaltyPaymentId ? { penaltyPaymentId: movement.penaltyPaymentId } : {}),
      ...(movement.penaltyRole ? { penaltyRole: movement.penaltyRole } : {}),
      ...(movement.kind === "CONTRIBUTION" ? { movementId: movement.id, reversed: reversedIds.has(movement.id) } : {}),
    })),
    // Operações excluídas continuam no extrato: a saída do capital e a devolução na exclusão se anulam.
    ...[...live, ...canceled].map((operation) => ({ key: operation.id, kind: "LOAN" as const, date: operation.loanDate, description: `${operation.clientName} · Op. #${operation.code}`, amountCents: -operation.principalCents, order: operation.createdAt, operationCode: operation.code })),
    ...canceled.map((operation) => {
      const canceledAt = operation.updatedAt ?? operation.createdAt;
      const canceledOn = todayIso(new Date(canceledAt));
      return { key: `${operation.id}-canceled`, kind: "LOAN_CANCELED" as const, date: canceledOn < operation.loanDate ? operation.loanDate : canceledOn, description: `${operation.clientName} · Op. #${operation.code}`, amountCents: operation.principalCents, order: canceledAt, operationCode: operation.code };
    }),
    ...views.filter((operation) => operation.status === "RENEGOTIATED").map((operation) => ({
      key: `${operation.id}-renegotiated`, kind: "RENEGOTIATION" as const, date: operation.renegotiatedOn ?? operation.loanDate, description: `${operation.clientName} · Op. #${operation.code}`,
      amountCents: operation.renegotiatedPrincipalCents ?? 0, order: operation.renegotiatedAt ?? operation.updatedAt ?? operation.createdAt, operationCode: operation.code,
    })),
    ...payments.map((payment) => ({
      key: payment.id, kind: "PAYMENT" as const, date: payment.paidAt, description: `${payment.clientName} · Op. #${operationCode(payment.operationId)}`, amountCents: payment.amountCents, order: payment.createdAt,
      operationCode: operationCode(payment.operationId), principalCents: allocationById.get(payment.id)?.principalCents ?? 0, interestCents: allocationById.get(payment.id)?.interestCents ?? 0,
    })),
  ] as (Omit<CapitalLedgerEntry, "balanceCents"> & { order: string })[]).sort((a, b) => a.date.localeCompare(b.date) || a.order.localeCompare(b.order))
    // "order" (criação) só desempata a ordenação; não vai para o extrato.
    .map((entry): Omit<CapitalLedgerEntry, "balanceCents"> => Object.fromEntries(Object.entries(entry).filter(([key]) => key !== "order")) as Omit<CapitalLedgerEntry, "balanceCents">);
  // O capital inicial abre o extrato, mesmo que a carteira tenha sido configurada depois de operações retroativas.
  const initialEntry = hasWallet ? [{ key: "initial", kind: "INITIAL" as const, date: walletCreatedOn ?? today, description: cycleNumber > 1 ? `Capital inicial do ciclo ${cycleNumber}` : "Capital inicial da carteira", amountCents: initialCapitalCents }] : [];
  let running = 0;
  const capitalLedger: CapitalLedgerEntry[] = [...initialEntry, ...movements].map((entry) => {
    running += entry.amountCents;
    return { ...entry, balanceCents: running };
  });

  // Operações excluídas (CANCELED) não aparecem em nenhuma lista nem card; só no extrato do capital.
  return { summary, profitability: summarizeOperations(live), operations: live, operationOrder: [...live].sort(compareByNextOpenDue).map((operation) => operation.id),
    chargeOrder: [...open].sort(compareCharges).map((operation) => operation.id), charges, upcoming, chart, capitalLedger: capitalLedger.reverse() };
}

export type Portfolio = ReturnType<typeof buildPortfolio>;
