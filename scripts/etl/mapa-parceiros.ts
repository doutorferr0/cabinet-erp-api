/**
 * ESTÁGIO 2 — MAPEAR. Coluna do `fornecedor`/`Indicacoes` → coluna de `partners`.
 *
 * **O mapa é DADO, não `if`** — a mesma regra de `mapa-rbac.ts`, `mapa-clientes.ts`
 * e `mapa-precos.ts`. Como tabela, ele responde a pergunta que uma cadeia de
 * condicionais não responde: *quantas das 58 colunas do fornecedor o Cabinet
 * ainda não guarda?* O complemento da tabela é o inventário, e o inventário é
 * metade do valor do ETL.
 *
 * ## Um tradutor, dois perfis — e por que não dois arquivos
 *
 * `fornecedor` e `Indicacoes` viram o MESMO par de linhas: um `partners` no ORG e
 * um `partner_tenant` na empresa. A diferença entre elas é qual coluna vira qual
 * campo, qual flag de papel acende, e o que cada uma não tem. Isso é
 * `PerfilDeMapa` — dado. O laço que percorre o dump, aplica o feitio, confere o
 * teto e conta o que sobrou é um só.
 *
 * Duas cópias de trezentas linhas de tradução divergiriam na primeira correção
 * feita numa delas, e a divergência seria silenciosa: as duas cargas continuariam
 * rodando, com uma gravando o que a outra recusa.
 *
 * ## O que este mapa se recusa a inferir
 *
 * `person_type` sai de `For_Tipopessoa` e **de mais nada** — o vocabulário é o de
 * `mapa-clientes.ts`, importado e não recopiado. Adivinhar pelo documento (11
 * dígitos CPF, 14 CNPJ) é proibido em voz alta pelo contrato: desde 31/07/2026 o
 * CNPJ é ALFANUMÉRICO, e regra que lê formato de documento envelhece junto com a
 * Receita. Quando os dois discordam, a divergência é CONTADA — que é o lugar de
 * uma suspeita — e vale o campo.
 *
 * `Indicacoes` não tem coluna de tipo de pessoa, e o perfil dela simplesmente não
 * declara uma. `person_type` fica nulo nos 1.316. Preencher `individual` porque
 * "arquiteto é gente" seria inventar o campo para 1.316 cadastros de uma vez.
 *
 * ## Nada é truncado. Em branco é melhor que pela metade
 *
 * `For_Facebook` e `For_Instagram` têm 200 caracteres no legado e cabem 120 aqui;
 * `for_conta` tem 20 e cabe 30, mas `For_IE` tem 30 e `state_registration` tem
 * 30 — exatamente no limite, que é onde um caractere a mais aparece. O valor que
 * não couber **não entra**, e sai NOMEADO no relatório com o código do legado.
 * Meia conta bancária é pior que conta nenhuma: parece uma conta.
 *
 * As larguras vieram de `docs/legado/dbml/`, que conta CARACTERES. O
 * `max_length` de `docs/legado/schema/*-colunas.csv` conta BYTES, e `nvarchar`
 * gasta dois — `For_fone1` aparece como 44 lá e guarda 22. Ler bytes como
 * caracteres faz o teto parecer necessário onde ele nunca dispara.
 *
 * ## `COLUNAS_DE_PARCEIRO` vem da fase 2, e não é preguiça
 *
 * Ela é a lista das colunas de `partners` com o teto de cada uma — o DESTINO, que
 * é o mesmo para cliente, fornecedor e profissional. Duas listas divergiriam na
 * primeira migração que alargasse uma coluna, e a segunda continuaria recusando
 * valores que já cabem. Movê-la para cá editaria a fase 2, que a issue manda
 * tomar como modelo e não tocar; importá-la deixa uma lista só, no lugar onde ela
 * nasceu.
 */

import { ehAtivo } from './fonte.ts'
import type { DumpDeParceiros, LinhaDoLegado } from './legado-parceiros.ts'
import { COLUNAS_DE_PARCEIRO, paraIso, VOCABULARIO_PESSOA } from './mapa-clientes.ts'
import { centavos } from './mapa-precos.ts'

export { COLUNAS_DE_PARCEIRO }

