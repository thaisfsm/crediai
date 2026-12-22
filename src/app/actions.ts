"use server";

import { randomUUID } from "node:crypto";
import { and, asc, eq, isNull, ne, or, sql } from "drizzle-orm";
import { revalidatePath } from "next/cache";
import { withTenantContext, type TenantTransaction } from "@/lib/auth/guards";
import { PHASE_KEYS, type ProposalPhase } from "@/lib/credit/phases";
import { newLinkToken } from "@/lib/credit/link-token";
import { respondToOffer } from "@/lib/credit/acceptance";
import { upsertClientFromProposal } from "@/lib/credit/client-data";
import { evaluateProposal, type EnginePolicy } from "@/lib/credit/engine";
import { cpfsWithOperations, openExposureByCpf } from "@/lib/credit/exposure";
import { reviewOf } from "@/lib/credit/reviews";
import { PROPOSAL_DOCUMENT_KINDS } from "@/lib/credit/documents";
import { creditProposalDocuments, creditProposalReviews, proposalLinks, creditProposals, creditPolicies, operationRequests, capitalMovements, clientDocuments, investmentPriorContributions, investors, clients, installmentDeferrals, loanOperationRevisions, loanOperations, loanRenewals, paymentReclassifications, paymentRevisions, payments, tenants, walletCycles, wallets } from "@/lib/db/schema";
import { normalizeEmail, normalizeSocial } from "@/lib/contacts";
import { bankFields, bankKeys } from "@/lib/bank-account";
import { brazilianStates, clientProfileKeys, type ClientProfile } from "@/lib/finance/client-profile";
import { ACCENTED, CLIENT_SEARCH_LIMIT, PLAIN, clientSearchTerms, type ClientSearchResult } from "@/lib/finance/client-search";
import { addMonthsIso } from "@/lib/investors/rules";
import { formatCpf, isValidCpf, formatDate, formatMoney, isIsoDate, normalizeCnpj, normalizeCpf, normalizePhone, onlyDigits, parseMoneyToCents, parseLoanRateToBps, todayIso } from "@/lib/finance/format";
import { loadManagerCash } from "@/lib/managers/queries";
import { operationTermsFromForm } from "@/lib/finance/operation-terms";
import { clientFields, duplicateCpfError, isDuplicateCpf } from "@/lib/clients/fields";
import { recordAdminAudit } from "@/lib/admin/audit";
import { loadAllCyclesOperations } from "@/lib/finance/queries";
import type { OperationView } from "@/lib/finance/portfolio";
import { INFLOW_KINDS, checkInitialCapitalChange, checkOutflow, negativeAfterChange, negativeAfterChanges } from "@/lib/finance/cashflow";
import { editReason, operationChanges, type OperationChange, type OperationEditSnapshot } from "@/lib/finance/operation-edit";
import { cycleStartedOn, tenantCapital } from "@/lib/finance/finance-queries";
import { operationCode } from "@/lib/finance/portfolio";
import { PENALTY_LABEL, PENALTY_REVERSAL_LABEL, parsePenalty, penaltyChange, penaltyDescription, penaltyKey, penaltyRevisionNote, penaltyVoidKeys } from "@/lib/finance/penalty";
import { allocationOrderFor, BIWEEKLY_RULE, calculateCustomInstallments, calculateDaily, calculateFixedInterest, calculateInstallments, calculateOperation, checkPayment, deferralDueDate, deferralEligibility, installmentDueDate, interestModeOf, interestOnlyRenewal, isAllocationOrder, isPaymentMode, operationLedger, paymentModeLabels, paymentLabel, planInterestConversion, planPayment, type Frequency, type InstallmentFrequency, type LedgerPayment, type LedgerTerms, type PaymentMode } from "@/lib/finance/rules";

export type ActionResult = { ok: true; message: string } | { ok: false; error: string };

const id = (prefix: string) => `${prefix}_${randomUUID().replaceAll("-", "")}`;
const text = (data: FormData, key: string, max: number) => String(data.get(key) ?? "").trim().slice(0, max);
const optional = (value: string) => (value ? value : null);
const MAX_CENTS = 100_000_000_000; // R$ 1 bilhão: limite técnico contra valores digitados por engano.

// O tenant sempre vem da sessão no servidor (withTenantContext); nenhum identificador de tenant é aceito do navegador.

// Capital inicial: abre o extrato do capital, então mudá-lo desloca todos os saldos. Trava a carteira (como as saídas e
// as operações), recusa uma redução que deixaria algum saldo negativo e registra o antes e o depois na auditoria.
export async function saveWalletAction(data: FormData): Promise<ActionResult> {
  const cents = parseMoneyToCents(text(data, "initialCapital", 40));
  if (cents === null || cents > MAX_CENTS) return { ok: false, error: "Informe o capital inicial em reais, por exemplo 20.000,00." };
  const result = await withTenantContext(async (tx, { tenantId, session }): Promise<ActionResult> => {
    const [wallet] = await tx.select().from(wallets).where(eq(wallets.tenantId, tenantId)).for("update");
    if (wallet && wallet.initialCapitalCents === cents) return { ok: true, message: "Capital inicial salvo." };
    if (wallet && cents < wallet.initialCapitalCents) {
      const capital = await tenantCapital(tx, tenantId);
      const check = checkInitialCapitalChange({ ledger: capital.capitalLedger, previousCents: wallet.initialCapitalCents, nextCents: cents });
      if (!check.ok) return check;
    }
    await tx.insert(wallets).values({ id: id("wal"), tenantId, initialCapitalCents: cents })
      .onConflictDoUpdate({ target: wallets.tenantId, set: { initialCapitalCents: cents, updatedAt: sql`now()` } });
    const tenant = await tx.query.tenants.findFirst({ where: eq(tenants.id, tenantId), columns: { name: true } });
    await recordAdminAudit(tx, session, {
      action: "WALLET_INITIAL_CAPITAL_CHANGED", entity: "wallet", entityId: wallet?.id ?? null, tenantId, tenantName: tenant?.name ?? null,
      before: wallet ? { initialCapitalCents: wallet.initialCapitalCents, cycleNumber: wallet.cycleNumber } : null,
      after: { initialCapitalCents: cents, cycleNumber: wallet?.cycleNumber ?? 1 },
    });
    return { ok: true, message: "Capital inicial salvo." };
  });
  if (result.ok) revalidatePath("/");
  return result;
}

// Aporte: dinheiro novo colocado na carteira depois do capital inicial. Entra no capital disponível na hora.
export async function registerContributionAction(data: FormData): Promise<ActionResult> {
  const amountCents = parseMoneyToCents(text(data, "amount", 40));
  const occurredAt = text(data, "occurredAt", 10) || todayIso();
  const notes = optional(text(data, "notes", 500));
  if (amountCents === null || amountCents <= 0 || amountCents > MAX_CENTS) return { ok: false, error: "Informe o valor do aporte em reais, por exemplo 2.000,00." };
  if (!isIsoDate(occurredAt)) return { ok: false, error: "Informe a data do aporte." };
  if (occurredAt > todayIso()) return { ok: false, error: "A data do aporte não pode ser depois de hoje." };
  const result = await withTenantContext(async (tx, { tenantId }): Promise<ActionResult> => {
    const wallet = await tx.query.wallets.findFirst({ where: eq(wallets.tenantId, tenantId) });
    if (!wallet) return { ok: false, error: "Defina o capital inicial antes de registrar aportes." };
    await tx.insert(capitalMovements).values({ id: id("cap"), tenantId, kind: "CONTRIBUTION", amountCents, occurredAt, notes, cycleNumber: wallet.cycleNumber });
    return { ok: true, message: `Aporte de ${formatMoney(amountCents)} registrado.` };
  });
  if (result.ok) revalidatePath("/");
  return result;
}

export async function createClientAction(data: FormData): Promise<ActionResult & { clientId?: string }> {
  const fields = clientFields(data);
  if (!fields.ok) return fields;
  try {
    const result = await withTenantContext(async (tx, { tenantId }): Promise<ActionResult & { clientId?: string }> => {
      const duplicate = await duplicateCpfError(tx, tenantId, fields.values.document);
      if (duplicate) return { ok: false, error: duplicate };
      const clientId = id("cli");
      await tx.insert(clients).values({ id: clientId, tenantId, ...fields.values });
      return { ok: true, message: `Cliente ${fields.values.name} cadastrado.`, clientId };
    });
    if (result.ok) revalidatePath("/");
    return result;
  } catch (error) {
    if (isDuplicateCpf(error)) return { ok: false, error: `Já existe um cliente com o CPF ${formatCpf(fields.values.document)} nesta carteira.` };
    throw error;
  }
}

export async function updateClientAction(data: FormData): Promise<ActionResult> {
  const clientId = text(data, "clientId", 80);
  if (!clientId) return { ok: false, error: "Cliente inválido." };
  const result = await withTenantContext(async (tx, { tenantId }): Promise<ActionResult> => {
    const client = await tx.query.clients.findFirst({ where: and(eq(clients.id, clientId), eq(clients.tenantId, tenantId), isNull(clients.archivedAt)) });
    if (!client) return { ok: false, error: "Cliente não encontrado nesta carteira." };
    const fields = clientFields(data, client);
    if (!fields.ok) return fields;
    const duplicate = await duplicateCpfError(tx, tenantId, fields.values.document, client.id);
    if (duplicate) return { ok: false, error: duplicate };
    await tx.update(clients).set({ ...fields.values, updatedAt: sql`now()` }).where(and(eq(clients.id, client.id), eq(clients.tenantId, tenantId)));
    return { ok: true, message: `Cliente ${fields.values.name} atualizado.` };
  }).catch((error: unknown): ActionResult => {
    if (isDuplicateCpf(error)) return { ok: false, error: "Já existe um cliente com este CPF nesta carteira." };
    throw error;
  });
  if (result.ok) revalidatePath("/");
  return result;
}

// Relatório "Todos os ciclos": operações de todos os ciclos da carteira da sessão, já calculadas. Só leitura.
export async function loadAllCyclesReportAction(): Promise<{ ok: true; operations: OperationView[] } | { ok: false; error: string }> {
  return { ok: true, operations: await loadAllCyclesOperations() };
}

// Busca rápida de clientes por nome (sem acentos, partes do nome), CPF, telefone ou e-mail, formatados ou não. Roda no servidor e
// só na carteira da sessão (tenant_id explícito além do RLS); arquivados aparecem marcados. Não grava nada.
export async function searchClientsAction(query: string): Promise<{ ok: true; results: ClientSearchResult[] } | { ok: false; error: string }> {
  const terms = clientSearchTerms(String(query ?? ""));
  if (terms.kind === "none") return { ok: true, results: [] };
  return withTenantContext(async (tx, { tenantId }) => {
    const plainName = sql`lower(translate(regexp_replace(${clients.name}, '\\s+', ' ', 'g'), ${ACCENTED}, ${PLAIN}))`;
    const escape = (value: string) => value.replace(/[\\%_]/g, (match) => `\\${match}`);
    const match = terms.kind === "email"
      ? sql`lower(${clients.email}) like ${`%${escape(terms.email)}%`}`
      : terms.kind === "name"
      ? or(and(...terms.words.map((word) => sql`${plainName} like ${`%${escape(word)}%`}`)), sql`lower(${clients.email}) like ${`%${escape(terms.email)}%`}`)
      : or(sql`${clients.document} like ${`%${terms.digits}%`}`, sql`${clients.phone} like ${`%${terms.digits}%`}`, sql`${clients.whatsapp} like ${`%${terms.digits}%`}`);
    const rows = await tx.select({ id: clients.id, name: clients.name, document: clients.document, phone: clients.phone, whatsapp: clients.whatsapp, email: clients.email, archivedAt: clients.archivedAt })
      .from(clients).where(and(eq(clients.tenantId, tenantId), match))
      .orderBy(sql`${clients.archivedAt} is not null`, asc(clients.name), asc(clients.id)).limit(CLIENT_SEARCH_LIMIT);
    return { ok: true as const, results: rows.map(({ archivedAt, ...row }) => ({ ...row, archived: archivedAt !== null })) };
  });
}

// Preenchimento pelo CPF: procura o CPF digitado nos cadastros da PRÓPRIA carteira (clientes e investidores) e devolve os
// dados de contato e endereço para o formulário preencher só os campos vazios. Não consulta serviço externo e não grava nada.
export type RegisteredPerson = { source: "client" | "investor"; id: string; name: string; values: Record<string, string> };
export async function lookupRegisteredPersonAction(document: string): Promise<{ ok: true; people: RegisteredPerson[] } | { ok: false }> {
  const digits = onlyDigits(String(document ?? ""));
  if (digits.length !== 11 || !isValidCpf(digits)) return { ok: true, people: [] };
  return withTenantContext(async (tx, { tenantId }) => {
    const clean = (entries: Record<string, string | null | undefined>) => Object.fromEntries(Object.entries(entries).filter(([, value]) => value)) as Record<string, string>;
    const clientRows = await tx.select().from(clients).where(and(eq(clients.tenantId, tenantId), eq(clients.document, digits), isNull(clients.archivedAt))).limit(1);
    const investorRows = await tx.select().from(investors).where(and(eq(investors.tenantId, tenantId), eq(investors.document, digits))).limit(1);
    const people: RegisteredPerson[] = [
      ...clientRows.map((row) => ({ source: "client" as const, id: row.id, name: row.name, values: clean({
        name: row.name, phone: row.phone, whatsapp: row.whatsapp, email: row.email, instagram: row.instagram, facebook: row.facebook, tiktok: row.tiktok,
        Cep: row.residentialCep, Street: row.residentialStreet, Number: row.residentialNumber, Complement: row.residentialComplement, District: row.residentialDistrict, City: row.residentialCity, State: row.residentialState }) })),
      ...investorRows.map((row) => ({ source: "investor" as const, id: row.id, name: row.name, values: clean({
        name: row.name, phone: row.phone, whatsapp: row.whatsapp, email: row.email, instagram: row.instagram, facebook: row.facebook,
        Cep: row.addressCep, Street: row.addressStreet, Number: row.addressNumber, Complement: row.addressComplement, District: row.addressDistrict, City: row.addressCity, State: row.addressState }) })),
    ];
    return { ok: true as const, people };
  });
}

