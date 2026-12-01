import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import readline from 'node:readline/promises';
import { stdin as input, stdout as output } from 'node:process';

import { Api, TelegramClient } from 'telegram';
import { StringSession } from 'telegram/sessions/index.js';
import { NewMessage } from 'telegram/events/index.js';
import { getPeerId } from 'telegram/Utils.js';

import { loadConfig, parseBooleanEnv } from './config.js';
import { HistoryStorage, hashText, normalizeText } from './storage.js';
import { analyzeVacancy } from './ai.js';
import { extractUsernames } from './sender.js';
import { sendVacancyCard, startBotPolling } from './bot.js';

const STOP_WORDS = [
  'ищу работу',
  'сделаю сайт',
  'услуги программиста',
  'мое портфолио',
  'резюме',
  'бесплатный вебинар',
  'бесплатный мастер-класс',
  'запись на курс',
  'старт курса',
  'скидка на курс',
  'обучение с нуля',
  'научись зарабатывать',
  'марафон по',
];

const NICHE_KEYWORDS = [
  'сайт',
  'лендинг',
  'лэндинг',
  'верст',
  'бот',
  'telegram',
  'телеграм',
  'тг',
  'приложен',
  'mini app',
  'webapp',
  'web app',
  'редакт',
  'копирайт',
  'текст',
  'стать',
  'frontend',
  'backend',
  'fullstack',
  'фуллстек',
  'фронтенд',
  'бэкенд',
  'разработ',
  'скрипт',
  'парсер',
  'интеграц',
  'crm',
  'amocrm',
  'амоцрм',
  'bitrix',
  'битрикс',
  'эквайринг',
  'оплат',
  'нейросет',
  'openai',
  'gemini',
  'claude',
  'автоматиз',
  'react',
  'node.js',
  'nodejs',
  'javascript',
  'html',
  'css',
  'vps',
  'docker',
  'seo',
];

const LINK_REGEX = /(?:https?:\/\/|t\.me\/)\S+/gi;
const MAX_LINKS_ALLOWED = 3;

/**
 * Checks whether normalized text contains any self-promotion/course-spam stop-words.
 * @param {string} normalizedText
 * @returns {string | null} Matched stop-word or null
 */
function findStopWord(normalizedText) {
  for (const word of STOP_WORDS) {
    if (normalizedText.includes(word)) {
      return word;
    }
  }
  return null;
}

/**
 * Checks whether normalized text contains at least one niche keyword root.
 * @param {string} normalizedText
 * @returns {boolean}
 */
function hasNicheKeyword(normalizedText) {
  return NICHE_KEYWORDS.some((kw) => normalizedText.includes(kw));
}

/**
 * Counts URLs / t.me links in text to filter out digests and link-spam.
 * @param {string} text
 * @returns {number}
 */
function countLinks(text) {
  const matches = text.match(LINK_REGEX);
  return matches ? matches.length : 0;
}

/**
 * Resolves a chat identifier (username or numeric ID string) into a GramJS entity.
 * @param {TelegramClient} client
 * @param {string} rawChat
 */
async function resolveChatEntity(client, rawChat) {
  const lookup = /^-?\d+$/.test(rawChat) ? Number(rawChat) : rawChat;
  return client.getEntity(lookup);
}

/**
 * Resolves a target chat and joins it if the userbot is not yet a member.
 * Supports @usernames, public links, numeric IDs, and private invite hashes (+hash / joinchat/hash).
 * @param {TelegramClient} client
 * @param {string} chatRef
 * @returns {Promise<any>}
 */
