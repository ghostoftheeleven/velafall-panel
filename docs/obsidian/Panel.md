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
| Старт и завершение | [start.ts](https://github.com/ghostoftheeleven/velafall-panel/blob/main/server/src/start.ts) поднимает слушатели и фоновые задачи. Полная поставка подключает расширения через [index.ts](https://github.com/ghostoftheeleven/velafall-panel/blob/main/server/src/index.ts). |
| Сводка и слои сети | [OverviewView.tsx](https://github.com/ghostoftheeleven/velafall-panel/blob/main/client/src/components/OverviewView.tsx) и [Strata.tsx](https://github.com/ghostoftheeleven/velafall-panel/blob/main/client/src/components/Strata.tsx) читают общий реестр. |
| Меню и ссылки | [navigation.ts](https://github.com/ghostoftheeleven/velafall-panel/blob/main/client/src/navigation.ts) задаёт группы, [routing.ts](https://github.com/ghostoftheeleven/velafall-panel/blob/main/client/src/routing.ts) разбирает адрес. |
| Как запрос попал в службу | [app.ts](https://github.com/ghostoftheeleven/velafall-panel/blob/main/server/src/app.ts) соединяет обработчики. [servers.ts](https://github.com/ghostoftheeleven/velafall-panel/blob/main/server/src/routes/servers.ts) отвечает за серверы. |
| Карточка и сервисы | [machines.ts](https://github.com/ghostoftheeleven/velafall-panel/blob/main/server/src/inventory/machines.ts) формирует данные машины. [services.ts](https://github.com/ghostoftheeleven/velafall-panel/blob/main/server/src/inventory/services.ts) собирает экземпляры. |
| Тихие процессы | [background.ts](https://github.com/ghostoftheeleven/velafall-panel/blob/main/server/src/background.ts) задаёт расписания. При переносе панель ставит работу на паузу. |

## Как проверяется полная поставка

Тесты с реальными контейнерами поднимают отдельную БД. Перед загрузкой официального модуля они подключают тот же набор функций, что и обычная установка. У проверки ядра свой запуск без расширений. [Общий тест каталога](https://github.com/ghostoftheeleven/velafall-panel/blob/main/server/test/official-inventory.test.ts) проверяет контрольные суммы и совместную работу установленных модулей без подключения к рабочим машинам.

## Где закреплены зависимости

[Серверный lock-файл](https://github.com/ghostoftheeleven/velafall-panel/blob/main/server/package-lock.json) фиксирует точные версии библиотек. При проверке 0.3.66 обновлены ws для соединений и node-forge для работы с сертификатами. Граница между ядром и плагинами при этом не менялась.

## Что можно выключить

В отдельной сборке ядра остаются вход, машины, мониторинг, агенты, журнал, провайдеры, резервные копии и механизм плагинов. Протокольные маршруты, подписки и соответствующие экраны требуют пакета расширений. Отдельная машина создаётся без выбора протокола. При выборе протокола панель подготавливает профиль. Установка на сервер выполняется отдельным действием.

В меню «Эксплуатация» откройте «Операции» для просмотра заданий агентов и управления группой. Поиск Ctrl+K позволяет открыть нужную страницу настроек или доступный раздел плагина.

Старые сведения о протоколах в БД остаются для совместимости. Подробнее в [[08 Границы и история]].

> [!example]- Пример перехода
> В карточке сервиса ссылка вида `#/plugins/rustdesk?server=7` сохраняет выбранную машину. Если запись удалена, интерфейс сообщает об этом. Открытие ссылки само по себе ничего не устанавливает.
