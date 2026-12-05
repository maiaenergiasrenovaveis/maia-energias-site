// Campos do histórico de demanda medida do painel "Migração tarifária" (t-h-{m,p,f}-0..11).
export const MESES_HISTORICO = 12;
export const celula = (tipo, linha) => `t-h-${tipo}-${linha}`;

/** Só as linhas com alguma demanda; ponta e fora ponta ficam como texto ("" = não informada). */
export function lerHistorico($) {
  const linhas = [];
  for (let i = 0; i < MESES_HISTORICO; i++) {
    const ponta = $(celula("p", i)).value.trim();
    const fora = $(celula("f", i)).value.trim();
    if (ponta !== "" || fora !== "") linhas.push({ linha: i + 1, mes: $(celula("m", i)).value.trim(), ponta, fora });
  }
  return linhas;
}

export function limparHistorico($) {
  for (let i = 0; i < MESES_HISTORICO; i++)
    for (const tipo of ["m", "p", "f"]) {
      const el = $(celula(tipo, i));
      el.value = "";
      delete el.dataset.scan;
    }
}
