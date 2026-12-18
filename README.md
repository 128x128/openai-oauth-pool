# OpenAI OAuth Pool

An independent plugin for OpenCode Desktop that manages saved OpenAI OAuth accounts in one sidebar panel. Set priorities, switch or rename an account, and see when paused accounts become eligible again.

[Инструкция на русском](#инструкция-на-русском)

![OpenAI Pool in Rune, with fictional accounts](docs/panel.png)

## Requirements

- **OpenCode Desktop 2.6.x** (Rune). For Desktop 2.5.1 use the original `v0.1.0` release.
- **Node.js 24.15+ (24.x) or 26+** and npm to install dependencies and run development checks.
- At least one OpenAI account connected through OpenCode's `/connect` menu. The plugin uses the host's built-in OAuth connections.

## Install from GitHub

Download `openai-oauth-pool-<version>.zip` from the [release page](https://github.com/128x128/openai-oauth-pool/releases) if it is attached. To use the example path below, move the extracted folder containing `package.json` (for example, `openai-oauth-pool-0.3.0`) to `~/.config/opencode/local/` and rename it to `openai-oauth-pool`. Otherwise, use the actual folder path in step 3. Start at step 2 from inside that folder. A GitHub-generated **Source code** archive can be used for manual installation, but not for built-in replacement.

## Set up the plugin

1. Download or clone this repository into `~/.config/opencode/local/openai-oauth-pool`. If you use `XDG_CONFIG_HOME`, substitute `$XDG_CONFIG_HOME/opencode` for `~/.config/opencode`. On Windows, `~` is your user profile directory.
2. From the repository directory, install dependencies. The Rune panel loads directly from source; there is no GUI build step.

   ```sh
   npm ci --omit=dev --ignore-scripts
   ```

3. Add `./local/openai-oauth-pool` to `plugins` in your global `opencode.json` or `opencode.jsonc`. Use an absolute path if you cloned it elsewhere. If upgrading, replace the old `…/dist` entry with the repository root; the root's `package.json` points to `gui/plugin.toml`. Keep unrelated plugin entries.

   ```json
   {
     "$schema": "https://opencode.ai/config.json",
     "plugins": ["./local/openai-oauth-pool"]
   }
   ```

4. Enable **OpenAI Pool** in **Settings → Extensions → Plugins** and approve its `server-write` capability, which lets the panel call the server plugin and rename accounts. In a session on the local server, open **Пул OpenAI** from the side panel's `+` menu, or enter `/openai-pool`. Choose **English** under **Language** if preferred.

To disable the plugin, remove its entry from `plugins`. Saved OpenAI connections remain in OpenCode.

## Check for updates

The plugin checks the public GitHub release endpoint in the background and caches the result. It only offers newer stable releases. The visible panel refreshes after the cache interval and retries temporary failures. **Check for updates** requests a fresh check, subject to a short cooldown. The request sends no account data, tokens, configuration or local paths to GitHub. A failed check does not stop the pool.

- **Git checkout, including a folder inside a checkout:** open the exact release from the panel. The plugin does not change anything on disk. Update the checkout separately after reviewing your changes.
- **Unmodified official release ZIP (0.3.0 or later):** choose **Update…** in the panel and copy the command. Close Rune and stop the local OpenCode service (`opencode service stop`). In your own interactive terminal, run `node scripts/update.mjs X.Y.Z` from the extracted plugin folder, with `X.Y.Z` set to the offered version. Enter that exact version when prompted. The panel and server RPC cannot run the installer. The helper verifies the official archives against GitHub's SHA-256 digests, installs locked runtime dependencies in staging without lifecycle scripts, and keeps the old folder as a backup. Staging and backup live one level down inside a sibling directory so OpenCode does not discover them as plugins.
- **Other installations, modified files, missing digest or missing npm:** use the release page and install into a separate folder. Do not copy over your existing installation. Point `plugins` at the new folder when ready; keep the old folder until you know the new one works.

**Windows:** close terminals or other processes holding the plugin folder open. PowerShell started directly in that folder can block the rename (`EBUSY`). Start PowerShell in another directory (for example, your home folder), then `cd` into the plugin folder and run the copied command. Alternatively, stay outside the plugin folder and pass the full path to `scripts/update.mjs` to `node` yourself (quote it if it contains spaces). The panel never copies an installation path.

After replacement, start OpenCode again and approve changed plugin files in Rune if prompted. For recovery after interruption or a failed rollback, stop Rune and the service. Use the `recovery.txt` path printed for that attempt or pointed to by the leftover `.<plugin-folder>.update-lock`. There may be multiple backups from earlier updates: check the old and new versions in the recovery file. If its `backup/` exists, move any folder at the original path outside plugin discovery, then move `backup/` back to the original path. If there is no backup, do not move `stage/` over the original. Only remove a leftover lock after confirming the updater is no longer running and checking the recovery state. Saved OpenAI connections and pool settings are held by OpenCode, outside these plugin folders.

Run the helper without elevated privileges, with a trusted Node.js and its bundled npm, in a directory others cannot write to. Keep Rune and the service stopped until installation ends; the helper cannot lock OpenCode out of the installation. GitHub's digest verifies the downloaded asset against the release metadata, not against an independent signature.

## Use the panel

| Action | What it does |
| --- | --- |
| **Priority** | Lower numbers go first, followed by **Reserve**. Among equal priorities, the pool keeps the current account until it is unavailable, then proceeds in circular order. **Do not use** excludes an account. |
| **Make active** | Selects an eligible account for the whole server. Manual selection overrides priority until the account becomes unavailable or you choose **Return to auto**. |
| **Rename** | Renames the account in OpenCode, including in `/connect`. |
| **Limit reset → Configure** | Choose a repeat type and enter a date and time (`YYYY-MM-DD HH:MM`, in the displayed time zone) or a countdown. The five-hour interval is elapsed time; daily and weekly recurrence follow the schedule's time zone. Editing the schedule recalculates an active pause. |
| **Weekly limit reset** | Enter a date and time or a countdown for the first weekly reset. The schedule repeats at that local time and applies to confirmed weekly exhaustion. If no weekly schedule is set, or the limit window is unknown, the ordinary schedule applies. |
| **Subscription valid through** | Enter a last day (`YYYY-MM-DD`, inclusive, in the server's time zone). The date is a reminder and does not affect routing. |
| **Return to pool** | Removes the local pause for that account. The provider's limit still applies. |

**Why this account?** shows the likely account for the next request, the next available backup if it hits a limit, and why higher-priority accounts are unavailable. **Switch history** keeps the last 50 switches made by the plugin, including the time and reason. Names are looked up live from OpenCode; the journal only stores hashed account identifiers, timestamps and reasons.

Use **Choose OpenAI account** in the command palette or type `/openai-account` in a session. The searchable list shows names and statuses of accounts that can be used. The server rechecks availability when you choose one.

For either limit reset, paste a countdown such as `4д 11ч`, `11 часов 11 минут`, `4 days 11 hours` or `11h 11m`. The first reset is fixed at save time. The smallest displayed unit gets one extra unit to allow for rounding: `4d 11h` becomes `4d 12h`; `3h 11m` becomes `3h 12m`.

The pool skips paused, signed-out and excluded accounts. If the selected OAuth account cannot be used and none is eligible, the request stops until a suitable account is available. If OpenCode is using an API key, the pool does not automatically replace it with an OAuth connection.

## Cooldowns and quota data

- A recognized subscription limit pauses the account until the reset reported by OpenAI or the configured schedule. When both are available, the later time applies. With neither, the pause is **one hour**. An ordinary HTTP 429 or a billing error does not trigger rotation.
- The server identifies weekly exhaustion from a 10,080-minute window in the limit error or, when the error does not specify a window, from a current exhausted weekly quota meter.
- OpenCode may retry a primary request after a switch, within its own retry limit. If compaction fails or attempts are exhausted, the user may need to resend the prompt.
- Quota percentages are shown when OpenAI provides telemetry in a WebSocket notification. The panel does not poll OpenAI for quota. If the panel shows no balance, check usage in ChatGPT.
- Priorities, schedules and pauses are stored through OpenCode. The plugin does not read or store OAuth token values. Account activation is shared by all sessions on the same server.

Use the plugin only with accounts you are authorized to use and in accordance with the [OpenAI Terms of Use](https://openai.com/policies/terms-of-use/). The plugin does not change subscription limits.

## Verify

```sh
npm ci --ignore-scripts
npm run check
```

`npm run check` type-checks the server and Rune panel and runs tests with fixtures. No OpenAI credentials are needed.

`npm run release:archive` writes an installable ZIP to `release/`. The release workflow attaches that ZIP when a new release is published. The archive includes the lockfile and local update helper, not `node_modules` or local data.

When reporting a problem, include the OpenCode version and the observed behavior. Remove account names, tokens and conversation data from logs and screenshots.

## Инструкция на русском

Нужны **OpenCode Desktop 2.6.x (Rune)**, Node.js **24.15+ в ветке 24.x или 26+** и npm. Скачай `openai-oauth-pool-<версия>.zip` из [релизов GitHub](https://github.com/128x128/openai-oauth-pool/releases) или скачай исходники.

1. Распакуй архив. Перенеси папку с `package.json` (например, `openai-oauth-pool-0.3.0`) в `~/.config/opencode/local/` и переименуй её в `openai-oauth-pool`.
2. Внутри этой папки выполни `npm ci --omit=dev --ignore-scripts`. Сборка не нужна.
3. В `plugins` глобального `opencode.json` добавь `./local/openai-oauth-pool`. Если оставил версию в имени папки или выбрал другое расположение, укажи фактический путь к папке с `package.json`. При обновлении замени старую запись с `/dist` на корень проекта.

Включи **OpenAI Pool** в **Настройки → Расширения → Плагины** и подтверди `server-write`. Добавляй аккаунты через `/connect → OpenAI`, а управляй ими во вкладке **Пул OpenAI** через меню `+` боковой панели или команду `/openai-pool` в локальной сессии.

### Обновление и восстановление

Плагин в фоне проверяет публичный релиз GitHub и кеширует результат. Он предлагает только более новую стабильную версию. Открытая панель повторяет проверку по истечении времени кеша, а после ошибки пробует снова. Кнопка **Проверить обновления** запускает повторную проверку с ограничением частоты. GitHub не получает данные аккаунтов, токены, настройки или локальные пути. Ошибка проверки не мешает работе пула.

- **Git-копия или папка внутри репозитория:** открой страницу конкретного релиза через панель. Плагин ничего не меняет на диске. Обновляй Git-копию отдельно, предварительно проверив свои изменения.
- **Неизменённая установка из официального ZIP (0.3.0 и новее):** нажми **Обновить…** в панели и скопируй команду. Закрой Rune и останови локальную службу OpenCode (`opencode service stop`). В своём интерактивном терминале, из папки распакованного плагина, выполни `node scripts/update.mjs X.Y.Z`, подставив предложенную версию, и подтверди её вводом. Панель и серверный RPC не могут запустить установщик. Помощник сверяет официальные архивы по SHA‑256 из GitHub, устанавливает зависимости из lockfile без запуска скриптов и сохраняет старую папку как резервную копию. Промежуточная папка и резервная копия вложены в отдельный соседний каталог, чтобы OpenCode не обнаруживал их как плагины.
- **Другой способ установки, изменённые файлы, нет SHA‑256 или npm:** открой релиз и установи новую версию в отдельную папку. Не распаковывай поверх старой. Когда новая папка будет готова, укажи её в `plugins` и сохрани старую до проверки.

**Windows:** закрой терминалы и другие процессы, которые удерживают папку плагина. PowerShell, открытый сразу в этой папке, может блокировать переименование (`EBUSY`). Открой PowerShell в другой папке (например, домашней), затем перейди в папку плагина через `cd` и выполни скопированную команду. Или останься в другой папке и сам передай `node` полный путь к `scripts/update.mjs` (в кавычках, если есть пробелы). Панель не копирует путь к установке.

После замены запусти OpenCode и при запросе Rune подтверди изменившиеся файлы плагина. Для восстановления после прерывания или сбоя отката закрой Rune и останови службу. Открой `recovery.txt` по пути, напечатанному для этой попытки или записанному в оставшемся `.<имя-папки-плагина>.update-lock`. Старых копий может быть несколько: проверь исходную и целевую версии в файле восстановления. Если `backup/` из этой попытки существует, вынеси папку с исходного пути за пределы каталогов обнаружения плагинов, если она там есть, затем верни `backup/` по исходному пути. Если копии нет, не перемещай `stage/` поверх оригинала. Удаляй оставшуюся блокировку только после того, как убедишься, что помощник не работает, и проверишь состояние восстановления. Подключения OpenAI и настройки пула хранятся в OpenCode вне папок плагина.

Запускай помощник без повышенных прав, с доверенным Node.js и его штатным npm, в каталоге, куда другие пользователи не могут писать. Не запускай Rune и службу до конца установки: помощник не может запретить OpenCode загрузить плагин. SHA‑256 сверяется с метаданными релиза GitHub, независимой подписи нет.

- **Приоритет:** меньший номер используется раньше, затем идёт **Резерв**. При равных приоритетах переключение идёт по кругу. **Не использовать** исключает аккаунт из пула.
- **Сделать активным** переключает аккаунт для всех сессий сервера. **Вернуть авто** возвращает выбор по приоритету. **Переименовать** меняет имя и в панели, и в `/connect`.
- **Выбрать аккаунт OpenAI** в палитре команд или `/openai-account` открывает поиск по доступным аккаунтам без открытия панели.
- **Почему выбран этот аккаунт?** показывает, кто обработает следующий запрос, кто подхватит его при исчерпании лимита и когда вернутся аккаунты с более высоким приоритетом. В **Журнале переключений** хранятся последние 50 смен с причиной и временем.
- **Сброс лимита → Настроить** задаёт разовый сброс либо повтор каждые пять часов, ежедневно или еженедельно. Если OpenAI сообщил более поздний срок, действует он. Без срока и расписания пауза длится **один час**.
- **Сброс недельного лимита** применяется отдельно при подтверждённом исчерпании недельного окна. Если окно неизвестно или недельное расписание не задано, действует обычное расписание.
- В обоих полях сброса можно вставить отсчёт из браузера вместо даты. Принимаются короткие и полные формы на русском и английском: `11час 11мин`, `11 часов 11 минут`, `11h 11m`, `11 hours 11 minutes`. Плагин рассчитывает ближайший сброс один раз: `4д 11ч` → текущее время + `4д 12ч`, `3ч 11м` → текущее время + `3ч 12м`. Недельный сброс затем повторяется в тот же день недели и по тому же местному времени.
- **Подписка действует до** — последний день подписки включительно (`ГГГГ-ММ-ДД`, по часовому поясу сервера). Это напоминание не влияет на очередь.
- **Вернуть в пул** снимает местную паузу. Лимит на стороне OpenAI остаётся в силе. Когда доступных аккаунтов нет, пул не отправляет запрос через поставленный на паузу или исключённый аккаунт.

Проценты остатка видны только при получении статистики от OpenAI. Язык панели меняется в меню **Language**.