// Cria a operação (ativa) dentro da transação: mesmas travas de capital para o cadastro do dono e para a aprovação de um pedido de gerente.
async function insertOperation(tx: TenantTransaction, tenantId: string, clientId: string, terms: Extract<ReturnType<typeof operationTermsFromForm>, { ok: true }>): Promise<ActionResult & { operationId?: string }> {
  const { principalCents, loanDate, dueDate } = terms;
  const client = await tx.query.clients.findFirst({ where: and(eq(clients.id, clientId), eq(clients.tenantId, tenantId), isNull(clients.archivedAt)) });
  if (!client) return { ok: false, error: "Cliente não encontrado nesta carteira." };
  // Trava a carteira do tenant para que duas operações simultâneas não usem o mesmo capital.
  const [wallet] = await tx.select({ initialCapitalCents: wallets.initialCapitalCents, cycleNumber: wallets.cycleNumber }).from(wallets)
    .where(eq(wallets.tenantId, tenantId)).for("update");
  // Máximo de principal a emprestar (Política de crédito): o principal ainda emprestado + o desta operação não pode passar dele.
  const [policy] = await tx.select({ max: creditPolicies.maxPrincipalLentCents, reviewOn: creditPolicies.maxPrincipalReviewOn, newClientMax: creditPolicies.maxNewClientCents, minContract: creditPolicies.minContractCents }).from(creditPolicies).where(eq(creditPolicies.tenantId, tenantId));
  // Valor mínimo de contrato (Política de crédito): o principal da operação não pode ficar abaixo dele.
  if (policy?.minContract != null && principalCents < policy.minContract) {
    return { ok: false, error: `Valor mínimo de contrato: ${formatMoney(policy.minContract)}. Esta operação tem ${formatMoney(principalCents)}.` };
  }
  // Limite para cliente novo: o primeiro empréstimo de quem nunca teve operação nesta carteira fica limitado.
  if (policy?.newClientMax != null && principalCents > policy.newClientMax) {
    const [prior] = await tx.select({ id: loanOperations.id }).from(loanOperations).where(and(eq(loanOperations.tenantId, tenantId), eq(loanOperations.clientId, clientId))).limit(1);
    if (!prior) return { ok: false, error: `Cliente novo: o primeiro empréstimo é limitado a ${formatMoney(policy.newClientMax)}. Esta operação tem ${formatMoney(principalCents)}.` };
  }
  if (policy?.max != null) {
    const lentCents = (await tenantCapital(tx, tenantId)).summary.lentCents;
    if (lentCents + principalCents > policy.max) {
      return { ok: false, error: `Máximo de principal a emprestar atingido: emprestado ${formatMoney(lentCents)} + esta operação ${formatMoney(principalCents)} passa do máximo de ${formatMoney(policy.max)}. Ainda cabem ${formatMoney(Math.max(policy.max - lentCents, 0))}.${policy.reviewOn ? ` Reavaliar o máximo em ${formatDate(policy.reviewOn)}.` : ""} Para aumentar, altere em Política de crédito.` };
    }
  }
  const cycleNumber = wallet?.cycleNumber ?? 1;
  const availableCents = await availableCapitalCents(tx, tenantId, { initialCapitalCents: wallet?.initialCapitalCents ?? 0, cycleNumber });
  if (principalCents > availableCents) {
    return { ok: false, error: `Capital disponível insuficiente. Disponível para novas operações: ${formatMoney(Math.max(availableCents, 0))}.` };
  }
  // Empréstimo retroativo: o dinheiro sai na data do empréstimo, então nenhum saldo do extrato a partir dela pode
  // ficar negativo (mesma regra das retiradas e das saídas do Financeiro).
  const negative = negativeAfterChange([...(await tenantCapital(tx, tenantId)).capitalLedger].reverse(), { add: { date: loanDate, amountCents: -principalCents } });
  if (negative) return { ok: false, error: capitalGapError("este empréstimo", loanDate, negative) };
  const operationId = id("op");
  await tx.insert(loanOperations).values({
    id: operationId, tenantId, clientId: client.id, principalCents, loanDate, dueDate, status: "OPEN", cycleNumber, ...terms.values,
    // Contratos novos: o pagamento abate o principal primeiro (lucro só depois). Os antigos seguem juros primeiro.
    paymentOrder: "PRINCIPAL_FIRST",
  });
  return { ok: true, message: `Operação de ${client.name} cadastrada.`, operationId };
}

export async function createOperationAction(data: FormData): Promise<ActionResult> {
  const clientId = text(data, "clientId", 80);
  if (!clientId) return { ok: false, error: "Selecione o cliente." };
  const terms = operationTermsFromForm(data);
  if (!terms.ok) return terms;
  const result = await withTenantContext((tx, { tenantId }) => insertOperation(tx, tenantId, clientId, terms));
  if (result.ok) revalidatePath("/");
  return result.ok ? { ok: true, message: result.message } : result;
}

// Pedido de operação de um gerente de contas: o dono aprova (a operação nasce ativa, com as mesmas travas de capital do cadastro)
// ou reprova com o motivo. Só o dono da carteira decide; o pedido já decidido não muda.
export async function approveOperationRequestAction(requestId: string): Promise<ActionResult> {
  const result = await withTenantContext(async (tx, { tenantId, session }): Promise<ActionResult> => {
    const [request] = await tx.select().from(operationRequests).where(and(eq(operationRequests.id, String(requestId).slice(0, 80)), eq(operationRequests.tenantId, tenantId))).for("update");
    if (!request) return { ok: false, error: "Pedido não encontrado." };
    if (request.status !== "PENDING") return { ok: false, error: "Este pedido já foi decidido." };
    const form = new FormData();
    for (const [key, value] of Object.entries(request.form)) form.set(key, String(value));
    const terms = operationTermsFromForm(form);
    if (!terms.ok) return terms;
    // O caixa da gerente também vale na aprovação (o dono pode ter reduzido o caixa ou outros pedidos terem sido aprovados antes).
    const cash = await loadManagerCash(tx, tenantId, request.managerId, request.id);
    if (request.principalCents > cash.availableCents) {
      return { ok: false, error: `Estoura o caixa da gerente: disponível ${formatMoney(cash.availableCents)} de ${formatMoney(cash.limitCents)}. Aumente o caixa dela em Gerentes de contas para aprovar.` };
    }
    const created = await insertOperation(tx, tenantId, request.clientId, terms);
    if (!created.ok || !created.operationId) return created.ok ? { ok: false, error: "Não foi possível criar a operação." } : created;
    await tx.update(operationRequests).set({ status: "APPROVED", decidedByUserId: session.user.id, decidedAt: sql`now()`, operationId: created.operationId })
      .where(and(eq(operationRequests.id, request.id), eq(operationRequests.tenantId, tenantId)));
    const [tenant] = await tx.select({ name: tenants.name }).from(tenants).where(eq(tenants.id, tenantId));
    await recordAdminAudit(tx, session, {
      action: "OPERATION_REQUEST_APPROVED", entity: "account_manager", entityId: request.managerId, tenantId, tenantName: tenant?.name ?? null,
      description: `Pedido de operação de ${formatMoney(request.principalCents)} aprovado.`, after: { requestId: request.id, operationId: created.operationId, clientId: request.clientId },
    });
    return { ok: true, message: "Pedido aprovado: a operação está ativa. Agora é só fazer o Pix." };
  });
  if (result.ok) { revalidatePath("/"); revalidatePath("/gerente"); }
  return result;
}

// Esteira de crédito: o dono cadastra uma proposta (o cliente também poderá enviar pelo link) e a leva de fase em fase.
async function auditProposal(tx: Parameters<Parameters<typeof withTenantContext>[0]>[0], session: Parameters<Parameters<typeof withTenantContext>[0]>[1]["session"], tenantId: string, action: "CREDIT_PROPOSAL_REGISTERED" | "CREDIT_PROPOSAL_MOVED" | "CREDIT_PROPOSAL_REJECTED" | "CREDIT_PROPOSAL_REVIEWED" | "CREDIT_PROPOSAL_FILL_LINK_CHANGED", proposalId: string, description: string, after: Record<string, unknown>) {
  const [tenant] = await tx.select({ name: tenants.name }).from(tenants).where(eq(tenants.id, tenantId));
  await recordAdminAudit(tx, session, { action, entity: "wallet", entityId: proposalId, tenantId, tenantName: tenant?.name ?? null, description, before: null, after });
}

export async function createCreditProposalAction(data: FormData): Promise<ActionResult> {
  const name = text(data, "applicantName", 120);
  if (name.length < 3) return { ok: false, error: "Informe o nome completo do cliente." };
  const cpf = normalizeCpf(text(data, "cpf", 20));
  if (!cpf.ok) return cpf;
  if (!cpf.value) return { ok: false, error: "Informe o CPF do cliente." };
  const amount = parseMoneyToCents(text(data, "requested", 40));
  if (amount === null || amount <= 0 || amount > MAX_CENTS) return { ok: false, error: "Informe o valor solicitado em reais, por exemplo 5.000,00." };
  const termRaw = text(data, "termMonths", 10);
  const term = /^\d+$/.test(termRaw) ? Number(termRaw) : NaN;
  if (!Number.isInteger(term) || term < 1 || term > 360) return { ok: false, error: "Informe o prazo em meses, de 1 a 360." };
  const email = text(data, "email", 160).toLowerCase();
  if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return { ok: false, error: "Informe um e-mail válido." };
  const phone = normalizePhone(text(data, "phone", 30));
  if (!phone.ok) return phone;
  const installmentRaw = text(data, "installment", 40);
  const installment = installmentRaw === "" ? null : parseMoneyToCents(installmentRaw);
  if (installmentRaw !== "" && (installment === null || installment <= 0 || installment > MAX_CENTS)) return { ok: false, error: "Informe o valor da parcela em reais, por exemplo 520,00." };
  if (installment !== null && installment * term < amount) return { ok: false, error: "A parcela vezes o prazo não pode dar menos que o valor solicitado." };
  const result = await withTenantContext(async (tx, { tenantId, session }): Promise<ActionResult> => {
    const proposalId = id("prp");
    await tx.insert(creditProposals).values({ id: proposalId, tenantId, applicantName: name, cpf: cpf.value!, email: email || null, phone: phone.value, requestedCents: amount, termMonths: term, negotiatedInstallmentCents: installment, createdByUserId: session.user.id });
    await auditProposal(tx, session, tenantId, "CREDIT_PROPOSAL_REGISTERED", proposalId, `Proposta de crédito de ${name} cadastrada.`, { requestedCents: amount, termMonths: term, installmentCents: installment, phase: "RECEIVED" });
    return { ok: true, message: `Proposta de ${name} cadastrada na fase "Proposta recebida".` };
  });
  if (result.ok) revalidatePath("/");
  return result;
}

// direction: "next" avança uma fase, "back" volta uma fase.
async function policyOf(tx: TenantTransaction, tenantId: string): Promise<EnginePolicy> {
  const [policy] = await tx.select().from(creditPolicies).where(eq(creditPolicies.tenantId, tenantId));
  return { maxExposurePerCpfCents: policy?.maxExposurePerCpfCents ?? null, maxTermMonths: policy?.maxTermMonths ?? null, maxContractCents: policy?.maxContractCents ?? null, minRateBps: policy?.minRateBps ?? null, maxNewClientCents: policy?.maxNewClientCents ?? null, minContractCents: policy?.minContractCents ?? null };
}

// Motor de crédito sobre a proposta; com oferta salva, vale a oferta (valor, prazo e taxa aprovados).
async function engineVerdict(tx: TenantTransaction, tenantId: string, proposal: { cpf: string; requestedCents: number; termMonths: number; offerCents: number | null; offerTermMonths: number | null; offerRateBps: number | null }) {
  const exposure = (await openExposureByCpf(tx, tenantId)).get(onlyDigits(proposal.cpf)) ?? 0;
  const offered = proposal.offerCents !== null && proposal.offerTermMonths !== null;
  const isNewClient = !(await cpfsWithOperations(tx, tenantId)).has(onlyDigits(proposal.cpf));
  return evaluateProposal(offered ? { requestedCents: proposal.offerCents!, termMonths: proposal.offerTermMonths!, rateBps: proposal.offerRateBps } : proposal, await policyOf(tx, tenantId), exposure, isNewClient);
}
const failedRules = (verdict: ReturnType<typeof evaluateProposal>) => verdict.rules.filter((rule) => rule.status === "FAIL").map((rule) => `${rule.label} (${rule.detail})`).join(" ");

export async function moveCreditProposalAction(proposalId: string, direction: string): Promise<ActionResult> {
  if (direction !== "next" && direction !== "back") return { ok: false, error: "Movimento inválido." };
  const result = await withTenantContext(async (tx, { tenantId, session }): Promise<ActionResult> => {
    const [proposal] = await tx.select().from(creditProposals).where(and(eq(creditProposals.id, proposalId), eq(creditProposals.tenantId, tenantId))).for("update");
    if (!proposal) return { ok: false, error: "Proposta não encontrada nesta carteira." };
    if (proposal.status !== "OPEN") return { ok: false, error: "Esta proposta já foi reprovada." };
    const required = direction === "next" ? reviewOf(proposal.phase) : null;
    if (required) {
      const [review] = await tx.select({ completed: creditProposalReviews.completed }).from(creditProposalReviews)
        .where(and(eq(creditProposalReviews.proposalId, proposal.id), eq(creditProposalReviews.phase, proposal.phase)));
      if (!review?.completed) return { ok: false, error: `Conclua a conferência desta fase antes de avançar: ${required.title}.` };
    }
    if (direction === "next" && proposal.phase === "ENGINE") {
      const verdict = await engineVerdict(tx, tenantId, proposal);
      if (!verdict.passed) return { ok: false, error: `O motor de crédito recusou avançar: ${failedRules(verdict)}` };
    }
    if (direction === "next" && proposal.phase === "APPROVAL") {
      if (proposal.offerCents === null) return { ok: false, error: "Defina e salve a oferta aprovada (valor, prazo e taxa) antes de avançar." };
      const verdict = await engineVerdict(tx, tenantId, proposal);
      if (!verdict.passed) return { ok: false, error: `A oferta saiu da política de crédito: ${failedRules(verdict)}` };
    }
    if (direction === "back" && proposal.acceptedAt) return { ok: false, error: "O cliente já aceitou a oferta. Esta proposta não volta de fase." };
    const index = PHASE_KEYS.indexOf(proposal.phase as ProposalPhase);
    const target = PHASE_KEYS[index + (direction === "next" ? 1 : -1)];
    if (!target) return { ok: false, error: direction === "next" ? "A proposta já está na última fase." : "A proposta já está na primeira fase." };
    await tx.update(creditProposals).set({ phase: target, phaseChangedAt: sql`now()` }).where(and(eq(creditProposals.id, proposal.id), eq(creditProposals.tenantId, tenantId)));
    await auditProposal(tx, session, tenantId, "CREDIT_PROPOSAL_MOVED", proposal.id, `Proposta de ${proposal.applicantName} movida de ${proposal.phase} para ${target}.`, { from: proposal.phase, to: target });
    return { ok: true, message: "Proposta movida." };
  });
  if (result.ok) revalidatePath("/");
  return result;
}

// Aceite do cliente registrado pelo dono, para propostas cadastradas por ele (sem conta no portal). As do portal só o próprio cliente aceita.
export async function registerOfferAcceptanceAction(proposalId: string): Promise<ActionResult> {
  const result = await withTenantContext(async (tx, { tenantId, session }): Promise<ActionResult> => {
    const [proposal] = await tx.select().from(creditProposals).where(and(eq(creditProposals.id, proposalId), eq(creditProposals.tenantId, tenantId))).for("update");
    if (!proposal) return { ok: false, error: "Proposta não encontrada nesta carteira." };
    if (proposal.source !== "OWNER") return { ok: false, error: "Esta proposta veio do portal: só o próprio cliente aceita a oferta por lá." };
    return respondToOffer(tx, tenantId, proposal, "accept", session, "OWNER");
  });
  if (result.ok) revalidatePath("/");
  return result;
}

