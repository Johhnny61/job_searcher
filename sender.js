const USERNAME_REGEX = /@([a-zA-Z0-9_]{4,32})/g;

/**
 * Extracts unique @usernames from message text.
 * @param {string} text
 * @returns {string[]}
 */
export function extractUsernames(text) {
  const matches = new Set();
  for (const match of text.matchAll(USERNAME_REGEX)) {
    matches.add(`@${match[1].toLowerCase()}`);
  }
  return [...matches];
}

/**
 * Builds a clickable Telegram message link when possible.
 * @param {object} params
 * @param {string | null} params.chatUsername
 * @param {string} params.chatId
 * @param {number} params.messageId
 * @returns {string | null}
 */
export function buildMessageLink({ chatUsername, chatId, messageId }) {
  if (chatUsername) {
    return `https://t.me/${chatUsername}/${messageId}`;
  }
  const cleanId = String(chatId);
  if (cleanId.startsWith('-100')) {
    return `https://t.me/c/${cleanId.slice(4)}/${messageId}`;
  }
  return null;
}

/**
 * Builds a Telegram URL that opens a chat with the target user with pre-filled cover letter text.
 * Falls back to tg://user?id=... if no username is available.
 * @param {object} params
 * @param {string | null} [params.targetUsername]
 * @param {string | null} [params.senderUsername]
 * @param {string | null} [params.senderId]
 * @param {string} [params.coverLetter]
 * @returns {string | null}
 */
export function buildReplyUrl({ targetUsername = null, senderUsername = null, senderId = null, coverLetter = '' } = {}) {
  const rawUsername = targetUsername || senderUsername;
  if (rawUsername) {
    const cleanUsername = rawUsername.replace(/^@/, '').trim();
    if (cleanUsername) {
      const textParam = coverLetter ? `?text=${encodeURIComponent(coverLetter)}` : '';
      return `https://t.me/${cleanUsername}${textParam}`;
    }
  }
  if (senderId) {
    return `tg://user?id=${senderId}`;
  }
  return null;
}

/**
 * Formats a human-readable Telegram error code/message.
 * @param {any} error
 * @returns {{ code: string, message: string, seconds?: number }}
 */
function classifyTelegramError(error) {
  const errorMessage = error?.errorMessage || error?.message || String(error);

  if (errorMessage.includes('PEER_FLOOD')) {
    return { code: 'PEER_FLOOD', message: 'PEER_FLOOD (временное ограничение на новые диалоги)' };
  }
  if (errorMessage.includes('USER_PRIVACY_RESTRICTED')) {
    return { code: 'USER_PRIVACY_RESTRICTED', message: 'USER_PRIVACY_RESTRICTED (закрыты ЛС настройками приватности)' };
  }
  if (errorMessage.includes('CHAT_WRITE_FORBIDDEN')) {
    return { code: 'CHAT_WRITE_FORBIDDEN', message: 'CHAT_WRITE_FORBIDDEN (нет прав писать пользователю)' };
  }
  if (errorMessage.includes('USERNAME_NOT_OCCUPIED') || errorMessage.includes('USERNAME_INVALID')) {
    return { code: 'USERNAME_INVALID', message: `Контакт не найден (${errorMessage})` };
  }

  const floodMatch = errorMessage.match(/FLOOD_WAIT_(\d+)/);
  if (floodMatch || typeof error?.seconds === 'number') {
    const seconds = floodMatch ? Number.parseInt(floodMatch[1], 10) : error.seconds;
    return { code: 'FLOOD_WAIT', message: `FLOOD_WAIT (${seconds} сек.)`, seconds };
  }

  return { code: 'ERROR', message: errorMessage };
}

/**
 * Checks whether there is already an existing message history with the recipient.
 * @param {import('telegram').TelegramClient} client
 * @param {any} targetEntity
 * @returns {Promise<boolean>}
 */
async function hasPriorConversation(client, targetEntity) {
  const history = await client.getMessages(targetEntity, { limit: 1 });
  return Array.isArray(history) && history.length > 0;
}

/**
 * Safely sends a cover letter in DM via the GramJS userbot when triggered by the user.
 * Enforces hourly/daily limits, prior conversation check, and flood/privacy error handling.
 * @param {object} params
 * @param {import('telegram').TelegramClient} params.client
 * @param {object} params.config
 * @param {import('./storage.js').HistoryStorage} params.storage
 * @param {object} params.vacancy
 * @returns {Promise<{ ok: boolean, alreadyTalked?: boolean, statusText: string }>}
 */
export async function sendDirectCoverLetter({ client, config, storage, vacancy }) {
  const { senderId, senderUsername, contactLabel, analysis } = vacancy;
  const targetUsername = analysis.target_username;

  const limitCheck = storage.canSendResponse();
  if (!limitCheck.allowed) {
    console.log(`[Sender] Blocked by rate limit: ${limitCheck.reason}`);
    return {
      ok: false,
      statusText: `⏸ Не отправлено (${limitCheck.reason})`,
    };
  }

  try {
    const recipientRef = targetUsername || (senderId ? Number(senderId) : null);
    if (!recipientRef) {
      throw new Error('Не удалось определить получателя (нет ни @username, ни senderId)');
    }

    const targetEntity = await client.getEntity(recipientRef);

    // Check Telegram dialog history via client.getMessages
    const alreadyTalked = await hasPriorConversation(client, targetEntity);
    if (alreadyTalked) {
      console.log(`[Sender] Prior conversation exists with ${contactLabel}, skipping DM.`);
      storage.markUserContacted({ senderId, username: targetUsername || senderUsername });
      return {
        ok: false,
        alreadyTalked: true,
        statusText: '⏭ Пропущено: с контактом уже была переписка в ЛС',
      };
    }

    await client.sendMessage(targetEntity, { message: analysis.cover_letter });
    storage.recordSentResponse();
    storage.markUserContacted({ senderId, username: targetUsername || senderUsername });

    const counts = storage.canSendResponse();
    console.log(
      `[Sender] DM sent to ${contactLabel}. Limits: ${counts.hourlyCount}/${config.maxResponsesPerHour}h, ${counts.dailyCount}/${config.maxResponsesPerDay}d`
    );

    return {
      ok: true,
      statusText: '✅ Отправлено в ЛС',
    };
  } catch (error) {
    const classified = classifyTelegramError(error);
    console.error(`[Sender] Failed to send DM to ${contactLabel}: ${classified.message}`);

    if (classified.code === 'PEER_FLOOD') {
      storage.setPeerFloodCooldown(config.peerFloodCooldownHours);
    }

    if (classified.code === 'USER_PRIVACY_RESTRICTED' || classified.code === 'CHAT_WRITE_FORBIDDEN') {
      storage.markUserContacted({ senderId, username: targetUsername || senderUsername });
    }

    return {
      ok: false,
      statusText: `❌ Ошибка ЛС: ${classified.message}`,
    };
  }
}
