const GEMINI_API_BASE = 'https://generativelanguage.googleapis.com/v1beta/models';

const MIN_REQUEST_INTERVAL_MS = 4800;
const RETRY_429_DELAY_MS = 18_000;

let aiQueue = Promise.resolve();
let lastAiCallFinishedAt = 0;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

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
      description: 'Another contact @username mentioned in the post for replies (e.g. "@manager"), or null if none.',
    },
    reason: {
      type: 'STRING',
      description: 'Brief 1-sentence explanation of the decision in Russian.',
    },
    cover_letter: {
      type: 'STRING',
      description: 'Short, lively, personalized cover letter (3-5 sentences) in Russian with portfolio link and call to discuss details. Empty string if not relevant.',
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

Профиль исполнителя (на основе CV и компетенций):
- Имя: Жедигер, Fullstack-разработчик и менеджер проектов.
- Стек и направления:
  • Веб-разработка: сайты от лендингов до сложных проектов с БД, веб-приложения (JavaScript, Node.js, React, HTML5/CSS3).
  • Telegram: боты и Telegram Mini Apps / Web Apps (магазины, сервисы записи, личные кабинеты, приём платежей).
  • AI-интеграции: подключение OpenAI, Claude, Gemini API к ботам и сайтам (консультанты по базе знаний, генерация контента, автоматизация поддержки).
  • CRM: интеграции с AmoCRM, Bitrix24 и Google Таблицами.
  • Парсинг и автоматизация: скрипты сбора цен/товаров, мониторинг, автопостинг.
  • Деплой и поддержка: настройка VPS, Docker, CI/CD, домены, SSL, оптимизация скорости (PageSpeed), техподдержка.
  • Тексты и SEO: редактура, наполнение сайтов под ключ, базовая SEO-структура (мета-теги, заголовки, тексты для лендингов).
- Реальный опыт (упоминай только то, что подходит к конкретной задаче, без перечисления всего резюме):
  • Спроектировал и разработал более 20 веб-сайтов разной сложности.
  • Сделал 3 полноценных Telegram-бота для автоматизации бизнес-процессов (швейная индустрия, отдел продаж) + внедрял CRM и IP-телефонию.
  • Интегрировал AI-инструменты в рабочие процессы для автоматизации рутины.
  • Есть опыт управления отделом продаж и проектами (понимает бизнес-задачи, а не только код).
- Языки: русский (родной), английский (C1/C2), польский (свободно), кыргызский (родной).
- Портфолио: ${portfolioUrl}

Твоя задача — проанализировать сообщение и вернуть строгий JSON по схеме:
1. is_vacancy (boolean): true, только если это реальный заказ или поиск исполнителя на конкретную задачу/проект. Реклама, курсы, самореклама других фрилансеров, мемы, оффтоп — false.
2. is_relevant (boolean): true, если задача подходит под стек и опыт исполнителя (сайты, лендинги, веб-приложения, БД, Telegram-боты, Mini Apps, AI-боты/агенты, подключение платежей, интеграции с AmoCRM/Bitrix24/Google Sheets, парсинг, автоматизация, настройка VPS/Docker/SSL/PageSpeed, техподдержка, редактура/SEO-наполнение текстов). Если ищут дизайнера интерьеров, таргетолога, видеомонтажёра, 1С-ника, мобильщика под нативный iOS/Android без веба — false.
3. target_username (string | null): если в тексте поста явно указан другой контакт для отклика (например "писать @username"), верни его в формате "@username". Иначе null.
4. reason (string): краткая причина решения (1 предложение на русском).
5. cover_letter (string): если is_vacancy === true и is_relevant === true, напиши отклик от первого лица (от Жедигера) на том же языке, на котором написана вакансия (обычно русский, или английский если пост на английском). Если вакансия нерелевантна — верни "".

ПРАВИЛА НАПИСАНИЯ ОТКЛИКА (КРИТИЧЕСКИ ВАЖНО — БЕЗ СЛЕДОВ ИИ):
- Тон: скромный, спокойный, деловой и человеческий. Как обычный адекватный разработчик пишет в личку в Telegram. Не хвастайся, не продавай себя агрессивно, не пиши «я лучший/эксперт/гуру» и не упоминай руководящие должности, если задача чисто техническая.
- Объём: 3–4 коротких естественных предложения. Без списков, без буллитов, без эмодзи.
- ЗАПРЕЩЁННЫЕ ИИ-ШТАМПЫ И ОБОРОТЫ (никогда не используй):
  • «Доброго времени суток», «Меня заинтересовал ваш проект/задача», «Отличная задача!», «С радостью помогу», «Буду рад сотрудничеству», «Готов приступить прямо сейчас», «Имею богатый/обширный опыт», «Индивидуальный подход», «Качественно и в срок», «Воплотить в жизнь», «Не просто X, а Y».
  • Не используй длинные тире («—») для драматических пауз и не пиши идеально симметричные «вылизанные» фразы. Допускается обычная живая пунктуация (точки, запятые, вопрос в конце).
- Структура отклика:
  1) Короткое «Здравствуйте» / «Привет» (под стать тону поста) + сразу по сути задачи (покажи, что понял, что именно нужно сделать).
  2) 1 спокойное предложение с релевантным опытом под эту задачу (без пафоса: например, «Делал похожих ботов на Node.js для автоматизации заявок и CRM» или «Есть опыт с такими сайтами на React, делал больше 20 проектов разной сложности»).
  3) Естественная ссылка на портфолио: ${portfolioUrl} (например: «Примеры работ можно посмотреть здесь: ${portfolioUrl}»).
  4) Короткий конкретный вопрос по задаче или спокойное предложение обсудить детали (например: «Если ещё актуально, подскажите, есть ли уже макет или ТЗ?»).`;
}

/**
 * Executes the HTTP request to Gemini API with a single 429 retry after 18s.
 * @param {string} endpoint
 * @param {object} payload
 * @returns {Promise<any>}
 */
async function fetchGeminiWithRetry(endpoint, payload) {
  const send = () =>
    fetch(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(30_000),
    });

  let response = await send();

  if (response.status === 429) {
    console.warn(`[AI] Получен 429 (Rate Limit) от Gemini API. Пауза ${RETRY_429_DELAY_MS / 1000}с и повтор...`);
    await sleep(RETRY_429_DELAY_MS);
    response = await send();
  }

  if (!response.ok) {
    const errorBody = await response.text().catch(() => '');
    throw new Error(`Gemini API HTTP ${response.status}: ${errorBody.slice(0, 400)}`);
  }

  return response.json();
}

/**
 * Analyzes a Telegram post with Google Gemini via a rate-limited sequential queue
 * (4.8s minimum spacing between requests, ~12-13 RPM max) and returns structured JSON.
 * @param {object} params
 * @param {string} params.text
 * @param {object} params.config
 * @returns {Promise<{ is_vacancy: boolean, is_relevant: boolean, target_username: string | null, reason: string, cover_letter: string }>}
 */
export function analyzeVacancy({ text, config }) {
  const endpoint = `${GEMINI_API_BASE}/${encodeURIComponent(config.geminiModel)}:generateContent?key=${encodeURIComponent(config.geminiApiKey)}`;

  const payload = {
    systemInstruction: {
      parts: [{ text: buildSystemPrompt(config.portfolioUrl) }],
    },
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
      temperature: 0.3,
      responseMimeType: 'application/json',
      responseSchema: RESPONSE_SCHEMA,
    },
  };

  const task = aiQueue.then(async () => {
    const elapsed = Date.now() - lastAiCallFinishedAt;
    if (lastAiCallFinishedAt > 0 && elapsed < MIN_REQUEST_INTERVAL_MS) {
      await sleep(MIN_REQUEST_INTERVAL_MS - elapsed);
    }

    try {
      const data = await fetchGeminiWithRetry(endpoint, payload);
      const rawJson = data?.candidates?.[0]?.content?.parts?.[0]?.text;

      if (!rawJson) {
        const finishReason = data?.candidates?.[0]?.finishReason || 'unknown';
        throw new Error(`Gemini API returned empty content (finishReason=${finishReason})`);
      }

      let parsed;
      try {
        parsed = JSON.parse(rawJson);
      } catch (err) {
        throw new Error(`Failed to parse Gemini JSON: ${err.message}. Raw: ${rawJson.slice(0, 300)}`);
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
    } finally {
      lastAiCallFinishedAt = Date.now();
    }
  });

  // Keep queue alive even if one request fails
  aiQueue = task.catch(() => {});
  return task;
}
