# Translating the interface

The site is written in Russian, and the Russian string itself is the translation key. `t("Доска")` returns
«Доска» in Russian and the English translation in English, or the Russian string again if there is no translation
yet. So an untranslated place never breaks, and the interface can be translated one screen at a time.

The language is picked once, before the first render: `?lang=en` in the address, then the saved choice, then the
browser's languages (people who read Russian get Russian, everyone else English). It can be switched in the theme menu
next to the logo; switching reloads the page.

## How to translate a screen

1. Find the Russian strings that users see in the screen's files (`app/web/src/pages/<screen>/`):
   labels, buttons, headings, empty states, tooltips, `aria-label`s, toasts. Code comments, test names, log lines,
   server messages and user data stay as they are.
2. Wrap each one with the helpers from `app/web/src/i18n/index.ts`:

   ```tsx
   import { plural, t, tNodes } from "@/i18n";

   <h2>{t("Ждёт меня")}</h2>
   t("{n} мин назад", { n: 5 })                       // placeholders: {name}
   t("Вид", "topic")                                  // homonym context (or t("Вид", vars, "topic"))
   `${n} ${plural(n, "задача", "задачи", "задач")}`   // Russian has three forms, English two
   tNodes("Откройте {link} и войдите", { link: <a href={url}>{t("ссылку")}</a> })
   ```

   Keep the whole phrase in one key, not pieces glued together: word order differs between languages.
   `t()` is a plain function, so it also works in module-level constants.
   When the same Russian word has different meanings in different places (e.g. «Вид» = *View* on the board, *Type*
   in a topic form), pass a short lowercase ASCII context: `t("Вид", "topic")`, `t("Вид", vars, "topic")`, or
   `tNodes(text, nodes, "topic")`, and add `"Вид|topic": "Type"` to the dictionary. Russian output stays «Вид»;
   if the contextual key is missing in English, it falls back to Russian rather than the uncontextual translation.
3. Add the translations to `app/web/src/i18n/en/<screen>.ts` (one file per screen; files are picked up automatically):

   ```ts
   import type { Dict } from "../index.ts";

   export default {
     "Ждёт меня": "Waiting for me",
     "{n} мин назад": "{n} min ago",
     "Вид|topic": "Type",
     "задача|задачи|задач": "task|tasks",
     "Откройте {link} и войдите": "Open {link} and sign in",
   } satisfies Dict;
   ```

4. Check:
   - the Russian output must not change: the screen's existing tests have to pass untouched;
   - `npm run typecheck` in `app/` (it also catches a local variable named `t` that hides the import, which
     happens a lot with `tasks.map((t) => …)`; rename the variable);
   - `cd app/web && npx vitest run src/i18n src/pages/<screen>`;
   - open the screen with `?lang=en` and read it through.

## Words

One concept, one word (the Russian side is in [GLOSSARY.md](GLOSSARY.md)):

| Russian | English |
| --- | --- |
| Доска | Board |
| Задача | Task |
| Исполнитель (running process) | Runner |
| Агент (role + model + instructions) | Agent |
| Закрыть (a task) | Close |
| Готово | Done |
| Влить / влито | Merge / merged |
| Слияние | Merging |
| Ждёт меня | Waiting for me |
| Расход | Spending |
| Линза | Lens |
| Автоплей | Autoplay |
| Черновик / Новые / В работе / На проверке / На паузе / Архив | Draft / New / In progress / In review / On hold / Archive |

Use sentence case, plain verbs on buttons («Влить» → "Merge", not "Submit"), and keep it short: Russian strings
are often longer than the English ones, never the other way round.
