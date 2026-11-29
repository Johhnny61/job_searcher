const GEMINI_API_BASE = 'https://generativelanguage.googleapis.com/v1beta/models';

// Minimum pause between consecutive AI requests (ms). With 2 models this gives ~20-24 RPM total.
const QUEUE_INTERVAL_MS = 2700;

// Delay before retrying when ALL models in the pool are exhausted (429/503)
const ALL_EXHAUSTED_PAUSE_MS = 25_000;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Mutable Round-Robin model pool.
 * Populated lazily on first analyzeVacancy call with config.geminiModels.
 */
const pool = {
  /** @type {string[]} */
  models: [],
  currentIndex: 0,

  /** Initializes the pool from the config once. */
  init(geminiModels) {
    if (this.models.length === 0) {
      this.models = [...geminiModels];
      console.log(`[AI] Пул моделей Gemini: [${this.models.join(', ')}]`);
    }
  },

  /** Returns the next model name in Round-Robin order. */
  next() {
    if (this.models.length === 0) throw new Error('[AI] Пул моделей пуст — нет доступных моделей Gemini.');
    this.currentIndex = (this.currentIndex + 1) % this.models.length;
    return this.models[this.currentIndex];
  },

  /** Returns the current model without advancing the index. */
  current() {
    if (this.models.length === 0) throw new Error('[AI] Пул моделей пуст.');
    return this.models[this.currentIndex % this.models.length];
  },

  /** Removes a broken model (e.g. 404) from the active pool. */
  remove(modelName) {
    const idx = this.models.indexOf(modelName);
    if (idx !== -1) {
      this.models.splice(idx, 1);
      // Keep currentIndex in bounds
      if (this.currentIndex >= this.models.length && this.models.length > 0) {
        this.currentIndex = 0;
      }
      console.warn(`[AI] Модель "${modelName}" удалена из пула. Осталось: [${this.models.join(', ')}]`);
    }
  },
};

// Sequential Promise-chain queue to enforce QUEUE_INTERVAL_MS between requests.
let aiQueue = Promise.resolve();
let lastCallFinishedAt = 0;

const RESPONSE_SCHEMA = {
  type: 'OBJECT',
  properties: {
    is_vacancy: {
      type: 'BOOLEAN',
      description: 'true if the message is a real request to hire a performer/freelancer, false if self-promo, spam, or off-topic.',
    },
    is_relevant: {
      type: 'BOOLEAN',
      description: 'true if the task fits the executor profile and tech stack.',
    },
    target_username: {
      type: 'STRING',
      nullable: true,
      description: 'Another contact @username mentioned in the post for replies, or null if none.',
    },
    reason: {
      type: 'STRING',
      description: 'Brief 1-sentence explanation of the decision in Russian.',
    },
    cover_letter: {
      type: 'STRING',
      description: 'Short personalized cover letter (3-5 sentences) in Russian with portfolio link. Empty string if not relevant.',
    },
  },
  required: ['is_vacancy', 'is_relevant', 'target_username', 'reason', 'cover_letter'],
};

/**
 * Builds the system prompt for Gemini based on the executor's CV and anti-AI writing rules.
 * @param {string} portfolioUrl
 * @returns {string}
 */