async function ensureJoinedAndResolveChat(client, chatRef) {
  const inviteMatch = chatRef.match(/^(?:\+|joinchat\/)([a-zA-Z0-9_-]+)$/);

  if (inviteMatch) {
    const hash = inviteMatch[1];
    const check = await client.invoke(new Api.messages.CheckChatInvite({ hash }));
    if (check.className === 'ChatInviteAlready') {
      return check.chat;
    }
    const updates = await client.invoke(new Api.messages.ImportChatInvite({ hash }));
    const joinedChat = updates?.chats?.[0];
    if (!joinedChat) {
      throw new Error(`Не удалось получить чат после вступления по инвайту "${chatRef}"`);
    }
    console.log(`[Chats] Вступил в приватный чат "${joinedChat.title || chatRef}"`);
    return joinedChat;
  }

  const entity = await resolveChatEntity(client, chatRef);

  if (entity?.className === 'Channel' && entity.left) {
    try {
      await client.invoke(new Api.channels.JoinChannel({ channel: entity }));
      console.log(`[Chats] Вступил в чат "${entity.title || chatRef}"`);
    } catch (err) {
      const msg = err?.errorMessage || err?.message || '';
      if (msg.includes('USER_ALREADY_PARTICIPANT')) {
        return entity;
      }
      if (msg.includes('INVITE_REQUEST_SENT')) {
        console.warn(`[Chats] Отправлена заявка на вступление в "${entity.title || chatRef}", ожидает одобрения.`);
        return entity;
      }
      throw err;
    }
  }

  return entity;
}

/**
 * Starts a minimal HTTP server returning 200 OK for cloud container healthchecks.
 * @param {number} port
 * @returns {http.Server}
 */
function startHealthServer(port) {
  const server = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(
      JSON.stringify({
        status: 'ok',
        uptimeSeconds: Math.round(process.uptime()),
      })
    );
  });

  server.listen(port, '0.0.0.0', () => {
    console.log(`[HTTP] Healthcheck server listening on port ${port}`);
  });

  return server;
}

/**
 * Authorizes the GramJS client (using saved session or interactive CLI prompts).
 * @param {TelegramClient} client
 * @param {string} sessionFile
 * @param {boolean} hasSavedSession
 */
async function authenticateClient(client, sessionFile, hasSavedSession) {
  if (hasSavedSession) {
    await client.connect();
    const authorized = await client.checkAuthorization();
    if (authorized) {
      return;
    }
    console.warn('[Auth] Saved session is invalid or expired. Starting interactive login...');
  }

  const rl = readline.createInterface({ input, output });
  try {
    await client.start({
      phoneNumber: async () => (await rl.question('Введите номер телефона (в формате +7...): ')).trim(),
      password: async () => (await rl.question('Введите пароль 2FA (если установлен, иначе Enter): ')).trim(),
      phoneCode: async () => (await rl.question('Введите код из Telegram: ')).trim(),
      onError: (err) => console.error('[Auth] Ошибка авторизации:', err.message),
    });
  } finally {
    rl.close();
  }

  const savedSession = client.session.save();
  fs.writeFileSync(sessionFile, savedSession, 'utf8');
  console.log(`\n[Auth] Сессия сохранена в файл: ${sessionFile}`);
  console.log('[Auth] Для облачного деплоя скопируйте эту строку в переменную SESSION_STRING в .env:\n');
  console.log(savedSession);
  console.log('');
}

/**
 * Evaluates a single Telegram message (from live updates or chat history)
 * and sends a vacancy card if it passes all filters and AI analysis.
 * @returns {Promise<boolean>} true if Gemini AI was called (for optional pacing)
 */
