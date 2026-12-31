import { features } from '../features/index.js';

export interface OpenApiSpec {
  openapi: '3.1.0';
  info: {
    title: string;
    version: string;
    description: string;
  };
  components: {
    securitySchemes: {
      bearerAuth: {
        type: 'http';
        scheme: 'bearer';
      };
    };
  };
  paths: Record<string, Record<string, unknown>>;
  [key: string]: unknown;
}

type OperationOptions = {
  tag: string;
  description?: string;
  public?: boolean;
  responseDescription?: string;
  contentType?: string;
  requestBody?: Record<string, unknown>;
  parameters?: Array<Record<string, unknown>>;
};

const objectSchema = { type: 'object', additionalProperties: true };

function response(description: string, contentType = 'application/json'): Record<string, unknown> {
  return {
    description,
    content: {
      [contentType]: {
        schema: contentType === 'application/json' ? objectSchema : { type: 'string' },
      },
    },
  };
}

function operation(summary: string, options: OperationOptions): Record<string, unknown> {
  const responses: Record<string, unknown> = {
    '200': response(options.responseDescription ?? 'Успешный ответ', options.contentType),
  };
  if (!options.public) {
    responses['401'] = response('Необходима авторизация');
    responses['403'] = response('Недостаточно прав');
  }
  return {
    summary,
    description: options.description ?? summary,
    tags: [options.tag],
    ...(options.parameters?.length ? { parameters: options.parameters } : {}),
    ...(options.requestBody ? { requestBody: options.requestBody } : {}),
    security: options.public ? [] : [{ bearerAuth: [] }],
    responses,
  };
}

function idParameter(name = 'id', type: 'integer' | 'string' = 'integer'): Record<string, unknown> {
  return {
    name,
    in: 'path',
    required: true,
    schema: { type },
    description: name === 'id' ? 'Идентификатор объекта' : `Идентификатор: ${name}`,
  };
}

function jsonBody(schema: Record<string, unknown> = objectSchema, required = true): Record<string, unknown> {
  return {
    required,
    content: {
      'application/json': { schema },
    },
  };
}

export type ApiPathHelpers = {operation: typeof operation; jsonBody: typeof jsonBody};