/** O que uma coluna do dump vira antes de virar valor de `partners`. */
export type Feitio =
  /** Texto como está, só aparado. */
  | 'texto'
  /** Só alfanumérico, maiúsculo. 11 (CPF) ou 14 (CNPJ) — o resto é recusado. */
  | 'documento'
  /** Só dígitos. Fora de 8, recusado: CEP tem zero à esquerda e tamanho fixo. */
  | 'cep'
  /** Duas letras maiúsculas. */
  | 'uf'
  /** `dd/mm/aaaa` ou `aaaa-mm-dd[ hh:mm]` → ISO. O resto é recusado. */
  | 'data'
  /** Inteiro não negativo. `delivery_days` tem `CHECK >= 0` na `0037`. */
  | 'inteiro'
  /** Dinheiro do legado → CENTAVOS, por aritmética de inteiro. Ver abaixo. */
  | 'dinheiro'

export type Campo = {
  destino: string
  feitio: Feitio
  nota?: string
}

/**
 * O que distingue uma fonte da outra no MAPEAMENTO.
 *
 * Tudo aqui é dado. A única coisa que não cabe numa tabela é qual FLAG de papel
 * acende, e ela é um nome de coluna — `is_supplier` ou `is_professional` —, não
 * um ramo de código.
 */
export type PerfilDeMapa = {
  /** Como o dump se chama para o operador. */
  rotulo: string
  /** A coluna de `partners` que este dump acende. */
  papel: 'is_supplier' | 'is_professional'
  /** A coluna âncora, que vira `partner_tenant.code`. */
  ancora: string
  /**
   * De onde sai `legal_name`, que é `NOT NULL`, em ordem de preferência.
   *
   * Duas colunas no fornecedor porque o legado tem duas: `For_Razao` é a razão
   * social (o que a tela do Cabinet exige) e `For_Nome` é o nome fantasia. Um
   * fornecedor com razão em branco e nome preenchido é um fornecedor real, e
   * recusá-lo por causa de qual campo o operador preencheu em 2014 perderia
   * cadastro por motivo de formulário. A queda para a segunda coluna é CONTADA e
   * NOMEADA no relatório — visível, não silenciosa. As duas em branco: rejeitada.
   */
  colunasDeNome: readonly string[]
  /** A coluna de situação que vira `partner_tenant.active` (`A` = ativo). */
  colunaSituacao: string
  /** A coluna de tipo de pessoa, quando a fonte tem uma. */
  colunaTipoPessoa?: string
  /**
   * A coluna que serve pessoa física e jurídica no MESMO campo, quando existe.
   *
   * É o campo que o formulário Delphi troca de rótulo conforme o radio:
   * `Cli_IE_RG` na fase 2, `IndDet_RGInscricao` aqui. O Cabinet tem os dois
   * separados (`state_registration` e `identity_document`), então o roteamento é
   * pelo `person_type`. Cadastro sem tipo cai em `state_registration` — a leitura
   * literal do contrato — e o caso é CONTADO. Gravar o RG de uma pessoa física
   * num campo rotulado "Inscrição Estadual" seria mostrar dado errado com cara de
   * dado certo.
   *
   * `fornecedor` não declara nenhuma: `For_IE` é inscrição estadual e mais nada,
   * é o que o contrato diz (`PartnerDto.stateRegistration` cita `For_IE`), e por
   * isso ela é uma linha comum do mapa em vez de um caso especial.
   */
  colunaIeRg?: string
  /**
   * Uma SEGUNDA coluna de situação, só para conferir contra a primeira.
   *
   * `Indicacoes` tem `Ind_situacao char(1)` e `Ind_Ativo nvarchar(3)` — dois
   * campos para um estado. A carga usa `Ind_situacao`, que tem a forma e a
   * convenção das outras duas tabelas (`cli_situacao`, `for_situacao`); a outra
   * entra aqui para o relatório contar quando as duas discordam. Escolher em
   * silêncio entre duas fontes que se contradizem é inventar o estado.
   */
  conferenciaDeAtivo?: {
    coluna: string
    /** Grafias que significam ATIVO, já sem acento e em caixa alta. */
    valoresAtivos: readonly string[]
    /** Grafias que significam INATIVO, no mesmo feitio. */
    valoresInativos: readonly string[]
  }
  /** Coluna do dump → campo de `partners`. */
  mapa: ReadonlyMap<string, Campo>
  /** Coluna do dump que o Cabinet NÃO guarda, com o motivo. O inventário. */
  semDestino: ReadonlyMap<string, string>
  /**
   * Colunas cujos VALORES DISTINTOS o relatório tabula, com o porquê.
   *
   * Existe para as perguntas que o dado responde e o script não pode responder
   * sozinho: `For_ForneceTipoProduto` é um `int` sem tabela de apoio na extração,
   * e `Ind_Dtnacimento` é `nvarchar(5)`, que não cabe uma data. Nos dois casos a
   * decisão é de pessoa, e ela se toma com o número na frente — não com um
   * palpite gravado em 868 ou 1.316 linhas.
   */
  inventariar: ReadonlyMap<string, string>
}

