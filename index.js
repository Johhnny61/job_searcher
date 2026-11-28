import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import readline from 'node:readline/promises';
import { stdin as input, stdout as output } from 'node:process';

import { Api, TelegramClient } from 'telegram';
import { StringSession } from 'telegram/sessions/index.js';
import { NewMessage } from 'telegram/events/index.js';
import { getPeerId } from 'telegram/Utils.js';

import { loadConfig } from './config.js';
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
];

/**
 * Checks whether normalized text contains any self-promotion stop-words.
 * @param {string} text
 * @returns {string | null} Matched stop-word or null
 */
function findStopWord(text) {
  const normalized = normalizeText(text);
  for (const word of STOP_WORDS) {
    if (normalized.includes(word)) {
      return word;
    }
  }
  return null;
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

async function main() {
  const isAuthOnly = process.argv.includes('--auth');
  const config = loadConfig({ authOnly: isAuthOnly });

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

  client.addEventHandler(async (event) => {
    try {
      const message = event.message;
      if (!message || !message.message) return;

      const chatId = message.chatId ? String(message.chatId) : null;
      if (!chatId || !targetChatMap.has(chatId)) return;

      const chatMeta = targetChatMap.get(chatId);
      const text = message.message.trim();

      // 1. Ignore own messages
      if (message.out) return;

      const sender = await message.getSender().catch(() => null);
      const senderId = message.senderId ? String(message.senderId) : sender?.id ? String(sender.id) : null;

      if (senderId === meId) return;

      // 2. Ignore bots
      if (sender?.bot) return;

      // 3. Length check
      if (text.length < config.minMessageLength || text.length > config.maxMessageLength) {
        return;
      }

      // 4. Stop-words check (self-promotion filter)
      const matchedStopWord = findStopWord(text);
      if (matchedStopWord) {
        console.log(`[Filter] Пропущено по стоп-слову ("${matchedStopWord}") в чате "${chatMeta.title}"`);
        return;
      }

      // 5. History deduplication check (hash + user)
      const textHash = hashText(text);
      if (storage.isHashProcessed(textHash)) {
        console.log(`[Filter] Дубль текста (hash=${textHash.slice(0, 8)}...) в чате "${chatMeta.title}"`);
        return;
      }

      const mentionedUsernames = extractUsernames(text);
      if (storage.isUserContacted({ senderId, usernames: mentionedUsernames })) {
        console.log(`[Filter] Пользователь уже получал отклик ранее, пропуск.`);
        return;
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
        return;
      }

      // Re-check extracted target_username against contactedUsers
      if (
        analysis.target_username &&
        storage.isUserContacted({ senderId: null, usernames: [analysis.target_username] })
      ) {
        console.log(`[Filter] Контакт ${analysis.target_username} уже получал отклик ранее, пропуск.`);
        return;
      }

      // 7. Save pending vacancy and send interactive card with buttons to incoming topic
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
    } catch (err) {
      console.error('[Handler] Ошибка обработки сообщения:', err.message);
    }
  }, new NewMessage({}));

  console.log('[Bot] Userbot запущен и слушает новые сообщения...');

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
