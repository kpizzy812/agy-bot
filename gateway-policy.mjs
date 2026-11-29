// Gateway requests are not trusted merely because they arrived over IPC:
// a worker executes arbitrary code for its owner, so every request is scoped here.
const CHAT_METHODS = new Set([
  'sendMessage', 'sendChatAction', 'editMessageText', 'deleteMessage',
  'sendDocument', 'sendPhoto', 'getChat',
]);
const ADMIN_TOPIC_METHODS = new Set([
  'createForumTopic', 'closeForumTopic', 'reopenForumTopic', 'deleteForumTopic',
]);

export function authorizeWorkerRequest(userId, method, payload, allowedFiles, allowedCallbacks, allowedPaths, adminChats = null) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return false;
  if (CHAT_METHODS.has(method) || ADMIN_TOPIC_METHODS.has(method)) {
    if (payload.inline_message_id || payload.business_connection_id) return false;
    const chatId = Number(payload.chat_id);
    if (ADMIN_TOPIC_METHODS.has(method)) return adminChats?.has(chatId) === true;
    if (chatId !== userId && !(adminChats?.has(chatId))) return false;
    if (payload.message_thread_id != null && !adminChats?.has(chatId)) return false;
    return true;
  }
  if (method === 'answerCallbackQuery') {
    return typeof payload.callback_query_id === 'string' && allowedCallbacks.has(payload.callback_query_id);
  }
  if (method === 'getFile') return typeof payload.file_id === 'string' && allowedFiles.has(payload.file_id);
  if (method === 'downloadFile') return typeof payload.file_path === 'string' && allowedPaths.has(payload.file_path);
  return false;
}

export function collectFileIds(message) {
  const ids = [];
  for (const file of [...(message.photo || []), message.voice, message.audio, message.document]) {
    if (typeof file?.file_id === 'string') ids.push(file.file_id);
  }
  return ids;
}