export type ProblemaNoDump = { coluna: string; queixa: string }

/**
 * Confere o mapa contra o cabeçalho que o dump tem AGORA, antes de traduzir.
 *
 * A doença é a mesma das fases 1 e 2 — mapa e fonte se separaram — e o remédio
 * também: reprovar antes de traduzir. Coluna que o mapa espera e o dump não tem
 * produziria centenas de parceiros com o campo em branco e nenhum aviso, que é a
 * falha mais cara daqui: o SQL roda, o relatório conta certo, e o dado só falta.
 *
 * Coluna a MAIS não reprova — ela vira "desconhecida" no relatório. Recusar a
 * carga inteira porque o Softlux ganhou uma coluna transformaria informação em
 * bloqueio.
 */
export function conferirDump(colunas: readonly string[], perfil: PerfilDeMapa): ProblemaNoDump[] {
  const presentes = new Set(colunas)
  const problemas: ProblemaNoDump[] = []

  const aParte = [
    perfil.ancora,
    ...perfil.colunasDeNome,
    perfil.colunaSituacao,
    ...(perfil.colunaTipoPessoa ? [perfil.colunaTipoPessoa] : []),
    ...(perfil.colunaIeRg ? [perfil.colunaIeRg] : []),
    ...(perfil.conferenciaDeAtivo ? [perfil.conferenciaDeAtivo.coluna] : []),
  ]
  // Uma queixa por COLUNA, com os papéis dela juntos. Uma coluna pode ter os
  // dois: `For_Nome` é tratada à parte (segunda fonte de `legal_name`) E mapeada
  // para `trade_name`. Duas linhas sobre o mesmo campo ausente fazem o leitor
  // procurar dois problemas onde há um.
  const papeis = new Map<string, string[]>()
  const anotar = (coluna: string, papel: string) => {
    if (presentes.has(coluna)) return
    papeis.set(coluna, [...(papeis.get(coluna) ?? []), papel])
  }
  for (const coluna of aParte) anotar(coluna, 'o ETL a trata à parte')
  for (const [coluna, campo] of perfil.mapa) anotar(coluna, `mapeada para \`${campo.destino}\``)

  for (const [coluna, quais] of papeis) {
    problemas.push({ coluna, queixa: `${quais.join(' e ')}, e o dump não a tem` })
  }
  return problemas
}

/**
 * As colunas de `partners` que NENHUMA coluna deste dump alimenta.
 *
 * O gêmeo de `semDestino`, do outro lado da fronteira: um mede o que o legado tem
 * e o Cabinet não guarda, o outro mede o que o Cabinet guarda e este dump não
 * traz. Ele é POR PERFIL de propósito — o que falta no fornecedor não é o que
 * falta no profissional, e uma lista só mediria a união, que não é a lista de
 * ninguém.
 */
export function camposSemFonte(perfil: PerfilDeMapa): string[] {
  const alimentados = new Set([...perfil.mapa.values()].map((c) => c.destino))
  alimentados.add('legal_name')
  if (perfil.colunaTipoPessoa) alimentados.add('person_type')
  if (perfil.colunaIeRg) {
    alimentados.add('state_registration')
    alimentados.add('identity_document')
  }
  return [...COLUNAS_DE_PARCEIRO.keys()].filter((c) => !alimentados.has(c)).sort()
}

/** O que sai do estágio 2 e o estágio 3 transforma em `INSERT`. */
export type ParceiroTraduzido = {
  /** `For_codigo`/`Ind_codigo`, que vira `partner_tenant.code`. */
  codigo: string
  legalName: string
  /** `null` quando o legado não tem documento, ou quando outro código já o levou. */
  documento: string | null
  ativo: boolean
  /** Coluna de `partners` → valor JÁ na forma do banco. Só o que tem valor entra. */
  valores: ReadonlyMap<string, string>
}

