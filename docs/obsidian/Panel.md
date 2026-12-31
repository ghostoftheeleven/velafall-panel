---
title: Panel · от интерфейса до базы
tags: [velafall, панель]
---

# Panel · от интерфейса до базы

[[00 Начать здесь|Начало]] · [[Velafall — карта.canvas|Карта]] · [[05 Путь операции|Пример операции]]

Браузер показывает данные. Решения о доступе и изменениях принимает сервер панели. Данные переживают перезагрузку в SQLite, а текущие сетевые соединения создаются заново.

## Как проходит запрос

```mermaid
flowchart LR
  UI["Браузер"] -->|HTTP API| R["Проверка прав"]
  R --> S["Служба панели"]
  S --> DB[(SQLite)]
  S --> P["Плагин или очередь"]
  S -. "изменилось" .-> UI
```

Сигнал об изменениях запускает повторное чтение с проверкой прав. Он не содержит данные клиентов или конфигурации.

## Где искать код

| Что видно | Где искать |
|---|---|
| Старт и завершение | [start.ts](https://github.com/ghostoftheeleven/velafall-panel/blob/main/server/src/start.ts) поднимает слушатели и фоновые задачи. [Загрузчик](https://github.com/ghostoftheeleven/velafall-panel/blob/main/server/src/plugins/modules.ts) восстанавливает установленные модули до открытия порта. |
| Сводка и слои сети | [OverviewView.tsx](https://github.com/ghostoftheeleven/velafall-panel/blob/main/client/src/components/OverviewView.tsx) и [Strata.tsx](https://github.com/ghostoftheeleven/velafall-panel/blob/main/client/src/components/Strata.tsx) читают общий реестр. |
| Меню и ссылки | [navigation.ts](https://github.com/ghostoftheeleven/velafall-panel/blob/main/client/src/navigation.ts) задаёт группы, [routing.ts](https://github.com/ghostoftheeleven/velafall-panel/blob/main/client/src/routing.ts) разбирает адрес. |
| Как запрос попал в службу | [app.ts](https://github.com/ghostoftheeleven/velafall-panel/blob/main/server/src/app.ts) соединяет обработчики. [servers.ts](https://github.com/ghostoftheeleven/velafall-panel/blob/main/server/src/routes/servers.ts) отвечает за серверы. |
| Карточка и сервисы | [machines.ts](https://github.com/ghostoftheeleven/velafall-panel/blob/main/server/src/inventory/machines.ts) формирует данные машины. [services.ts](https://github.com/ghostoftheeleven/velafall-panel/blob/main/server/src/inventory/services.ts) собирает экземпляры. |
| Тихие процессы | [background.ts](https://github.com/ghostoftheeleven/velafall-panel/blob/main/server/src/background.ts) задаёт расписания. При переносе панель ставит работу на паузу. |

## Что работает без плагинов

Вход, роли, машины, SSH, мониторинг, агенты, журнал, провайдеры, резервные копии и каталог доступны сразу. [[Plugins|Плагин]] добавляет страницы и операции своего приложения. Когда у машины есть профиль, обработчик плагина дополняет карточку данными своего сервиса.

## Где проходит граница

[Обработчик установки](https://github.com/ghostoftheeleven/velafall-panel/blob/main/server/src/plugins/installation.ts) закрепляет выбранную версию. [Браузер](https://github.com/ghostoftheeleven/velafall-panel/blob/main/client/src/plugins/modules.ts) подключает страницы только активных плагинов. Стили подключаются отдельным слоем, чтобы сохранить доступ к меню и на широком экране, и на телефоне. У панели нет зависимости от исходников плагинов при сборке. Публичный адрес меняют в настройках панели, а DNS и MTU — [[Plugins#Где менять DNS и MTU|внутри установленного плагина]].

[Тест перехода](https://github.com/ghostoftheeleven/velafall-panel/blob/main/server/test/module-lifecycle.test.ts) проверяет установку и обновление при работающей службе. [Тест каталога](https://github.com/ghostoftheeleven/velafall-panel/blob/main/server/test/official-inventory.test.ts) загружает все модули вместе в тестовой базе.

В меню «Эксплуатация» откройте «Операции» для просмотра заданий агентов и управления группой. Поиск Ctrl+K позволяет открыть нужную страницу настроек или доступный раздел плагина.

У прежних установок сохранены идентификаторы и связи с профилями. Подробнее в [[08 Границы и история]].

> [!example]- Пример перехода
> В карточке сервиса ссылка вида `#/plugins/rustdesk?server=7` сохраняет выбранную машину. Если запись удалена, интерфейс сообщает об этом. Открытие ссылки само по себе ничего не устанавливает.
