import { buildMessageLink, buildReplyUrl } from './sender.js';

const BOT_API_BASE = 'https://api.telegram.org/bot';

/**
 * Escapes HTML special characters for Telegram Bot API HTML parse mode.
 * @param {string} str
 * @returns {string}
 */
function escapeHtml(str) {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

/**
 * Calls a Telegram Bot API method via native fetch.
 * @param {string} botToken
 * @param {string} method
 * @param {object} [payload]
 * @param {AbortSignal} [signal]
 * @returns {Promise<any>}
 */
export async function callBotApi(botToken, method, payload = {}, signal = undefined) {
  const response = await fetch(`${BOT_API_BASE}${botToken}/${method}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
    signal: signal || AbortSignal.timeout(35_000),
  });

  const data = await response.json().catch(() => null);
  if (!response.ok || !data?.ok) {
    const desc = data?.description || `HTTP ${response.status}`;
    throw new Error(`Bot API ${method} failed: ${desc}`);
  }
  return data.result;
}

/**
 * Formats the vacancy card HTML text.
 * @param {object} vacancy
 * @param {string} header
 * @returns {string}
 */
export function formatVacancyCard(vacancy, header = '🆕 Новая релевантная вакансия') {
  const {
    text,
    chatId,
    chatTitle,
    chatUsername,
    messageId,
    contactLabel,
    analysis,
    dmStatusText,
  } = vacancy;

  const messageLink = buildMessageLink({ chatUsername, chatId, messageId });
  const linkLine = messageLink
    ? `<a href="${escapeHtml(messageLink)}">Открыть сообщение в чате</a>`
    : 'ссылка недоступна (приватный чат)';

  const maxSnippetLen = 1200;
  const snippet = text.length > maxSnippetLen ? `${text.slice(0, maxSnippetLen - 3)}...` : text;

  const lines = [
    `<b>${escapeHtml(header)}</b>`,
    dmStatusText ? `<b>Статус ЛС:</b> ${escapeHtml(dmStatusText)}` : null,
    ``,
    `<b>Чат:</b> ${escapeHtml(chatTitle || 'Неизвестный чат')}`,
    `<b>Контакт:</b> ${escapeHtml(contactLabel)}`,
    `<b>Пост:</b> ${linkLine}`,
    `<b>Вердикт ИИ:</b> ${escapeHtml(analysis.reason || '—')}`,
    ``,
    `<b>Описание вакансии:</b>`,
    `<blockquote>${escapeHtml(snippet)}</blockquote>`,
    ``,
    `<b>Продающий текст отклика:</b>`,
    `<pre>${escapeHtml(analysis.cover_letter)}</pre>`,
  ].filter((line) => line !== null);

  return lines.join('\n');
}

/**
 * Builds inline keyboard for a pending vacancy card.
 * @param {string} vacancyId
 * @param {string | null} replyUrl
 * @returns {object}
 */
function buildVacancyKeyboard(vacancyId, replyUrl) {
  const rows = [];
  if (replyUrl) {
    rows.push([{ text: '✉️ Откликнуться', url: replyUrl }]);
  }
  rows.push([
    { text: '✅ Принять', callback_data: `accept:${vacancyId}` },
    { text: '❌ Отклонить', callback_data: `reject:${vacancyId}` },
  ]);
  return { inline_keyboard: rows };
}

/**
 * Sends a new vacancy card with action buttons into the incoming report topic.
 * @param {object} params
 * @param {string} params.botToken
 * @param {string} params.chatId
 * @param {number | undefined} params.threadId
 * @param {string} params.vacancyId
 * @param {object} params.vacancy
 */
export async function sendVacancyCard({ botToken, chatId, threadId, vacancyId, vacancy }) {
  const replyUrl = buildReplyUrl({
    targetUsername: vacancy.analysis?.target_username,
    senderUsername: vacancy.senderUsername,
    senderId: vacancy.senderId,
    coverLetter: vacancy.analysis?.cover_letter || '',
  });

  const payload = {
    chat_id: chatId,
    text: formatVacancyCard(vacancy),
    parse_mode: 'HTML',
    disable_web_page_preview: true,
    reply_markup: buildVacancyKeyboard(vacancyId, replyUrl),
  };

  if (threadId) {
    payload.message_thread_id = threadId;
  }

  return callBotApi(botToken, 'sendMessage', payload);
}

/**
 * Starts Telegram Bot API long polling to handle inline button callbacks.
 * @param {object} params
 * @param {string} params.botToken
 * @param {string} params.reportChatId
 * @param {import('telegram').TelegramClient} params.client
 * @param {object} params.config
 * @param {import('./storage.js').HistoryStorage} params.storage
 * @returns {{ stop: () => void }}
 */
export function startBotPolling({ botToken, reportChatId, client, config, storage }) {
  let stopped = false;
  let offset = 0;
  let activeAbort = null;
  let actionQueue = Promise.resolve();

  const handleCallback = async (query) => {
    const data = query.data || '';
    const [action, vacancyId] = data.split(':');
    const msgChatId = query.message?.chat?.id ? String(query.message.chat.id) : reportChatId;
    const msgId = query.message?.message_id;

    if (!action || !vacancyId) {
      await callBotApi(botToken, 'answerCallbackQuery', {
        callback_query_id: query.id,
        text: 'Некорректные данные кнопки.',
      }).catch(() => {});
      return;
    }

    const vacancy = storage.getPendingVacancy(vacancyId);
    if (!vacancy) {
      await callBotApi(botToken, 'answerCallbackQuery', {
        callback_query_id: query.id,
        text: 'Вакансия уже обработана или устарела.',
        show_alert: true,
      }).catch(() => {});
      return;
    }

    if (action === 'accept' || action === 'reject') {
      const isAccept = action === 'accept';
      const targetThreadId = isAccept ? config.acceptedThreadId : config.rejectedThreadId;
      const header = isAccept ? '✅ Принято в работу' : '❌ Отклонено';

      // Delete original message from incoming topic
      if (msgId) {
        await callBotApi(botToken, 'deleteMessage', {
          chat_id: msgChatId,
          message_id: msgId,
        }).catch((err) => console.error('[Bot] Failed to delete message:', err.message));
      }

      // Send card to target topic (Работы or Отказы) without action buttons
      const movePayload = {
        chat_id: msgChatId,
        text: formatVacancyCard(vacancy, header),
        parse_mode: 'HTML',
        disable_web_page_preview: true,
      };
      if (targetThreadId) {
        movePayload.message_thread_id = targetThreadId;
      }

      await callBotApi(botToken, 'sendMessage', movePayload);
      storage.deletePendingVacancy(vacancyId);

      await callBotApi(botToken, 'answerCallbackQuery', {
        callback_query_id: query.id,
        text: isAccept ? 'Перенесено в ветку «Работы»' : 'Перенесено в ветку «Отказы»',
      }).catch(() => {});
    }
  };

  const pollLoop = async () => {
    console.log('[BotAPI] Long polling запущен (ожидание нажатий кнопок)...');
    while (!stopped) {
      try {
        activeAbort = new AbortController();
        const updates = await callBotApi(
          botToken,
          'getUpdates',
          {
            offset,
            timeout: 25,
            allowed_updates: ['callback_query'],
          },
          activeAbort.signal
        );

        for (const update of updates) {
          offset = Math.max(offset, update.update_id + 1);
          if (update.callback_query) {
            actionQueue = actionQueue
              .then(() => handleCallback(update.callback_query))
              .catch((err) => console.error('[BotAPI] Callback error:', err.message));
          }
        }
      } catch (err) {
        if (stopped || err.name === 'AbortError') break;
        console.error('[BotAPI] Polling error:', err.message);
        await new Promise((r) => setTimeout(r, 3000));
      }
    }
  };

  pollLoop();

  return {
    stop: () => {
      stopped = true;
      if (activeAbort) {
        activeAbort.abort();
      }
    },
  };
}
