import { useState } from 'react'
import { supabase } from '../lib/supabase'

type PreviewOrder = {
  ml_order_id: string
  date_created: string | null
  status: string | null
  status_detail: string | null
  total_amount: number | null
  paid_amount: number | null
  currency_id: string | null
  classification: 'NOVO' | 'EXISTENTE' | 'DUPLICADO_NA_RESPOSTA'
  current_status_conferencia: string | null
}

type PreviewResult = {
  mode: 'DRY_RUN'
  company: string
  buyer_id: string
  period: { from: string; to_exclusive: string }
  summary: {
    api_reported_total: number | null
    pages_consulted: number
    api_records_received: number
    records_in_period: number
    new_records: number
    existing_records: number
    repeated_in_response: number
  }
  preview: PreviewOrder[]
  writes_performed: false
  refresh_attempted: false
}

function isoAtBrasiliaStart(date: string) {
  return new Date(`${date}T00:00:00-03:00`).toISOString()
}

function formatDate(value: string | null) {
  if (!value) return '—'
  return new Date(value).toLocaleString('pt-BR')
}

function formatMoney(value: number | null, currency: string | null) {
  if (value === null) return '—'
  return new Intl.NumberFormat('pt-BR', {
    style: 'currency',
    currency: currency || 'BRL',
  }).format(value)
}

export function MercadoLivrePreview104() {
  const [from, setFrom] = useState('2026-10-01')
  const [to, setTo] = useState('2026-11-01')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [result, setResult] = useState<PreviewResult | null>(null)

  async function consultar() {
    setError('')
    setResult(null)
    if (!from || !to || from >= to) {
      setError('Informe um período válido. A data final deve ser posterior à inicial.')
      return
    }

    setBusy(true)
    try {
      const { data, error: invokeError } = await supabase.functions.invoke<PreviewResult>(
        'ml-sync-preview',
        { body: { from: isoAtBrasiliaStart(from), to: isoAtBrasiliaStart(to) } },
      )
      if (invokeError) throw invokeError
      if (!data || data.mode !== 'DRY_RUN' || data.writes_performed !== false) {
        throw new Error('A resposta não confirmou o modo de prévia sem gravação.')
      }
      setResult(data)
    } catch (e) {
      let detail = e instanceof Error ? e.message : 'Falha ao consultar a prévia do Mercado Livre.'
      const context = e && typeof e === 'object' && 'context' in e
        ? (e as { context?: unknown }).context
        : null
      if (context instanceof Response) {
        try {
          const payload = await context.clone().json()
          const parts = [
            payload?.error,
            payload?.code,
            payload?.upstream_status ? `HTTP upstream: ${payload.upstream_status}` : null,
            payload?.upstream_message,
            Array.isArray(payload?.upstream_cause)
              ? payload.upstream_cause.map((item: { code?: string; message?: string }) => [item.code, item.message].filter(Boolean).join(': ')).join(' | ')
              : null,
            payload?.actual_user_id ? `ID identificado: ${payload.actual_user_id}` : null,
          ].filter(Boolean)
          if (parts.length) detail = parts.join(' · ')
        } catch {
          detail = `${detail} (HTTP ${context.status})`
        }
      }
      setError(detail)
    } finally {
      setBusy(false)
    }
  }

  return (
    <section className="panel" aria-label="Prévia de pedidos do Mercado Livre">
      <div className="panel-head">
        <div>
          <h3>Teste de integração — Mercado Livre · empresa 104</h3>
          <p className="muted">Consulta somente leitura. Não importa pedidos, não altera compras e não renova o token.</p>
        </div>
      </div>
      <div className="filters">
        <label>Data inicial <input type="date" value={from} onChange={e => setFrom(e.target.value)} /></label>
        <label>Data final (exclusiva) <input type="date" value={to} onChange={e => setTo(e.target.value)} /></label>
        <button className="primary" onClick={consultar} disabled={busy}>
          {busy ? 'Consultando Mercado Livre...' : 'Consultar prévia'}
        </button>
      </div>
      {error && <div className="error-box" role="alert">{error}</div>}
      {result && <>
        <div className="notice">
          <strong>Prévia concluída — nenhuma gravação realizada.</strong>
          <p>Empresa {result.company} · comprador {result.buyer_id}</p>
          <p>Recebidos da API: {result.summary.api_records_received} · no período: {result.summary.records_in_period} · páginas: {result.summary.pages_consulted}</p>
          <p>Novos: {result.summary.new_records} · já existentes: {result.summary.existing_records} · repetidos na resposta: {result.summary.repeated_in_response}</p>
          <p>Gravações: não · renovação automática: não</p>
        </div>
        <div className="table-wrap">
          <table className="data-table">
            <thead><tr><th>Pedido ML</th><th>Data</th><th>Status ML</th><th>Valor pago</th><th>Classificação</th><th>Status atual</th></tr></thead>
            <tbody>
              {result.preview.map(order => <tr key={order.ml_order_id}>
                <td>{order.ml_order_id}</td>
                <td>{formatDate(order.date_created)}</td>
                <td>{order.status ?? '—'}{order.status_detail ? ` — ${order.status_detail}` : ''}</td>
                <td>{formatMoney(order.paid_amount ?? order.total_amount, order.currency_id)}</td>
                <td><strong>{order.classification}</strong></td>
                <td>{order.current_status_conferencia ?? '—'}</td>
              </tr>)}
              {!result.preview.length && <tr><td colSpan={6}>Nenhum pedido encontrado no período.</td></tr>}
            </tbody>
          </table>
        </div>
      </>}
    </section>
  )
}
