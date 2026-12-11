# Sheberhana

[![CI](https://github.com/Kabylbekuly/sheberhana/actions/workflows/ci.yml/badge.svg)](https://github.com/Kabylbekuly/sheberhana/actions/workflows/ci.yml)

### → [kabylbekuly.github.io/sheberhana/ru](https://kabylbekuly.github.io/sheberhana/ru/) — что это, как устроено, все подробности
### → [Живое демо](https://kabylbekuly.github.io/sheberhana/demo/) — настоящий интерфейс в браузере на выдуманном проекте; ничего не сохраняется

[English version](README.md)

Sheberhana — одна панель задач на все ваши проекты, и работает она на вашем Mac. Задачи ставятся на доске, агенты
Claude Code берут их по одной, каждый в своей ветке, рабочей копии и песочнице; готовое проверяется и вливается в main
по очереди. Вы отвечаете на вопросы агентов и утверждаете. *Шеберхана* — по-казахски «мастерская».

![Доска демо-проекта: новые задачи ждут зависимостей, одна в работе, одна на паузе с вопросом, шесть готовы](site/img/board.jpg)

## Быстрый старт

Нужны macOS, Node.js 24+, git и [Claude Code](https://claude.com/claude-code) CLI, в котором выполнен вход.

<!-- npx-after-publish -->
```bash
git clone https://github.com/Kabylbekuly/sheberhana.git
cd sheberhana/app
npm link
sheberhana install
```

`sheberhana install` проверит машину, поставит и запустит локальный сервис и откроет доску в браузере. На пустой главной
кнопка «Попробовать на демо-проекте» за несколько минут покажет весь путь — задача, агент, проверка, влито.

<!-- npx-after-publish -->
Дальше: `sheberhana status`, `sheberhana open`, `sheberhana update`, `sheberhana doctor`. Все команды, Telegram, оценка
Jev, где лежат данные и документы — [на сайте](https://kabylbekuly.github.io/sheberhana/ru/#install).

## Участие

- [CONTRIBUTING.md](CONTRIBUTING.md) — как предложить правку (по-английски; задачи и PR можно писать и по-русски);
- [SECURITY.md](SECURITY.md) — как сообщить об уязвимости;
- [LICENSE](LICENSE) — MIT.
