import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    environment: 'node',
    include: ['tests/**/*.test.ts'],
    // Testcontainers sobe um Postgres real. O primeiro `pull` da imagem em máquina
    // limpa é o que estoura qualquer timeout de biblioteca — daí a folga no hook.
    testTimeout: 60_000,
    hookTimeout: 300_000,
    // Um container por arquivo de teste; rodar arquivos em paralelo multiplicaria
    // containers sem ganho nenhum numa suíte dominada por I/O de banco.
    fileParallelism: false,
  },
})
