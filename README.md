# OpenAI OAuth Pool

An independent plugin for OpenCode Desktop that manages saved OpenAI OAuth accounts in one sidebar panel. Set priorities, switch or rename an account, and see when paused accounts become eligible again.

[Инструкция на русском](#инструкция-на-русском)

## Requirements

- **OpenCode Desktop 2.5.1**. The plugin uses experimental GUI and session hooks; other versions are unverified.
- **Node.js 24.15+ (24.x) or 26+** and npm to build from source.
- At least one OpenAI account connected through OpenCode's `/connect` menu. The plugin uses the host's built-in OAuth connections.

## Install from source

1. Download or clone this repository into `~/.config/opencode/local/openai-oauth-pool`. If you use `XDG_CONFIG_HOME`, substitute `$XDG_CONFIG_HOME/opencode` for `~/.config/opencode`. On Windows, `~` is your user profile directory.
2. From the repository directory, run:

   ```sh
   npm ci --ignore-scripts
   npm run build
   ```

3. Add `./local/openai-oauth-pool/dist` to the `plugins` array in your global `opencode.json` or `opencode.jsonc`. Keep existing entries. If you cloned it elsewhere, use the absolute path to the built `dist` directory. Keep `src` and `node_modules` alongside `dist` in the same checkout.

   ```json
   {
     "$schema": "https://opencode.ai/config.json",
     "plugins": ["./local/openai-oauth-pool/dist"]
   }
   ```

4. Open **Пул OpenAI** in the sidebar or enter `/openai-pool`. Choose **English** in the **Language** menu if preferred.

To disable the plugin, remove its entry from `plugins`. Saved OpenAI connections remain in OpenCode.

## Use the panel

| Action | What it does |
| --- | --- |
| **Priority** | Lower numbers go first, followed by **Reserve**. Among equal priorities, the pool keeps the current account until it is unavailable, then proceeds in circular order. **Do not use** excludes an account. |
| **Make active** | Selects an eligible account for the whole server. Manual selection overrides priority until the account becomes unavailable or you choose **Return to auto**. |
| **Pencil icon** | Renames the account in OpenCode, including in `/connect`. |
| **Limit reset → Configure** | Set a one-time reset or repeat every five hours, daily, or weekly. The five-hour interval is elapsed time; daily and weekly recurrence follow the time zone displayed in the editor. Editing the schedule recalculates an active pause. |
| **Return to pool** | Removes the local pause for that account. The provider's limit still applies. |

The pool skips paused, signed-out and excluded accounts. If the selected OAuth account cannot be used and none is eligible, the request stops until a suitable account is available. If OpenCode is using an API key, the pool does not automatically replace it with an OAuth connection.

## Cooldowns and quota data

- A recognized subscription limit pauses the account until the reset reported by OpenAI or the configured schedule. When both are available, the later time applies. With neither, the pause is **one hour**. An ordinary HTTP 429 or a billing error does not trigger rotation.
- OpenCode may retry a primary request after a switch, within its own retry limit. If compaction fails or attempts are exhausted, the user may need to resend the prompt.
- Quota percentages are shown when OpenAI provides telemetry in a WebSocket notification. The panel does not poll OpenAI for quota. If the panel shows no balance, check usage in ChatGPT.
- Priorities, schedules and pauses are stored through OpenCode. The plugin does not read or store OAuth token values. Account activation is shared by all sessions on the same server.

Use the plugin only with accounts you are authorized to use and in accordance with the [OpenAI Terms of Use](https://openai.com/policies/terms-of-use/). The plugin does not change subscription limits.

## Verify and build

```sh
npm ci --ignore-scripts
npm run check
```

`npm run check` runs TypeScript checks, server tests, panel tests and the production build. Tests use fixtures and do not require OpenAI credentials. The build writes to `dist/`, including `third-party-licenses.md` for the bundled dependencies. The generated files are not tracked.

When reporting a problem, include the OpenCode version and the observed behavior. Remove account names, tokens and conversation data from logs and screenshots.

## Инструкция на русском

Нужны **OpenCode Desktop 2.5.1**, Node.js **24.15+ в ветке 24.x или 26+** и npm. Скачай проект в `~/.config/opencode/local/openai-oauth-pool`, выполни в этой папке `npm ci --ignore-scripts` и `npm run build`. Добавь `./local/openai-oauth-pool/dist` в `plugins` глобального `opencode.json`, сохранив остальные записи.

Добавляй аккаунты через `/connect → OpenAI`, а управляй ими во вкладке **Пул OpenAI** или через `/openai-pool`.

- **Приоритет:** меньший номер используется раньше, затем идёт **Резерв**. При равных приоритетах переключение идёт по кругу. **Не использовать** исключает аккаунт из пула.
- **Сделать активным** переключает аккаунт для всех сессий сервера. **Вернуть авто** возвращает выбор по приоритету. Карандаш рядом с именем переименовывает аккаунт и в панели, и в `/connect`.
- **Сброс лимита → Настроить** задаёт разовый сброс либо повтор каждые пять часов, ежедневно или еженедельно. Если OpenAI сообщил более поздний срок, действует он. Без срока и расписания пауза длится **один час**.
- **Вернуть в пул** снимает местную паузу. Лимит на стороне OpenAI остаётся в силе. Когда доступных аккаунтов нет, пул не отправляет запрос через поставленный на паузу или исключённый аккаунт.

Проценты остатка видны только при получении статистики от OpenAI. Язык панели меняется в меню **Language**.