export type ValorRecusado = {
  codigo: string
  coluna: string
  valor: string
  motivo: string
}

export type LinhaRejeitada = {
  codigo: string
  linha: number
  motivo: string
}

export type RelatorioDeParceiros = {
  perfil: string
  linhas: number
  importaveis: number
  /** Linha a linha, com o motivo. Nenhuma entra pela metade. */
  rejeitadas: LinhaRejeitada[]
  colunasSemDestino: { coluna: string; motivo: string }[]
  colunasDesconhecidas: string[]
  camposSemFonte: string[]
  pessoa: { individual: number; company: number; semTipo: number }
  vocabularioDesconhecido: Map<string, Map<string, number>>
  divergenciaDePessoa: { codigo: string; tipo: string; documento: string }[]
  documentos: { cpf: number; cnpj: number; sem: number }
  /** Mesmo documento em mais de um código. O primeiro fica com ele. */
  documentosRepetidos: { documento: string; codigos: string[] }[]
  /** Caiu para a segunda coluna de nome porque a primeira estava vazia. */
  nomeDeReserva: { codigo: string; coluna: string; nome: string }[]
  /** As duas colunas de situação discordam. A carga usa a primeira. */
  ativoDivergente: { codigo: string; situacao: string; conferencia: string }[]
  /** IE/RG que caiu em `state_registration` por falta de tipo de pessoa. */
  ieSemTipoDePessoa: number
  /** Valores distintos das colunas que o perfil manda inventariar. */
  inventario: Map<string, { motivo: string; valores: Map<string, number> }>
  ativos: { ativos: number; inativos: number }
  recusados: ValorRecusado[]
}

function soAlfanumerico(valor: string): string {
  return valor.replace(/[^0-9A-Za-z]/g, '').toUpperCase()
}

function soDigitos(valor: string): string {
  return valor.replace(/\D/g, '')
}

/** Tira acento e caixa para o vocabulário não precisar de uma linha por grafia. */
function achatar(valor: string): string {
  return valor
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .trim()
    .toUpperCase()
}

/**
 * Aplica o feitio. `null` = não há valor; `{recusa}` = há, e não serve.
 *
 * `dinheiro` delega a `centavos` da fase 3, que converte por aritmética de
 * INTEIRO sobre os dígitos da string — float não entra em lugar nenhum, e é veto
 * do projeto. Ela aceita `1234` e `1234,56`, e **recusa o ponto**: nos dumps de
 * 2026-08-11 não há um único separador de milhar, e `1.234,56` poderia ser
 * milhar brasileiro ou decimal americano, leituras que diferem por um fator de
 * mil num campo de dinheiro.
 *
 * Por isso `for_faturamento_minimo`, que é `float` no SQL Server e sairia como
 * `1234.56`, é convertido para a vírgula **na consulta de exportação** — o mesmo
 * lugar onde o `REPLACE` do texto livre mora, e pelo mesmo motivo: a origem é
 * onde ainda se sabe o que o valor era.
 */
function amoldar(bruto: string, feitio: Feitio): string | null | { recusa: string } {
  const valor = bruto.trim()
  if (valor === '') return null
  switch (feitio) {
    case 'texto':
      return valor
    case 'documento': {
      const limpo = soAlfanumerico(valor)
      if (limpo === '') return null
      if (limpo.length !== 11 && limpo.length !== 14) {
        return { recusa: `não tem 11 (CPF) nem 14 (CNPJ) caracteres: ${limpo.length}` }
      }
      return limpo
    }
    case 'cep': {
      const limpo = soDigitos(valor)
      if (limpo === '') return null
      if (limpo.length !== 8) return { recusa: `CEP com ${limpo.length} dígitos, não 8` }
      return limpo
    }
    case 'uf': {
      const limpo = valor.replace(/[^A-Za-zÀ-ÿ]/g, '').toUpperCase()
      if (limpo === '') return null
      if (limpo.length !== 2) return { recusa: `UF com ${limpo.length} letras, não 2` }
      return limpo
    }
    case 'data': {
      const iso = paraIso(valor)
      if (iso) return iso
      return {
        recusa: /^\d{2}\/\d{2}\/\d{4}$|^\d{4}-\d{2}-\d{2}/.test(valor)
          ? 'data com forma certa e fora do calendário (dia inexistente, ou ano fora de 1800–2200)'
          : 'data que não é `dd/mm/aaaa` nem `aaaa-mm-dd`',
      }
    }
    case 'inteiro': {
      if (!/^-?\d+$/.test(valor)) return { recusa: `não é inteiro: ${JSON.stringify(valor)}` }
      // `0` é valor legítimo e distinto de nulo — "entrega no mesmo dia" não é
      // "sem prazo acordado". Quem apaga essa diferença é o `DEFAULT`, não isto.
      if (valor.startsWith('-')) {
        return { recusa: 'negativo, e a `0037` tem `CHECK (delivery_days >= 0)`' }
      }
      return String(Number(valor))
    }
    case 'dinheiro': {
      const emCentavos = centavos(valor)
      if (emCentavos === null) return null
      if (emCentavos === 'forma-desconhecida') {
        return {
          recusa:
            `não é número do dialeto (\`1234\` ou \`1234,56\`): ${JSON.stringify(valor)}. ` +
            'Ponto é recusado de propósito — ver `mapa-precos.ts`.',
        }
      }
      return String(emCentavos)
    }
  }
}