export function buildOpenApiSpec(panelVersion: string): OpenApiSpec {
  return {
    openapi: '3.1.0',
    info: {
      title: 'Velafall Panel API',
      version: panelVersion,
      description:
        'Управление серверами, мониторингом, резервными копиями и подключёнными плагинами. Авторизация — заголовок Authorization: Bearer <токен>.',
    },
    components: {
      securitySchemes: {
        bearerAuth: {
          type: 'http',
          scheme: 'bearer',
        },
      },
    },
    paths: {
      '/api/health': {
        get: operation('Проверка работоспособности панели', {
          tag: 'Система',
          public: true,
          description: 'Публичная проверка процесса панели, времени работы и состояния HTTPS.',
        }),
      },
      '/api/overview': {
        get: operation('Сводка панели', {
          tag: 'Система',
          description: 'Агрегированные сведения для экрана обзора: состояние нод, пользователей, копий и фоновых задач.',
        }),
      },
      '/api/metrics': {
        get: operation('Метрики панели', {
          tag: 'Система',
          description: 'Сводные показатели в формате Prometheus 0.0.4: процесс, БД, серверы, мониторы, задания агента и плагины. Только агрегаты, без секретов; доступно администратору или API-ключу с metrics:read.',
          contentType: 'text/plain',
        }),
      },
      '/api/servers': {
        get: operation('Список серверов', {
          tag: 'Серверы',
          description: 'Список серверов, состояние мониторинга и данные подключённых плагинов.',
        }),
        post: operation('Добавление сервера', {
          tag: 'Серверы',
          description: 'Создаёт запись сервера. Для развёртывания приложений требуется отдельная команда.',
          requestBody: jsonBody(),
        }),
      },
      '/api/servers/{id}': {
        parameters: [idParameter()],
        get: operation('Карточка сервера', {
          tag: 'Серверы',
          description: 'Полные сведения о ноде для авторизованного пользователя; секретные поля не включаются.',
        }),
        put: operation('Изменение сервера', {
          tag: 'Серверы',
          description: 'Обновляет параметры ноды и при необходимости ставит задание применения изменений.',
          requestBody: jsonBody(),
        }),
        delete: operation('Удаление сервера', {
          tag: 'Серверы',
          description: 'Удаляет ноду из панели; поведение на самой ноде зависит от параметров запроса и типа установки.',
        }),
      },
      '/api/servers/{id}/metrics': {
        parameters: [idParameter()],
        get: operation('Метрики сервера', {
          tag: 'Мониторинг',
          description: 'История системных метрик ноды: процессор, память, диск и нагрузка.',
        }),
      },
      '/api/servers/metrics/compare': {
        get: operation('Сравнение метрик серверов', {
          tag: 'Мониторинг',
          description: 'Сводные ряды метрик нескольких нод для сравнения на одном графике.',
        }),
      },
      ...features.apiPaths?.({operation,jsonBody}),
      '/api/providers': {
        get: operation('Провайдеры и платежи', {
          tag: 'Провайдеры',
          description: 'Кабинеты провайдеров, стоимость панели, нод и мостов, даты платежей и напоминания.',
        }),
      },
      '/api/providers/analytics': {
        get: operation('Финансовая аналитика провайдеров', {
          tag: 'Провайдеры',
          description: 'Агрегаты расходов по валютам, периодам и объектам инфраструктуры.',
        }),
      },
      '/api/providers/budgets': {
        put: operation('Сохранение бюджетов провайдеров', {
          tag: 'Провайдеры',
          description: 'Обновляет месячные бюджеты по валютам и возвращает пересчитанную аналитику.',
          requestBody: jsonBody(),
        }),
      },
      '/api/providers/export.csv': {
        get: operation('Экспорт расходов провайдеров в CSV', {
          tag: 'Провайдеры',
          contentType: 'text/csv',
        }),
      },
      '/api/uptime': {
        get: operation('Мониторы доступности', {
          tag: 'Uptime',
          description: 'Встроенный мониторинг HTTP, TCP и DNS: список проверок, состояние и статистика.',
        }),
        post: operation('Создание монитора доступности', {
          tag: 'Uptime',
          requestBody: jsonBody(),
        }),
      },
      '/api/uptime/public': {
        get: operation('Публичный статус сервисов', {
          tag: 'Uptime',
          public: true,
          description: 'Публичные агрегаты статус-страницы. Доступен только когда статус-страница включена.',
        }),
      },
      '/api/uptime/public.rss': {
        get: operation('RSS публичной статус-страницы', {
          tag: 'Uptime',
          public: true,
          description: 'Лента инцидентов и объявлений публичной статус-страницы.',
          contentType: 'application/rss+xml',
        }),
      },
      '/api/backups': {
        get: operation('Список резервных копий', {
          tag: 'Резервные копии',
          description: 'Копии в настроенном удалённом хранилище. Содержимое архивов и ключи восстановления этим ответом не раскрываются.',
        }),
      },
      '/api/plugins': {
        get: operation('Каталог и установленные плагины', {
          tag: 'Плагины',
          description: 'Каталог плагинов из репозиториев, состояние установки, доступные обновления и список репозиториев.',
        }),
      },
      '/api/plugins/{id}/health': {
        parameters: [idParameter('id', 'string')],
        get: operation('Состояние плагина', {
          tag: 'Плагины',
          description: 'Проверка работоспособности установленного плагина и его runtime-компонентов.',
        }),
      },
      '/api/plugins/{id}/history': {
        parameters: [idParameter('id', 'string')],
        get: operation('История версий установленного плагина', {
          tag: 'Плагины',
          description: 'Версии плагина, которые были установлены панелью, с датами записи и версией Plugin SDK.',
        }),
      },
      '/api/plugins/{id}/rollback': {
        parameters: [idParameter('id', 'string')],
        post: operation('Откат плагина на прошлую версию', {
          tag: 'Плагины',
          description: 'Восстанавливает ранее установленную версию плагина из истории панели.',
          requestBody: jsonBody({
            type: 'object',
            required: ['version'],
            properties: {
              version: { type: 'string', description: 'Версия из истории установки плагина' },
            },
            additionalProperties: false,
          }),
        }),
      },
      '/api/settings/openapi.json': {
        get: operation('OpenAPI-спецификация панели', {
          tag: 'Система',
          description: 'Этот документ в формате OpenAPI 3.1. Ответ сопровождается заголовком X-API-Version: 1.',
        }),
      },
      '/api/settings/diagnostics': {
        get: operation('Диагностический отчёт без секретов', {
          tag: 'Система',
          description:
            'Безопасная выгрузка для обращения в поддержку: версии, размеры, счётчики, включённые функции и последние предупреждения. Пароли, ключи, токены и другие секреты не включаются. Доступно только администратору.',
        }),
      },
    },
  };
}
