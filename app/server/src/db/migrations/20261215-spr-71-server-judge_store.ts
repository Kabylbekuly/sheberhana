// Автопилот-судья (SPR-71): флаг «решать вопросы исполнителей» у проекта (по умолчанию включён для всех проектов,
// независимо от enabled автопилота) и структурированная запись судьи в журнале решений (JSON, NULL — не судья).
export const sql = `ALTER TABLE project_autopilot ADD COLUMN judge_questions INTEGER NOT NULL DEFAULT 1 CHECK (judge_questions IN (0, 1));
ALTER TABLE autopilot_actions ADD COLUMN judge TEXT;`;
