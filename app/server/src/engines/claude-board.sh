#!/usr/bin/env bash
# Доска для модели в движке claude: прежние команды sheber (note, hold, done, approve, reject), ask, expand-scope и discover.
# Сервис кладёт этот скрипт рядом с файлом задачи под именем sheber; адрес и токен — только в окружении
# процесса claude (SHEBER_BOARD_URL, SHEBER_BOARD_TOKEN), токен уходит в curl через stdin, а не аргументом.
# Права ролей проверяет сервис: скрипт только передаёт команду.
#
#   sheber note <ID> <имя> "текст"      sheber hold <ID> "причина"      sheber done <ID>
#   sheber ask <ID> "вопрос" ["вариант 1" … до 4]
#   sheber expand-scope <путь> --reason "причина"
#   sheber discover "<заголовок>" --scope <пути> --body "описание"
#   sheber search "запрос" [--limit N]
#   sheber approve <ID> <имя> ["текст"] [звёзды 1–5]   sheber reject <ID> <имя> "замечания"
#
# ask уходит на доску командой hold со служебным текстом: строка-метка \x1esheber-ask, строка вопроса,
# по строке на вариант (переводы строк внутри аргументов — пробелами). Разбирает его core/board.ts (parseAsk).
set -u

usage() {
  echo "команды: note <ID> <имя> \"текст\" | hold <ID> \"причина\" | ask <ID> \"вопрос\" [\"вариант\" … до 4] | expand-scope <путь> --reason \"причина\" | discover \"<заголовок>\" --scope <пути> --body \"…\" | search \"запрос\" [--limit N] | done <ID> | approve <ID> <имя> [\"текст\"] [звёзды 1-5] | reject <ID> <имя> \"замечания\"" >&2
  exit 2
}

[ -n "${SHEBER_BOARD_URL:-}" ] && [ -n "${SHEBER_BOARD_TOKEN:-}" ] || { echo "sheber: доска недоступна (нет SHEBER_BOARD_URL/SHEBER_BOARD_TOKEN)" >&2; exit 2; }

