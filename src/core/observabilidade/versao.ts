/**
 * A identidade do binário que está respondendo.
 *
 * A primeira pergunta de todo incidente é *qual código está no ar* — e hoje ela
 * se responde abrindo SSH na VM e conferindo o `git log` de `/opt/cabinet`. Isso
 * mede o REPOSITÓRIO, não o processo: `git pull` sem `up -d --build` deixa os
 * dois discordando, e a discordância é exatamente o estado em que alguém acha
 * que corrigiu um defeito que continua no ar.
 *
 * Por isso o carimbo entra na IMAGEM, em tempo de build (`ARG` → `ENV` no
 * `deploy/Dockerfile`), e não numa variável do `.env` da VM. Variável de runtime
 * pode ser editada sem trocar uma linha de código: ela responderia o que alguém
 * escreveu, não o que está rodando. A imagem é a versão.
 *
 * `desconhecido` é resposta legítima e DELIBERADA — significa "esta imagem foi
 * construída sem carimbo", que é uma informação útil (alguém rodou
 * `docker compose build` na mão em vez de `deploy/atualizar.sh`). O que não pode
 * acontecer é o campo sumir: ausência viraria "não sei" e "não me disseram" no
 * mesmo balde, e são coisas diferentes — a segunda é um servidor velho, de antes
 * de este campo existir.
 */

/** O que sai quando a imagem não foi carimbada. Nunca string vazia, nunca ausente. */
export const SEM_CARIMBO = 'desconhecido'

function carimbo(nome: string): string {
  const bruto = process.env[nome]?.trim()
  return bruto === undefined || bruto === '' ? SEM_CARIMBO : bruto
}

/** `git describe` do commit publicado — ex.: `v0.3.1-12-g844b360`. */
export const VERSAO = carimbo('CABINET_VERSAO')

/** O SHA curto do commit publicado. É o que casa o que está no ar com o GitHub. */
export const COMMIT = carimbo('CABINET_COMMIT')
