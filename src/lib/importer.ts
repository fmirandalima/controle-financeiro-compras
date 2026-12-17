import Papa from 'papaparse'
import type { ImportRow } from '../types'
import { parseDateBR, parseMoney } from './format'

const aliases: Record<string, string[]> = {
  data: ['data', 'date'],
  movimentacao: ['movimentacao', 'movimentação', 'tipo'],
  descricao: ['descricao', 'descrição', 'estabelecimento', 'merchant'],
  valor: ['valor', 'amount'],
  meio_pagamento: ['meio de pagamento', 'meio_pagamento', 'meio'],
  ultimos_digitos_cartao: ['últimos dígitos do cartão', 'ultimos digitos do cartao', 'cartao', 'cartão'],
  titular_cartao: ['titular do cartão', 'titular do cartao', 'titular'],
  categoria: ['categoria', 'category'],
  qtd_recibos_notas: ['recibos/notas', 'qtd_recibos_notas', 'recibos', 'notas'],
}

function normalizeHeader(v: string) {
  return v.normalize('NFD').replace(/\p{Diacritic}/gu, '').toLowerCase().trim()
}

function findValue(row: Record<string, unknown>, key: string) {
  const keys = Object.keys(row)
  const wanted = aliases[key].map(normalizeHeader)
  const actual = keys.find(k => wanted.includes(normalizeHeader(k)))
  return actual ? row[actual] : undefined
}

export function parseCsv(text: string): { rows: ImportRow[]; errors: string[] } {
  const parsed = Papa.parse<Record<string, unknown>>(text, {
    header: true,
    skipEmptyLines: true,
    delimiter: '',
  })

  const errors = parsed.errors.map(e => `Linha ${e.row ?? '?'}: ${e.message}`)
  const rows: ImportRow[] = []

  parsed.data.forEach((row, index) => {
    const line = index + 2
    const data = parseDateBR(findValue(row, 'data'))
    const valor = parseMoney(findValue(row, 'valor'))
    const movimentacao = String(findValue(row, 'movimentacao') ?? '').trim()

    if (!data) {
      errors.push(`Linha ${line}: data inválida ou ausente`)
      return
    }
    if (!movimentacao) {
      errors.push(`Linha ${line}: movimentação ausente`)
      return
    }
    if (valor === null) {
      errors.push(`Linha ${line}: valor inválido ou ausente`)
      return
    }

    rows.push({
      data,
      movimentacao,
      descricao: String(findValue(row, 'descricao') ?? '').trim() || null,
      valor,
      meio_pagamento: String(findValue(row, 'meio_pagamento') ?? '').trim() || null,
      ultimos_digitos_cartao: String(findValue(row, 'ultimos_digitos_cartao') ?? '').replace(/\D/g, '').slice(-4) || null,
      titular_cartao: String(findValue(row, 'titular_cartao') ?? '').trim() || null,
      categoria: String(findValue(row, 'categoria') ?? '').trim() || null,
      qtd_recibos_notas: Number(findValue(row, 'qtd_recibos_notas') ?? 0) || 0,
    })
  })

  return { rows, errors }
}