cmd="${1:-}"; id="${2:-}"; agent=""; text=""; stars=""; scope_path=""; scope=""; body=""; priority=""; limit=""; area=""; send="$cmd"
case "$cmd" in
  note|reject) [ $# -ge 4 ] || usage; agent="$3"; text="$4" ;;
  approve)     [ $# -ge 3 ] || usage; agent="$3"; text="${4:-}"; stars="${5:-}"
               # «sheber approve ID имя 4» — одни звёзды, без текста
               if [ $# -eq 4 ] && [[ "$text" =~ ^[1-5]$ ]]; then stars="$text"; text=""; fi ;;
  hold)        [ $# -ge 3 ] || usage; text="$3" ;;
  ask)         [ $# -ge 3 ] || usage
               [ $# -le 7 ] || { echo "sheber ask: вариантов не больше 4" >&2; exit 2; }
               q="${3//$'\n'/ }"
               [ -n "${q// /}" ] || { echo "sheber ask: нужен вопрос" >&2; exit 2; }
               text=$'\x1e'"sheber-ask"$'\n'"$q"
               for opt in "${@:4}"; do text+=$'\n'"${opt//$'\n'/ }"; done
               send="hold" ;;
  expand-scope)
               shift
               id=""; p1=""; p2=""; pn=0
               while [ $# -gt 0 ]; do
                 case "$1" in
                   --reason)
                     [ $# -ge 2 ] || { echo 'sheber expand-scope: после --reason нужна причина' >&2; exit 2; }
                     text="$2"; shift 2 ;;
                   --reason=*)
                     text="${1#--reason=}"; shift ;;
                   -*)
                     echo "sheber expand-scope: неизвестный флаг $1" >&2; exit 2 ;;
                   *)
                     pn=$((pn + 1))
                     if [ "$pn" -eq 1 ]; then p1="$1"
                     elif [ "$pn" -eq 2 ]; then p2="$1"
                     else usage; fi
                     shift ;;
                 esac
               done
               if [ "$pn" -eq 2 ] && [[ "$p1" =~ ^SPR-[0-9]+-[A-Z]+-[A-Z0-9_]+$ ]]; then
                 id="$p1"; scope_path="$p2"
               elif [ "$pn" -eq 1 ]; then
                 scope_path="$p1"
               else
                 usage
               fi
               [ -n "$scope_path" ] || usage
               [ -n "${text//[[:space:]]/}" ] || { echo 'sheber expand-scope: нужна причина (--reason "…")' >&2; exit 2; } ;;
  discover)
               shift
               id=""; p1=""; p2=""; pn=0
               while [ $# -gt 0 ]; do
                 case "$1" in
                   --scope)
                     [ $# -ge 2 ] || { echo 'sheber discover: после --scope нужны пути' >&2; exit 2; }
                     if [ -n "$scope" ]; then scope="$scope,$2"; else scope="$2"; fi
                     shift 2 ;;
                   --scope=*)
                     val="${1#--scope=}"
                     if [ -n "$scope" ]; then scope="$scope,$val"; else scope="$val"; fi
                     shift ;;
                   --body)
                     [ $# -ge 2 ] || { echo 'sheber discover: после --body нужен текст' >&2; exit 2; }
                     body="$2"; shift 2 ;;
                   --body=*)
                     body="${1#--body=}"; shift ;;
                   --priority)
                     [ $# -ge 2 ] || { echo 'sheber discover: после --priority нужен приоритет (P0..P3)' >&2; exit 2; }
                     priority="$2"; shift 2 ;;
                   --priority=*)
                     priority="${1#--priority=}"; shift ;;
                   --area)
                     [ $# -ge 2 ] || { echo 'sheber discover: после --area нужна область' >&2; exit 2; }
                     area="$2"; shift 2 ;;
                   --area=*)
                     area="${1#--area=}"; shift ;;
                   -*)
                     echo "sheber discover: неизвестный флаг $1" >&2; exit 2 ;;
                   *)
                     pn=$((pn + 1))
                     if [ "$pn" -eq 1 ]; then p1="$1"
                     elif [ "$pn" -eq 2 ]; then p2="$1"
                     else usage; fi
                     shift ;;
                 esac
               done
               if [ "$pn" -eq 2 ] && [[ "$p1" =~ ^SPR-[0-9]+-[A-Z]+-[A-Z0-9_]+$ ]]; then
                 id="$p1"; text="$p2"
               elif [ "$pn" -eq 1 ]; then
                 text="$p1"
               else
                 usage
               fi
               [ -n "${text//[[:space:]]/}" ] || { echo 'sheber discover: нужен заголовок задачи' >&2; exit 2; } ;;
  search)
               shift
               id=""; pn=0
               while [ $# -gt 0 ]; do
                 case "$1" in
                   --limit)
                     [ $# -ge 2 ] || { echo 'sheber search: после --limit нужно число' >&2; exit 2; }
                     limit="$2"; shift 2 ;;
                   --limit=*)
                     limit="${1#--limit=}"; shift ;;
                   -*)
                     echo "sheber search: неизвестный флаг $1" >&2; exit 2 ;;
                   *)
                     pn=$((pn + 1))
                     if [ "$pn" -eq 1 ]; then text="$1"; else usage; fi
                     shift ;;
                 esac
               done
               [ -n "${text//[[:space:]]/}" ] || { echo 'sheber search: нужен запрос, например: sheber search "слова из задачи"' >&2; exit 2; }
               if [ -n "$limit" ] && ! [[ "$limit" =~ ^[0-9]+$ ]]; then echo 'sheber search: --limit — целое число' >&2; exit 2; fi ;;
  done)        [ $# -ge 2 ] || usage ;;
  *) usage ;;
esac

out="$(printf 'Authorization: Bearer %s\n' "$SHEBER_BOARD_TOKEN" | curl -sS -H @- -w '\n%{http_code}' \
  --data-urlencode "cmd=$send" --data-urlencode "id=$id" --data-urlencode "agent=$agent" --data-urlencode "text=$text" \
  --data-urlencode "stars=$stars" --data-urlencode "path=$scope_path" --data-urlencode "scope=$scope" \
  --data-urlencode "body=$body" --data-urlencode "priority=$priority" --data-urlencode "limit=$limit" --data-urlencode "area=$area" \
  "$SHEBER_BOARD_URL")" || { echo "sheber: доска не ответила" >&2; exit 1; }
code="${out##*$'\n'}"
if [ "$cmd" = ask ] && [ "$code" = 200 ]; then
  echo "$id → hold: вопрос владельцу задан, ждите ответа"
else
  printf '%s\n' "${out%$'\n'*}"
fi
[ "$code" = 200 ]