// Oferta aprovada (fase 6): valor até o pedido, prazo e taxa ao mês. Só grava se o motor de crédito aprovar a oferta, incluindo a taxa mínima.
export async function saveProposalOfferAction(proposalId: string, approved: string, termMonths: string, rate: string): Promise<ActionResult> {
  const result = await withTenantContext(async (tx, { tenantId, session }): Promise<ActionResult> => {
    const [proposal] = await tx.select().from(creditProposals).where(and(eq(creditProposals.id, proposalId), eq(creditProposals.tenantId, tenantId))).for("update");
    if (!proposal) return { ok: false, error: "Proposta não encontrada nesta carteira." };
    if (proposal.status !== "OPEN") return { ok: false, error: "Esta proposta já foi reprovada." };
    if (proposal.phase !== "APPROVAL") return { ok: false, error: "A oferta só é definida na fase Aprovação e oferta." };
    const offerCents = parseMoneyToCents(String(approved ?? "").slice(0, 40));
    if (!offerCents || offerCents <= 0) return { ok: false, error: "Informe o valor aprovado." };
    if (offerCents > proposal.requestedCents) return { ok: false, error: `O valor aprovado não pode passar do valor pedido (${formatMoney(proposal.requestedCents)}).` };
    const term = Number(String(termMonths ?? "").trim());
    if (!Number.isInteger(term) || term < 1 || term > 360) return { ok: false, error: "Informe o prazo em meses, de 1 a 360." };
    const rateBps = parseLoanRateToBps(String(rate ?? "").slice(0, 20));
    if (rateBps === null) return { ok: false, error: "Informe a taxa de juros ao mês, por exemplo 7,5." };
    const verdict = await engineVerdict(tx, tenantId, { cpf: proposal.cpf, requestedCents: proposal.requestedCents, termMonths: proposal.termMonths, offerCents, offerTermMonths: term, offerRateBps: rateBps });
    if (!verdict.passed) return { ok: false, error: `Oferta fora da política de crédito: ${failedRules(verdict)}` };
    await tx.update(creditProposals).set({ offerCents, offerTermMonths: term, offerRateBps: rateBps, offeredAt: sql`now()`, offeredByUserId: session.user.id })
      .where(and(eq(creditProposals.id, proposal.id), eq(creditProposals.tenantId, tenantId)));
    await auditProposal(tx, session, tenantId, "CREDIT_PROPOSAL_REVIEWED", proposal.id, `Proposta de ${proposal.applicantName}: oferta aprovada de ${formatMoney(offerCents)} em ${term} meses a ${rateBps / 100}% ao mês.`, { offerCents, termMonths: term, rateBps });
    return { ok: true, message: "Oferta aprovada e salva. Já pode avançar para o aceite do cliente." };
  });
  if (result.ok) revalidatePath("/");
  return result;
}

// Conferência da fase atual da proposta: itens marcados e observação. Só a fase em que a proposta está pode ser conferida.
export async function saveProposalReviewAction(proposalId: string, checks: Record<string, boolean>, note: string): Promise<ActionResult> {
  const result = await withTenantContext(async (tx, { tenantId, session }): Promise<ActionResult> => {
    const [proposal] = await tx.select().from(creditProposals).where(and(eq(creditProposals.id, proposalId), eq(creditProposals.tenantId, tenantId))).for("update");
    if (!proposal) return { ok: false, error: "Proposta não encontrada nesta carteira." };
    if (proposal.status !== "OPEN") return { ok: false, error: "Esta proposta já foi reprovada." };
    const review = reviewOf(proposal.phase);
    if (!review) return { ok: false, error: "Esta fase não tem conferência." };
    const marked = Object.fromEntries(review.checks.map((item) => [item.key, checks?.[item.key] === true]));
    const completed = Object.values(marked).every(Boolean);
    const observation = String(note ?? "").trim().slice(0, 500) || null;
    const values = { checks: marked, note: observation, completed, reviewedByUserId: session.user.id, reviewedAt: sql`now()` };
    await tx.insert(creditProposalReviews).values({ id: id("prv"), tenantId, proposalId: proposal.id, phase: proposal.phase, ...values })
      .onConflictDoUpdate({ target: [creditProposalReviews.proposalId, creditProposalReviews.phase], set: values });
    await auditProposal(tx, session, tenantId, "CREDIT_PROPOSAL_REVIEWED", proposal.id, `Proposta de ${proposal.applicantName}: conferência da fase ${proposal.phase} ${completed ? "concluída" : "salva incompleta"}.`, { phase: proposal.phase, checks: marked, note: observation, completed });
    return { ok: true, message: completed ? "Conferência concluída. Já pode avançar a fase." : "Conferência salva. Faltam itens para avançar." };
  });
  if (result.ok) revalidatePath("/");
  return result;
}

// O dono leva para a fase 1 uma proposta que o cliente deixou em preenchimento pelo link (mesma regra do portal: os 4 documentos precisam estar anexados).
export async function submitDraftProposalAction(proposalId: string): Promise<ActionResult> {
  const result = await withTenantContext(async (tx, { tenantId, session }): Promise<ActionResult> => {
    const [proposal] = await tx.select().from(creditProposals).where(and(eq(creditProposals.id, proposalId), eq(creditProposals.tenantId, tenantId))).for("update");
    if (!proposal) return { ok: false, error: "Proposta não encontrada nesta carteira." };
    if (proposal.status !== "DRAFT") return { ok: false, error: "Esta proposta já foi enviada para a esteira." };
    const docs = await tx.select({ kind: creditProposalDocuments.kind }).from(creditProposalDocuments).where(and(eq(creditProposalDocuments.proposalId, proposal.id), eq(creditProposalDocuments.tenantId, tenantId)));
    if (PROPOSAL_DOCUMENT_KINDS.some((kind) => !docs.some((doc) => doc.kind === kind))) return { ok: false, error: "Faltam documentos obrigatórios. O cliente precisa anexá-los pelo link." };
    // O que o cliente já preencheu do cadastro completo vai para Clientes (cria ou atualiza pelo CPF, sem duplicar).
    const client = proposal.clientData && Object.keys(proposal.clientData).length > 0 ? await upsertClientFromProposal(tx, tenantId, proposal) : null;
    if (client && !client.ok) return client;
    await tx.update(creditProposals).set({ status: "OPEN", phase: "RECEIVED", phaseChangedAt: sql`now()`, ...(client ? { clientId: client.clientId } : {}) }).where(and(eq(creditProposals.id, proposal.id), eq(creditProposals.tenantId, tenantId)));
    await auditProposal(tx, session, tenantId, "CREDIT_PROPOSAL_REGISTERED", proposal.id, `Proposta de ${proposal.applicantName} (enviada pelo link) levada à fase "Proposta recebida" pelo dono.`, { phase: "RECEIVED", via: "OWNER_FROM_DRAFT", clientId: client?.clientId ?? null });
    return { ok: true, message: `Proposta de ${proposal.applicantName} enviada para a fase "Proposta recebida".` };
  });
  if (result.ok) revalidatePath("/");
  return result;
}

export async function rejectCreditProposalAction(proposalId: string, reason: string): Promise<ActionResult> {
  const note = String(reason ?? "").trim().slice(0, 300);
  if (!note) return { ok: false, error: "Informe o motivo da reprovação." };
  const result = await withTenantContext(async (tx, { tenantId, session }): Promise<ActionResult> => {
    const [proposal] = await tx.select().from(creditProposals).where(and(eq(creditProposals.id, proposalId), eq(creditProposals.tenantId, tenantId))).for("update");
    if (!proposal) return { ok: false, error: "Proposta não encontrada nesta carteira." };
    if (proposal.status !== "OPEN") return { ok: false, error: "Esta proposta já foi reprovada." };
    if (proposal.acceptedAt) return { ok: false, error: "O cliente já aceitou a oferta. Esta proposta não pode ser reprovada." };
    await tx.update(creditProposals).set({ status: "REJECTED", decisionNote: note, phaseChangedAt: sql`now()` }).where(and(eq(creditProposals.id, proposal.id), eq(creditProposals.tenantId, tenantId)));
    await auditProposal(tx, session, tenantId, "CREDIT_PROPOSAL_REJECTED", proposal.id, `Proposta de ${proposal.applicantName} reprovada: ${note}`, { phase: proposal.phase, note });
    return { ok: true, message: "Proposta reprovada." };
  });
  if (result.ok) revalidatePath("/");
  return result;
}

// Link individual para o cliente completar o cadastro de uma proposta cadastrada pelo dono: nome, CPF, telefone e e-mail já vêm
// preenchidos. "create" gera um link novo (o anterior para de funcionar, a sessão aberta cai e o cadastro enviado volta a ser editável);
// "disable" desativa. Só propostas do dono (as do link da carteira o cliente já preenche na conta dele) e em andamento.
export async function manageProposalFillLinkAction(proposalId: string, mode: string): Promise<ActionResult> {
  if (mode !== "create" && mode !== "disable") return { ok: false, error: "Ação inválida." };
  const result = await withTenantContext(async (tx, { tenantId, session }): Promise<ActionResult> => {
    const [proposal] = await tx.select().from(creditProposals).where(and(eq(creditProposals.id, String(proposalId)), eq(creditProposals.tenantId, tenantId))).for("update");
    if (!proposal) return { ok: false, error: "Proposta não encontrada nesta carteira." };
    if (proposal.source !== "OWNER") return { ok: false, error: "Esta proposta veio do link da carteira: o cliente completa o cadastro na conta dele." };
    if (proposal.status !== "OPEN") return { ok: false, error: "Esta proposta já foi reprovada." };
    const where = and(eq(creditProposals.id, proposal.id), eq(creditProposals.tenantId, tenantId));
    if (mode === "disable") {
      if (!proposal.fillToken) return { ok: false, error: "Esta proposta não tem link ativo." };
      await tx.update(creditProposals).set({ fillToken: null, fillTokenExpiresAt: null, fillSessionHash: null }).where(where);
    } else {
      await tx.update(creditProposals).set({ fillToken: newLinkToken(), fillTokenExpiresAt: sql`now() + interval '30 days'`, fillSessionHash: null, fillFailedAttempts: 0, fillLockedUntil: null, clientDataSubmittedAt: null }).where(where);
    }
    await auditProposal(tx, session, tenantId, "CREDIT_PROPOSAL_FILL_LINK_CHANGED", proposal.id, mode === "disable" ? `Link de cadastro da proposta de ${proposal.applicantName} desativado.` : `Link de cadastro gerado para ${proposal.applicantName} completar a proposta.`, { mode });
    return { ok: true, message: mode === "disable" ? "Link desativado." : "Link pronto. Copie e envie ao cliente: ele confirma o CPF e completa o cadastro." };
  });
  if (result.ok) revalidatePath("/");
  return result;
}

// Link público de proposta: um por carteira. "rotate" gera um novo e invalida o anterior; "disable" desativa.
export async function manageProposalLinkAction(mode: string): Promise<ActionResult> {
  if (mode !== "create" && mode !== "rotate" && mode !== "disable") return { ok: false, error: "Ação inválida." };
  const result = await withTenantContext(async (tx, { tenantId, session }): Promise<ActionResult> => {
    const [current] = await tx.select().from(proposalLinks).where(eq(proposalLinks.tenantId, tenantId)).for("update");
    if (mode === "disable") {
      if (!current || !current.enabled) return { ok: false, error: "Não há link ativo." };
      await tx.update(proposalLinks).set({ enabled: false }).where(eq(proposalLinks.id, current.id));
    } else if (!current) {
      await tx.insert(proposalLinks).values({ id: id("plk"), tenantId, token: newLinkToken(), enabled: true });
    } else if (mode === "rotate" || !current.enabled) {
      await tx.update(proposalLinks).set({ token: newLinkToken(), enabled: true }).where(eq(proposalLinks.id, current.id));
    } else return { ok: true, message: "O link já está ativo." };
    const [tenant] = await tx.select({ name: tenants.name }).from(tenants).where(eq(tenants.id, tenantId));
    await recordAdminAudit(tx, session, { action: "CREDIT_PROPOSAL_LINK_CHANGED", entity: "wallet", entityId: null, tenantId, tenantName: tenant?.name ?? null, description: mode === "disable" ? "Link de proposta desativado." : "Link de proposta gerado.", before: null, after: { mode } });
    return { ok: true, message: mode === "disable" ? "Link desativado." : "Link de proposta pronto." };
  });
  if (result.ok) revalidatePath("/");
  return result;
}

// Política de crédito: os limites que o dono define. Campo vazio = sem limite. O máximo de principal a emprestar já bloqueia nova operação (insertOperation); os demais ainda só ficam guardados.
export async function saveCreditPolicyAction(data: FormData): Promise<ActionResult> {
  const money = (key: string, label: string) => {
    const raw = text(data, key, 40);
    if (!raw) return { ok: true as const, value: null };
    const cents = parseMoneyToCents(raw);
    if (cents === null || cents <= 0 || cents > MAX_CENTS) return { ok: false as const, error: `Informe ${label} em reais, por exemplo 50.000,00.` };
    return { ok: true as const, value: cents };
  };
  const exposure = money("maxExposurePerCpf", "a exposição máxima por CPF");
  if (!exposure.ok) return exposure;
  const contract = money("maxContract", "o limite por contrato");
  const minContract = money("minContract", "o valor mínimo de contrato");
  if (!minContract.ok) return minContract;
  const newClient = money("maxNewClient", "o limite para cliente novo");
  if (!newClient.ok) return newClient;
  if (!contract.ok) return contract;
  const termRaw = text(data, "maxTermMonths", 10);
  const term = termRaw === "" ? null : /^\d+$/.test(termRaw) ? Number(termRaw) : NaN;
  if (term !== null && (!Number.isInteger(term) || term < 1 || term > 360)) return { ok: false, error: "Informe o prazo máximo em meses, de 1 a 360." };
  const rateRaw = text(data, "minRate", 20);
  const parsedRate = rateRaw === "" ? null : parseLoanRateToBps(rateRaw);
  const rate = parsedRate === null ? null : Math.round(parsedRate);
  if (rateRaw !== "" && (parsedRate === null || rate === null || rate > 100_000)) return { ok: false, error: "Informe a taxa de juros mínima ao mês em %, por exemplo 10." };
  const defaultRaw = text(data, "defaultRate", 20);
  const defaultRate = defaultRaw === "" ? null : parseLoanRateToBps(defaultRaw);
  if (defaultRaw !== "" && (defaultRate === null || defaultRate > 100_000)) return { ok: false, error: "Informe a taxa de juros padrão ao mês em %, por exemplo 30." };
  if (defaultRate !== null && rate !== null && defaultRate < rate) return { ok: false, error: "A taxa de juros padrão não pode ser menor que a taxa mínima." };
  const maxLent = money("maxPrincipalLent", "o máximo de principal a emprestar");
  if (!maxLent.ok) return maxLent;
  const reviewRaw = text(data, "maxPrincipalReviewOn", 10);
  if (reviewRaw !== "" && !isIsoDate(reviewRaw)) return { ok: false, error: "Informe a data de reavaliação do máximo de principal." };
  const result = await withTenantContext(async (tx, { tenantId, session }): Promise<ActionResult> => {
    const [before] = await tx.select().from(creditPolicies).where(eq(creditPolicies.tenantId, tenantId));
    const values = { maxExposurePerCpfCents: exposure.value, maxTermMonths: term, maxContractCents: contract.value, minContractCents: minContract.value, maxNewClientCents: newClient.value, minRateBps: rate, defaultRateBps: defaultRate, maxPrincipalLentCents: maxLent.value, maxPrincipalReviewOn: reviewRaw === "" ? null : reviewRaw, maxPrincipalReviewMonthly: reviewRaw !== "" && text(data, "maxPrincipalReviewMonthly", 4) === "on" };
    await tx.insert(creditPolicies).values({ id: id("pol"), tenantId, ...values, updatedByUserId: session.user.id })
      .onConflictDoUpdate({ target: creditPolicies.tenantId, set: { ...values, updatedByUserId: session.user.id, updatedAt: sql`now()` } });
    const [tenant] = await tx.select({ name: tenants.name }).from(tenants).where(eq(tenants.id, tenantId));
    await recordAdminAudit(tx, session, {
      action: "CREDIT_POLICY_UPDATED", entity: "wallet", entityId: null, tenantId, tenantName: tenant?.name ?? null,
      description: "Política de crédito alterada.",
      before: before ? { minContractCents: before.minContractCents, maxNewClientCents: before.maxNewClientCents, maxExposurePerCpfCents: before.maxExposurePerCpfCents, maxTermMonths: before.maxTermMonths, maxContractCents: before.maxContractCents, minRateBps: before.minRateBps, defaultRateBps: before.defaultRateBps, maxPrincipalLentCents: before.maxPrincipalLentCents, maxPrincipalReviewOn: before.maxPrincipalReviewOn } : null, after: values,
    });
    return { ok: true, message: "Política de crédito salva." };
  });
  if (result.ok) revalidatePath("/");
  return result;
}

