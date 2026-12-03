// предпросмотр задачи: JSON {command, url_path?}; NULL — не настроен (старые проекты читаются без правок)
export const sql = `ALTER TABLE projects ADD COLUMN preview TEXT;`;
