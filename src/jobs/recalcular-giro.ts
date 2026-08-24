/**
 * O JOB que recalcula `min_stock` a partir do giro, empresa por empresa.
 *
 * Roda como processo próprio: `pnpm job:giro`, ou `node src/jobs/recalcular-giro.ts`.
 *
 * ## POR QUE UM PROCESSO E NÃO UMA FILA (a decisão, e o que ela custa)
 *
 * `pg-boss` está no `CLAUDE.md` como "depois" e **não está instalado**.
 * Dependência nova tem dono único do `package.json`, e instalar uma de outra
 * zona é como o escopo vaza — a regra da casa manda parar e registrar blocker.
 *
 * Só que o blocker era de DOIS degraus (fila + tabela de config por empresa), e
 * um deles caiu sozinho: `installment_policy` (`0048`) já é uma config por
 * empresa, com forma pronta para copiar. Sobrou a fila — e para o que este job
 * faz, ela não é necessária. **Recálculo periódico não precisa de fila; precisa
 * de relógio.** `cron`, `systemd timer` ou o agendador da hospedagem chamam este
 * arquivo, que é o mesmo formato de `migrar.ts` e `semear-dev.ts`: processo Node
 * que fala com o banco por `DATABASE_URL` e sai.
 *
 * O que se perde sem `pg-boss`: retry automático, backoff, e a garantia de
 * execução única quando houver mais de uma instância. **Nada disso é perdido em
 * silêncio** — duas rodadas concorrentes deste job gravam o MESMO número (a
 * conta é determinística sobre o estado do banco), e uma rodada que morra no meio
 * deixa as empresas já processadas corretas e as outras intocadas, porque **cada
 * empresa é uma transação própria**. Quando `pg-boss` entrar, o que muda é quem
 * chama `recalcularMinimoPorGiro` — a função de domínio não sabe da diferença.
 *
 * ## POR QUE UMA TRANSAÇÃO POR EMPRESA
 *
 * Não é preferência de estilo: `comEmpresa` é o ponto ÚNICO onde
 * `app.current_tenant` entra na conexão, e ele declara UMA empresa por
 * transação. Uma transação só para o grupo inteiro exigiria redeclarar o GUC no
 * meio de uma escrita — exatamente o que a transferência entre empresas evitou
 * pelo mesmo motivo (ver `interempresas.ts`).
 *
 * O efeito colateral é a garantia que se quer: **a empresa cuja conta falhar
 * desfaz só a dela.** Um `ROLLBACK` global perderia o trabalho já feito nas
 * outras por causa de uma.
 *
 * ## RODA COM A URL DE RUNTIME, e isso é a metade que prova o desenho
 *
 * `DATABASE_URL`, nunca a de migração. O papel de runtime é `NOBYPASSRLS` e não
 * é dono de nada, então este job está sujeito à MESMA política que a aplicação:
 * ele não consegue ler nem escrever fora da empresa declarada, mesmo que a
 * consulta esteja errada. Rodar com a URL do dono passaria em todo teste e não
 * protegeria nada — é a armadilha nº1 documentada no `CLAUDE.md`.
 */

import { Pool } from 'pg'
import { urlDoBanco } from '../core/db/ambiente.ts'
import { comEmpresa } from '../core/tenancy/contexto.ts'
import { recalcularMinimoPorGiro } from '../modules/estoque/giro.ts'

export type RodadaDaEmpresa = {
  readonly empresaId: string
  readonly aplicada: boolean
  readonly variantes: number
}

/**
 * Roda o recálculo em cada empresa, uma transação por vez.
 *
 * **A lista vem de `tenants`, não de quem tem política.** Perguntar antes quais
 * empresas têm política seria uma leitura a mais para chegar ao mesmo lugar: o
 * `UPDATE ... FROM inventory_turnover_policy` já não acha linha nenhuma na
 * empresa que não configurou, e devolve `aplicada: false` sem tocar em nada.
 * Uma verdade só, e ela mora na consulta.
 */
export async function rodarRecalculoDoGiro(pool: Pool): Promise<RodadaDaEmpresa[]> {
  const { rows } = await pool.query<{ id: string }>('SELECT id FROM tenants ORDER BY id')

  const rodadas: RodadaDaEmpresa[] = []
  for (const { id } of rows) {
    const resultado = await comEmpresa(pool, id, async (cliente) => {
      return await recalcularMinimoPorGiro(cliente)
    })
    rodadas.push({ empresaId: id, ...resultado })
  }
  return rodadas
}

async function principal(): Promise<void> {
  const pool = new Pool({ connectionString: urlDoBanco('runtime') })
  try {
    const rodadas = await rodarRecalculoDoGiro(pool)
    const participantes = rodadas.filter((r) => r.aplicada)
    const variantes = participantes.reduce((soma, r) => soma + r.variantes, 0)

    for (const rodada of rodadas) {
      // A empresa que NÃO participa também aparece, e é de propósito: silêncio
      // aqui é indistinguível de "o job não a viu", e a pergunta que se faz
      // quando um mínimo parece velho é exatamente essa.
      const situacao = rodada.aplicada
        ? `${rodada.variantes} variantes`
        : 'sem política ativa — não participa'
      console.log(`· ${rodada.empresaId}: ${situacao}`)
    }
    console.log(
      `✓ giro recalculado em ${participantes.length} de ${rodadas.length} empresas ` +
        `(${variantes} variantes)`,
    )
  } finally {
    await pool.end()
  }
}

// Só executa quando chamado como programa. Importado por teste, o módulo expõe
// `rodarRecalculoDoGiro` e não abre conexão nenhuma — o processo de teste traz o
// próprio pool, apontado para o container dele.
if (process.argv[1]?.endsWith('recalcular-giro.ts')) {
  await principal()
}
