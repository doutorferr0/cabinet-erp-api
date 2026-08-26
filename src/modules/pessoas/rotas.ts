/**
 * `/api/employees` — a ficha do colaborador, e os DOIS níveis que ela junta.
 *
 * Pessoa é cadastro da ORGANIZAÇÃO (`employees`, sem RLS): a mesma pessoa entra
 * uma vez e trabalha em quantas empresas do grupo precisar. O que é por empresa é
 * o VÍNCULO (`employee_company`, com RLS + FORCE) — papel, cargo, setor, admissão
 * e demissão. A mesma forma de parceiro, e o oposto do catálogo, que é
 * compartilhado.
 *
 * **É por isso que as escritas são TRÊS e não uma.** `PUT /api/employees/{id}`
 * grava só o nível organização; cargo, setor e papel mudam por `/link`. Juntar as
 * duas coisas num corpo só faria gravar a ficha numa empresa reescrever em
 * silêncio o cargo que a pessoa tem na outra — decisão do user (2026-08-18), e o
 * `EmployeeWriteRequest` a documenta campo a campo.
 *
 * ## A tabela de recusas, e o que cada código significa
 *
 * | pedido | resposta | por quê |
 * |---|---|---|
 * | listagem sem empresa ativa | `{rows:[],total:0}` | estado legítimo, não erro |
 * | detalhe/escrita sem empresa ativa | **409** | o recurso EXIGE empresa |
 * | id que não existe na organização | **404** | |
 * | id que existe, sem vínculo aqui | **200**, campos do vínculo em `null` | ele existe, só não trabalha aqui |
 * | e-mail já usado no grupo | **409** | é a credencial, e ela é única sem diferença de caixa |
 * | `POST /link` com vínculo já existente | **409** | |
 * | `PUT /link` sem vínculo | **404** | alterar o que não existe não vira criação silenciosa |
 * | papel fora do conjunto · lookup do `kind` errado | **400** + `fields[]` | |
 *
 * **O 200-com-nulos é a divergência deliberada em relação a parceiros**, que
 * responde 404 no mesmo caso. Lá o cadastro é comercial e confirmar a existência
 * abriria o parceiro da empresa vizinha; aqui a pessoa é da ORGANIZAÇÃO, o
 * cadastro já é compartilhado por construção, e o `EmployeeDetailDto` manda a
 * regra por escrito. É o que permite a tela "vincular alguém que já trabalha no
 * grupo" existir sem adivinhação.
 *
 * Nenhuma consulta daqui escreve `WHERE tenant_id`, e nenhuma abre conexão: quem
 * recorta é a política do Postgres sobre a empresa que a borda declarou.
 */

import type { RouteHandlerMethod } from 'fastify'
import type { PoolClient } from 'pg'
import { auditar } from '../../core/auditoria/registro.ts'
import { atualizarCredencial, criarCredencial } from '../../core/auth/credencial.ts'
import {
  camposInvalidos,
  conflito,
  type ErroDeCampo,
  naoEncontrado,
  pedidoInvalido,
  semEmpresaAtiva,
  TIPO,
} from '../../core/http/problema.ts'
import type { MapaDeCampos } from '../../core/listagem/campos.ts'
import { type PedidoDeLista, recortar } from '../../core/listagem/consulta.ts'
import {
  ehLookupDoKind,
  fichaPorId,
  KIND_DO_CARGO,
  KIND_DO_SETOR,
  type LinhaDaFicha,
  porEmail,
} from './consulta.ts'

/**
 * O que esta listagem publica para ordenar.
 *
 * `sector` e `jobTitle` entraram agora: até a migração `0014` eles estavam no
 * `EmployeeDto` e **não tinham coluna**, então publicá-los faria o primeiro
 * clique de cabeçalho virar erro de SQL e ficavam de fora com 400. Agora são
 * coluna de verdade, em `employee_company`, e ordenar por eles ordena por dado.
 *
 * `active` é expressão e não coluna crua — ver `ATIVO`.
 */
