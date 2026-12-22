"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useRef, useState, type FormEvent, type ReactNode } from "react";
import { BANK_NAME_MAX, formatSignedInput, parseSignedMoneyToCents, type BankDirection } from "@/lib/finance/bank-cashflow";
import type { BankCashflowPageData } from "@/lib/finance/bank-cashflow-queries";
import { DESCRIPTION_MAX } from "@/lib/finance/cashflow";
import { centsToInput, formatDate, formatMoney } from "@/lib/finance/format";
import { BankNameInput } from "../bank-name-input";
import { DateField } from "../date-field";
import { MoneyInput } from "../money-input";
import { ConfirmDialog, EmptyPanel, Feedback, PageHeading, useFormAction } from "../portfolio-pages";
import { Icon, type IconName } from "../ui-icon";
import { deleteBankAccountAction, deleteBankEntryAction, saveBankAccountAction, saveBankEntryAction } from "./actions";

type Bank = BankCashflowPageData["banks"][number];
type Row = BankCashflowPageData["statement"]["rows"][number];
type OpenForm = { kind: "account"; bank: Bank | null } | { kind: "entry"; row: Row | null };

function MetricCard({ label, value, caption, icon, tone = "teal" }: { label: string; value: string; caption: string; icon: IconName; tone?: "teal" | "blue" | "purple" }) {
  return (
    <article className="metric-card">
      <div className="metric-top"><span>{label}</span><span className={`metric-icon metric-icon-${tone}`}><Icon name={icon} size={17} /></span></div>
      <div className="metric-value">{value}</div>
      <div className="metric-foot"><span className="metric-caption">{caption}</span></div>
    </article>
  );
}

function FormPanel({ title, text, children }: { title: string; text: string; children: ReactNode }) {
  return <section className="panel form-panel" aria-label={title}><div className="panel-header"><div><h2>{title}</h2><p>{text}</p></div></div>{children}</section>;
}

function AccountForm({ bank, today, onDone, onCancel }: { bank: Bank | null; today: string; onDone: () => void; onCancel?: () => void }) {
  const { pending, feedback, onSubmit } = useFormAction(saveBankAccountAction, onDone, false);
  return (
    <FormPanel title={bank ? "Editar banco" : "Cadastrar banco"} text="Informe o saldo que a conta tinha no começo do dia em que você vai iniciar os lançamentos.">
      <form className="form-grid" onSubmit={onSubmit}>
        <input type="hidden" name="accountId" value={bank?.id ?? ""} />
        <label className="field"><span>Nome do banco</span><BankNameInput name="name" maxLength={BANK_NAME_MAX} defaultValue={bank?.name} placeholder="Ex.: Itaú" required /></label>
        <label className="field"><span>Saldo inicial (R$)</span><MoneyInput name="openingBalance" inputMode="text" defaultValue={bank ? formatSignedInput(bank.openingBalanceCents) : ""} placeholder="0,00" required /></label>
        <DateField label="Data do saldo inicial" name="openingDate" defaultValue={bank?.openingDate ?? `${today.slice(0, 8)}01`} max={today} required />
        <p className="capital-note field-wide">Se a conta estava negativa, use o sinal de menos, por exemplo -500,00.</p>
        <div className="form-actions">
          {onCancel && <button type="button" className="outline-button" onClick={onCancel}>Cancelar</button>}
          <button className="primary-button" disabled={pending}>{pending ? "Salvando…" : bank ? "Salvar banco" : "Cadastrar banco"}</button>
        </div>
      </form>
      <Feedback feedback={feedback} />
    </FormPanel>
  );
}

