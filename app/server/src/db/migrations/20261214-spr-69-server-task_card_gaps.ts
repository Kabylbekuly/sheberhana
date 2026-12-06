// Быстрые списки задач (журнал помех № 15): списки читали тела всех задач (3,4 млн символов на 693 задачи) только ради
// отметки «карточка не заполнена» — 70 мс из 70 на каждый список, под нагрузкой — секунды. Часть отметки по телу
// (cardBodyGaps: пробелы «Цели» и «Что сделать», "" — всё заполнено) теперь хранится в задаче и считается при записи
// тела (db/tasks.ts). NULL — не посчитана: старые задачи заполняет openDb, а тело, изменённое мимо db/tasks.ts
// (миграцией, руками), сбрасывает отметку триггером — список досчитает её по телу этой задачи.
export const sql = `ALTER TABLE tasks ADD COLUMN card_gaps TEXT;
CREATE TRIGGER tasks_card_gaps_reset AFTER UPDATE OF body ON tasks
WHEN NEW.body IS NOT OLD.body
BEGIN
  UPDATE tasks SET card_gaps = NULL WHERE project_id = NEW.project_id AND id = NEW.id;
END;`;