export const CAMPOS: MapaDeCampos = {
  name: { coluna: 'e.name', variante: 'text' },
  sector: { coluna: 'setor.name', variante: 'text' },
  jobTitle: { coluna: 'cargo.name', variante: 'text' },
  active: { coluna: '(e.active AND ec.active)', variante: 'boolean' },
}

/**
 * Ativo é a conjunção dos DOIS níveis, e a escolha é do propósito da rota.
 *
 * `employees.active` é o cadastro no grupo (pessoa desligada da organização);
 * `employee_company.active` é o vínculo com ESTA empresa. `EmployeeDto` carrega
 * **um** `active` só — diferente de `EmployeeDetailDto`, que leva `active` e
 * `linkActive` separados e por isso pode mostrar os dois.
 *
 * Tendo um campo só, ele tem de responder à pergunta que a tela faz: *esta pessoa
 * pode ser escolhida como Consultor(a) deste orçamento?* Quem saiu da organização
 * não pode, mesmo com o vínculo antigo ligado. Por isso `AND`, e não `ec.active`
 * sozinho — que ofereceria um demitido no combo.
 */
const ATIVO = '(e.active AND ec.active)'

/**
 * Onde o `q` procura. Só o nome — de propósito.
 *
 * `employees.email` seria o outro candidato, e ficou fora porque o `EmployeeDto`
 * não o devolve: buscar num campo invisível faz a lista responder a um termo que
 * a tela não mostra, e quem olha não tem como saber por que aquela linha apareceu.
 */
const BUSCA_EM = ['e.name'] as const

/**
 * Papel de quem nasce por `POST /api/employees`.
 *
 * O `EmployeeWriteRequest` **não tem `role`** — papel é do vínculo e muda por
 * `/link` —, mas `employee_company.role_id` é `NOT NULL` e o contrato manda criar a
 * pessoa e o vínculo no mesmo passo. Alguém tem de escolher, e a escolha é o
 * menor privilégio: `viewer` deixa a pessoa entrar e ver, e o operador sobe o
 * papel de propósito no `/link`. Herdar `operator-full` seria conceder acesso de
 * escrita a quem só foi cadastrado, e o erro seria invisível — ninguém revisa a
 * permissão que já veio certa por padrão.
 */
const SLUG_DO_PAPEL_INICIAL = 'viewer'

/**
 * O formato de `org_roles.id`, conferido antes de a query sair.
 *
 * Ver `resolverPapel`: sem ele, `roleId` com texto qualquer vira `22P02` no
 * Postgres e o pedido sai **500** — a recusa certa é 400.
 */
const EH_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/**
 * Hash que NENHUMA senha satisfaz.
 *
 * O contrato cria o colaborador sem senha (não há campo para ela em
 * `EmployeeWriteRequest`) e `credentials.password_hash` é `NOT NULL`. Inventar
 * uma senha padrão seria abrir uma conta com credencial conhecida; este
 * sentinela não é hash argon2 válido, então `conferirSenha` devolve `false` para
 * qualquer tentativa — a mesma convenção de "senha inutilizável" do Django.
 *
 * A consequência é honesta e está declarada: **a pessoa é cadastrada e ainda não
 * consegue entrar.** O caminho que lhe dá uma senha (convite ou reset pelo
 * administrador) não existe neste corte do contrato, e fingir que existe seria
 * pior. `must_change_password` fica ligado para que, no dia em que ele existir, a
 * primeira coisa exigida seja trocar a senha.
 *
 * Desde a `0088` ele é gravado no banco de CONTROLE, não aqui — a ficha não tem
 * mais coluna de senha, e essa é a mudança inteira.
 */
const SENHA_INUTILIZAVEL = '!'

type CorpoDoCadastro = {
  name?: string | null
  document?: string | null
  email?: string | null
  phone?: string | null
  photoUrl?: string | null
  active?: boolean | null
}

