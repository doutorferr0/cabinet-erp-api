/**
 * Gera uma AMOSTRA do pedido impresso, sem banco e sem servidor.
 *
 * Existe para a comparação lado a lado com o papel do Softlux — o DoD da #163 —
 * e para exercitar o caminho de render inteiro (`montarPedido` → `gerarPdf` →
 * Chromium) sem depender de Docker nem de contrato sincronizado.
 *
 * **Os dados são INVENTADOS e o papel diz isso**: a razão social é `EMPRESA DE
 * AMOSTRA` e o cliente é `CLIENTE DE AMOSTRA`. Amostra de layout que parece
 * documento real é a espécie de arquivo que reaparece num e-mail seis meses
 * depois valendo como proposta.
 *
 * Uso: `pnpm tsx scripts/amostra-do-pedido.ts [saida.pdf]` — ou `node`, que
 * executa TypeScript direto no 24.
 */

import { writeFile } from 'node:fs/promises'
import { cabecalho, rodape } from '../src/core/impressao/documento.ts'
import { gerarPdf, pararMotor } from '../src/core/impressao/motor.ts'
import { baseDoPedido, type DadosDoPedido, montarPedido } from '../src/core/impressao/pedido.ts'

/** A mesma margem do handler. O cabeçalho do Chromium mora DENTRO da de cima. */
const MARGEM = { topo: '26mm', base: '14mm', esquerda: '8mm', direita: '8mm' }

const DADOS: DadosDoPedido = {
  titulo: 'EQUIPAMENTOS PARA A PROPOSTA DE PROJETO Nº',
  clausulas: [
    {
      line_number: 1,
      text: 'Garantia de 12 meses contra defeito de fabricação, a contar da data de emissão deste documento.',
    },
    {
      line_number: 2,
      text: 'Prazo de troca: 10 dias corridos, com o produto em embalagem original e sem uso.',
    },
    {
      line_number: 3,
      text: 'O pedido fica guardado por 40 dias corridos. Após esse prazo, a empresa não se responsabiliza pela reserva das peças.',
    },
    {
      line_number: 4,
      text: 'Retirada em loja de segunda a sexta, das 8h às 18h, mediante apresentação deste documento.',
    },
    {
      line_number: 5,
      text: 'Tela tensionada exige medição in loco. Divergência de medida apurada na instalação é refaturada.',
    },
  ],
  timbre: {
    legal_name: 'EMPRESA DE AMOSTRA COMERCIO LTDA',
    name: 'Amostra',
    cnpj: '11222333000181',
    state_registration: '123456789',
    address_street: 'Rua da Amostra',
    address_number: '400',
    address_complement: 'Sala 12',
    address_district: 'Centro',
    address_city: 'Blumenau',
    address_state: 'SC',
    address_zip_code: '89010025',
    phone: '(47) 3322-0000',
    email: 'contato@amostra.example',
  },
  cliente: {
    legal_name: 'CLIENTE DE AMOSTRA',
    trade_name: null,
    document: '12345678909',
    state_registration: 'ISENTO',
    email: 'cliente@amostra.example',
    mobile_phone: '(47) 99999-0000',
    business_phone: null,
    address_street: 'Rua do Cliente',
    address_number: '77',
    address_complement: 'Apto 302',
    address_district: 'Velha',
    address_city: 'Blumenau',
    address_state: 'SC',
    address_zip_code: '89040100',
  },
  condicao: '30/60 dias',
  parcelas: [
    { number: 1, dueDate: '2026-09-23', amountCents: 267_450 },
    { number: 2, dueDate: '2026-10-23', amountCents: 267_450 },
  ],
  documento: {
    number: 1,
    series: 'A',
    issuedAt: '2026-08-24',
    salespersonName: 'Ana Vendedora',
    professionalName: null,
    totalCents: 534_900,
    environments: [
      { code: '01', name: 'ESTAR', order: 1 },
      { code: '03', name: 'COZINHA', order: 2 },
    ],
    items: [
      {
        lineNumber: 1,
        environmentCode: '01',
        description: 'Pendente Tubular Preto 1,2m',
        finish: 'PRETO',
        unit: 'UN',
        quantity: 3,
        unitPriceCents: 48_990,
        totalCents: 146_970,
        supplierCode: 'PT-1200',
        variantId: null,
      },
      {
        lineNumber: 2,
        environmentCode: '01',
        description: 'Perfil de embutir alumínio',
        finish: '999',
        unit: 'MT',
        quantity: 4.9,
        unitPriceCents: 12_400,
        totalCents: 60_760,
        supplierCode: 'PF-ALU',
        variantId: null,
      },
      {
        lineNumber: 3,
        environmentCode: '03',
        description: 'Fita LED 24V 14,4W/m 3000K',
        finish: null,
        unit: 'MT',
        quantity: 12,
        unitPriceCents: 8_990,
        totalCents: 107_880,
        supplierCode: 'FL-1440',
        variantId: null,
      },
      {
        lineNumber: 4,
        environmentCode: '03',
        description: 'Fonte 24V 100W IP20',
        finish: null,
        unit: 'UN',
        quantity: 2,
        unitPriceCents: 109_645,
        totalCents: 219_290,
        supplierCode: 'FT-100',
        variantId: null,
      },
    ],
  },
  emitidoEm: '24/08/2026 22:41',
}

const saida = process.argv[2] ?? 'amostra-pedido.pdf'

// Saída `.html` pula o Chromium e grava o corpo cru. É como se olha o layout
// numa máquina sem visualizador de PDF — e é o único jeito de ver o CORPO
// isolado, já que cabeçalho e rodapé são banda de margem do Chromium e não
// existem no HTML.
if (saida.endsWith('.html')) {
  const html = montarPedido(DADOS)
  await writeFile(saida, html)
  console.log(`${saida} — ${html.length} caracteres (só o corpo)`)
} else {
  const base = baseDoPedido(DADOS)
  const pdf = await gerarPdf({
    html: montarPedido(DADOS),
    cabecalho: cabecalho(base),
    rodape: rodape(base),
    margem: MARGEM,
  })
  await writeFile(saida, pdf)
  await pararMotor()
  console.log(`${saida} — ${pdf.length} bytes`)
}
