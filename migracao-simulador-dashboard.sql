-- Dashboard de ofertas (2026-12): status do funil + resumo da oferta em cada simulação salva.
-- Rodar uma vez: npx wrangler d1 execute maia-simulador-db --remote --file=migracao-simulador-dashboard.sql
ALTER TABLE simulacoes ADD COLUMN status TEXT NOT NULL DEFAULT 'rascunho'; -- rascunho | enviada | negociacao | ganha | perdida
ALTER TABLE simulacoes ADD COLUMN status_em INTEGER;                       -- epoch ms da última mudança de status
ALTER TABLE simulacoes ADD COLUMN resumo TEXT;                             -- JSON: codigo, investimento, economiaAnual, paybackMeses, potencia...
ALTER TABLE simulacoes ADD COLUMN notas TEXT;                              -- anotações do comercial (follow-up, motivo da perda...)
CREATE INDEX IF NOT EXISTS idx_simulacoes_status ON simulacoes(status);
