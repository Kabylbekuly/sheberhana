// Предохранитель очереди проекта (журнал помех № 11): запись есть — сработал. Две задачи подряд упали на одном
// техническом сбое (подготовка копии, запуск движка и т. п.): исполнители проекта не берут новых задач, автоплей
// стоит, владельцу — один пункт «Ждёт меня». cause — причина без имён задач и чисел, по ней сравниваются сбои;
// reason — текст последней паузы; tasks — задачи, упавшие с этой причиной (JSON-массив id).
export const sql = `CREATE TABLE project_fuse (
  project_id INTEGER PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE,
  cause TEXT NOT NULL,
  reason TEXT NOT NULL,
  tasks TEXT NOT NULL DEFAULT '[]',
  tripped TEXT NOT NULL -- YYYY-MM-DD HH:MM:SS
);`;