// Reavaliação do máximo de principal feita: com a repetição mensal ligada a próxima data avança de mês em mês (sempre para o futuro); sem ela, a data é limpa.
export async function completeMaxPrincipalReviewAction(): Promise<ActionResult> {
  const result = await withTenantContext(async (tx, { tenantId, session }): Promise<ActionResult> => {
    const [policy] = await tx.select().from(creditPolicies).where(eq(creditPolicies.tenantId, tenantId)).for("update");
    if (!policy?.maxPrincipalReviewOn) return { ok: false, error: "Não há data de reavaliação cadastrada." };
    const today = todayIso();
    let next: string | null = null;
    if (policy.maxPrincipalReviewMonthly) {
      let step = 1;
      next = addMonthsIso(policy.maxPrincipalReviewOn, step);
      while (next <= today) next = addMonthsIso(policy.maxPrincipalReviewOn, ++step);
    }
    await tx.update(creditPolicies).set({ maxPrincipalReviewOn: next, updatedByUserId: session.user.id, updatedAt: sql`now()` }).where(eq(creditPolicies.tenantId, tenantId));
    const [tenant] = await tx.select({ name: tenants.name }).from(tenants).where(eq(tenants.id, tenantId));
    await recordAdminAudit(tx, session, {
      action: "CREDIT_POLICY_UPDATED", entity: "wallet", entityId: null, tenantId, tenantName: tenant?.name ?? null,
      description: next ? `Reavaliação do máximo de principal feita; próxima em ${formatDate(next)}.` : "Reavaliação do máximo de principal feita.",
      before: { maxPrincipalReviewOn: policy.maxPrincipalReviewOn }, after: { maxPrincipalReviewOn: next },
    });
    return { ok: true, message: next ? `Reavaliação registrada. Próxima em ${formatDate(next)}.` : "Reavaliação registrada." };
  });
  if (result.ok) revalidatePath("/");
  return result;
}

// Pix ao cliente de uma operação aprovada feito: baixa o compromisso do dia em Contas a pagar. Não mexe no capital (o principal já saiu na aprovação).
export async function confirmOperationPixAction(requestId: string): Promise<ActionResult> {
  const result = await withTenantContext(async (tx, { tenantId, session }): Promise<ActionResult> => {
    const [request] = await tx.select().from(operationRequests).where(and(eq(operationRequests.id, String(requestId).slice(0, 80)), eq(operationRequests.tenantId, tenantId))).for("update");
    if (!request || request.status !== "APPROVED") return { ok: false, error: "Pedido aprovado não encontrado." };
    if (request.pixPaidOn) return { ok: false, error: "O Pix deste pedido já foi confirmado." };
    await tx.update(operationRequests).set({ pixPaidOn: todayIso() }).where(and(eq(operationRequests.id, request.id), eq(operationRequests.tenantId, tenantId)));
    const [tenant] = await tx.select({ name: tenants.name }).from(tenants).where(eq(tenants.id, tenantId));
    await recordAdminAudit(tx, session, {
      action: "OPERATION_PIX_CONFIRMED", entity: "account_manager", entityId: request.managerId, tenantId, tenantName: tenant?.name ?? null,
      description: `Pix de ${formatMoney(request.principalCents)} da operação aprovada confirmado.`, after: { requestId: request.id, operationId: request.operationId },
    });
    return { ok: true, message: "Pix confirmado." };
  });
  if (result.ok) { revalidatePath("/"); revalidatePath("/contas-a-pagar"); }
  return result;
}

export async function rejectOperationRequestAction(requestId: string, reason: string): Promise<ActionResult> {
  const note = String(reason ?? "").trim().slice(0, 300);
  if (!note) return { ok: false, error: "Escreva o motivo para a gerente saber o que ajustar." };
  const result = await withTenantContext(async (tx, { tenantId, session }): Promise<ActionResult> => {
    const [request] = await tx.select().from(operationRequests).where(and(eq(operationRequests.id, String(requestId).slice(0, 80)), eq(operationRequests.tenantId, tenantId))).for("update");
    if (!request) return { ok: false, error: "Pedido não encontrado." };
    if (request.status !== "PENDING") return { ok: false, error: "Este pedido já foi decidido." };
    await tx.update(operationRequests).set({ status: "REJECTED", decisionNote: note, decidedByUserId: session.user.id, decidedAt: sql`now()` })
      .where(and(eq(operationRequests.id, request.id), eq(operationRequests.tenantId, tenantId)));
    const [tenant] = await tx.select({ name: tenants.name }).from(tenants).where(eq(tenants.id, tenantId));
    await recordAdminAudit(tx, session, {
      action: "OPERATION_REQUEST_REJECTED", entity: "account_manager", entityId: request.managerId, tenantId, tenantName: tenant?.name ?? null,
      description: `Pedido de operação de ${formatMoney(request.principalCents)} reprovado.`, after: { requestId: request.id, reason: note },
    });
    return { ok: true, message: "Pedido reprovado." };
  });
  if (result.ok) { revalidatePath("/"); revalidatePath("/gerente"); }
  return result;
}

// ── Correção de operação (Etapa G, parte 1) ──────────────────────────────────────────────────────────────────────────
// Só operação em aberto, do ciclo atual, sem pagamentos e sem renovações (D-G1, opção a): nenhum valor já recebido muda.
// Os termos novos passam pela mesma leitura e pelas mesmas regras do cadastro (operationTermsFromForm); modalidade e
// periodicidade não mudam. Primeiro a prévia (antes e depois, sem gravar); depois a confirmação, com motivo, que grava
// a operação, o histórico (loan_operation_revision) e a auditoria na mesma transação.
export type OperationEditPreview = { ok: true; changes: OperationChange[]; version: string; availableAfterCents: number } | { ok: false; error: string };

const editSnapshot = (operation: typeof loanOperations.$inferSelect, clientName: string): OperationEditSnapshot => ({
  clientId: operation.clientId, clientName, principalCents: operation.principalCents, interestRateBps: operation.interestRateBps, interestCents: operation.interestCents,
  totalCents: operation.totalCents, loanDate: operation.loanDate, dueDate: operation.dueDate, firstDueDate: operation.firstDueDate, installmentCount: operation.installmentCount,
  installmentCents: operation.installmentCents, calculationRule: operation.calculationRule, modality: operation.modality, frequency: operation.frequency,
});

async function planOperationEdit(tx: TenantTransaction, tenantId: string, data: FormData, lock: boolean) {
  const operationId = text(data, "operationId", 80);
  if (!operationId) return { ok: false as const, error: "Operação inválida." };
  const query = tx.select().from(loanOperations)
    .where(and(eq(loanOperations.id, operationId), eq(loanOperations.tenantId, tenantId), eq(loanOperations.cycleNumber, await currentCycle(tx, tenantId))));
  const [operation] = lock ? await query.for("update") : await query;
  if (!operation) return { ok: false as const, error: "Operação não encontrada nesta carteira." };
  if (operation.status !== "OPEN") return { ok: false as const, error: "Só operações em aberto podem ser corrigidas." };
  if (await isRenegotiationContract(tx, tenantId, operation.id)) return { ok: false as const, error: RENEGOTIATION_LOCKED };
  const [paid] = await tx.select({ count: sql<number>`count(*)::int` }).from(payments).where(and(eq(payments.operationId, operation.id), eq(payments.tenantId, tenantId)));
  const [renewed] = await tx.select({ count: sql<number>`count(*)::int` }).from(loanRenewals).where(and(eq(loanRenewals.operationId, operation.id), eq(loanRenewals.tenantId, tenantId)));
  const [deferred] = await tx.select({ count: sql<number>`count(*)::int` }).from(installmentDeferrals).where(and(eq(installmentDeferrals.operationId, operation.id), eq(installmentDeferrals.tenantId, tenantId)));
  if (paid.count > 0 || renewed.count > 0) return { ok: false as const, error: "Correção bloqueada para preservar o histórico financeiro: esta operação já tem pagamento ou renovação registrados." };
  if (deferred.count > 0) return { ok: false as const, error: "Correção bloqueada para preservar o histórico: esta operação tem parcela renegociada para o final." };
  const terms = operationTermsFromForm(data);
  if (!terms.ok) return terms;
  if (terms.values.modality !== operation.modality || terms.values.frequency !== operation.frequency) {
    return { ok: false as const, error: "A modalidade e a periodicidade não mudam na correção. Para isso, exclua a operação e cadastre de novo." };
  }
  const clientId = text(data, "clientId", 80) || operation.clientId;
  const [client] = await tx.select({ id: clients.id, name: clients.name, archivedAt: clients.archivedAt }).from(clients).where(and(eq(clients.id, clientId), eq(clients.tenantId, tenantId)));
  if (!client || (client.archivedAt && client.id !== operation.clientId)) return { ok: false as const, error: "Cliente não encontrado nesta carteira." };
  const [currentClient] = client.id === operation.clientId ? [client] : await tx.select({ name: clients.name }).from(clients).where(and(eq(clients.id, operation.clientId), eq(clients.tenantId, tenantId)));
  const before = editSnapshot(operation, currentClient?.name ?? "");
  const next = {
    clientId: client.id, principalCents: terms.principalCents, loanDate: terms.loanDate, dueDate: terms.dueDate,
    installmentCount: null, installmentCents: null, ...terms.values,
  };
  // A correção não mostra a prévia de vencimentos: se o prazo e o primeiro vencimento não mudaram, os vencimentos combinados continuam.
  if (operation.installmentDueDates && !text(data, "customDueDates", 8000) && terms.values.modality === "INSTALLMENT" && terms.values.installmentCount === operation.installmentCount && terms.values.firstDueDate === operation.firstDueDate) {
    next.installmentDueDates = operation.installmentDueDates;
    next.dueDate = operation.installmentDueDates[operation.installmentDueDates.length - 1];
  }
  // Valores combinados por parcela: com o prazo e o valor de cada parcela iguais, continuam os mesmos (o total segue a soma deles);
  // mudando o prazo ou o valor da parcela, a operação volta a ter parcelas iguais (a prévia da correção mostra o total novo).
  if (operation.installmentAmounts && !text(data, "customInstallmentAmounts", 8000) && terms.values.modality === "INSTALLMENT" && terms.values.installmentCount === operation.installmentCount && terms.values.installmentCents === operation.installmentCents) {
    const kept = calculateCustomInstallments({ principalCents: terms.principalCents, amounts: operation.installmentAmounts, frequency: terms.values.frequency === "BIWEEKLY" ? "BIWEEKLY" : "MONTHLY" });
    if (kept.interestCents < 0) return { ok: false as const, error: `As parcelas combinadas somam ${formatMoney(kept.totalCents)}, menos que o valor emprestado de ${formatMoney(terms.principalCents)}.` };
    Object.assign(next, { installmentAmounts: operation.installmentAmounts, totalCents: kept.totalCents, interestCents: kept.interestCents, interestRateBps: kept.interestRateBps });
  }
  const after: OperationEditSnapshot = { ...before, ...next, clientName: client.name, firstDueDate: next.firstDueDate ?? null };
  const [wallet] = await tx.select({ initialCapitalCents: wallets.initialCapitalCents, cycleNumber: wallets.cycleNumber }).from(wallets).where(eq(wallets.tenantId, tenantId));
  // O principal antigo volta ao disponível e o novo sai: só a diferença precisa caber no capital.
  const availableCents = await availableCapitalCents(tx, tenantId, { initialCapitalCents: wallet?.initialCapitalCents ?? 0, cycleNumber: wallet?.cycleNumber ?? 1 });
  const availableAfterCents = availableCents + operation.principalCents - next.principalCents;
  // Valor maior ou data mais antiga: o empréstimo corrigido não pode deixar nenhum saldo do extrato negativo.
  if (next.principalCents > operation.principalCents || next.loanDate < operation.loanDate) {
    const negative = negativeAfterChange([...(await tenantCapital(tx, tenantId)).capitalLedger].reverse(), { removeKey: operation.id, add: { date: next.loanDate, amountCents: -next.principalCents } });
    if (negative && availableAfterCents >= 0) return { ok: false as const, error: capitalGapError("a operação corrigida", next.loanDate, negative) };
  }
  return { ok: true as const, operation, before, after, next, changes: operationChanges(before, after), availableCents, availableAfterCents };
}

export async function previewOperationEditAction(data: FormData): Promise<OperationEditPreview> {
  return withTenantContext(async (tx, { tenantId }): Promise<OperationEditPreview> => {
    const plan = await planOperationEdit(tx, tenantId, data, false);
    if (!plan.ok) return plan;
    if (plan.next.principalCents > plan.operation.principalCents && plan.availableAfterCents < 0) {
      return { ok: false, error: `Capital disponível insuficiente para aumentar o valor. Disponível hoje: ${formatMoney(Math.max(plan.availableCents, 0))}.` };
    }
    return { ok: true, changes: plan.changes, version: plan.operation.updatedAt.toISOString(), availableAfterCents: plan.availableAfterCents };
  });
}

