const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const { test } = require('node:test');
const { runInNewContext } = require('node:vm');

const source = readFileSync(join(__dirname, '../js/media-lifecycle.js'), 'utf8');
const window = {};

runInNewContext(source, { window });

const { getRateLimitMessage, removeCompletedSearchRows, runMediaActions } = window.FileManagerLifecycle;

function deferred() {
  let resolve;
  let reject;

  const promise = new Promise((fulfill, fail) => {
    resolve = fulfill;
    reject = fail;
  });

  return { promise, resolve, reject };
}

function media(id, type = 'files', parentIds = []) {
  return { id, type, parentIds };
}

test('waits for both independent requests before starting the next pair', async () => {
  const pending = [deferred(), deferred(), deferred()];
  const started = [];
  const items = [media(1), media(2), media(3)];
  const run = runMediaActions(items, 'trash', (_action, item) => {
    started.push(item.id);

    return pending[item.id - 1].promise;
  }, () => true, () => {});

  assert.deepEqual(started, [1, 2]);
  pending[1].resolve();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(started, [1, 2]);
  pending[0].resolve();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(started, [1, 2, 3]);
  pending[2].resolve();
  const result = await run;

  assert.equal(result.completed.length, 3);
  assert.equal(result.failure, undefined);
});

for (const action of ['trash', 'restore']) {
  test(action + ' keeps the first error and reports a peer that finishes', async () => {
    const requests = [deferred(), deferred()];
    const started = [];
    const updated = [];
    const items = [media(1), media(2), media(3)];
    const failure = { status: 429 };
    const run = runMediaActions(items, action, (_action, item) => {
      started.push(item.id);

      return requests[item.id - 1].promise;
    }, () => true, affected => updated.push(...affected));

    assert.deepEqual(started, [1, 2]);
    requests[1].reject(failure);
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(started, [1, 2]);
    requests[0].resolve();
    const result = await run;

    assert.deepEqual(started, [1, 2]);
    assert.deepEqual(updated, [items[0]]);
    assert.equal(result.completed.length, 1);
    assert.equal(result.failure.item, items[1]);
    assert.equal(result.failure.error, failure);
  });
}

test('runs folder restores alone and keeps the ready file order', async () => {
  const items = [media(1), media(2, 'folders'), media(3), media(4)];
  const pending = items.map(deferred);
  const started = [];
  const run = runMediaActions(items, 'restore', (_action, item) => {
    started.push(item.id);

    return pending[item.id - 1].promise;
  }, () => true, () => {});

  assert.deepEqual(started, [1]);
  pending[0].resolve();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(started, [1, 2]);
  pending[1].resolve();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(started, [1, 2, 3, 4]);
  pending[2].resolve();
  pending[3].resolve();
  assert.equal((await run).completed.length, 4);
});

test('does not dispatch a file after a folder restore fails', async () => {
  const folder = media(1, 'folders');
  const items = [folder, media(2), media(3)];
  const pending = deferred();
  const started = [];
  const failure = { status: 409 };
  const run = runMediaActions(items, 'restore', (_action, item) => {
    started.push(item.id);

    return pending.promise;
  }, () => true, () => {});

  assert.deepEqual(started, [1]);
  pending.reject(failure);
  const result = await run;

  assert.deepEqual(started, [1]);
  assert.equal(result.completed.length, 0);
  assert.equal(result.failure.item, folder);
  assert.equal(result.failure.error, failure);
});

test('permanent deletion runs one at a time and stops after the first failure', async () => {
  const items = [media(1), media(2, 'folders'), media(3)];
  const pending = [deferred(), deferred()];
  const started = [];
  const updated = [];
  const failure = { status: 409 };
  const run = runMediaActions(items, 'purge', (_action, item) => {
    started.push(item.id);

    return pending[item.id - 1].promise;
  }, () => true, affected => updated.push(...affected));

  assert.deepEqual(started, [1]);
  pending[0].resolve();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(started, [1, 2]);
  pending[1].reject(failure);
  const result = await run;

  assert.deepEqual(started, [1, 2]);
  assert.deepEqual(updated, [items[0]]);
  assert.equal(result.completed.length, 1);
  assert.equal(result.failure.item, items[1]);
  assert.equal(result.failure.error, failure);
});

test('does not continue after the active listing changes', async () => {
  let current = true;
  const pending = [deferred(), deferred()];
  const started = [];
  const updated = [];

  const run = runMediaActions([media(1), media(2), media(3)], 'restore', (_action, item) => {
    started.push(item.id);

    return pending[item.id - 1].promise;
  }, () => current, affected => updated.push(...affected));

  current = false;
  pending[0].resolve();
  pending[1].resolve();
  await run;

  assert.deepEqual(started, [1, 2]);
  assert.deepEqual(updated, []);
});

test('permanently deleting a selected folder covers its selected descendants only', async () => {
  const fileWithSameId = media(1);
  const folder = media(1, 'folders');
  const child = media(2, 'files', [1]);
  const subfolder = media(3, 'folders', [1]);
  const started = [];

  const result = await runMediaActions([fileWithSameId, child, folder, subfolder], 'purge', (_action, item) => {
    started.push(item);
  }, () => true, () => {});

  assert.deepEqual(started, [fileWithSameId, folder]);
  assert.equal(result.completed.length, 4);
});

test('sequences related selections in the right order for restore and soft delete', async () => {
  const folder = media(1, 'folders');
  const child = media(2, 'files', [1]);
  const peer = media(3);

  for (const [action, expected] of [['restore', [folder, child, peer]], ['trash', [child, peer, folder]]]) {
    const started = [];

    await runMediaActions([folder, child, peer], action, (_action, item) => {
      started.push(item);
    }, () => true, () => {});

    assert.deepEqual(started, expected);
  }
});

test('removes off-page purged descendants from cached search without removing unrelated matches', () => {
  const parent = { id: 1, type: 'folder' };
  const sameIdFile = { id: 1, type: 'file' };
  const deletedFile = { id: 2, type: 'file' };
  const unrelated = { id: 3, type: 'folder' };
  const offPageFolder = { id: 4, type: 'folder', parentId: 1 };
  const offPageFile = { id: 5, type: 'file', mediaFolderId: 4, parentFolder: {
    id: 4, parentFolder: { id: 1 }
  } };
  const results = [parent, sameIdFile, deletedFile, unrelated, offPageFolder, offPageFile];
  const folderIds = new Set([1]);
  const fileIds = new Set([2]);

  assert.deepEqual(removeCompletedSearchRows(results, folderIds, fileIds, true), [sameIdFile, unrelated]);
  assert.deepEqual(removeCompletedSearchRows(results, folderIds, fileIds, false), [
    sameIdFile, unrelated, offPageFolder, offPageFile
  ]);
});

test('gives the completed count and retry time for both 429 response shapes', () => {
  const now = Date.now();
  const next = new Date(now + 5000).toISOString();

  for (const responseJSON of [{ nextValidRequestDate: next }, { error: { nextValidRequestDate: next } }]) {
    const message = getRateLimitMessage({ status: 429, responseJSON }, 1, 3, now);

    assert.match(message, /^1 of 3 selected items completed\. Try the remaining items after .+\.$/);
  }

  assert.match(getRateLimitMessage({ status: 429 }, 0, 1, now), /in a moment/);
  assert.equal(getRateLimitMessage({ status: 404 }, 0, 1, now), undefined);
});
