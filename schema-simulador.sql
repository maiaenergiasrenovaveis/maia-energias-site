DROP TABLE IF EXISTS simulacoes;

CREATE TABLE simulacoes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  tipo TEXT NOT NULL,              -- 'solar' | 'bess' | 'migracao' | 'carregador' | 'tarifaria'
  cliente TEXT,
  criado_em INTEGER NOT NULL,      -- epoch ms
  atualizado_em INTEGER NOT NULL,  -- epoch ms
  dados TEXT NOT NULL,             -- JSON: todos os campos de entrada do formulário
  status TEXT NOT NULL DEFAULT 'rascunho', -- rascunho | enviada | negociacao | ganha | perdida
  status_em INTEGER,               -- epoch ms da última mudança de status
  resumo TEXT,                     -- JSON: resumo da oferta para o dashboard
  notas TEXT                       -- anotações do comercial
);

CREATE INDEX idx_simulacoes_tipo ON simulacoes(tipo);
CREATE INDEX idx_simulacoes_criado ON simulacoes(criado_em);
CREATE INDEX idx_simulacoes_status ON simulacoes(status);