export async function updateOperationAction(data: FormData): Promise<ActionResult> {
  const reason = editReason(text(data, "reason", 400));
  if (!reason.ok) return reason;
  if (text(data, "confirmed", 4) !== "1") return { ok: false, error: "Revise as alterações e confirme." };
  const version = text(data, "version", 40);
  const result = await withTenantContext(async (tx, { tenantId, session }): Promise<ActionResult> => {
    // Mesma trava do cadastro (capital) e a da operação (pagamentos simultâneos esperam esta correção terminar).
    await tx.select({ id: wallets.id }).from(wallets).where(eq(wallets.tenantId, tenantId)).for("update");
    const plan = await planOperationEdit(tx, tenantId, data, true);
    if (!plan.ok) return plan;
    if (plan.operation.updatedAt.toISOString() !== version) return { ok: false, error: "A operação mudou depois da prévia. Revise as alterações de novo." };
    if (plan.changes.length === 0) return { ok: false, error: "Nada foi alterado." };
    if (plan.next.principalCents > plan.operation.principalCents && plan.availableAfterCents < 0) {
      return { ok: false, error: `Capital disponível insuficiente para aumentar o valor. Disponível hoje: ${formatMoney(Math.max(plan.availableCents, 0))}.` };
    }
    const { operation } = plan;
    await tx.update(loanOperations).set({ ...plan.next, updatedAt: sql`now()` }).where(and(eq(loanOperations.id, operation.id), eq(loanOperations.tenantId, tenantId)));
    // Colunas da operação antes e depois (o nome do cliente fica só nos campos alterados).
    const columns = (snapshot: OperationEditSnapshot) => Object.fromEntries(Object.entries(snapshot).filter(([key]) => key !== "clientName"));
    const beforeColumns = columns(plan.before);
    const afterColumns = columns(plan.after);
    await tx.insert(loanOperationRevisions).values({
      id: id("opr"), tenantId, operationId: operation.id, reason: reason.value, changes: plan.changes, before: beforeColumns, after: afterColumns, editedByUserId: session.user.id,
    });
    const tenant = await tx.query.tenants.findFirst({ where: eq(tenants.id, tenantId), columns: { name: true } });
    await recordAdminAudit(tx, session, {
      action: "OPERATION_UPDATED", entity: "loan_operation", entityId: operation.id, tenantId, tenantName: tenant?.name ?? null,
      before: beforeColumns, after: afterColumns, description: `Operação corrigida: ${reason.value}`,
    });
    return { ok: true, message: `Operação corrigida (${plan.changes.length} ${plan.changes.length === 1 ? "campo" : "campos"}).` };
  });
  if (result.ok) revalidatePath("/");
  return result;
}

// Retirada (tela Capital, sem categoria): dinheiro tirado da carteira. Mesmas regras de saldo e de data das saídas do
// Financeiro: não pode deixar o capital disponível negativo nem hoje nem em nenhum saldo depois da data escolhida.
export async function registerWithdrawalAction(data: FormData): Promise<ActionResult> {
  const amountCents = parseMoneyToCents(text(data, "amount", 40));
  const occurredAt = text(data, "occurredAt", 10) || todayIso();
  const notes = optional(text(data, "notes", 500));
  if (amountCents === null || amountCents <= 0 || amountCents > MAX_CENTS) return { ok: false, error: "Informe o valor da retirada em reais, por exemplo 2.000,00." };
  if (!isIsoDate(occurredAt)) return { ok: false, error: "Informe a data da retirada." };
  if (occurredAt > todayIso()) return { ok: false, error: "A data da retirada não pode ser depois de hoje." };
  const result = await withTenantContext(async (tx, { tenantId, session }): Promise<ActionResult> => {
    // Mesma trava da criação de operação: duas saídas simultâneas não usam o mesmo capital.
    const [wallet] = await tx.select().from(wallets).where(eq(wallets.tenantId, tenantId)).for("update");
    if (!wallet) return { ok: false, error: "Defina o capital inicial antes de registrar retiradas." };
    const startedOn = cycleStartedOn(wallet);
    if (startedOn && occurredAt < startedOn) return { ok: false, error: `A data da retirada não pode ser anterior ao início do ciclo atual da carteira (${formatDate(startedOn)}).` };
    const availableCents = await availableCapitalCents(tx, tenantId, wallet);
    if (amountCents > availableCents) return { ok: false, error: `A retirada não pode ser maior que o capital disponível de ${formatMoney(Math.max(availableCents, 0))}.` };
    const capital = await tenantCapital(tx, tenantId);
    const check = checkOutflow({ ledger: [...capital.capitalLedger].reverse(), amountCents, occurredAt, availableCents: capital.summary.availableCents });
    if (!check.ok) return check;
    await tx.insert(capitalMovements).values({ id: id("cap"), tenantId, kind: "WITHDRAWAL", amountCents, occurredAt, notes, cycleNumber: wallet.cycleNumber, createdByUserId: session.user.id });
    return { ok: true, message: `Retirada de ${formatMoney(amountCents)} registrada.` };
  });
  if (result.ok) revalidatePath("/");
  return result;
}

// Estorno de aporte: o aporte original continua no histórico e ganha um movimento de estorno ligado a ele.
export async function reverseContributionAction(data: FormData): Promise<ActionResult> {
  const movementId = text(data, "movementId", 80);
  if (!movementId) return { ok: false, error: "Aporte inválido." };
  const result = await withTenantContext(async (tx, { tenantId }): Promise<ActionResult> => {
    const [wallet] = await tx.select({ initialCapitalCents: wallets.initialCapitalCents, cycleNumber: wallets.cycleNumber }).from(wallets).where(eq(wallets.tenantId, tenantId)).for("update");
    const contribution = wallet && await tx.query.capitalMovements.findFirst({
      where: and(eq(capitalMovements.id, movementId), eq(capitalMovements.tenantId, tenantId), eq(capitalMovements.kind, "CONTRIBUTION"), eq(capitalMovements.cycleNumber, wallet.cycleNumber)),
    });
    if (!wallet || !contribution) return { ok: false, error: "Aporte não encontrado nesta carteira." };
    // A entrada de um contrato de investimento não é um aporte comum: fica ligada ao contrato e não se estorna aqui.
    if (contribution.source === "INVESTOR") return { ok: false, error: "Esta entrada pertence a um contrato de investimento e não pode ser estornada como aporte. Nada foi alterado." };
    const existing = await tx.query.capitalMovements.findFirst({ where: and(eq(capitalMovements.tenantId, tenantId), eq(capitalMovements.reversedMovementId, contribution.id)) });
    if (existing) return { ok: false, error: "Este aporte já foi estornado." };
    // Aporte indicado como a entrada do dinheiro de um contrato antigo de investidor: as baixas do contrato dependem dele.
    const [linked] = await tx.select({ id: investmentPriorContributions.id }).from(investmentPriorContributions)
      .where(and(eq(investmentPriorContributions.tenantId, tenantId), eq(investmentPriorContributions.capitalMovementId, contribution.id)));
    if (linked) return { ok: false, error: "Este aporte foi indicado como a entrada do dinheiro de um contrato de investidor e não pode ser estornado. Nada foi alterado." };
    const availableCents = await availableCapitalCents(tx, tenantId, wallet);
    if (contribution.amountCents > availableCents) {
      return { ok: false, error: `Não é possível estornar ${formatMoney(contribution.amountCents)}: o capital disponível é ${formatMoney(Math.max(availableCents, 0))} e ficaria negativo.` };
    }
    // O estorno sai com a data de hoje; operações com data futura também precisam continuar cobertas.
    const capital = await tenantCapital(tx, tenantId);
    const check = checkOutflow({ ledger: [...capital.capitalLedger].reverse(), amountCents: contribution.amountCents, occurredAt: todayIso(), availableCents: capital.summary.availableCents });
    if (!check.ok) return check;
    await tx.insert(capitalMovements).values({
      id: id("cap"), tenantId, kind: "CONTRIBUTION_REVERSAL", amountCents: contribution.amountCents, occurredAt: todayIso(), reversedMovementId: contribution.id, cycleNumber: wallet.cycleNumber,
      notes: `Estorno do aporte de ${formatDate(contribution.occurredAt)}${contribution.notes ? ` (${contribution.notes})` : ""}`,
    });
    return { ok: true, message: `Aporte de ${formatMoney(contribution.amountCents)} estornado.` };
  });
  if (result.ok) revalidatePath("/");
  return result;
}

// Exclusão de operação cadastrada por engano ou desistência: só sem pagamentos. Vira CANCELED (exclusão lógica), sai de
// todas as telas e cálculos e devolve o principal ao capital disponível. Com pagamento, fica bloqueada para preservar o histórico.
export async function cancelOperationAction(data: FormData): Promise<ActionResult> {
  const operationId = text(data, "operationId", 80);
  if (!operationId) return { ok: false, error: "Operação inválida." };
  const result = await withTenantContext(async (tx, { tenantId }): Promise<ActionResult> => {
    const [operation] = await tx.select().from(loanOperations)
      .where(and(eq(loanOperations.id, operationId), eq(loanOperations.tenantId, tenantId), eq(loanOperations.cycleNumber, await currentCycle(tx, tenantId))))
      .for("update");
    if (!operation || operation.status === "CANCELED") return { ok: false, error: "Operação não encontrada nesta carteira." };
    if (operation.status === "RENEGOTIATED" || await isRenegotiationContract(tx, tenantId, operation.id)) return { ok: false, error: RENEGOTIATION_LOCKED };
    const [{ count, paid }] = await tx.select({ count: sql<string>`count(*)`, paid: sql<string>`coalesce(sum(${payments.amountCents}), 0)` }).from(payments)
      .where(and(eq(payments.operationId, operation.id), eq(payments.tenantId, tenantId)));
    if (Number(count) > 0) {
      return { ok: false, error: `Esta operação tem ${formatMoney(Number(paid))} em ${count} pagamento${Number(count) === 1 ? "" : "s"} registrado${Number(count) === 1 ? "" : "s"} e não pode ser excluída.` };
    }
    await tx.update(loanOperations).set({ status: "CANCELED", updatedAt: sql`now()` })
      .where(and(eq(loanOperations.id, operation.id), eq(loanOperations.tenantId, tenantId)));
    return { ok: true, message: `Operação excluída. ${formatMoney(operation.principalCents)} voltaram para o capital disponível.` };
  });
  if (result.ok) revalidatePath("/");
  return result;
}

// Transfere um contrato em aberto para Inadimplentes ou devolve para a carteira. Só marca a data: principal, juros, pagamentos,
// vencimentos e capital disponível não mudam, e o cliente continua devendo (pagamentos seguem sendo registrados normalmente).
export async function setOperationDelinquentAction(data: FormData): Promise<ActionResult> {
  const operationId = text(data, "operationId", 80);
  const target = text(data, "delinquent", 5);
  if (!operationId || (target !== "yes" && target !== "no")) return { ok: false, error: "Operação inválida." };
  const toDelinquent = target === "yes";
  const result = await withTenantContext(async (tx, { tenantId, session }): Promise<ActionResult> => {
    const [operation] = await tx.select().from(loanOperations)
      .where(and(eq(loanOperations.id, operationId), eq(loanOperations.tenantId, tenantId), eq(loanOperations.cycleNumber, await currentCycle(tx, tenantId))))
      .for("update");
    if (!operation || operation.status === "CANCELED") return { ok: false, error: "Operação não encontrada nesta carteira." };
    if (operation.status !== "OPEN") return { ok: false, error: "Só contratos em aberto podem ir para Inadimplentes ou voltar para a carteira." };
    if (Boolean(operation.delinquentOn) === toDelinquent) return { ok: false, error: toDelinquent ? "Este contrato já está em Inadimplentes." : "Este contrato já está na carteira." };
    const delinquentOn = toDelinquent ? todayIso() : null;
    await tx.update(loanOperations).set({ delinquentOn, updatedAt: sql`now()` }).where(and(eq(loanOperations.id, operation.id), eq(loanOperations.tenantId, tenantId)));
    const [tenant] = await tx.select({ name: tenants.name }).from(tenants).where(eq(tenants.id, tenantId));
    const label = `#${operationCode(operation.id)} de ${await clientNameOf(tx, tenantId, operation.clientId)}`;
    await recordAdminAudit(tx, session, {
      action: toDelinquent ? "OPERATION_MARKED_DELINQUENT" : "OPERATION_RETURNED_TO_PORTFOLIO", entity: "loan_operation", entityId: operation.id, tenantId, tenantName: tenant?.name ?? null,
      description: toDelinquent ? `Contrato ${label} transferido para Inadimplentes.` : `Contrato ${label} voltou de Inadimplentes para a carteira.`,
      before: { delinquentOn: operation.delinquentOn }, after: { delinquentOn },
    });
    return { ok: true, message: toDelinquent ? "Contrato transferido para Inadimplentes." : "Contrato de volta na carteira." };
  });
  if (result.ok) revalidatePath("/");
  return result;
}

// Exclusão de cliente: sem nenhuma operação (nem excluída) é apagado de vez; com histórico é arquivado, desde que não
// tenha operação em aberto. A FK RESTRICT de loan_operation impede apagar um cliente com operações.
export async function deleteClientAction(data: FormData): Promise<ActionResult> {
  const clientId = text(data, "clientId", 80);
  if (!clientId) return { ok: false, error: "Cliente inválido." };
  const result = await withTenantContext(async (tx, { tenantId }): Promise<ActionResult> => {
    const [client] = await tx.select().from(clients).where(and(eq(clients.id, clientId), eq(clients.tenantId, tenantId), isNull(clients.archivedAt))).for("update");
    if (!client) return { ok: false, error: "Cliente não encontrado nesta carteira." };
    const rows = await tx.select({ status: loanOperations.status, cycleNumber: loanOperations.cycleNumber }).from(loanOperations)
      .where(and(eq(loanOperations.clientId, client.id), eq(loanOperations.tenantId, tenantId)));
    if (rows.length === 0) {
      await tx.delete(clients).where(and(eq(clients.id, client.id), eq(clients.tenantId, tenantId)));
      return { ok: true, message: `Cliente ${client.name} excluído.` };
    }
    // Operações de ciclos encerrados contam só como histórico.
    const cycleNumber = await currentCycle(tx, tenantId);
    const open = rows.filter((row) => row.status === "OPEN" && row.cycleNumber === cycleNumber).length;
    if (open > 0) return { ok: false, error: `${client.name} tem ${open} operaç${open === 1 ? "ão" : "ões"} em aberto. Registre a quitação ou exclua a operação antes.` };
    await tx.update(clients).set({ archivedAt: sql`now()`, updatedAt: sql`now()` }).where(and(eq(clients.id, client.id), eq(clients.tenantId, tenantId)));
    return { ok: true, message: `Cliente ${client.name} arquivado. O histórico das operações foi mantido.` };
  });
  if (result.ok) revalidatePath("/");
  return result;
}

// Mesmo cálculo do card "Capital disponível" (src/lib/finance/portfolio.ts): capital inicial + aportes + outras entradas
// − retiradas e saídas − estornos de aporte − principal das operações + pagamentos recebidos.
// Só o ciclo atual da carteira conta.
async function availableCapitalCents(tx: TenantTransaction, tenantId: string, { initialCapitalCents, cycleNumber }: { initialCapitalCents: number; cycleNumber: number }) {
  // Aporte e outras entradas somam; retiradas (inclusive as saídas do Financeiro) e estorno de aporte subtraem.
  // O sinal de cada tipo vem de INFLOW_KINDS (src/lib/finance/cashflow.ts), o mesmo usado na tela.
  const inflow = sql.join(INFLOW_KINDS.map((kind) => sql`${kind}`), sql`, `);
  const [{ movements }] = await tx.select({
    movements: sql<string>`coalesce(sum(case when ${capitalMovements.kind} in (${inflow}) then ${capitalMovements.amountCents} else -${capitalMovements.amountCents} end), 0)`,
  }).from(capitalMovements).where(and(eq(capitalMovements.tenantId, tenantId), eq(capitalMovements.cycleNumber, cycleNumber)));
  const [{ lent, renegotiated }] = await tx.select({ lent: sql<string>`coalesce(sum(${loanOperations.principalCents}), 0)`, renegotiated: sql<string>`coalesce(sum(${loanOperations.renegotiatedPrincipalCents}), 0)` }).from(loanOperations)
    .where(and(eq(loanOperations.tenantId, tenantId), eq(loanOperations.cycleNumber, cycleNumber), ne(loanOperations.status, "CANCELED")));
  const [{ received }] = await tx.select({ received: sql<string>`coalesce(sum(${payments.amountCents}), 0)` }).from(payments)
    .innerJoin(loanOperations, eq(loanOperations.id, payments.operationId))
    .where(and(eq(payments.tenantId, tenantId), eq(loanOperations.cycleNumber, cycleNumber)));
  return initialCapitalCents + Number(movements) - Number(lent) + Number(renegotiated) + Number(received);
}