// Depois de lançar, o formulário continua aberto com o mesmo tipo e a mesma data, para passar o extrato linha a linha.
function EntryForm({ bank, row, today, onSaved, onClose }: { bank: Bank; row: Row | null; today: string; onSaved: () => void; onClose: () => void }) {
  // Chave de cada envio, repetida em qualquer reenvio do mesmo lançamento: o servidor grava uma única vez por chave.
  const requestId = useRef<string | null>(null);
  const [direction, setDirection] = useState<BankDirection>(row?.direction ?? "IN");
  const [date, setDate] = useState(row?.occurredAt ?? today);
  const [saved, setSaved] = useState(0);
  const { pending, feedback, onSubmit } = useFormAction(saveBankEntryAction, () => { requestId.current = null; onSaved(); if (row) onClose(); else setSaved((count) => count + 1); }, false);
  const submit = (event: FormEvent<HTMLFormElement>) => {
    requestId.current ??= crypto.randomUUID();
    (event.currentTarget.elements.namedItem("requestId") as HTMLInputElement).value = requestId.current;
    onSubmit(event);
  };
  return (
    <FormPanel title={row ? "Editar lançamento" : "Novo lançamento"} text={`Lançamento no extrato de ${bank.name}. Não altera o capital disponível nem o Financeiro.`}>
      <form className="form-grid" onSubmit={submit}>
        <input type="hidden" name="accountId" value={bank.id} />
        <input type="hidden" name="entryId" value={row?.id ?? ""} />
        <input type="hidden" name="requestId" defaultValue="" />
        <label className="field"><span>Tipo</span><select name="direction" value={direction} onChange={(event) => setDirection(event.target.value as BankDirection)}><option value="IN">Entrada</option><option value="OUT">Saída</option></select></label>
        <DateField label="Data" name="occurredAt" defaultValue={date} min={bank.openingDate} max={today} onChange={setDate} required />
        <label className="field"><span>Valor (R$)</span><MoneyInput key={`amount-${saved}`} name="amount" defaultValue={row ? centsToInput(row.amountCents) : ""} placeholder="1.500,00" autoFocus={saved > 0} required /></label>
        <label className="field field-wide"><span>Descrição</span><input key={`description-${saved}`} name="description" maxLength={DESCRIPTION_MAX} defaultValue={row?.description} placeholder="Como está no extrato. Ex.: PIX recebido Maria" required /></label>
        <div className="form-actions">
          <button type="button" className="outline-button" onClick={onClose}>{row ? "Cancelar" : "Fechar"}</button>
          <button className="primary-button" disabled={pending}>{pending ? "Salvando…" : row ? "Salvar lançamento" : "Lançar"}</button>
        </div>
      </form>
      <Feedback feedback={feedback} />
    </FormPanel>
  );
}

// Conferência com o banco: só compara na tela, nada é gravado.
function BalanceCheck({ balanceCents }: { balanceCents: number }) {
  const [text, setText] = useState("");
  const bankCents = text.trim() ? parseSignedMoneyToCents(text) : null;
  const difference = bankCents === null ? null : bankCents - balanceCents;
  return (
    <section className="panel form-panel" aria-label="Conferir saldo com o banco">
      <div className="panel-header"><div><h2>Conferir saldo com o banco</h2><p>Digite o saldo que aparece hoje no aplicativo do banco para ver se bate com o do sistema.</p></div></div>
      <div className="form-grid">
        <label className="field"><span>Saldo no banco (R$)</span><MoneyInput inputMode="text" value={text} onChange={(event) => setText(event.target.value)} placeholder="0,00" /></label>
        {text.trim() !== "" && <p className={`form-feedback field-wide${difference === 0 ? "" : " form-feedback-error"}`} role="status">
          {difference === null ? "Informe o saldo em reais, por exemplo 1.500,00."
            : difference === 0 ? `Saldo confere: ${formatMoney(balanceCents)}.`
              : `Diferença de ${formatMoney(Math.abs(difference))}: ${difference > 0 ? "o banco tem mais que o sistema. Falta lançar entrada ou há saída a mais." : "o banco tem menos que o sistema. Falta lançar saída ou há entrada a mais."}`}
        </p>}
      </div>
    </section>
  );
}

