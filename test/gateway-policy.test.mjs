import test from 'node:test';
import assert from 'node:assert/strict';
import { authorizeWorkerRequest, collectFileIds } from '../gateway-policy.mjs';

const files = new Set(['my-file']);
const callbacks = new Set(['my-callback']);
const paths = new Set(['files/my-file']);
const authorize = (method, payload) => authorizeWorkerRequest(123, method, payload, files, callbacks, paths);

test('restricts all chat methods to the worker owner in a private chat', () => {
  for (const method of ['sendMessage', 'sendPhoto', 'sendDocument', 'sendChatAction', 'editMessageText', 'deleteMessage', 'getChat']) {
    assert.equal(authorize(method, { chat_id: 123 }), true, method);
    assert.equal(authorize(method, { chat_id: 456 }), false, method);
    assert.equal(authorize(method, { chat_id: -123 }), false, method);
    assert.equal(authorize(method, { chat_id: 123, message_thread_id: 1 }), false, method);
    assert.equal(authorize(method, { chat_id: 123, inline_message_id: 'other' }), false, method);
  }
});

test('trusted admin may use only chats where they sent updates', () => {
  const chats = new Set([-789]);
  const admin = (method, payload) => authorizeWorkerRequest(123, method, payload, files, callbacks, paths, chats);
  assert.equal(admin('sendMessage', { chat_id: -789, message_thread_id: 3 }), true);
  assert.equal(admin('sendPhoto', { chat_id: -789, message_thread_id: 3 }), true);
  assert.equal(admin('sendMessage', { chat_id: -999 }), false);
  for (const method of ['createForumTopic', 'closeForumTopic', 'reopenForumTopic', 'deleteForumTopic']) {
    assert.equal(admin(method, { chat_id: -789, message_thread_id: 3 }), true, method);
    assert.equal(admin(method, { chat_id: -999, message_thread_id: 3 }), false, method);
    assert.equal(admin(method, { chat_id: 123 }), false, method);
    assert.equal(authorize(method, { chat_id: -789, message_thread_id: 3 }), false, method);
  }
});

test('rejects polling and unapproved worker methods', () => {
  for (const method of ['getUpdates', 'setWebhook', 'getMe', 'forwardMessage', 'copyMessage', 'setMyCommands']) {
    assert.equal(authorize(method, { chat_id: 123 }), false, method);
  }
  assert.equal(authorize('sendMessage', null), false);
  assert.equal(authorize('sendMessage', []), false);
});

test('requires a delivered callback and file for each worker', () => {
  assert.equal(authorize('answerCallbackQuery', { callback_query_id: 'my-callback' }), true);
  assert.equal(authorize('answerCallbackQuery', { callback_query_id: 'other-callback' }), false);
  assert.equal(authorize('getFile', { file_id: 'my-file' }), true);
  assert.equal(authorize('getFile', { file_id: 'other-file' }), false);
  assert.equal(authorize('downloadFile', { file_path: 'files/my-file' }), true);
  assert.equal(authorize('downloadFile', { file_path: 'files/other-file' }), false);
  assert.deepEqual(collectFileIds({ photo: [{ file_id: 'a' }], voice: { file_id: 'b' }, document: { file_id: 'c' } }), ['a', 'b', 'c']);
});
