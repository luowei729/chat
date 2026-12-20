import test from 'node:test';
import assert from 'node:assert/strict';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Store } from '../store.js';
import { config as defaultConfig } from '../config.js';

async function makeStore(overrides = {}) {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'chat-store-'));
  const config = {
    ...defaultConfig,
    dataDir: dir,
    ttlMs: 5000,
    ttlDays: 0,
    maxRoomMessages: 5,
    pendingGraceMs: 2000,
    orphanGraceMs: 2000,
    ...overrides,
  };
  const store = new Store(config);
  await store.init();
  return { store, dir };
}

test('过期消息与附件在 prune 时被完整删除，空房间文件也消失', async () => {
  const { store } = await makeStore();
  const attId = store.newId();
  const file = store.filePath(attId);
  await fsp.writeFile(file, 'hello');
  const msg = {
    id: store.newId(),
    roomId: 'r1',
    senderId: 'dev1',
    senderName: 'a',
    kind: 'file',
    ts: Date.now(),
    attachment: { id: attId, name: 'a.txt', size: 5, mime: 'application/octet-stream', kind: 'file' },
  };
  await store.addMessage('r1', msg);
  assert.equal((await fsp.readdir(store.filesDir)).length, 1);

  // 把时间拨到 10 秒后，消息应过期
  const realNow = Date.now;
  Date.now = () => realNow() + 10000;
  try {
    const res = await store.pruneExpired();
    assert.equal(res.removedMessages, 1);
    assert.equal(res.removedFiles, 1);
    assert.equal(res.removedRooms, 1);
  } finally {
    Date.now = realNow;
  }

  assert.equal(store.getMessages('r1').length, 0);
  await assert.rejects(fsp.stat(file));
  await assert.rejects(fsp.stat(store.roomFile('r1')));
});

test('上传后未发成消息的 pending 与孤儿文件会被回收', async () => {
  const { store } = await makeStore();
  const id = store.newId();
  await fsp.writeFile(store.filePath(id), 'pending-data');
  store.addPending({ id, roomId: 'r2', deviceId: 'dev1', kind: 'file', mime: 'application/octet-stream', name: 'x', size: 12 });

  const realNow = Date.now;
  Date.now = () => realNow() + 5000;
  try {
    await store.pruneExpired();
  } finally {
    Date.now = realNow;
  }
  assert.equal(store.pending.size, 0);
  await assert.rejects(fsp.stat(store.filePath(id)));
});

test('单房间消息超上限时丢弃最旧消息并删除其文件', async () => {
  const { store } = await makeStore({ maxRoomMessages: 3 });
  for (let i = 0; i < 5; i++) {
    const attId = store.newId();
    await fsp.writeFile(store.filePath(attId), 'x');
    await store.addMessage('r3', {
      id: store.newId(),
      roomId: 'r3',
      senderId: 'dev1',
      senderName: 'a',
      kind: 'file',
      ts: Date.now(),
      attachment: { id: attId, name: 'x', size: 1, mime: 'application/octet-stream', kind: 'file' },
    });
  }
  assert.equal(store.getMessages('r3').length, 3);
  assert.equal((await fsp.readdir(store.filesDir)).length, 3);
});

test('takePending 校验房间、设备与一次性使用', async () => {
  const { store } = await makeStore();
  const id = store.newId();
  store.addPending({ id, roomId: 'r4', deviceId: 'devA', kind: 'file', mime: 'application/octet-stream', name: 'x', size: 1 });
  assert.equal(store.takePending(id, 'r4', 'devB'), null);
  assert.equal(store.takePending(id, 'r5', 'devA'), null);
  const got = store.takePending(id, 'r4', 'devA');
  assert.ok(got);
  assert.equal(store.takePending(id, 'r4', 'devA'), null);
});