export function BankCashflowHome({ data }: { data: BankCashflowPageData }) {
  const router = useRouter();
  const [form, setForm] = useState<OpenForm | null>(null);
  const [deleting, setDeleting] = useState<Row | "bank" | null>(null);
  const { banks, selected, period, statement, today } = data;
  const refresh = () => router.refresh();
  const close = () => setForm(null);
  const href = (accountId: string, range: { from: string; to: string }) => `/fluxo-de-caixa?${new URLSearchParams({ conta: accountId, de: range.from, ate: range.to })}`;
  const periodText = `${formatDate(period.from)} a ${formatDate(period.to)}`;
  return (
    <div className="workspace-page">
      <PageHeading eyebrow="CREDIAI · FLUXO DE CAIXA" title="Fluxo de caixa" description="Extrato de cada banco lançado por você, para o saldo do sistema bater com o da conta. É um controle à parte e não altera o capital da carteira.">
        {selected && <>
          <button className="outline-button" onClick={() => setForm({ kind: "account", bank: null })}><Icon name="bank" size={17} /> Cadastrar banco</button>
          <button className="primary-button" onClick={() => setForm({ kind: "entry", row: null })}><Icon name="plus" size={17} /> Novo lançamento</button>
        </>}
      </PageHeading>

      {!selected ? <AccountForm bank={null} today={today} onDone={refresh} /> : <>
        <nav className="finance-subnav" aria-label="Bancos">
          {banks.map((bank) => <Link prefetch={false} key={bank.id} href={href(bank.id, period)} onClick={close} aria-current={bank.id === selected.id ? "page" : undefined}>{bank.name} · {formatMoney(bank.balanceCents)}</Link>)}
        </nav>
        {banks.length > 1 && <p className="capital-note">Soma dos {banks.length} bancos: <strong>{formatMoney(banks.reduce((total, bank) => total + bank.balanceCents, 0))}</strong></p>}

        <section className="metric-grid" aria-label="Resumo do banco">
          <MetricCard icon="bank" label="Saldo atual no sistema" value={formatMoney(selected.balanceCents)} caption={selected.name} />
          <MetricCard icon="trend" label="Entradas no período" value={formatMoney(statement.inflowsCents)} caption={periodText} />
          <MetricCard icon="receipt" tone="blue" label="Saídas no período" value={formatMoney(statement.outflowsCents)} caption={periodText} />
          <MetricCard icon="clock" tone="purple" label="Saldo antes do período" value={formatMoney(statement.previousCents)} caption={`Saldo inicial de ${formatMoney(selected.openingBalanceCents)} em ${formatDate(selected.openingDate)}`} />
        </section>

        {form?.kind === "account" && <AccountForm key={form.bank?.id ?? "new"} bank={form.bank} today={today} onDone={() => { close(); refresh(); }} onCancel={close} />}
        {form?.kind === "entry" && <EntryForm key={form.row?.id ?? `new-${selected.id}`} bank={selected} row={form.row} today={today} onSaved={refresh} onClose={close} />}

        <BalanceCheck key={selected.id} balanceCents={selected.balanceCents} />

        <section className="panel table-panel" aria-label="Extrato do banco">
          <div className="panel-header">
            <div><div className="panel-title-row"><h2>Extrato de {selected.name}</h2><span className="today-count">{statement.rows.length}</span></div><p>Período de {periodText}, do mais recente para o mais antigo.</p></div>
            <div className="row-actions">
              <button className="outline-button" onClick={() => setForm({ kind: "account", bank: selected })}>Editar banco</button>
              {data.entryCount === 0 && <button className="outline-button" onClick={() => setDeleting("bank")}>Excluir banco</button>}
            </div>
          </div>
          <nav className="charge-tabs" aria-label="Períodos prontos">
            {data.presets.map((preset) => {
              const active = preset.from === period.from && preset.to === period.to;
              return <Link prefetch={false} key={preset.label} className={active ? "charge-tab-active" : ""} aria-current={active ? "true" : undefined} href={href(selected.id, preset)}>{preset.label}</Link>;
            })}
          </nav>
          <form className="investor-filters" action="/fluxo-de-caixa" method="get" role="search" key={`${selected.id}-${period.from}-${period.to}`}>
            <input type="hidden" name="conta" value={selected.id} />
            <DateField label="De" name="de" defaultValue={period.from} max={today} />
            <DateField label="Até" name="ate" defaultValue={period.to} />
            <div className="investor-filter-actions"><button className="outline-button"><Icon name="filter" size={15} /> Aplicar</button></div>
          </form>
          {statement.rows.length === 0 ? <EmptyPanel icon="receipt" text={data.entryCount === 0 ? "Nenhum lançamento ainda. Clique em Novo lançamento e siga o extrato do banco." : "Nenhum lançamento neste período."} /> : (
            <div className="table-scroll"><table className="data-table" aria-label="Lançamentos do banco">
              <thead><tr><th>Data</th><th>Tipo</th><th>Descrição</th><th>Valor</th><th>Saldo após</th><th>Ações</th></tr></thead>
              <tbody>{statement.rows.map((row) => (
                <tr key={row.id}>
                  <td>{formatDate(row.occurredAt)}</td>
                  <td><span className={`status-chip ${row.direction === "OUT" ? "status-due" : "status-active"}`}><i />{row.direction === "OUT" ? "Saída" : "Entrada"}</span></td>
                  <td>{row.description}</td>
                  <td><strong>{row.direction === "OUT" ? "− " : "+ "}{formatMoney(row.amountCents)}</strong></td>
                  <td>{formatMoney(row.balanceCents)}</td>
                  <td><div className="row-actions"><button className="outline-button" onClick={() => setForm({ kind: "entry", row })}>Editar</button><button className="outline-button" onClick={() => setDeleting(row)}>Excluir</button></div></td>
                </tr>
              ))}</tbody>
            </table></div>
          )}
        </section>

        {deleting === "bank" && <ConfirmDialog title="Excluir banco?" confirmLabel="Excluir" action={deleteBankAccountAction} fields={{ accountId: selected.id }} onClose={() => setDeleting(null)} onDone={() => { close(); refresh(); }}><p>{selected.name} será excluído do Fluxo de caixa.</p></ConfirmDialog>}
        {deleting && deleting !== "bank" && <ConfirmDialog title="Excluir lançamento?" confirmLabel="Excluir" action={deleteBankEntryAction} fields={{ entryId: deleting.id }} onClose={() => setDeleting(null)} onDone={() => { close(); refresh(); }}>
          <p>{deleting.direction === "OUT" ? "Saída" : "Entrada"} de {formatMoney(deleting.amountCents)} em {formatDate(deleting.occurredAt)}: {deleting.description}. O saldo do banco será recalculado.</p>
        </ConfirmDialog>}
      </>}
    </div>
  );
}