async function handleVacancyMessage({
  message,
  chatId,
  chatMeta,
  config,
  storage,
  meId,
  canonicalReportChatId,
}) {
  if (!message || !message.message) return false;

  const text = message.message.trim();

  // 1. Ignore own messages
  if (message.out) return false;

  const sender = await message.getSender().catch(() => null);
  const senderId = message.senderId ? String(message.senderId) : sender?.id ? String(sender.id) : null;

  if (senderId === meId) return false;

  // 2. Ignore bots
  if (sender?.bot) return false;

  // 3. Length check
  if (text.length < config.minMessageLength || text.length > config.maxMessageLength) {
    return false;
  }

  // 4. Stop-words, link-digest, and niche-keywords check (before calling Gemini)
  const normalized = normalizeText(text);
  const matchedStopWord = findStopWord(normalized);
  if (matchedStopWord) {
    return false;
  }

  if (countLinks(text) > MAX_LINKS_ALLOWED) {
    return false;
  }

  if (!hasNicheKeyword(normalized)) {
    return false;
  }

  // 5. History deduplication check (hash + user)
  const textHash = hashText(text);
  if (storage.isHashProcessed(textHash)) {
    return false;
  }

  const mentionedUsernames = extractUsernames(text);
  if (storage.isUserContacted({ senderId, usernames: mentionedUsernames })) {
    return false;
  }

  // 6. AI analysis via Gemini
  console.log(`[AI] Анализ поста (${text.length} симв.) из "${chatMeta.title}"...`);
  const analysis = await analyzeVacancy({ text, config });
  storage.markHashProcessed(textHash);

  console.log(
    `[AI] Результат: is_vacancy=${analysis.is_vacancy}, is_relevant=${analysis.is_relevant}, ` +
      `target=${analysis.target_username || 'author'}, reason="${analysis.reason}"`
  );

  if (!analysis.is_vacancy || !analysis.is_relevant || !analysis.cover_letter) {
    return true;
  }

  if (
    analysis.target_username &&
    storage.isUserContacted({ senderId: null, usernames: [analysis.target_username] })
  ) {
    console.log(`[Filter] Контакт ${analysis.target_username} уже получал отклик ранее, пропуск.`);
    return true;
  }

  // 7. Save pending vacancy and send interactive card with buttons
  const contactLabel = analysis.target_username
    ? analysis.target_username
    : sender?.username
      ? `@${sender.username}`
      : senderId
        ? `tg://user?id=${senderId}`
        : 'неизвестно';

  const vacancyId = crypto.randomBytes(6).toString('hex');
  const vacancy = {
    text,
    senderId,
    senderUsername: sender?.username || null,
    contactLabel,
    chatId,
    chatTitle: chatMeta.title,
    chatUsername: chatMeta.username,
    messageId: message.id,
    analysis,
    dmSent: false,
    dmStatusText: '',
  };

  storage.savePendingVacancy(vacancyId, vacancy);

  await sendVacancyCard({
    botToken: config.botToken,
    chatId: canonicalReportChatId,
    threadId: config.reportThreadId,
    vacancyId,
    vacancy,
  });

  console.log(`[BotAPI] Карточка вакансии #${vacancyId} отправлена в группу.`);
  return true;
}

/**
 * Scans recent message history across all target chats on startup.
 */
async function scanTargetChatsHistory({
  client,
  targetChatMap,
  config,
  storage,
  meId,
  canonicalReportChatId,
}) {
  if (!config.historyCheck) {
    console.log('[History] Сканирование истории отключено (HISTORY_CHECK=false).');
    return;
  }

  if (config.historyScanLimit <= 0) {
    console.log('[History] Сканирование истории отключено (HISTORY_SCAN_LIMIT <= 0).');
    return;
  }

  const minTimestampSec = Math.floor(Date.now() / 1000) - config.historyScanMaxAgeHours * 3600;
  console.log(
    `[History] Запуск сканирования истории: до ${config.historyScanLimit} сообщений за последние ${config.historyScanMaxAgeHours}ч в ${targetChatMap.size} чатах...`
  );

  let aiCalls = 0;
  for (const [chatId, chatMeta] of targetChatMap.entries()) {
    try {
      const messages = await client.getMessages(chatMeta.entity, { limit: config.historyScanLimit });
      // Process chronologically (oldest to newest) within the time window
      const recentMessages = [...messages]
        .reverse()
        .filter((msg) => typeof msg?.date === 'number' && msg.date >= minTimestampSec);

      for (const message of recentMessages) {
        try {
          const usedAi = await handleVacancyMessage({
            message,
            chatId,
            chatMeta,
            config,
            storage,
            meId,
            canonicalReportChatId,
          });
          if (usedAi) {
            aiCalls += 1;
          }
        } catch (err) {
          console.error(`[History] Ошибка анализа сообщения ${message?.id} в "${chatMeta.title}":`, err.message);
        }
      }
    } catch (err) {
      console.error(`[History] Не удалось прочитать историю чата "${chatMeta.title}":`, err.message);
    }
  }

  console.log(`[History] Сканирование истории завершено (проанализировано через ИИ: ${aiCalls}).`);
}

