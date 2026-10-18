# Генератор эскиза редактора сценария

Собирает [sim-scenario-editor.html](../../sim-scenario-editor.html) — эскиз окна редактора «Сценарий в ИС» со всеми
состояниями. HTML эскиза руками не правится: правки вносятся здесь, затем эскиз пересобирается.

## Сборка

Из этой папки:

```bash
node gen.mjs /c/Repositories/test-builder-sim-editor
```

Аргумент — корень worktree. Генератор читает пример сценария из `docs/specs/sim-scenario/example/` и пишет
`docs/wireframes/sim-scenario-editor.html`. Зависимостей нет — только Node.

## Модули

| Модуль | Что в нём |
| --- | --- |
| `gen.mjs` | Состояния эскиза, навигация `SECTIONS` и подписи `LABEL`, сборка страницы |
| `lib.mjs` | Данные примера, маршруты `ROUTES`, общие помощники разметки DS |
| `shell.mjs` | Шапка, панель инструментов, дерево, левая панель, строка состояния |
| `panels.mjs` | Панели свойств: зона, сцена, поле, маршруты, устройство |
| `inspector.mjs` | Панели свойств сценария, описания поля, проверки цели, этапа |
| `devices.mjs` | Устройства и их предустановки |
| `gallery.mjs` | Галерея изображений и часть «Изображения» |
| `map2.mjs` | Карта сцен, маршруты слоями |

## Правила

- Новое состояние добавляется в `SECTIONS`, иначе генератор падает.
- Стили эскиза — правила `tb-simed-*` в `docs/wireframes/tb-components.css`; после их правки поднимается
  `tb-components.css?v=N` в `gen.mjs`.
- Проверка после сборки — подраздел 1.1 плана
  [PLAN_sim_editor_wireframe_gaps.md](../../../plans/PLAN_sim_editor_wireframe_gaps.md): гейт DS, горизонтальная
  прокрутка, обе темы.
- Просмотр: `python -m http.server 8123` из корня worktree, адрес
  `/docs/wireframes/sim-scenario-editor.html?state=<идентификатор>`.
