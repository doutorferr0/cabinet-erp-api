/**
 * A tabela de CFOP semeada pela `0076`, e o que ela destrava.
 *
 * **O defeito que este arquivo existe para não deixar voltar é uma AUSÊNCIA.** A
 * `0072` criou `cfop` e escreveu que a lista viria por seed versionado; o seed
 * não veio, e a tabela ficou vazia por duas migrações. Com ela vazia,
 * `tax_rules.cfop` — que é `NOT NULL REFERENCES cfop (code)` — recusa TODA regra
 * fiscal que alguém tente cadastrar, e o módulo `src/modules/fiscal/` inteiro
 * resolve regra que não tem como existir.
 *
 * Nenhuma guarda da casa pegava isso, e vale saber por quê antes de confiar nas
 * que existem: `cfop` não tem `tenant_id`, então a bateria de isolamento não a
 * descobre; a procedência já estava no `CREATE TABLE`; e os `CHECK` falam da
 * linha que CHEGA — nenhum deles exige que alguma chegue. Tabela vazia é o
 * estado que passa em tudo.
 *
 * **Falsificado à mão em DOIS modos** (2026-08-24), e são dois porque um só
 * deixava metade da bateria sem medida:
 *
 *   semente fora     `4 de 6` — a migração só com o `ALTER`, que é o estado em
 *                    que a `main` estava. Os 2 que passam são os NEGATIVOS, e é
 *                    o esperado: com a tabela vazia não há grupo para achar e a
 *                    FK recusa tudo. Eles não medem presença nenhuma.
 *   grupo dentro     `4 de 6` — `('5000', …)` acrescentado à semente. Derruba
 *                    justamente os dois negativos que o modo acima não alcança.
 *
 * Nenhum caso sobreviveu aos dois. Um modo só teria deixado passar uma extração
 * que incluísse os títulos de seção — que é o erro mais provável de quem
 * reescrever o parser, porque no texto da norma eles são parágrafos iguais aos
 * outros.
 *
 * **O que este arquivo NÃO prova:** que a "5102" seja o código certo para uma
 * operação real, ou quanto ela tributa. Isso é dos casos do contador (pergunta
 * #5 do hub, em aberto) e a issue #113 continua aberta por eles.
 */

import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { comEmpresa } from '../src/core/tenancy/contexto.ts'
import { type Banco, type CenarioFiscal, semearFiscal, subirBanco } from './apoio/banco.ts'

let banco: Banco
let fiscal: CenarioFiscal

beforeAll(async () => {
  banco = await subirBanco('nenhuma')
  fiscal = await semearFiscal(banco.dono, banco.cenario.abacaxi, banco.cenario.uva)
}, 120_000)

afterAll(async () => {
  await banco?.encerrar()
})

/**
 * O total da tabela, fixo de propósito — mesma escolha do piso da prova
 * negativa em `scripts/prova-negativa.mjs`.
 *
 * A tabela oficial MUDA: o Anexo II já foi reescrito pelos Ajustes SINIEF 07/01,
 * 03/22 e 03/24, e a Reforma vai mexer nela de novo. Um teste que aceitasse
 * "mais que zero" ficaria verde depois de uma atualização que perdesse metade
 * dos códigos no caminho. Este número reprova quando a lista mudar, pedindo que
 * quem a atualizou confira o novo total e o escreva no MESMO commit.
 */
const TOTAL_OFICIAL = 651

