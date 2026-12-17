#!/usr/bin/env bash
# Сборка и публикация сайта в ветку-артефакт, откуда его забирает VPS.
#
#   ./scripts/publish-dist.sh
#
# Скрипт собирает САМ, с боевыми переменными окружения. Так сделано не для
# удобства: 18.08.2026 сборка публиковалась вручную командой
# `VITE_HASH_ROUTER=1 npm run build`, без VITE_PAY_PROVIDER — и на боевом
# сайте оплата уехала в тестовый режим (PROVIDER по умолчанию «mock»,
# см. src/lib/payments.js). До переезда эти переменные задавал workflow
# GitHub Pages, и забыть их было невозможно. Теперь они здесь.
#
# Ветка deploy/nalog-servis-dist содержит ТОЛЬКО содержимое dist/ — никакого
# исходного кода и никакой истории: сервер клонирует её с --depth 1 и
# раскладывает в веб-корень (см. deploy/nalog-servis-pull.sh). Ветка
# перезаписывается на каждой публикации, история сборок в ней не нужна.
set -euo pipefail

BRANCH=deploy/nalog-servis-dist
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
WORK=$(mktemp -d)
trap 'rm -rf "$WORK"' EXIT

cd "$ROOT"

# Форматный контроль обязателен перед публикацией: не отправляем на сервер
# XML, который ЛК ФНС отвергнет по XSD.
echo "==> XSD-проверка XML ФНС"
npm run validate:xml

# Списки страниц в App.jsx и src/data/routes.js обязаны совпадать: по второму
# строится пререндер и карта сайта, и забытый там маршрут станет для человека
# страницей «не найдено».
echo "==> сверка списка страниц"
node scripts/check-routes.mjs

# Правки nginx едут этим же артефактом (deploy/nginx.d → _server/nginx.d) и
# применяются сервером без нашего участия. Единственное место, где ошибку в
# них ещё можно поймать, — здесь: проверка прогоняет сам серверный
# применятель на копии боевого конфига и требует, чтобы он отказался от
# заведомо плохих правок.
echo "==> правки nginx"
python3 scripts/check-nginx-patches.py

echo "==> сборка (боевая конфигурация)"
# БЕЗ VITE_HASH_ROUTER: с 24.09.2026 боевой сайт живёт на чистых URL, хеш
# остаётся только на резервной площадке GitHub Pages (deploy-pages.yml), где
# нет серверного SPA-фолбэка. Старые «#/»-ссылки разбирает шим, встроенный
# первым тегом в <head> (scripts/hash-url-shim.js).
VITE_PAY_PROVIDER=yookassa npm run build

echo "==> пререндер страниц"
node scripts/prerender.mjs
node scripts/check-prerender.mjs

# Внутренние ссылки: ни одной в никуда (после этапа C это честный 404) и ни
# одной индексируемой страницы без входящих — /deklaraciya/instrukciya прожила
# так полгода, её не видел никто, кроме sitemap.xml.
echo "==> внутренние ссылки"
node scripts/check-links.mjs

echo "==> старые ссылки с решёткой"
node scripts/check-shim.mjs

# Боевой путь оплаты целиком: уход на ЮKassa, возврат по адресу
# «/?order=…#/deklaraciya/anketa», поллинг статуса и АВТОМАТИЧЕСКОЕ открытие
# документов. Проверка идёт по уже собранному боевому dist, а все запросы к
# Supabase перехватываются — реальных заказов не создаётся (см. страховку в
# начале скрипта проверки). Именно этот путь приносит деньги, и до 15.10.2026
# его не проверял никто.
echo "==> боевой путь оплаты (ЮKassa + поллинг)"
node scripts/check-yookassa-flow.mjs

# Кнопка оператора «Очистить анкету»: видна только оператору и не оставляет
# данных прошлого клиента. Проверка дешёвая (идёт по уже собранному dist), а
# цена поломки — чужие ФИО и паспорт в чужой декларации.
echo "==> очистка анкеты оператором"
node scripts/check-operator-wipe.mjs

# Страховка от повторения инцидента: боевая сборка обязана уметь ходить
# в create-payment. Если её там нет — публиковать нечего.
if ! grep -rq "create-payment" "$ROOT/dist/assets"; then
    echo "ОШИБКА: в сборке нет вызова create-payment — оплата собралась в тестовом режиме" >&2
    exit 1
fi

# Три признака того, что уезжает именно то, что задумано.
if ! grep -q "<h1" "$ROOT/dist/index.html"; then
    echo "ОШИБКА: в главной нет <h1> — пререндер не отработал, краулер увидит пустую страницу" >&2
    exit 1
fi
# Маркер ищем ровно тот, что есть в собранном файле: шим встраивается как
# есть, без минификации (см. плагин в vite.config.js). Прежняя проверка искала
# «location.hash.indexOf» — такой строки в сборке нет никогда, потому что в
# шиме хеш сначала кладётся в переменную. Первая же настоящая выкладка
# упёрлась бы в эту ошибку при полностью исправной сборке.
if ! grep -q 'indexOf("#/")' "$ROOT/dist/index.html"; then
    echo "ОШИБКА: в сборке нет шима старых ссылок — 109 объявлений Директа уедут в никуда" >&2
    exit 1
fi
test -s "$ROOT/dist/sitemap.xml" || { echo "ОШИБКА: пустой sitemap.xml" >&2; exit 1; }
test -s "$ROOT/dist/404.html"   || { echo "ОШИБКА: нет dist/404.html" >&2; exit 1; }

SRC_HEAD=$(git -C "$ROOT" rev-parse --short HEAD)
REMOTE=$(git -C "$ROOT" remote get-url origin)
cp -r "$ROOT/dist/." "$WORK/"

# Серверная часть артефакта: правки nginx. В веб-корень не попадёт — скрипт
# выкладки исключает _server из rsync (deploy/nalog-servis-pull.sh).
if compgen -G "$ROOT/deploy/nginx.d/*.json" > /dev/null; then
    mkdir -p "$WORK/_server/nginx.d"
    cp "$ROOT"/deploy/nginx.d/*.json "$WORK/_server/nginx.d/"
    echo "==> в сборку вложены правки nginx: $(ls -1 "$ROOT"/deploy/nginx.d/*.json | wc -l)"
fi

cd "$WORK"
git init -q
git config user.email "noreply@anthropic.com"
git config user.name "deploy"
git add -A
git commit -q -m "сборка сайта из $SRC_HEAD"

# Новый временный git-репозиторий не наследует extraheader из checkout.
# Для GitHub Actions используем краткоживущий GITHUB_TOKEN, переданный
# workflow с contents: write. Вне Actions скрипт сохраняет обычный git push.
if [ -n "${GITHUB_TOKEN:-}" ]; then
    AUTH_HEADER=$(printf 'x-access-token:%s' "$GITHUB_TOKEN" | base64 | tr -d '\\n')
    git -c "http.extraheader=AUTHORIZATION: basic $AUTH_HEADER" push -q -f "$REMOTE" "HEAD:$BRANCH"
    unset AUTH_HEADER
else
    git push -q -f "$REMOTE" "HEAD:$BRANCH"
fi
echo "==> опубликовано в $BRANCH (сборка из $SRC_HEAD)"