async function main() {
  const isAuthOnly = process.argv.includes('--auth');
  const config = loadConfig({ authOnly: isAuthOnly });

  const historyCheckArg = process.argv.find(
    (arg) => arg.startsWith('--history_check=') || arg.startsWith('--history-check=')
  );
  if (historyCheckArg) {
    const [, rawValue = ''] = historyCheckArg.split('=');
    config.historyCheck = parseBooleanEnv(rawValue, config.historyCheck, '--history_check');
  }
  console.log(`[Config] HISTORY_CHECK=${config.historyCheck}`);

  const storage = new HistoryStorage(config.historyFile, {
    ttlDays: config.historyTtlDays,
    maxPerHour: config.maxResponsesPerHour,
    maxPerDay: config.maxResponsesPerDay,
  });

  const stringSession = new StringSession(config.sessionString);
  const client = new TelegramClient(stringSession, config.apiId, config.apiHash, {
    connectionRetries: 5,
  });

  await authenticateClient(client, config.sessionFile, Boolean(config.sessionString));

  if (isAuthOnly) {
    await client.disconnect();
    console.log('[Auth] Авторизация завершена.');
    process.exit(0);
  }

  const me = await client.getMe();
  const meId = String(me.id);
  console.log(`[Bot] Авторизован как: ${me.firstName || ''} (@${me.username || 'no_username'}, id=${meId})`);

  // Resolve target chats and auto-join if not yet a member
  const targetChatMap = new Map();
  for (const chatRef of config.targetChats) {
    try {
      const entity = await ensureJoinedAndResolveChat(client, chatRef);
      const peerId = String(getPeerId(entity));
      targetChatMap.set(peerId, {
        title: entity.title || entity.username || chatRef,
        username: entity.username || null,
        entity,
      });
      console.log(`[Chats] Отслеживается чат: "${entity.title || chatRef}" (peerId=${peerId})`);
    } catch (err) {
      console.error(`[Chats] Не удалось найти/войти в чат "${chatRef}": ${err.message}`);
    }
  }

  if (targetChatMap.size === 0) {
    throw new Error('Ни один из TARGET_CHATS не удалось резолвить. Проверьте список чатов и подписку аккаунта.');
  }

  // Resolve report group entity
  const reportEntity = await resolveChatEntity(client, config.reportChatId);
  const canonicalReportChatId = String(getPeerId(reportEntity));
  console.log(
    `[Report] Карточки будут отправляться в "${reportEntity.title || config.reportChatId}" (${canonicalReportChatId})` +
      (config.reportThreadId ? ` (ветка входящих: ${config.reportThreadId})` : '')
  );

  // Start HTTP healthcheck server
  const httpServer = startHealthServer(config.port);

  // Start Bot API polling for inline button callbacks (Откликнуться / Принять / Отклонить)
  const botPoller = startBotPolling({
    botToken: config.botToken,
    reportChatId: canonicalReportChatId,
    client,
    config,
    storage,
  });

  const listenStartedAtSec = Math.floor(Date.now() / 1000) - 5;

  client.addEventHandler(async (event) => {
    try {
      const message = event.message;
      const chatId = message?.chatId ? String(message.chatId) : null;
      if (!chatId || !targetChatMap.has(chatId)) return;

      if (!config.historyCheck && typeof message?.date === 'number' && message.date < listenStartedAtSec) {
        return;
      }

      await handleVacancyMessage({
        message,
        chatId,
        chatMeta: targetChatMap.get(chatId),
        config,
        storage,
        meId,
        canonicalReportChatId,
      });
    } catch (err) {
      console.error('[Handler] Ошибка обработки сообщения:', err.message);
    }
  }, new NewMessage({}));

  console.log('[Bot] Userbot запущен и слушает новые сообщения...');

  if (config.historyCheck) {
    // Scan recent history in background so HTTP healthcheck stays responsive immediately
    scanTargetChatsHistory({
      client,
      targetChatMap,
      config,
      storage,
      meId,
      canonicalReportChatId,
    }).catch((err) => console.error('[History] Критическая ошибка сканирования:', err));
  } else {
    console.log('[History] Анализ старых сообщений отключен (HISTORY_CHECK=false). Ожидание только новых сообщений.');
  }

  const shutdown = async (signal) => {
    console.log(`\n[Bot] Получен сигнал ${signal}, завершение работы...`);
    botPoller.stop();
    httpServer.close();
    await client.disconnect().catch(() => {});
    process.exit(0);
  };

  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
}

main().catch((err) => {
  console.error('[Fatal]', err);
  process.exit(1);
});