describe('a tabela de CFOP', () => {
  it('está semeada com o Anexo II vigente inteiro', async () => {
    const { rows } = await banco.dono.query<{ total: string }>('SELECT count(*) AS total FROM cfop')
    expect(Number(rows[0]?.total)).toBe(TOTAL_OFICIAL)
  })

  it('não traz os cabeçalhos de grupo como se fossem código de lançamento', async () => {
    // `1.000`, `5.100`, `6.400` e companhia são TÍTULOS de seção no texto da
    // norma, não códigos que se lançam num documento. Eles casam com o mesmo
    // `^[1-7][0-9]{3}$` do CHECK, então nada no banco os distingue — quem os
    // separa é a extração, e é ela que este caso mede.
    const { rows } = await banco.dono.query<{ code: string }>(
      "SELECT code FROM cfop WHERE code LIKE '%00' ORDER BY code",
    )
    expect(rows.map((linha) => linha.code)).toEqual([])
  })

  it('deriva sentido e âmbito do primeiro dígito, em toda linha', async () => {
    // Os dois CHECK da `0072` já recusariam uma linha incoerente na hora do
    // INSERT — este caso não duplica a guarda, ele mede a DISTRIBUIÇÃO. Uma
    // extração que perdesse um bloco inteiro (as saídas para o exterior, por
    // exemplo) entraria coerente linha a linha e passaria nos dois CHECK.
    const { rows } = await banco.dono.query<{
      direction: string
      scope: string
      total: string
    }>('SELECT direction, scope, count(*) AS total FROM cfop GROUP BY 1, 2 ORDER BY 1, 2')

    expect(rows.map((linha) => `${linha.direction}/${linha.scope}=${Number(linha.total)}`)).toEqual(
      [
        'in/foreign=36',
        'in/internal=137',
        'in/interstate=131',
        'out/foreign=32',
        'out/internal=160',
        'out/interstate=155',
      ],
    )
  })

  it('guarda a descrição oficial inteira, sem truncar', async () => {
    // A mais longa da tabela tem 307 caracteres e a coluna nasceu `varchar(300)`
    // na `0072`. A `0076` alarga a coluna em vez de aparar o texto: descrição de
    // norma truncada é uma versão adulterada do texto oficial, e ela sairia
    // impressa no documento sem ninguém acusar.
    const { rows } = await banco.dono.query<{ code: string; description: string }>(
      "SELECT code, description FROM cfop WHERE code IN ('1931', '5102')",
    )
    const por = new Map(rows.map((linha) => [linha.code, linha.description]))

    expect(por.get('1931')).toHaveLength(307)
    expect(por.get('1931')).toMatch(/^Lançamento efetuado pelo tomador do serviço de transporte/)
    expect(por.get('1931')).toMatch(/onde iniciado o serviço$/)

    expect(por.get('5102')).toBe(
      'Venda de mercadoria adquirida ou recebida de terceiros, ou qualquer venda de mercadoria ' +
        'efetuada pelo MEI com exceção das saídas classificadas nos códigos 5.501, 5.502, 5.504 e 5.505',
    )
  })
})

describe('a regra fiscal, agora que existe CFOP', () => {
  /** Uma regra com o CFOP pedido, na empresa abacaxi. */
  const cadastrarCom = (cfop: string) =>
    comEmpresa(banco.dono, banco.cenario.abacaxi, (cliente) =>
      cliente.query(
        `INSERT INTO tax_rules
           (tenant_id, ncm, operation_id, cfop, final_consumer, uf, valid_from)
         VALUES ($1, '39269090', $2, $3, false, 'SP', DATE '2026-01-01')`,
        [banco.cenario.abacaxi, fiscal.operacaoFiscal, cfop],
      ),
    )

  it('aceita um código da tabela oficial', async () => {
    // O caso que estava impossível: com `cfop` vazia, a FK recusava TODA regra,
    // qualquer que fosse o código. `6108` é "Venda de mercadoria adquirida ou
    // recebida de terceiros, destinada a não contribuinte" — saída
    // interestadual, e não é o `5102` que o cenário já usa.
    await expect(cadastrarCom('6108')).resolves.toBeDefined()
  })

  it('recusa um cabeçalho de grupo, que parece código e não é', async () => {
    // `5000` passa no `ck_tax_rules` e no `ck_cfop_code` — quatro dígitos,
    // primeiro dígito válido. O que o recusa é a FK, e só porque a semente
    // deixou os títulos de fora. Se um dia a extração passar a incluí-los, é
    // aqui que aparece, e não num documento classificado num grupo.
    await expect(cadastrarCom('5000')).rejects.toThrow(/tax_rules_cfop_fkey/)
  })
})