// Mensagem quando a mudança deixaria algum saldo do extrato do capital negativo.
const capitalGapError = (what: string, date: string, negative: { date: string; balanceCents: number }) =>
  `Capital insuficiente: com ${what} em ${formatDate(date)}, o saldo de ${formatDate(negative.date)} ficaria negativo (${formatMoney(negative.balanceCents)}). Confira a data e o valor. Nada foi registrado.`;

// Contrato criado por uma renegociação: o principal dele é o das operações antigas, então ele não é editado nem excluído
// (o vínculo e o capital deixariam de bater). Para mudar, renegocia-se de novo.
async function isRenegotiationContract(tx: TenantTransaction, tenantId: string, operationId: string) {
  const [row] = await tx.select({ id: loanOperations.id }).from(loanOperations)
    .where(and(eq(loanOperations.tenantId, tenantId), eq(loanOperations.renegotiatedIntoId, operationId))).limit(1);
  return Boolean(row);
}
const RENEGOTIATION_LOCKED = "Esta operação faz parte de uma renegociação e não pode ser alterada ou excluída. Para mudar as condições, renegocie de novo.";

async function currentCycle(tx: TenantTransaction, tenantId: string) {
  const [wallet] = await tx.select({ cycleNumber: wallets.cycleNumber }).from(wallets).where(eq(wallets.tenantId, tenantId));
  return wallet?.cycleNumber ?? 1;
}

const RESET_CONFIRMATION = "ZERAR CARTEIRA"; // mesmo texto pedido na tela de Configurações

// "Zerar carteira": encerra o ciclo financeiro atual e abre o seguinte com capital inicial R$ 0,00. Nada é apagado:
// operações, pagamentos e movimentos de capital ficam no ciclo encerrado e saem dos cards e telas. Clientes, usuários,
// plano e configurações não são tocados. Só afeta a carteira do tenant da sessão.
export async function resetWalletAction(data: FormData): Promise<ActionResult> {
  if (text(data, "confirmation", 40) !== RESET_CONFIRMATION) return { ok: false, error: `Digite ${RESET_CONFIRMATION} para confirmar.` };
  const result = await withTenantContext(async (tx, { tenantId, session }): Promise<ActionResult> => {
    const [wallet] = await tx.select().from(wallets).where(eq(wallets.tenantId, tenantId)).for("update");
    if (!wallet) return { ok: false, error: "Esta carteira ainda não tem capital inicial; não há nada para zerar." };
    await tx.insert(walletCycles).values({
      id: id("cyc"), tenantId, cycleNumber: wallet.cycleNumber, initialCapitalCents: wallet.initialCapitalCents,
      startedAt: wallet.cycleStartedAt ?? wallet.createdAt, closedByUserId: session.user.id,
    });
    await tx.update(wallets).set({ cycleNumber: wallet.cycleNumber + 1, initialCapitalCents: 0, cycleStartedAt: sql`now()`, updatedAt: sql`now()` })
      .where(and(eq(wallets.id, wallet.id), eq(wallets.tenantId, tenantId)));
    return { ok: true, message: `Carteira zerada. O ciclo ${wallet.cycleNumber} foi encerrado e guardado; informe o capital inicial do ciclo ${wallet.cycleNumber + 1}.` };
  });
  if (result.ok) revalidatePath("/");
  return result;
}

type OperationRow = typeof loanOperations.$inferSelect;
// Termos do extrato da operação (rules.ts → operationLedger), iguais aos que a tela usa.
async function ledgerTermsOf(tx: TenantTransaction, tenantId: string, operation: OperationRow): Promise<LedgerTerms> {
  const renewals = await tx.select().from(loanRenewals)
    .where(and(eq(loanRenewals.operationId, operation.id), eq(loanRenewals.tenantId, tenantId))).orderBy(asc(loanRenewals.periodNumber));
  const deferrals = await tx.select().from(installmentDeferrals)
    .where(and(eq(installmentDeferrals.operationId, operation.id), eq(installmentDeferrals.tenantId, tenantId))).orderBy(asc(installmentDeferrals.createdAt));
  const modality = operation.modality === "INSTALLMENT" ? "INSTALLMENT" : "SINGLE";
  const frequency: Frequency = operation.frequency === "BIWEEKLY" || operation.frequency === "DAILY" ? operation.frequency : "MONTHLY";
  return {
    modality, frequency, interestMode: interestModeOf(operation.calculationRule), principalCents: operation.principalCents, interestRateBps: operation.interestRateBps, interestCents: operation.interestCents,
    firstDueDate: operation.firstDueDate ?? renewals.find((renewal) => renewal.periodNumber === 2)?.previousDueDate ?? operation.dueDate,
    installmentCount: operation.installmentCount, installmentCents: operation.installmentCents, customDueDates: operation.installmentDueDates, customAmounts: operation.installmentAmounts,
    renewals: renewals.map((renewal) => ({ paymentId: renewal.paymentId, periodNumber: renewal.periodNumber, previousDueDate: renewal.previousDueDate, newDueDate: renewal.newDueDate, principalBaseCents: renewal.principalBaseCents, interestCents: renewal.interestCents })),
    settlementPaymentId: operation.settlementPaymentId, paymentOrder: operation.paymentOrder === "PRINCIPAL_FIRST" ? "PRINCIPAL_FIRST" : "INTEREST_FIRST",
    deferrals: deferrals.map((item) => ({ originalNumber: item.originalNumber, additionCents: item.additionCents, newDueDate: item.newDueDate, newAmountCents: item.newAmountCents })),
  };
}

async function operationPayments(tx: TenantTransaction, tenantId: string, operationId: string) {
  const rows = await tx.select({ id: payments.id, amountCents: payments.amountCents, paidAt: payments.paidAt, createdAt: payments.createdAt, paymentMode: payments.paymentMode, allocationOrder: payments.allocationOrder, period: payments.interestPeriodNumber }).from(payments)
    .where(and(eq(payments.operationId, operationId), eq(payments.tenantId, tenantId)));
  return rows.map(({ paymentMode, allocationOrder, ...row }) => ({
    ...row, createdAt: row.createdAt.toISOString(),
    mode: isPaymentMode(paymentMode) ? paymentMode : null, allocationOrder: isAllocationOrder(allocationOrder) ? allocationOrder : null,
  }));
}

// Cada centavo pago precisa caber no saldo do momento em que foi pago; senão um pagamento posterior passaria do saldo.
function fitsLedger(terms: LedgerTerms, list: LedgerPayment[], ledger: ReturnType<typeof operationLedger>) {
  const sum = list.reduce((total, payment) => total + payment.amountCents, 0);
  return ledger.paidCents === sum && sum <= terms.principalCents + ledger.interestCents;
}

// Registra um pagamento pela modalidade escolhida na tela (paymentMode), validada aqui. Prévia e gravação usam a mesma
// função (planPayment, rules.ts): ela confere a combinação modalidade × valor × contrato, recalcula a divisão entre juros e
// principal, o período, o vencimento e o saldo. O pagamento grava a modalidade e a ordem de apropriação usadas, para que
// uma mudança posterior na regra do contrato não reclassifique o histórico.
// Sem paymentMode (tela antiga aberta antes da atualização): regra de antes — no contrato antigo (juros primeiro), valor
// igual aos juros pendentes renova; nos demais casos, pagamento manual.
export async function registerPaymentAction(data: FormData): Promise<ActionResult> {
  const operationId = text(data, "operationId", 80);
  const amountCents = parseMoneyToCents(text(data, "amount", 40));
  const paidAt = text(data, "paidAt", 10) || todayIso();
  const notes = optional(text(data, "notes", 500));
  const newDueDateInput = text(data, "newDueDate", 10);
  const modeInput = text(data, "paymentMode", 40);
  // "INTEREST_ONLY" era o nome usado pela versão anterior da tela.
  const chosenMode = modeInput === "INTEREST_ONLY" ? "INTEREST_ONLY_RENEWAL" : modeInput;
  if (chosenMode && !isPaymentMode(chosenMode)) return { ok: false, error: "Modalidade de pagamento inválida." };
  if (chosenMode === "EARLY_SETTLEMENT") return { ok: false, error: "A liquidação antecipada tem formulário próprio, com confirmação." };
  const periodInput = text(data, "period", 6);
  const period = periodInput ? Number(periodInput) : null;
  if (period !== null && (!Number.isInteger(period) || period < 1 || chosenMode !== "INTEREST_ONLY_RENEWAL")) return { ok: false, error: "Período inválido." };
  const expectedInput = text(data, "expectedPeriod", 6);
  const expectedPeriod = expectedInput ? Number(expectedInput) : null;
  if (expectedPeriod !== null && (!Number.isInteger(expectedPeriod) || expectedPeriod < 1)) return { ok: false, error: "Período inválido." };
  if (chosenMode === "INTEREST_ONLY_RENEWAL" && period === null && expectedPeriod === null && modeInput !== "INTEREST_ONLY") return { ok: false, error: "Atualize a tela e escolha de novo \"Só os juros e renovar\"." };
  if (newDueDateInput && !isIsoDate(newDueDateInput)) return { ok: false, error: "Informe o novo vencimento." };
  if (!operationId) return { ok: false, error: "Operação inválida." };
  if (amountCents === null || amountCents <= 0) return { ok: false, error: "Informe o valor recebido, por exemplo 300,00." };
  if (!isIsoDate(paidAt)) return { ok: false, error: "Informe a data do pagamento." };
  // Pagamento só entra no capital e no lucro quando o dinheiro chegou: data futura não é aceita.
  if (paidAt > todayIso()) return { ok: false, error: "A data do pagamento não pode ser depois de hoje." };
  // Multa recebida (opcional): vazio ou 0,00 = sem multa, o pagamento segue exatamente como antes.
  const penalty = parsePenalty(text(data, "penalty", 40));
  if (!penalty.ok) return penalty;
  const penaltyCents = penalty.cents;
  const result = await withTenantContext(async (tx, { tenantId, session }): Promise<ActionResult> => {
    // Trava a operação: dois pagamentos (ou duas renovações) simultâneos são aplicados um depois do outro e revalidados.
    const [operation] = await tx.select().from(loanOperations)
      .where(and(eq(loanOperations.id, operationId), eq(loanOperations.tenantId, tenantId), eq(loanOperations.cycleNumber, await currentCycle(tx, tenantId))))
      .for("update");
    if (!operation) return { ok: false, error: "Operação não encontrada nesta carteira." };
    if (operation.status !== "OPEN") return { ok: false, error: "Esta operação já não está em aberto." };
    // Pagamento antecipado (antes da data do empréstimo ou do vencimento) é aceito com a data real do recebimento: os juros
    // e o principal seguem o contrato (o extrato não recalcula por data) e nem o início nem os vencimentos mudam sozinhos.
    const previous = await operationPayments(tx, tenantId, operation.id);
    const terms = await ledgerTermsOf(tx, tenantId, operation);
    const today = todayIso();
    let mode: PaymentMode = chosenMode ? (chosenMode as PaymentMode) : "MANUAL";
    if (!chosenMode && terms.paymentOrder !== "PRINCIPAL_FIRST" && previous.every((payment) => payment.paidAt <= paidAt)
      && interestOnlyRenewal(terms, operationLedger(terms, previous, paidAt), amountCents)) mode = "INTEREST_ONLY_RENEWAL";
    if (!chosenMode && newDueDateInput && mode !== "INTEREST_ONLY_RENEWAL") {
      return { ok: false, error: "Novo vencimento só vale para \"Só os juros e renovar\"." };
    }
    const paymentId = id("pay");
    const plan = planPayment(terms, previous, { mode, amountCents, paidAt, newDueDate: newDueDateInput || null, expectedPeriod, period }, today, paymentId, formatMoney);
    if (!plan.ok) return plan;
    await tx.insert(payments).values({ id: paymentId, tenantId, operationId: operation.id, amountCents, paidAt, notes, paymentMode: plan.mode, allocationOrder: plan.allocationOrder, interestPeriodNumber: plan.period });
    // Multa: receita própria no caixa (Outras entradas › Multa recebida), ligada ao pagamento pela chave pen-<id>. Não
    // entra no pagamento (amount_cents), então não muda juros, principal, saldo, renovação nem comissão. Mesma transação.
    if (penaltyCents > 0) await insertPenalty(tx, { tenantId, paymentId, operation, cents: penaltyCents, paidAt, userId: session.user.id });
    if (plan.renewal) {
      await tx.insert(loanRenewals).values({
        id: id("ren"), tenantId, operationId: operation.id, paymentId, periodNumber: plan.renewal.periodNumber, previousDueDate: plan.renewal.previousDueDate, newDueDate: plan.renewal.newDueDate,
        principalBaseCents: plan.renewal.principalBaseCents, interestCents: plan.renewal.interestCents, createdByUserId: session.user.id,
      });
      // first_due_date guarda o primeiro vencimento combinado (operações antigas não o tinham).
      await tx.update(loanOperations).set({ dueDate: plan.renewal.newDueDate, firstDueDate: terms.firstDueDate, updatedAt: sql`now()` })
        .where(and(eq(loanOperations.id, operation.id), eq(loanOperations.tenantId, tenantId)));
      return {
        ok: true,
        message: `${plan.period ? `${plan.period}º período: ` : ""}Juros / Renovação: ${formatMoney(amountCents)} recebidos como juros. Principal mantido em ${formatMoney(plan.principalAfterCents)}. Período renovado até ${formatDate(plan.renewal.newDueDate)}, com juros de ${formatMoney(plan.renewal.interestCents)}. Valor para quitação: ${formatMoney(plan.renewal.principalBaseCents + plan.renewal.interestCents)}.`,
      };
    }
    if (plan.settles) {
      const settledAt = [...previous, { paidAt }].reduce((latestDate, payment) => (payment.paidAt > latestDate ? payment.paidAt : latestDate), paidAt);
      await tx.update(loanOperations).set({ status: "PAID", settledAt, updatedAt: sql`now()` })
        .where(and(eq(loanOperations.id, operation.id), eq(loanOperations.tenantId, tenantId)));
      return { ok: true, message: `Pagamento de ${formatMoney(amountCents)} registrado. Operação quitada.` };
    }
    if (plan.period) {
      const others = plan.after.pendingPeriods.length;
      return { ok: true, message: `${plan.period}º período: ${formatMoney(amountCents)} recebidos como juros. Principal mantido em ${formatMoney(plan.principalAfterCents)}. Período pago e renovado.${others > 0 ? ` Continuam pendentes ${others} período${others === 1 ? "" : "s"}, cada um com a sua situação.` : ""}` };
    }
    return { ok: true, message: `${paymentModeLabels[plan.mode]}: ${formatMoney(amountCents)} registrado (juros ${formatMoney(plan.interestCents)}, principal ${formatMoney(plan.principalCents)}). Saldo em aberto: ${formatMoney(plan.after.balanceCents)}. Próximo vencimento: ${formatDate(plan.after.nextDueDate)}.` };
  });
  if (result.ok) revalidatePath("/");
  if (result.ok && penaltyCents > 0) {
    return { ok: true, message: `${result.message} ${PENALTY_LABEL}: ${formatMoney(penaltyCents)} (receita de multa, fora do saldo). Total recebido: ${formatMoney(amountCents + penaltyCents)}.` };
  }
  return result;
}