type CorpoDoVinculo = {
  roleId?: string | null
  sectorId?: string | null
  jobTitleId?: string | null
  hiredAt?: string | null
  dismissedAt?: string | null
  customerFacing?: boolean | null
  active?: boolean | null
}

type LinhaDaLista = {
  id: string
  name: string
  active: boolean
  sector: string | null
  job_title: string | null
  total: string
}

export function rotasDePessoas(): Record<string, RouteHandlerMethod> {
  return {
    ListEmployees: async (req, reply) => {
      const consulta = req.query as PedidoDeLista

      // O recorte é calculado ANTES de olhar a conexão, como nas outras
      // listagens: `sortBy` inválido é 400 mesmo sem empresa ativa, senão o
      // mesmo pedido errado responderia 400 numa sessão e 200 vazio na outra.
      const recorte = recortar(consulta, {
        campos: CAMPOS,
        buscaEm: BUSCA_EM,
        ordemPadrao: 'name',
      })

      // Sem empresa ativa a leitura de LISTA é vazia, não erro — semântica do
      // contrato, e aqui ela é também mecânica: sem empresa não há vínculo, e é
      // do vínculo que a lista parte. Repare que não há conexão aberta neste
      // caminho: a borda nem chega a pegar uma.
      if (req.db === undefined) return reply.send({ rows: [], total: 0 })

      const limite = `$${recorte.valores.length + 1}`
      const deslocamento = `$${recorte.valores.length + 2}`
      const { rows } = await req.db.query<LinhaDaLista>(
        `SELECT count(*) OVER () AS total,
                e.id, e.name, ${ATIVO} AS active,
                setor.name AS sector, cargo.name AS job_title
           FROM employee_company ec
           JOIN employees e ON e.id = ec.employee_id
           LEFT JOIN catalog_lookups setor ON setor.id = ec.sector_id
           LEFT JOIN catalog_lookups cargo ON cargo.id = ec.job_title_id
          WHERE ${recorte.onde}
          ORDER BY ${recorte.ordem}
          LIMIT ${limite} OFFSET ${deslocamento}`,
        [...recorte.valores, recorte.limite, recorte.deslocamento],
      )

      return reply.send({
        rows: rows.map((linha) => ({
          id: linha.id,
          name: linha.name,
          active: linha.active,
          // Nome do lookup, resolvido pelo servidor — a lista mostra "Vendas",
          // não o uuid do setor. `null` quando o vínculo não tem cargo/setor
          // preenchido, que é estado legítimo e não falta de dado.
          sector: linha.sector,
          jobTitle: linha.job_title,
        })),
        // `count(*) OVER ()` some quando a página não tem linha nenhuma — e aí
        // o total é zero mesmo, porque o filtro não achou nada.
        total: Number(rows[0]?.total ?? 0),
      })
    },

    GetEmployee: async (req, reply) => {
      const cliente = exigirEmpresa(req.db)
      const { id } = req.params as { id: string }
      return reply.send(paraDto(await exigirFicha(cliente, id)))
    },

    CreateEmployee: async (req, reply) => {
      const cliente = exigirEmpresa(req.db)
      const corpo = req.body as CorpoDoCadastro
      const empresa = req.empresaAtiva as string

      conferirCadastro(corpo)
      const email = texto(corpo.email) as string
      // Caminho rápido, não a decisão. Quem DECIDE unicidade é
      // `uq_credentials_email_lower`, no controle, porque o e-mail é único na
      // instalação inteira e este banco só conhece uma organização. Esta consulta
      // fica porque pega o caso comum sem escrever nada, e responde igual.
      //
      // 409 e não 400: o pedido está bem formado e o e-mail é a credencial —
      // "já cadastrado" é fato sobre o estado do grupo, não erro de digitação.
      // Sem membro de extensão junto: o contrato só declara `fields` e
      // `existingPartnerId`, e o serializador apaga em silêncio o que inventar.
      if ((await porEmail(cliente, email)) !== null) {
        throw conflito('E-mail já cadastrado no grupo.', TIPO.emailJaCadastrado)
      }

      const ativo = corpo.active ?? true
      const { rows } = await cliente.query<{ id: string }>(
        `INSERT INTO employees (email, name, document, phone, photo_url, active)
         VALUES ($1,$2,$3,$4,$5,$6) RETURNING id`,
        [
          email,
          texto(corpo.name),
          texto(corpo.document),
          texto(corpo.phone),
          texto(corpo.photoUrl),
          // Criar já desativado é estado que a tela não pede, mas o campo é do
          // contrato: `null` no cadastro vira `true`, como em parceiros.
          ativo,
        ],
      )
      const id = rows[0]?.id as string

      // **A segunda metade da pessoa, no banco de CONTROLE.** A ficha acima não
      // tem senha desde a `0088`; quem decide acesso é `credentials`, e é lá que
      // o e-mail é único na instalação inteira.
      //
      // Depois do INSERT da ficha e ANTES do commit da transação do request: a
      // falha comum — e-mail já usado, aqui ou em outra organização — derruba a
      // transação e não deixa meia pessoa deste lado. O resíduo possível é o
      // inverso (credencial gravada, commit falhando depois) e está declarado em
      // `credencial.ts`: sem ficha, não vira acesso nenhum.
      const { criada } = await criarCredencial(req.controle, {
        employeeId: id,
        organizationId: req.session.organizationId,
        email,
        passwordHash: SENHA_INUTILIZAVEL,
        mustChangePassword: true,
        active: ativo,
      })
      if (!criada) {
        throw conflito('E-mail já cadastrado no grupo.', TIPO.emailJaCadastrado)
      }

      // O vínculo nasce junto, e o contrato diz por quê: cadastrar alguém que
      // não trabalha em empresa nenhuma é estado que a tela não sabe mostrar.
      // `tenant_id` vem da SESSÃO, nunca do corpo — empresa por parâmetro seria
      // escrever no vizinho, e o `WITH CHECK` da política recusaria de todo jeito.
      const vinculo = await cliente.query(
        `INSERT INTO employee_company (tenant_id, employee_id, role_id)
         SELECT $1, $2, id FROM org_roles WHERE slug = $3 AND active`,
        [empresa, id, SLUG_DO_PAPEL_INICIAL],
      )
      if (vinculo.rowCount !== 1) {
        // **409 e não 500.** O papel inicial é um template de FÁBRICA, e o
        // contrato define `template` como marca de origem, não como proteção: o
        // admin pode desativar o Visualizador, e nada nas telas de papéis avisa
        // que isso desliga o cadastro de colaborador. Um `Error` cru aqui saía
        // como `Erro interno` e mandava quem cadastra caçar defeito de servidor.
        //
        // 409 é o código que este contrato reserva para "o pedido está bem
        // formado, falta uma escolha" — e a escolha é reativar o papel. Fica em
        // `about:blank` porque o vocabulário de URNs é fechado e é do front;
        // URN própria para isto nasce por PR lá, se a tela quiser tratar o caso.
        throw conflito(
          `O papel inicial "${SLUG_DO_PAPEL_INICIAL}" está desativado. Reative-o para cadastrar colaboradores.`,
        )
      }
      return reply.code(201).send(paraDto(await exigirFicha(cliente, id)))
    },

    UpdateEmployee: async (req, reply) => {
      const cliente = exigirEmpresa(req.db)
      const { id } = req.params as { id: string }
      const corpo = req.body as CorpoDoCadastro

      await exigirFicha(cliente, id)
      conferirCadastro(corpo)
      const email = texto(corpo.email) as string
      const ativo = corpo.active ?? false
      // Caminho rápido dentro desta organização; quem decide é o controle, logo
      // abaixo do UPDATE — ver o cadastro, mesma razão.
      const dono = await porEmail(cliente, email)
      if (dono !== null && dono.id !== id) {
        throw conflito('E-mail já cadastrado no grupo.', TIPO.emailJaCadastrado)
      }

      // `PUT` substitui o registro INTEIRO: campo ausente é campo apagado, e é
      // por isso que o front devolve como veio tudo o que a tela não mostra.
      // **Não toca em `employee_company`** — cargo, setor e papel são do vínculo
      // e mudam por `/link`. Gravar a ficha aqui reescreveria o cargo que a
      // pessoa tem na OUTRA empresa do grupo, que é o defeito que a divisão em
      // dois corpos existe para impedir.
      await cliente.query(
        `UPDATE employees
            SET email = $2, name = $3, document = $4, phone = $5,
                photo_url = $6, active = $7, updated_at = now()
          WHERE id = $1`,
        [
          id,
          email,
          texto(corpo.name),
          texto(corpo.document),
          texto(corpo.phone),
          texto(corpo.photoUrl),
          // `?? false` e não `?? true`: no `PUT` a omissão APAGA, e desativar
          // por omissão é a mesma regra que vale para parceiros.
          ativo,
        ],
      )

      // **A credencial acompanha, e só no que é ACESSO.** O controle não conhece
      // nome, telefone nem foto, e não deve: o que atravessa é o e-mail (que É o
      // login) e a situação (que abre ou fecha a porta). Deixar os dois lados
      // divergirem daria a pessoa desativada na ficha continuando a entrar.
      //
      // `false` aqui é o e-mail novo já pertencendo a outra pessoa da
      // instalação — inclusive de outra organização, que este banco não enxerga.
      // Mesmo 409 do cadastro, e a transação do produto desfaz o UPDATE acima.
      if (!(await atualizarCredencial(req.controle, id, { email, active: ativo }))) {
        throw conflito('E-mail já cadastrado no grupo.', TIPO.emailJaCadastrado)
      }

      return reply.send(paraDto(await exigirFicha(cliente, id)))
    },

    LinkEmployee: async (req, reply) => {
      const cliente = exigirEmpresa(req.db)
      const { id } = req.params as { id: string }
      const corpo = (req.body ?? {}) as CorpoDoVinculo
      const empresa = req.empresaAtiva as string

      const ficha = await exigirFicha(cliente, id)
      if (ficha.tem_vinculo) {
        // Diverge de `LinkPartner`, que REESCREVE o vínculo repetido — e diverge
        // porque o contrato manda: "vínculo já existente é 409". Faz sentido
        // aqui e não lá: o vínculo de parceiro carrega código e prazo, o de
        // colaborador carrega PERMISSÃO, e repetir a criação com um corpo
        // diferente rebaixaria (ou promoveria) alguém sem que a tela tenha
        // pedido isso. Quem quer mudar usa `PUT`.
        throw conflito('Este colaborador já tem vínculo com a empresa ativa.', TIPO.vinculoJaExiste)
      }
      const papelId = await conferirVinculo(cliente, corpo)

      await cliente.query(
        `INSERT INTO employee_company (tenant_id, employee_id, role_id, sector_id, job_title_id,
                                       hired_at, dismissed_at, customer_facing, active)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
        [empresa, id, ...valoresDoVinculo(corpo, papelId, true)],
      )
      // O papel entra no rastro porque este é o evento mais sensível do sistema:
      // é aqui que alguém passa a poder escrever nesta empresa. "Quem deu acesso
      // a quem, e com que poder" é a pergunta que uma auditoria existe para
      // responder, e o `row_id` sozinho não a responde — o papel do vínculo pode
      // ter mudado três vezes desde então.
      auditar(req, { acao: 'link', detalhe: { roleId: papelId } })
      return reply.code(201).send(paraDto(await exigirFicha(cliente, id)))
    },

    UpdateEmployeeLink: async (req, reply) => {
      const cliente = exigirEmpresa(req.db)
      const { id } = req.params as { id: string }
      const corpo = req.body as CorpoDoVinculo

      const ficha = await exigirFicha(cliente, id)
      if (!ficha.tem_vinculo) {
        // 404 e não criação silenciosa: o contrato é explícito. `PUT` que cria o
        // que não existe faria um erro de id virar vínculo novo — alguém ganharia
        // acesso a uma empresa por causa de um uuid digitado errado.
        throw naoEncontrado('Este colaborador não tem vínculo com a empresa ativa.')
      }
      const papelId = await conferirVinculo(cliente, corpo)

      // Sem `WHERE tenant_id`: a política do UPDATE já recorta, e ela tem
      // `WITH CHECK` — a linha não pode nem ser movida para outra empresa.
      await cliente.query(
        `UPDATE employee_company
            SET role_id = $2, sector_id = $3, job_title_id = $4,
                hired_at = $5, dismissed_at = $6, customer_facing = $7,
                active = $8, updated_at = now()
          WHERE employee_id = $1`,
        [id, ...valoresDoVinculo(corpo, papelId, false)],
      )
      // O mesmo do `LinkEmployee`: aqui é onde alguém é promovido ou rebaixado.
      auditar(req, { detalhe: { roleId: papelId } })
      return reply.send(paraDto(await exigirFicha(cliente, id)))
    },
  }
}

/**
 * Detalhe e escrita EXIGEM empresa; listagem não.
 *
 * `req.db` só é `undefined` em rota de domínio quando a sessão não tem empresa
 * ativa — a borda não abre transação nesse caso. Aqui isso vira 409.
 *
 * Repare que `GetEmployee` não declara 409 no contrato, e ainda assim é o que ele
 * responde: a regra é da BORDA e vale para todo detalhe por id, e o contrato
 * omitir um código de erro não é o mesmo que proibi-lo. O alternativo seria
 * devolver 200 com uma ficha sem vínculo nenhum, que mentiria — os campos do
 * vínculo viriam `null` como se a pessoa não trabalhasse aqui, quando a verdade é
 * que ninguém escolheu empresa.
 */
function exigirEmpresa(db: PoolClient | undefined): PoolClient {
  if (db === undefined) throw semEmpresaAtiva()
  return db
}

/** A ficha, ou 404. `null` aqui é "não existe na ORGANIZAÇÃO", não "sem vínculo". */
async function exigirFicha(cliente: PoolClient, id: string): Promise<LinhaDaFicha> {
  const linha = await fichaPorId(cliente, id)
  if (linha === null) throw naoEncontrado('Colaborador não encontrado.')
  return linha
}

/** O nível ORGANIZAÇÃO. Nome e e-mail são obrigatórios; o e-mail é a credencial. */
function conferirCadastro(corpo: CorpoDoCadastro): void {
  const erros: ErroDeCampo[] = []
  if (!texto(corpo.name)) erros.push({ path: 'name', message: 'Informe o nome.' })

  const email = texto(corpo.email)
  if (email === null) {
    // O schema declara `email` anulável, mas `employees.email` é `NOT NULL` e é
    // por ele que a pessoa entra: colaborador sem e-mail é conta sem porta.
    erros.push({ path: 'email', message: 'Informe o e-mail — é por ele que a pessoa entra.' })
  } else if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) {
    erros.push({ path: 'email', message: 'E-mail inválido.' })
  }

  const documento = texto(corpo.document)
  if (documento !== null && !/^\d{11}$/.test(documento)) {
    // CPF, sem máscara. Funcionário não é CNPJ — o legado identifica pessoa por
    // CPF, e é isso que o `EmployeeDetailDto` diz. Quem tira a pontuação do que
    // o operador digitou é o front, na saída.
    erros.push({ path: 'document', message: 'CPF com 11 dígitos, sem pontuação.' })
  }
  if (erros.length > 0) throw camposInvalidos(erros)
}

/**
 * O nível EMPRESA. Papel fechado, lookups do `kind` certo, datas em ordem.
 *
 * Tudo aqui tem contrapartida no banco (CHECK do papel, FK dos lookups, CHECK das
 * datas) e ainda assim é conferido antes: deixar a violação chegar ao Postgres
 * devolveria **500**, e o operador precisa saber QUAL campo está errado — isso é
 * `fields[]`, ao lado do controle. O banco é a rede por baixo, para o que não
 * passa por aqui.
 */
async function conferirVinculo(cliente: PoolClient, corpo: CorpoDoVinculo): Promise<string> {
  const erros: ErroDeCampo[] = []
  const papelId = await resolverPapel(cliente, corpo)

  const admissao = conferirData(corpo.hiredAt, 'hiredAt', erros)
  const demissao = conferirData(corpo.dismissedAt, 'dismissedAt', erros)
  if (admissao !== null && demissao !== null && demissao < admissao) {
    erros.push({ path: 'dismissedAt', message: 'A demissão não pode ser antes da admissão.' })
  }

  // Os dois lookups em paralelo: são duas idas ao banco independentes, e
  // encadeá-las dobraria a latência da escrita por nada.
  const [setorOk, cargoOk] = await Promise.all([
    conferirLookup(cliente, corpo.sectorId, KIND_DO_SETOR),
    conferirLookup(cliente, corpo.jobTitleId, KIND_DO_CARGO),
  ])
  if (!setorOk) erros.push({ path: 'sectorId', message: 'Setor não encontrado.' })
  if (!cargoOk) erros.push({ path: 'jobTitleId', message: 'Cargo não encontrado.' })

  if (erros.length > 0) throw camposInvalidos(erros)
  return papelId
}

/**
 * O papel do vínculo — e desde a fase 3 da api#84, o ÚNICO caminho até ele.
 *
 * Havia um segundo: `role`, o slug dos cinco papéis da escala fechada, aceito
 * enquanto o vínculo ainda podia guardar texto. Ele saiu do contrato junto com a
 * escala, e **o slug não serviria de referência mesmo que ficasse**: `PUT
 * /api/roles/{id}` deixa o admin renomear o papel, e uma chave que a tela
 * reescreve não identifica linha nenhuma. Era exatamente por isso que a `0054`
 * trocou a coluna do vínculo por `role_id`.
 *
 * **As duas recusas são de tipos diferentes de propósito.** Ausência é
 * `campos-invalidos` com `fields[].path`, porque a tela tem onde pintar o erro —
 * o combo em branco. Papel que não existe ou está inativo é `papel-invalido`,
 * porque o campo veio preenchido e quem está velho é o combo: a saída é
 * recarregar a lista, não digitar de novo. Duas saídas diferentes, dois `type`.
 */
async function resolverPapel(cliente: PoolClient, corpo: CorpoDoVinculo): Promise<string> {
  const roleId = texto(corpo.roleId)
  if (roleId === null) {
    throw camposInvalidos([{ path: 'roleId', message: 'Informe o papel.' }])
  }
  // `uuid` conferido AQUI e não só pelo schema: `org_roles.id` é `uuid`, e texto
  // que não é uuid faz o Postgres levantar `22P02` — que sai **500**, não 400.
  // O contrato declara o formato e o glue o valida, mas a rede por baixo custa
  // uma expressão regular e transforma um 500 em `papel-invalido`.
  if (!EH_UUID.test(roleId)) {
    throw pedidoInvalido('O papel informado não existe ou está inativo.', TIPO.papelInvalido)
  }

  const { rows } = await cliente.query<{ id: string }>(
    'SELECT id FROM org_roles WHERE id = $1 AND active',
    [roleId],
  )
  const id = rows[0]?.id
  if (!id) {
    throw pedidoInvalido('O papel informado não existe ou está inativo.', TIPO.papelInvalido)
  }
  return id
}

/** `null` é ausência legítima e passa; id preenchido tem de ser do `kind` certo. */
async function conferirLookup(
  cliente: PoolClient,
  id: string | null | undefined,
  kind: string,
): Promise<boolean> {
  const valor = texto(id)
  if (valor === null) return true
  return ehLookupDoKind(cliente, valor, kind)
}

/**
 * `YYYY-MM-DD`. Devolve a string quando ela vale, `null` quando não.
 *
 * **Quem recusa `"31/12/2026"` é o SCHEMA, não isto:** o contrato declara
 * `format: date` e o ajv do Fastify valida `format` por padrão, então a data
 * torta já saiu como 400 antes de o handler existir — do mesmo jeito que todo o
 * resto da validação de forma neste servidor, que ninguém escreve à mão.
 *
 * O que sobra para cá é o que o schema NÃO sabe: a ordem entre as duas datas.
 * A conferência de forma continua porque é ela que garante a comparação de texto
 * logo abaixo — `YYYY-MM-DD` ordena em texto igual ao que ordena em data, e só
 * ordena assim se for mesmo `YYYY-MM-DD`.
 */
function conferirData(
  valor: string | null | undefined,
  caminho: string,
  erros: ErroDeCampo[],
): string | null {
  const bruto = texto(valor)
  if (bruto === null) return null
  if (!/^\d{4}-\d{2}-\d{2}$/.test(bruto) || Number.isNaN(Date.parse(bruto))) {
    erros.push({ path: caminho, message: 'Data no formato AAAA-MM-DD.' })
    return null
  }
  return bruto
}

/**
 * Os valores do vínculo, na ordem das duas consultas.
 *
 * `criando` decide só o padrão de `active`: vínculo novo nasce ligado, e no `PUT`
 * a omissão APAGA — a mesma assimetria de `CreatePartner`/`UpdatePartner`.
 */
function valoresDoVinculo(corpo: CorpoDoVinculo, papelId: string, criando: boolean): unknown[] {
  return [
    papelId,
    texto(corpo.sectorId),
    texto(corpo.jobTitleId),
    texto(corpo.hiredAt),
    texto(corpo.dismissedAt),
    corpo.customerFacing ?? false,
    corpo.active ?? criando,
  ]
}

/**
 * String em branco vira `null`.
 *
 * O formulário manda `''` no campo que o operador limpou, e `''` guardado num
 * `document` faria o CHECK de CPF reprovar com 500 em vez de gravar "não
 * informado", que é o que o operador quis dizer.
 */
function texto(valor: string | null | undefined): string | null {
  const limpo = valor?.trim()
  return limpo ? limpo : null
}

function paraDto(linha: LinhaDaFicha): Record<string, unknown> {
  return {
    id: linha.id,
    name: linha.name,
    document: linha.document,
    email: linha.email,
    phone: linha.phone,
    photoUrl: linha.photo_url,
    // Da ORGANIZAÇÃO: desligar aqui tira a pessoa de todas as empresas do grupo.
    active: linha.active,
    // Daqui para baixo é o VÍNCULO com a empresa ativa. Tudo `null` junto quando
    // não há vínculo — e é resposta 200, não 404: a pessoa existe, só não
    // trabalha aqui. É o que o `EmployeeDetailDto` manda.
    //
    // `role: null` saiu daqui na fase 3 da #84. Ele era código morto DUAS vezes:
    // o serializador do Fastify apaga em silêncio o que não está no schema, e o
    // schema perdeu o campo na web#350 — mas antes disso ele já respondia `null`
    // em todo caso, porque a `0054` dropou a coluna que o alimentava. Campo que
    // só sabe responder `null` ensina a tela a tratar um caso que não existe.
    roleId: linha.role_id,
    roleName: linha.role_name,
    sectorId: linha.sector_id,
    sector: linha.sector_name,
    jobTitleId: linha.job_title_id,
    jobTitle: linha.job_title_name,
    hiredAt: linha.hired_at,
    dismissedAt: linha.dismissed_at,
    customerFacing: linha.customer_facing,
    linkActive: linha.link_active,
  }
}