/**
 * Traduz o dump inteiro, e conta tudo que não coube.
 *
 * A ordem de saída é a do arquivo, e o arquivo sai ordenado pela âncora por conta
 * da receita — duas execuções produzem o mesmo texto, e é isso que permite
 * comparar o SQL de hoje com o de ontem por `diff`.
 */
export function traduzirParceiros(
  dump: DumpDeParceiros,
  perfil: PerfilDeMapa,
): { parceiros: ParceiroTraduzido[]; relatorio: RelatorioDeParceiros } {
  const conhecidas = new Set<string>([
    ...perfil.mapa.keys(),
    ...perfil.semDestino.keys(),
    perfil.ancora,
    ...perfil.colunasDeNome,
    perfil.colunaSituacao,
    ...(perfil.colunaTipoPessoa ? [perfil.colunaTipoPessoa] : []),
    ...(perfil.colunaIeRg ? [perfil.colunaIeRg] : []),
    ...(perfil.conferenciaDeAtivo ? [perfil.conferenciaDeAtivo.coluna] : []),
  ])

  const relatorio: RelatorioDeParceiros = {
    perfil: perfil.rotulo,
    linhas: dump.linhas.length,
    importaveis: 0,
    rejeitadas: [],
    colunasSemDestino: dump.colunas
      .filter((c) => perfil.semDestino.has(c))
      .map((c) => ({ coluna: c, motivo: perfil.semDestino.get(c) ?? '' })),
    colunasDesconhecidas: dump.colunas.filter((c) => !conhecidas.has(c)),
    camposSemFonte: camposSemFonte(perfil),
    pessoa: { individual: 0, company: 0, semTipo: 0 },
    vocabularioDesconhecido: new Map(),
    divergenciaDePessoa: [],
    documentos: { cpf: 0, cnpj: 0, sem: 0 },
    documentosRepetidos: [],
    nomeDeReserva: [],
    ativoDivergente: [],
    ieSemTipoDePessoa: 0,
    inventario: new Map(),
    ativos: { ativos: 0, inativos: 0 },
    recusados: [],
  }

  for (const [coluna, motivo] of perfil.inventariar) {
    relatorio.inventario.set(coluna, { motivo, valores: new Map() })
  }

  const parceiros: ParceiroTraduzido[] = []
  const codigosVistos = new Set<string>()
  const donoDoDocumento = new Map<string, string>()
  const repetidos = new Map<string, string[]>()

  for (const registro of dump.linhas) {
    // O inventário conta a LINHA, inclusive a que será rejeitada: ele mede o que
    // a fonte contém, não o que a carga aceitou. Contar só as importáveis faria
    // a pergunta ao user chegar com um número menor que o real.
    for (const [coluna, balde] of relatorio.inventario) {
      const valor = (registro.campos[coluna] ?? '').trim()
      const chave = valor === '' ? '(vazio)' : valor
      balde.valores.set(chave, (balde.valores.get(chave) ?? 0) + 1)
    }

    const traduzido = traduzirUm(registro, perfil, relatorio)
    if ('motivo' in traduzido) {
      relatorio.rejeitadas.push({
        codigo: registro.codigo,
        linha: registro.linha,
        motivo: traduzido.motivo,
      })
      continue
    }
    if (codigosVistos.has(traduzido.codigo)) {
      // A âncora vira `partner_tenant.code`, e vínculo é (empresa, parceiro).
      // Dois cadastros com o mesmo código não têm como virar dois vínculos
      // distintos — e escolher um seria descartar o outro em silêncio.
      relatorio.rejeitadas.push({
        codigo: registro.codigo,
        linha: registro.linha,
        motivo: `\`${perfil.ancora}\` repetido no dump`,
      })
      continue
    }
    codigosVistos.add(traduzido.codigo)

    // Documento é identidade no Cabinet (`uq_partners_document`). Dois cadastros
    // do legado com o mesmo CNPJ são um problema DELE, e a carga não tem como
    // resolvê-lo: fundir os dois inventaria uma fusão, e `partner_tenant` guarda
    // um código por parceiro, então o segundo código sumiria. O primeiro fica com
    // o documento; os outros entram como cadastro próprio, sem documento, e o
    // relatório nomeia o par para alguém decidir pela tela.
    if (traduzido.documento) {
      const dono = donoDoDocumento.get(traduzido.documento)
      if (dono) {
        const lista = repetidos.get(traduzido.documento) ?? [dono]
        lista.push(traduzido.codigo)
        repetidos.set(traduzido.documento, lista)
        traduzido.valores.delete('document')
        traduzido.documento = null
      } else {
        donoDoDocumento.set(traduzido.documento, traduzido.codigo)
      }
    }

    parceiros.push(traduzido)
    relatorio.importaveis++
    if (traduzido.ativo) relatorio.ativos.ativos++
    else relatorio.ativos.inativos++
  }

  // A contagem sai daqui, e não de dentro da tradução de cada linha: o dedup de
  // documento repetido acontece DEPOIS, e contar antes dele fazia o relatório
  // discordar do próprio SQL da mesma execução — o cadastro que perde o documento
  // continuava somando como CNPJ enquanto o `INSERT` o gravava nulo.
  for (const p of parceiros) {
    if (p.documento === null) relatorio.documentos.sem++
    else if (p.documento.length === 11) relatorio.documentos.cpf++
    else relatorio.documentos.cnpj++
  }

  relatorio.documentosRepetidos = [...repetidos.entries()]
    .map(([documento, codigos]) => ({ documento, codigos }))
    .sort((a, b) => a.documento.localeCompare(b.documento))

  return { parceiros, relatorio }
}