async function clientNameOf(tx: TenantTransaction, tenantId: string, clientId: string) {
  const [row] = await tx.select({ name: clients.name }).from(clients).where(and(eq(clients.id, clientId), eq(clients.tenantId, tenantId)));
  return row?.name ?? "Cliente";
}

// Grava a receita de multa de um pagamento. A chave pen-<id do pagamento> é única por tenant no banco: uma segunda multa
// para o mesmo pagamento (reenvio, corrida) é recusada pelo índice e desfaz a transação inteira.
async function insertPenalty(tx: TenantTransaction, { tenantId, paymentId, operation, cents, paidAt, userId }: { tenantId: string; paymentId: string; operation: OperationRow; cents: number; paidAt: string; userId: string }) {
  await tx.insert(capitalMovements).values({
    id: id("cap"), tenantId, kind: "OTHER_INCOME", category: "OTHER_INCOME", source: "FINANCE", amountCents: cents, occurredAt: paidAt, cycleNumber: operation.cycleNumber,
    description: penaltyDescription(await clientNameOf(tx, tenantId, operation.clientId), operationCode(operation.id)), notes: null, createdByUserId: userId, idempotencyKey: penaltyKey(paymentId),
  });
}

// Liquidação antecipada: o cliente quita a operação com um valor negociado (já com a data e a confirmação explícita). O
// saldo vem do extrato (rules.ts); o valor negociado precisa cobrir ao menos o principal que ainda não voltou, o resto é
// juros e o que o contrato ainda cobraria além disso é perdoado. Grava UM pagamento (entra no capital uma vez), marca a
// operação como quitada e guarda saldo e desconto. Pagamentos anteriores e termos do contrato não mudam.
export async function settleOperationEarlyAction(data: FormData): Promise<ActionResult> {
  const operationId = text(data, "operationId", 80);
  const amountCents = parseMoneyToCents(text(data, "amount", 40));
  const paidAt = text(data, "paidAt", 10) || todayIso();
  const notes = optional(text(data, "notes", 500));
  if (!operationId) return { ok: false, error: "Operação inválida." };
  if (amountCents === null || amountCents <= 0) return { ok: false, error: "Informe o valor total negociado para encerrar a operação, por exemplo 3.300,00." };
  if (!isIsoDate(paidAt)) return { ok: false, error: "Informe a data da liquidação." };
  if (paidAt > todayIso()) return { ok: false, error: "A data da liquidação não pode ser depois de hoje." };
  if (text(data, "confirm", 3) !== "yes") return { ok: false, error: "Confirme a liquidação antecipada para continuar." };
  const result = await withTenantContext(async (tx, { tenantId, session }): Promise<ActionResult> => {
    // Mesma trava do pagamento: a operação fica bloqueada, então duas liquidações (ou uma liquidação e um pagamento) não se cruzam.
    const [operation] = await tx.select().from(loanOperations)
      .where(and(eq(loanOperations.id, operationId), eq(loanOperations.tenantId, tenantId), eq(loanOperations.cycleNumber, await currentCycle(tx, tenantId))))
      .for("update");
    if (!operation) return { ok: false, error: "Operação não encontrada nesta carteira." };
    if (operation.status !== "OPEN" || operation.settlementPaymentId) return { ok: false, error: "Esta operação já não está em aberto; não é possível liquidá-la de novo." };
    if (paidAt < operation.loanDate) return { ok: false, error: "A liquidação não pode ser antes da data do empréstimo." };
    const previous = await operationPayments(tx, tenantId, operation.id);
    if (previous.some((payment) => payment.paidAt > paidAt)) return { ok: false, error: "Há pagamento registrado depois desta data. Use a data do último pagamento ou uma posterior." };
    const terms = await ledgerTermsOf(tx, tenantId, operation);
    const prior = operationLedger(terms, previous, paidAt);
    if (prior.balanceCents <= 0) return { ok: false, error: "Esta operação não tem saldo em aberto." };
    if (amountCents > prior.balanceCents) return { ok: false, error: `O valor negociado não pode ser maior que o saldo do contrato (${formatMoney(prior.balanceCents)}). Para receber o saldo inteiro, use Registrar pagamento.` };
    if (amountCents < prior.principalRemainingCents) {
      return { ok: false, error: `O valor negociado precisa cobrir ao menos o principal que ainda não voltou (${formatMoney(prior.principalRemainingCents)}). Desconto sobre o principal não é tratado aqui.` };
    }
    const paymentId = id("pay");
    await tx.insert(payments).values({ id: paymentId, tenantId, operationId: operation.id, amountCents, paidAt, notes: notes ?? "Liquidação antecipada", paymentMode: "EARLY_SETTLEMENT", allocationOrder: allocationOrderFor({ modality: operation.modality === "INSTALLMENT" ? "INSTALLMENT" : "SINGLE", paymentOrder: operation.paymentOrder === "PRINCIPAL_FIRST" ? "PRINCIPAL_FIRST" : "INTEREST_FIRST" }) });
    const discountCents = prior.balanceCents - amountCents;
    await tx.update(loanOperations).set({
      status: "PAID", settledAt: paidAt, settlementPaymentId: paymentId, settlementBalanceCents: prior.balanceCents, settlementDiscountCents: discountCents,
      settlementByUserId: session.user.id, updatedAt: sql`now()`,
    }).where(and(eq(loanOperations.id, operation.id), eq(loanOperations.tenantId, tenantId)));
    const tenant = await tx.query.tenants.findFirst({ where: eq(tenants.id, tenantId), columns: { name: true } });
    await recordAdminAudit(tx, session, {
      action: "OPERATION_SETTLED_EARLY", entity: "loan_operation", entityId: operation.id, tenantId, tenantName: tenant?.name ?? null,
      before: { status: "OPEN", balanceCents: prior.balanceCents }, after: { status: "PAID", receivedCents: amountCents, discountCents, paymentId },
    });
    return { ok: true, message: `Operação liquidada com ${formatMoney(amountCents)}.${discountCents > 0 ? ` Desconto de ${formatMoney(discountCents)} sobre o saldo de ${formatMoney(prior.balanceCents)}.` : ""} As parcelas futuras foram encerradas.` };
  });
  if (result.ok) revalidatePath("/");
  return result;
}

// Correção de um pagamento já registrado (valor, data e observação). O pagamento continua sendo o mesmo (nada é duplicado)
// e os valores de antes ficam em payment_revision. Saldo, juros e principal recebidos, situação da operação e capital
// disponível são recalculados a partir dos pagamentos, pela mesma regra de rules.ts.
// Renegociar UMA parcela (modalidade 1): "Jogar para o final". A parcela original fica no histórico como renegociada (não paga) e
// nasce uma obrigação no fim do cronograma, com o valor original + o acréscimo negociado. Não registra pagamento, recebimento,
// lucro nem movimento de capital: o acréscimo só vira juros recebidos quando for pago. A prévia é calculada no cliente com o
// mesmo operationLedger; aqui tudo é revalidado sob trava da operação.
export async function deferInstallmentAction(data: FormData): Promise<ActionResult> {
  const operationId = text(data, "operationId", 80);
  const number = Number(text(data, "number", 6));
  const additionInput = text(data, "addition", 40);
  const addition = additionInput ? parseMoneyToCents(additionInput) : 0;
  const reason = optional(text(data, "reason", 300));
  if (!operationId || !Number.isInteger(number) || number < 1) return { ok: false, error: "Escolha a parcela a renegociar." };
  if (addition === null || addition < 0 || addition > 100_000_000_00) return { ok: false, error: "Informe o acréscimo ou a multa em reais, por exemplo 100,00 (ou deixe vazio para nenhum)." };
  if (text(data, "confirm", 3) !== "yes") return { ok: false, error: "Confirme a renegociação da parcela para gravar." };
  const result = await withTenantContext(async (tx, { tenantId, session }): Promise<ActionResult> => {
    // Mesma trava do pagamento: pagamento simultâneo ou outra renegociação desta operação esperam e são revalidados.
    const [operation] = await tx.select().from(loanOperations)
      .where(and(eq(loanOperations.id, operationId), eq(loanOperations.tenantId, tenantId), eq(loanOperations.cycleNumber, await currentCycle(tx, tenantId))))
      .for("update");
    if (!operation) return { ok: false, error: "Operação não encontrada nesta carteira." };
    const terms = await ledgerTermsOf(tx, tenantId, operation);
    const ledger = operationLedger(terms, await operationPayments(tx, tenantId, operation.id), todayIso());
    const item = ledger.schedule.find((entry) => entry.originalNumber === number && entry.deferredFrom === null);
    const eligible = deferralEligibility({ status: operation.status, modality: terms.modality, settlementPaymentId: operation.settlementPaymentId }, item);
    if (!eligible.ok || !item) return { ok: false, error: eligible.ok ? "Parcela não encontrada neste contrato." : eligible.error };
    const newDueDate = deferralDueDate(terms, ledger.schedule);
    const newAmountCents = item.amountCents + addition;
    const deferralId = id("def");
    await tx.insert(installmentDeferrals).values({
      id: deferralId, tenantId, operationId: operation.id, originalNumber: item.originalNumber, originalDueDate: item.dueDate, originalAmountCents: item.amountCents,
      additionCents: addition, newDueDate, newAmountCents, reason, createdByUserId: session.user.id,
    });
    await tx.update(loanOperations).set({ updatedAt: sql`now()` }).where(and(eq(loanOperations.id, operation.id), eq(loanOperations.tenantId, tenantId)));
    const tenant = await tx.query.tenants.findFirst({ where: eq(tenants.id, tenantId), columns: { name: true } });
    await recordAdminAudit(tx, session, {
      action: "OPERATION_INSTALLMENT_DEFERRED", entity: "loan_operation", entityId: operation.id, tenantId, tenantName: tenant?.name ?? null,
      before: { installment: item.originalNumber, dueDate: item.dueDate, amountCents: item.amountCents, totalCents: ledger.totalCents },
      after: { deferralId, newDueDate, newAmountCents, additionCents: addition, totalCents: ledger.totalCents + addition, reason },
      description: `Parcela ${item.originalNumber} jogada para o final (${formatDate(newDueDate)}, ${formatMoney(newAmountCents)})`,
    });
    return { ok: true, message: `Parcela ${item.originalNumber} renegociada para o final: nova obrigação de ${formatMoney(newAmountCents)} em ${formatDate(newDueDate)}. Nenhum pagamento foi registrado.` };
  });
  if (result.ok) revalidatePath("/");
  return result;
}

