# OpenAI OAuth Pool

An independent plugin for OpenCode Desktop that manages saved OpenAI OAuth accounts in one sidebar panel. Set priorities, switch or rename an account, and see when paused accounts become eligible again.

[Инструкция на русском](#инструкция-на-русском)

![OpenAI Pool in Rune, with fictional accounts](docs/panel.png)

## Requirements

- **OpenCode Desktop 2.6.x** (Rune; this release was tested on 2.6.3). For Desktop 2.5.1 use the original `v0.1.0` release.
- **Node.js 24.15+ (24.x) or 26+** and npm to install dependencies and run development checks.
- At least one OpenAI account connected through OpenCode's `/connect` menu. The plugin uses the host's built-in OAuth connections.

## Install from GitHub

Download `openai-oauth-pool-<version>.zip` from the [release page](https://github.com/128x128/openai-oauth-pool/releases) if it is attached. To use the example path below, move the extracted folder containing `package.json` (for example, `openai-oauth-pool-0.2.0`) to `~/.config/opencode/local/` and rename it to `openai-oauth-pool`. Otherwise, use the actual folder path in step 3. Start at step 2 from inside that folder. A GitHub-generated **Source code** archive can be used the same way.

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

`npm run release:archive` writes an installable ZIP to `release/`. The release workflow attaches that ZIP when a new release is published. The archive excludes dependencies and local data.

When reporting a problem, include the OpenCode version and the observed behavior. Remove account names, tokens and conversation data from logs and screenshots.

## Инструкция на русском

Нужны **OpenCode Desktop 2.6.x (Rune; проверено на 2.6.3)**, Node.js **24.15+ в ветке 24.x или 26+** и npm. Скачай `openai-oauth-pool-<версия>.zip` из [релизов GitHub](https://github.com/128x128/openai-oauth-pool/releases) или скачай исходники.

1. Распакуй архив. Перенеси папку с `package.json` (например, `openai-oauth-pool-0.2.0`) в `~/.config/opencode/local/` и переименуй её в `openai-oauth-pool`.
2. Внутри этой папки выполни `npm ci --omit=dev --ignore-scripts`. Сборка не нужна.
3. В `plugins` глобального `opencode.json` добавь `./local/openai-oauth-pool`. Если оставил версию в имени папки или выбрал другое расположение, укажи фактический путь к папке с `package.json`. При обновлении замени старую запись с `/dist` на корень проекта.

Включи **OpenAI Pool** в **Настройки → Расширения → Плагины** и подтверди `server-write`. Добавляй аккаунты через `/connect → OpenAI`, а управляй ими во вкладке **Пул OpenAI** через меню `+` боковой панели или команду `/openai-pool` в локальной сессии.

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