type EmProgresso = Omit<ParceiroTraduzido, 'valores' | 'documento'> & {
  valores: Map<string, string>
  documento: string | null
}

function traduzirUm(
  registro: LinhaDoLegado,
  perfil: PerfilDeMapa,
  relatorio: RelatorioDeParceiros,
): EmProgresso | { motivo: string } {
  const campos = registro.campos
  const codigo = (campos[perfil.ancora] ?? '').trim()
  if (codigo === '') {
    return { motivo: `sem \`${perfil.ancora}\` — não há como ancorar o vínculo` }
  }
  const tetoDoCodigo = 30
  if (codigo.length > tetoDoCodigo) {
    return { motivo: `\`${perfil.ancora}\` maior que \`partner_tenant.code\` (${tetoDoCodigo})` }
  }

  // `legal_name` é `NOT NULL`, e um parceiro sem nome não é um parceiro
  // incompleto: é uma linha que nenhuma tela conseguiria mostrar.
  let nome = ''
  let colunaDoNome = ''
  for (const coluna of perfil.colunasDeNome) {
    const candidato = (campos[coluna] ?? '').trim()
    if (candidato !== '') {
      nome = candidato
      colunaDoNome = coluna
      break
    }
  }
  if (nome === '') {
    return { motivo: `sem nome em ${perfil.colunasDeNome.map((c) => `\`${c}\``).join(' nem ')}` }
  }
  const tetoDoNome = COLUNAS_DE_PARCEIRO.get('legal_name') ?? 160
  if (nome.length > tetoDoNome) {
    return {
      motivo: `\`${colunaDoNome}\` com ${nome.length} caracteres (teto ${tetoDoNome})`,
    }
  }
  if (colunaDoNome !== perfil.colunasDeNome[0]) {
    relatorio.nomeDeReserva.push({ codigo, coluna: colunaDoNome, nome })
  }

  const valores = new Map<string, string>()
  const recusar = (coluna: string, valor: string, motivo: string) => {
    relatorio.recusados.push({ codigo, coluna, valor, motivo })
  }

  let pessoa: 'individual' | 'company' | null = null
  if (perfil.colunaTipoPessoa) {
    const bruto = campos[perfil.colunaTipoPessoa] ?? ''
    const tipo = achatar(bruto)
    if (tipo !== '') {
      pessoa = VOCABULARIO_PESSOA.get(tipo) ?? null
      if (pessoa === null) {
        const porValor =
          relatorio.vocabularioDesconhecido.get(perfil.colunaTipoPessoa) ??
          new Map<string, number>()
        porValor.set(bruto, (porValor.get(bruto) ?? 0) + 1)
        relatorio.vocabularioDesconhecido.set(perfil.colunaTipoPessoa, porValor)
      }
    }
  }
  if (pessoa) {
    valores.set('person_type', pessoa)
    relatorio.pessoa[pessoa]++
  } else {
    relatorio.pessoa.semTipo++
  }

  let documento: string | null = null
  for (const [coluna, campo] of perfil.mapa) {
    const bruto = campos[coluna]
    if (bruto === undefined) continue
    const amoldado = amoldar(bruto, campo.feitio)
    if (amoldado === null) continue
    if (typeof amoldado === 'object') {
      recusar(coluna, bruto.trim(), amoldado.recusa)
      continue
    }
    const limite = COLUNAS_DE_PARCEIRO.get(campo.destino)
    if (limite != null && amoldado.length > limite) {
      recusar(
        coluna,
        amoldado,
        `${amoldado.length} caracteres para \`${campo.destino}\` (teto ${limite}) — não truncado`,
      )
      continue
    }
    valores.set(campo.destino, amoldado)
    if (campo.destino === 'document') documento = amoldado
  }

  // Suspeita, não regra: ver o cabeçalho sobre por que o documento não decide.
  if (documento) {
    const esperado = documento.length === 11 ? 'individual' : 'company'
    if (pessoa && pessoa !== esperado) {
      relatorio.divergenciaDePessoa.push({ codigo, tipo: pessoa, documento })
    }
  }

  // A coluna que serve dois campos. `identity_document` é 20 e
  // `state_registration` é 30 — o mesmo texto cabe num e não no outro, e por isso
  // o teto é conferido DEPOIS de saber para onde o valor vai.
  if (perfil.colunaIeRg) {
    const ieRg = (campos[perfil.colunaIeRg] ?? '').trim()
    if (ieRg !== '') {
      const destino = pessoa === 'individual' ? 'identity_document' : 'state_registration'
      if (pessoa === null) relatorio.ieSemTipoDePessoa++
      const limite = COLUNAS_DE_PARCEIRO.get(destino) ?? 0
      if (ieRg.length > limite) {
        recusar(
          perfil.colunaIeRg,
          ieRg,
          `${ieRg.length} caracteres para \`${destino}\` (teto ${limite}) — não truncado`,
        )
      } else {
        valores.set(destino, ieRg)
      }
    }
  }

  const ativo = ehAtivo(campos[perfil.colunaSituacao])
  if (perfil.conferenciaDeAtivo) {
    const outra = achatar(campos[perfil.conferenciaDeAtivo.coluna] ?? '')
    // Só compara o que o vocabulário RECONHECE. Uma grafia que não está em
    // nenhuma das duas listas não é uma discordância — é um valor que ninguém
    // mediu ainda, e tratá-lo como "inativo" acusaria divergência em toda linha
    // ativa, enchendo o relatório de ruído que esconde a divergência de verdade.
    // Quem o mede é o INVENTÁRIO, que tabula os valores distintos desta coluna.
    const dizAtivo = perfil.conferenciaDeAtivo.valoresAtivos.includes(outra)
    const dizInativo = perfil.conferenciaDeAtivo.valoresInativos.includes(outra)
    if (dizAtivo !== dizInativo) {
      if (dizAtivo !== ativo) {
        relatorio.ativoDivergente.push({
          codigo,
          situacao: (campos[perfil.colunaSituacao] ?? '').trim(),
          conferencia: (campos[perfil.conferenciaDeAtivo.coluna] ?? '').trim(),
        })
      }
    }
  }

  return { codigo, legalName: nome, documento, ativo, valores }
}