export async function editPaymentAction(data: FormData): Promise<ActionResult> {
  const paymentId = text(data, "paymentId", 80);
  const amountCents = parseMoneyToCents(text(data, "amount", 40));
  const paidAt = text(data, "paidAt", 10);
  const notes = optional(text(data, "notes", 500));
  if (!paymentId) return { ok: false, error: "Pagamento inválido." };
  if (amountCents === null || amountCents <= 0) return { ok: false, error: "Informe o valor recebido, por exemplo 300,00." };
  if (!isIsoDate(paidAt)) return { ok: false, error: "Informe a data do pagamento." };
  if (paidAt > todayIso()) return { ok: false, error: "A data do pagamento não pode ser depois de hoje." };
  // Multa recebida: sem o campo (tela antiga) a multa gravada fica como está; vazio ou 0,00 retira a multa.
  const penaltySent = data.get("penalty") !== null;
  const penalty = parsePenalty(text(data, "penalty", 40));
  if (!penalty.ok) return penalty;
  const result = await withTenantContext(async (tx, { tenantId, session }): Promise<ActionResult> => {
    // Mesma ordem de travas da criação de operação e do pagamento: carteira, depois operação.
    const [wallet] = await tx.select({ initialCapitalCents: wallets.initialCapitalCents, cycleNumber: wallets.cycleNumber }).from(wallets).where(eq(wallets.tenantId, tenantId)).for("update");
    const [payment] = await tx.select().from(payments).where(and(eq(payments.id, paymentId), eq(payments.tenantId, tenantId)));
    if (!wallet || !payment) return { ok: false, error: "Pagamento não encontrado nesta carteira." };
    const [operation] = await tx.select().from(loanOperations)
      .where(and(eq(loanOperations.id, payment.operationId), eq(loanOperations.tenantId, tenantId), eq(loanOperations.cycleNumber, wallet.cycleNumber)))
      .for("update");
    if (!operation || operation.status === "CANCELED") return { ok: false, error: "Pagamento não encontrado nesta carteira." };
    if (operation.status === "RENEGOTIATED") return { ok: false, error: "Esta operação foi renegociada; o histórico dela não pode mais ser alterado." };
    if (operation.settlementPaymentId) return { ok: false, error: "Esta operação foi liquidada antecipadamente; os pagamentos dela não podem mais ser alterados." };
    // Data anterior ao empréstimo também vale na correção (pagamento antecipado), como no registro.
    // A receita de multa deste pagamento (no máximo uma, pela chave única) é travada junto, para a correção não duplicar.
    const [penaltyRow] = await tx.select().from(capitalMovements)
      .where(and(eq(capitalMovements.tenantId, tenantId), eq(capitalMovements.idempotencyKey, penaltyKey(payment.id)), eq(capitalMovements.kind, "OTHER_INCOME"))).for("update");
    const previousPenaltyCents = penaltyRow?.amountCents ?? 0;
    const nextPenaltyCents = penaltySent ? penalty.cents : previousPenaltyCents;
    const paymentChanged = amountCents !== payment.amountCents || paidAt !== payment.paidAt || notes !== payment.notes;
    const change = penaltyChange(previousPenaltyCents, nextPenaltyCents, Boolean(penaltyRow) && penaltyRow.occurredAt !== paidAt);
    if (!paymentChanged && change.action === "NONE") return { ok: false, error: "Nada foi alterado neste pagamento." };
    const terms = await ledgerTermsOf(tx, tenantId, operation);
    const renewalPaymentIds = new Set(terms.renewals.map((renewal) => renewal.paymentId));
    // "Só os juros e renovar" gravado com a modalidade: o valor é exatamente os juros que ele pagou e fica travado (só a
    // data e a observação podem ser corrigidas). A modalidade e a ordem de apropriação nunca mudam na edição.
    if (payment.paymentMode === "INTEREST_ONLY_RENEWAL" && amountCents !== payment.amountCents) {
      return { ok: false, error: `Este pagamento foi registrado como "Só os juros e renovar" (${formatMoney(payment.amountCents)} de juros); o valor não pode ser alterado. Corrija só a data ou a observação.` };
    }
    // O pagamento que renovou um período pagou os juros daquele período (o valor registrado na época). Pode ser corrigido
    // para mais (o excedente abate o principal) e a renovação continua; para menos, os juros do período ficariam sem pagar.
    if (renewalPaymentIds.has(payment.id)) {
      const [first] = await tx.select({ previousAmountCents: paymentRevisions.previousAmountCents }).from(paymentRevisions)
        .where(and(eq(paymentRevisions.paymentId, payment.id), eq(paymentRevisions.tenantId, tenantId))).orderBy(asc(paymentRevisions.editedAt)).limit(1);
      const renewedInterestCents = first?.previousAmountCents ?? payment.amountCents;
      if (amountCents < renewedInterestCents) {
        return { ok: false, error: `Este pagamento renovou o período pagando ${formatMoney(renewedInterestCents)} de juros; o valor não pode ficar menor que isso.` };
      }
    }
    const all = await operationPayments(tx, tenantId, operation.id);
    const others = all.filter((item) => item.id !== payment.id);
    const list = [...others, { id: payment.id, amountCents, paidAt, createdAt: payment.createdAt.toISOString(), mode: isPaymentMode(payment.paymentMode) ? payment.paymentMode : null, allocationOrder: isAllocationOrder(payment.allocationOrder) ? payment.allocationOrder : null, period: payment.interestPeriodNumber ?? null }];
    const after = operationLedger(terms, list, todayIso());
    const edited = after.items.find((item) => item.id === payment.id)!;
    // Recebimento dos juros de um período escolhido: com a nova data, ele precisa continuar pagando só aquele período.
    if (payment.interestPeriodNumber != null && (edited.principalCents !== 0 || !after.periodViews.find((entry) => entry.number === payment.interestPeriodNumber)?.paymentIds.includes(payment.id))) {
      return { ok: false, error: `Este recebimento pagou os juros do ${payment.interestPeriodNumber}º período; com esta data ele deixaria de pagar esse período. Confira a data.` };
    }
    if (amountCents > edited.balanceBeforeCents || !fitsLedger(terms, list, after)) {
      return { ok: false, error: `O pagamento não pode ser maior que ${formatMoney(edited.balanceBeforeCents)}, o saldo da operação nessa data sem este pagamento.` };
    }
    // Diminuir um pagamento (ou a multa) tira dinheiro do capital disponível; não pode deixá-lo negativo.
    const previousTotalCents = payment.amountCents + previousPenaltyCents;
    const nextTotalCents = amountCents + nextPenaltyCents;
    if (nextTotalCents < previousTotalCents) {
      const availableCents = await availableCapitalCents(tx, tenantId, wallet);
      if (availableCents - (previousTotalCents - nextTotalCents) < 0) {
        return { ok: false, error: `Não é possível reduzir este pagamento em ${formatMoney(previousTotalCents - nextTotalCents)}: o capital disponível é ${formatMoney(Math.max(availableCents, 0))} e ficaria negativo.` };
      }
    }
    // Pagamento (ou multa) menor ou mais tarde: o dinheiro entra depois (ou menos), e uma saída feita no meio pode ficar sem cobertura.
    if (amountCents < payment.amountCents || paidAt > payment.paidAt || nextPenaltyCents < previousPenaltyCents) {
      const removeKeys = [payment.id, ...(penaltyRow ? [penaltyRow.id] : [])];
      const adds = [{ date: paidAt, amountCents }, ...(nextPenaltyCents > 0 ? [{ date: paidAt, amountCents: nextPenaltyCents }] : [])];
      const negative = negativeAfterChanges([...(await tenantCapital(tx, tenantId)).capitalLedger].reverse(), { removeKeys, adds });
      if (negative) return { ok: false, error: capitalGapError("o pagamento corrigido", paidAt, negative) };
    }
    if (paymentChanged) {
      await tx.insert(paymentRevisions).values({
        id: id("rev"), tenantId, paymentId: payment.id, previousAmountCents: payment.amountCents, previousPaidAt: payment.paidAt, previousNotes: payment.notes,
        amountCents, paidAt, notes, editedByUserId: session.user.id,
      });
      await tx.update(payments).set({ amountCents, paidAt, notes }).where(and(eq(payments.id, payment.id), eq(payments.tenantId, tenantId)));
    }
    // A multa segue o pagamento: a mesma linha é atualizada (valor e data) ou retirada; nunca uma segunda linha.
    const editor = session.user.name ?? null;
    const when = formatDate(todayIso());
    if (change.action === "INSERT") await insertPenalty(tx, { tenantId, paymentId: payment.id, operation, cents: change.cents, paidAt, userId: session.user.id });
    if (change.action === "UPDATE" && penaltyRow) {
      const trail = penaltyRow.amountCents !== change.cents ? penaltyRevisionNote(penaltyRow.amountCents, change.cents, when, editor) : null;
      await tx.update(capitalMovements).set({ amountCents: change.cents, occurredAt: paidAt, notes: trail ? [penaltyRow.notes, trail].filter(Boolean).join(" ").slice(-500) : penaltyRow.notes })
        .where(and(eq(capitalMovements.id, penaltyRow.id), eq(capitalMovements.tenantId, tenantId)));
    }
    // Retirar: movimento de caixa não se apaga. A receita fica marcada como estornada e entra uma saída de mesmo valor e
    // data ("Estorno de multa"); as duas se anulam no caixa e a chave pen-<id> fica livre para uma multa nova.
    if (change.action === "DELETE" && penaltyRow) {
      const keys = penaltyVoidKeys(payment.id, `${Date.now()}`);
      const trail = `Retirada em ${when}${editor ? ` por ${editor}` : ""} na correção do pagamento.`;
      await tx.update(capitalMovements).set({ idempotencyKey: keys.income, description: `${penaltyRow.description ?? PENALTY_LABEL} (estornada)`.slice(0, 200), notes: [penaltyRow.notes, trail].filter(Boolean).join(" ").slice(-500) })
        .where(and(eq(capitalMovements.id, penaltyRow.id), eq(capitalMovements.tenantId, tenantId)));
      await tx.insert(capitalMovements).values({
        id: id("cap"), tenantId, kind: "WITHDRAWAL", category: "OTHER_OUTFLOW", source: "FINANCE", amountCents: penaltyRow.amountCents, occurredAt: penaltyRow.occurredAt, cycleNumber: penaltyRow.cycleNumber,
        description: `${PENALTY_REVERSAL_LABEL} · ${(penaltyRow.description ?? "").replace(/^Multa recebida · /, "")}`.slice(0, 200), notes: trail, createdByUserId: session.user.id, idempotencyKey: keys.reversal,
      });
    }
    // Situação da operação conforme o novo total: quitada (data do último pagamento) ou de volta para em aberto.
    const settles = after.balanceCents === 0;
    const settledAt = settles ? others.reduce((latest, item) => (item.paidAt > latest ? item.paidAt : latest), paidAt) : null;
    await tx.update(loanOperations).set({ status: settles ? "PAID" : "OPEN", settledAt, updatedAt: sql`now()` })
      .where(and(eq(loanOperations.id, operation.id), eq(loanOperations.tenantId, tenantId)));
    const reopened = operation.status === "PAID" && !settles;
    const penaltyText = change.action === "NONE" ? (nextPenaltyCents > 0 ? ` ${PENALTY_LABEL}: ${formatMoney(nextPenaltyCents)}.` : "")
      : change.action === "DELETE" ? ` ${PENALTY_LABEL} retirada (antes ${formatMoney(previousPenaltyCents)}).` : ` ${PENALTY_LABEL}: ${formatMoney(nextPenaltyCents)}${previousPenaltyCents > 0 && previousPenaltyCents !== nextPenaltyCents ? ` (antes ${formatMoney(previousPenaltyCents)})` : ""}.`;
    return { ok: true, message: `Pagamento corrigido para ${formatMoney(amountCents)} em ${formatDate(paidAt)}.${penaltyText}${settles ? " Operação quitada." : reopened ? " A operação voltou a ficar em aberto." : ` Saldo em aberto: ${formatMoney(after.balanceCents)}.`}` };
  });
  if (result.ok) revalidatePath("/");
  return result;
}

// Converter para juros (Histórico de pagamentos): recebimento lançado como amortização do principal ou pagamento manual que
// era de juros. O pagamento continua o mesmo (id, valor, data, observação e multa); muda só a classificação, com o registro
// em payment_reclassification (o gatilho do banco só deixa a modalidade mudar com esse registro na mesma transação, e o
// motivo guarda valor, data e divisão de antes) e a auditoria. Capital disponível não muda (o dinheiro é o mesmo); principal
// recebido, juros recebidos, saldo, lucro e comissão saem do extrato recalculado. O plano é o mesmo da prévia
// (planInterestConversion, rules.ts), que recusa a troca se ela mudar a divisão de qualquer outro recebimento.
export async function convertPaymentToInterestAction(data: FormData): Promise<ActionResult> {
  const paymentId = text(data, "paymentId", 80);
  if (!paymentId) return { ok: false, error: "Pagamento inválido." };
  if (text(data, "confirm", 3) !== "yes") return { ok: false, error: "Confirme que este recebimento foi de juros para continuar." };
  const result = await withTenantContext(async (tx, { tenantId, session }): Promise<ActionResult> => {
    const [wallet] = await tx.select({ cycleNumber: wallets.cycleNumber }).from(wallets).where(eq(wallets.tenantId, tenantId)).for("update");
    const [payment] = await tx.select().from(payments).where(and(eq(payments.id, paymentId), eq(payments.tenantId, tenantId)));
    if (!wallet || !payment) return { ok: false, error: "Pagamento não encontrado nesta carteira." };
    const [operation] = await tx.select().from(loanOperations)
      .where(and(eq(loanOperations.id, payment.operationId), eq(loanOperations.tenantId, tenantId), eq(loanOperations.cycleNumber, wallet.cycleNumber)))
      .for("update");
    if (!operation || operation.status === "CANCELED") return { ok: false, error: "Pagamento não encontrado nesta carteira." };
    if (operation.status !== "OPEN") return { ok: false, error: "Esta operação não está em aberto; os recebimentos dela não podem ser convertidos." };
    const terms = await ledgerTermsOf(tx, tenantId, operation);
    const all = await operationPayments(tx, tenantId, operation.id);
    const plan = planInterestConversion(terms, all, payment.id, todayIso(), formatMoney);
    if (!plan.ok) return plan;
    const was = plan.previousItem, now = plan.item;
    const tenant = await tx.query.tenants.findFirst({ where: eq(tenants.id, tenantId), columns: { name: true } });
    await tx.insert(paymentReclassifications).values({
      id: id("rec"), tenantId, paymentId: payment.id, previousMode: payment.paymentMode, previousAllocationOrder: payment.allocationOrder, previousPeriodNumber: payment.interestPeriodNumber,
      newMode: plan.mode, newAllocationOrder: plan.allocationOrder, newPeriodNumber: null,
      reason: `Convertido para juros: recebimento de ${formatMoney(payment.amountCents)} em ${formatDate(payment.paidAt)}, antes ${paymentLabel(was)} (juros ${formatMoney(was.interestCents)}, principal ${formatMoney(was.principalCents)}), depois juros ${formatMoney(now.interestCents)}, principal ${formatMoney(now.principalCents)}.`,
      authorizedBy: session.user.name,
    });
    await tx.update(payments).set({ paymentMode: plan.mode, allocationOrder: plan.allocationOrder, interestPeriodNumber: null })
      .where(and(eq(payments.id, payment.id), eq(payments.tenantId, tenantId)));
    await recordAdminAudit(tx, session, {
      action: "PAYMENT_CONVERTED_TO_INTEREST", entity: "loan_operation", entityId: operation.id, tenantId, tenantName: tenant?.name ?? null,
      before: { paymentId: payment.id, amountCents: payment.amountCents, paidAt: payment.paidAt, mode: payment.paymentMode, allocationOrder: payment.allocationOrder, paymentInterestCents: was.interestCents, paymentPrincipalCents: was.principalCents, interestPaidCents: plan.current.interestPaidCents, principalPaidCents: plan.current.principalPaidCents, principalRemainingCents: plan.current.principalRemainingCents, balanceCents: plan.current.balanceCents },
      after: { paymentId: payment.id, mode: plan.mode, allocationOrder: plan.allocationOrder, paymentInterestCents: now.interestCents, paymentPrincipalCents: now.principalCents, interestPaidCents: plan.after.interestPaidCents, principalPaidCents: plan.after.principalPaidCents, principalRemainingCents: plan.after.principalRemainingCents, balanceCents: plan.after.balanceCents },
    });
    return { ok: true, message: `Recebimento de ${formatDate(payment.paidAt)} convertido para juros (${formatMoney(now.interestCents)}). Principal em aberto: ${formatMoney(plan.after.principalRemainingCents)}. Saldo em aberto: ${formatMoney(plan.after.balanceCents)}.` };
  });
  if (result.ok) revalidatePath("/");
  return result;
}

// Documentos do cliente: PDF ou imagem de até 5 MB, gravados ligados ao cliente do mesmo tenant.
const MAX_DOCUMENT_BYTES = 5 * 1024 * 1024;
const documentTypes: Record<string, (bytes: Buffer) => boolean> = {
  "application/pdf": (bytes) => bytes.subarray(0, 5).toString("latin1") === "%PDF-",
  "image/jpeg": (bytes) => bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff,
  "image/png": (bytes) => bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])),
  "image/webp": (bytes) => bytes.subarray(0, 4).toString("latin1") === "RIFF" && bytes.subarray(8, 12).toString("latin1") === "WEBP",
};

export async function uploadClientDocumentAction(data: FormData): Promise<ActionResult> {
  const clientId = text(data, "clientId", 80);
  const label = text(data, "label", 120);
  const file = data.get("file");
  if (!clientId) return { ok: false, error: "Cliente inválido." };
  if (!label) return { ok: false, error: "Informe o que é o documento, por exemplo RG ou comprovante de residência." };
  if (!(file instanceof File) || file.size === 0) return { ok: false, error: "Escolha o arquivo do documento." };
  if (file.size > MAX_DOCUMENT_BYTES) return { ok: false, error: "O arquivo pode ter no máximo 5 MB." };
  const content = Buffer.from(await file.arrayBuffer());
  // O tipo é conferido pelo conteúdo do arquivo, não só pela extensão.
  const contentType = Object.keys(documentTypes).find((type) => documentTypes[type](content));
  if (!contentType) return { ok: false, error: "Envie um PDF ou uma imagem (JPG, PNG ou WEBP)." };
  const fileName = file.name.replace(/[\\/\r\n"]/g, "_").slice(0, 160) || "documento";
  const result = await withTenantContext(async (tx, { tenantId, session }): Promise<ActionResult> => {
    const client = await tx.query.clients.findFirst({ where: and(eq(clients.id, clientId), eq(clients.tenantId, tenantId), isNull(clients.archivedAt)) });
    if (!client) return { ok: false, error: "Cliente não encontrado nesta carteira." };
    await tx.insert(clientDocuments).values({ id: id("doc"), tenantId, clientId: client.id, label, fileName, contentType, sizeBytes: content.length, content, uploadedByUserId: session.user.id });
    return { ok: true, message: `Documento "${label}" anexado ao cadastro de ${client.name}.` };
  });
  if (result.ok) revalidatePath("/");
  return result;
}

export async function deleteClientDocumentAction(data: FormData): Promise<ActionResult> {
  const documentId = text(data, "documentId", 80);
  if (!documentId) return { ok: false, error: "Documento inválido." };
  const result = await withTenantContext(async (tx, { tenantId }): Promise<ActionResult> => {
    const [removed] = await tx.delete(clientDocuments).where(and(eq(clientDocuments.id, documentId), eq(clientDocuments.tenantId, tenantId)))
      .returning({ label: clientDocuments.label });
    if (!removed) return { ok: false, error: "Documento não encontrado nesta carteira." };
    return { ok: true, message: `Documento "${removed.label}" excluído.` };
  });
  if (result.ok) revalidatePath("/");
  return result;
}
