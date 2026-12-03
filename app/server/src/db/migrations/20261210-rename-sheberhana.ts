// Переименование qjira → Sheberhana: команда доски агента теперь `sheber`, а не `qj`.
// Старые записи переводятся на новые имена, чтобы код читал их как раньше:
// - автор служебных событий доски (task_events.who = 'qj', по нему event-kind.ts узнаёт автопаузу);
// - якоря рабочих документов `<!--qj:KEY-->` → `<!--sheber:KEY-->` (shared/src/work-doc.ts) в текущих страницах,
//   их версиях и предложениях правок.
export const sql = `
UPDATE task_events SET who = 'sheber' WHERE who = 'qj';
UPDATE kb_pages SET body = replace(body, '<!--qj:', '<!--sheber:') WHERE body LIKE '%<!--qj:%';
UPDATE kb_versions SET body = replace(body, '<!--qj:', '<!--sheber:') WHERE body LIKE '%<!--qj:%';
UPDATE kb_proposals SET body = replace(body, '<!--qj:', '<!--sheber:') WHERE body LIKE '%<!--qj:%';
`;