function buildSystemPrompt(portfolioUrl) {
  return `Ты — ассистент разработчика Жедигера, который фильтрует заказы из биржевых Telegram-чатов и готовит черновик отклика в личные сообщения.

Профиль исполнителя (на основе CV):
- Имя: Жедигер, Fullstack-разработчик и менеджер проектов.
- Стек и направления:
  • Веб-разработка: сайты от лендингов до сложных проектов с БД, веб-приложения (JavaScript, Node.js, React, HTML5/CSS3).
  • Telegram: боты и Telegram Mini Apps / Web Apps (магазины, сервисы записи, личные кабинеты, приём платежей).
  • AI-интеграции: подключение OpenAI, Claude, Gemini API к ботам и сайтам (консультанты по базе знаний, генерация контента, автоматизация поддержки).
  • Платежи и CRM: эквайринг (MBank, Optima, PayBox, Stripe, ЮKassa, криптоплатежи), интеграции с AmoCRM, Bitrix24 и Google Таблицами.
  • Парсинг и автоматизация: скрипты сбора цен/товаров, мониторинг, автопостинг.
  • Деплой и поддержка: настройка VPS, Docker, CI/CD, домены, SSL, оптимизация скорости (PageSpeed), техподдержка.
  • Тексты и SEO: редактура, наполнение сайтов под ключ, базовая SEO-структура (мета-теги, заголовки, тексты для лендингов).
- Реальный опыт (упоминай только то, что подходит к конкретной задаче):
  • Спроектировал и разработал более 20 веб-сайтов разной сложности.
  • Сделал 3 Telegram-бота для автоматизации бизнес-процессов + внедрял CRM и IP-телефонию.
  • Интегрировал AI-инструменты в рабочие процессы.
  • Опыт управления отделом продаж и проектами.
- Языки: русский (родной), английский (C1/C2), польский, кыргызский.
- Портфолио: ${portfolioUrl}

Твоя задача — проанализировать сообщение и вернуть строгий JSON по схеме:
1. is_vacancy (boolean): true, только если это реальный заказ или поиск исполнителя. Реклама, курсы, самореклама, мемы, оффтоп — false.
2. is_relevant (boolean): true, если задача подходит под стек (сайты, лендинги, веб-приложения, БД, Telegram-боты, Mini Apps, AI-боты, платежи, интеграции AmoCRM/Bitrix24/Google Sheets, парсинг, автоматизация, VPS/Docker/SSL/PageSpeed, техподдержка, редактура/SEO).
3. target_username (string | null): контакт для отклика из поста или null.
4. reason (string): 1 предложение на русском — причина решения.
5. cover_letter (string): если is_vacancy && is_relevant — живой отклик от первого лица (3–4 предложения, без ИИ-штампов). Иначе "".

ПРАВИЛА ОТКЛИКА (критически важно — без следов ИИ):
- Тон: скромный, деловой, человеческий. Как обычный разработчик пишет в Telegram.
- Объём: 3–4 коротких предложения. Без списков, буллитов, эмодзи.
- ЗАПРЕЩЕНО: «Доброго времени суток», «Меня заинтересовал ваш проект», «Буду рад сотрудничеству», «Имею богатый опыт», «Индивидуальный подход», «Качественно и в срок», длинные тире «—».
- Структура: 1) Приветствие + суть задачи. 2) 1 факт из релевантного опыта. 3) Ссылка: ${portfolioUrl}. 4) Простой вопрос по задаче.`;
}

/**
 * Sends one HTTP request to a specific Gemini model.
 * @param {string} modelName
 * @param {string} apiKey
 * @param {object} payload
 * @returns {Promise<Response>}
 */
function fetchModel(modelName, apiKey, payload) {
  const url = `${GEMINI_API_BASE}/${encodeURIComponent(modelName)}:generateContent?key=${encodeURIComponent(apiKey)}`;
  return fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(30_000),
  });
}

/**
 * Parses raw Gemini API response JSON into a structured vacancy analysis result.
 * @param {object} data
 * @returns {{ is_vacancy, is_relevant, target_username, reason, cover_letter }}
 */
function parseGeminiResponse(data) {
  const rawJson = data?.candidates?.[0]?.content?.parts?.[0]?.text;
  if (!rawJson) {
    const finishReason = data?.candidates?.[0]?.finishReason || 'unknown';
    throw new Error(`Gemini вернул пустой ответ (finishReason=${finishReason})`);
  }

  let parsed;
  try {
    parsed = JSON.parse(rawJson);
  } catch (err) {
    throw new Error(`Не удалось разобрать JSON от Gemini: ${err.message}. Raw: ${rawJson.slice(0, 300)}`);
  }

  let targetUsername = null;
  if (typeof parsed.target_username === 'string') {
    const cleaned = parsed.target_username.trim();
    if (cleaned && /^@?[a-zA-Z0-9_]{3,32}$/.test(cleaned)) {
      targetUsername = cleaned.startsWith('@') ? cleaned : `@${cleaned}`;
    }
  }

  return {
    is_vacancy: Boolean(parsed.is_vacancy),
    is_relevant: Boolean(parsed.is_relevant),
    target_username: targetUsername,
    reason: typeof parsed.reason === 'string' ? parsed.reason.trim() : '',
    cover_letter: typeof parsed.cover_letter === 'string' ? parsed.cover_letter.trim() : '',
  };
}

/**
 * Executes a single Gemini request across the model pool using Round-Robin rotation.
 * - On 429/503: switches to the next model immediately.
 * - On 404: removes the model from the pool permanently.
 * - If all models are exhausted: waits 25s and retries once from the beginning.
 * @param {string} apiKey
 * @param {object} payload
 * @param {string} portfolioUrl
 * @returns {Promise<{ result: object, modelUsed: string }>}
 */
async function fetchWithRoundRobin(apiKey, payload, portfolioUrl) {
  const totalModels = pool.models.length;
  if (totalModels === 0) throw new Error('[AI] Пул моделей пуст — нет доступных моделей Gemini.');

  let attempts = 0;
  let lastError = null;
  let exhausted = false;

  while (true) {
    const modelName = exhausted ? pool.current() : pool.next();
    attempts++;

    // Rebuild system instruction for current portfolio URL in payload
    payload.systemInstruction = {
      parts: [{ text: buildSystemPrompt(portfolioUrl) }],
    };

    let response;
    try {
      response = await fetchModel(modelName, apiKey, payload);
    } catch (err) {
      lastError = err;
      console.error(`[AI] Сетевая ошибка при запросе к "${modelName}": ${err.message}`);
      if (attempts >= pool.models.length) break;
      continue;
    }

    if (response.ok) {
      const data = await response.json();
      return { result: parseGeminiResponse(data), modelUsed: modelName };
    }

    const status = response.status;
    const bodyText = await response.text().catch(() => '');

    if (status === 404) {
      console.warn(`[AI] Модель "${modelName}" недоступна (404), удаляем из пула. Ответ: ${bodyText.slice(0, 200)}`);
      pool.remove(modelName);
      if (pool.models.length === 0) {
        throw new Error('[AI] Все модели в пуле возвращают 404 — пул пуст.');
      }
      attempts--;
      continue;
    }

    if (status === 429 || status === 503) {
      console.warn(`[AI] Модель "${modelName}" вернула ${status}. Переключаемся на следующую...`);
      lastError = new Error(`Gemini API HTTP ${status} [model=${modelName}]: ${bodyText.slice(0, 200)}`);

      if (attempts >= pool.models.length && !exhausted) {
        // All models tried — wait and do one final retry from current
        console.warn(`[AI] Все ${pool.models.length} моделей вернули ${status}. Пауза ${ALL_EXHAUSTED_PAUSE_MS / 1000}с и одна повторная попытка...`);
        await sleep(ALL_EXHAUSTED_PAUSE_MS);
        exhausted = true;
        attempts = 0;
        continue;
      }

      if (exhausted) {
        // Second full cycle — give up
        break;
      }

      continue;
    }

    throw new Error(`Gemini API HTTP ${status} [model=${modelName}]: ${bodyText.slice(0, 400)}`);
  }

  throw lastError || new Error('[AI] Все попытки исчерпаны, анализ не выполнен.');
}

/**
 * Analyzes a Telegram post via the Gemini model pool (Round-Robin + rate-limited queue).
 * Compatible with the same return shape used by index.js, sender.js, and storage.js.
 * @param {object} params
 * @param {string} params.text
 * @param {object} params.config
 * @returns {Promise<{ is_vacancy: boolean, is_relevant: boolean, target_username: string | null, reason: string, cover_letter: string }>}
 */
export function analyzeVacancy({ text, config }) {
  pool.init(config.geminiModels);

  const payload = {
    // systemInstruction is injected per-call inside fetchWithRoundRobin
    contents: [
      {
        role: 'user',
        parts: [
          {
            text: `Проанализируй следующее сообщение из Telegram-чата:\n\n"""\n${text}\n"""`,
          },
        ],
      },
    ],
    generationConfig: {
      temperature: 0.2,
      responseMimeType: 'application/json',
      responseSchema: RESPONSE_SCHEMA,
    },
  };

  // Enqueue: enforce minimum gap between consecutive Gemini calls
  const task = aiQueue.then(async () => {
    const elapsed = Date.now() - lastCallFinishedAt;
    if (lastCallFinishedAt > 0 && elapsed < QUEUE_INTERVAL_MS) {
      await sleep(QUEUE_INTERVAL_MS - elapsed);
    }

    try {
      const { result, modelUsed } = await fetchWithRoundRobin(config.geminiApiKey, payload, config.portfolioUrl);
      console.log(`[AI] ✓ "${modelUsed}" — is_vacancy=${result.is_vacancy}, is_relevant=${result.is_relevant}, reason="${result.reason}"`);
      return result;
    } finally {
      lastCallFinishedAt = Date.now();
    }
  });

  // Keep queue alive even if this task throws
  aiQueue = task.catch(() => {});
  return task;
}
