(function() {
  function getTargets(items, action) {
    if (action !== 'purge') {
      return items;
    }

    const folders = new Set(items.filter(item => item.type === 'folders').map(item => item.id));

    // The permanent folder endpoint deletes its trashed descendants.
    return items.filter(item => !item.parentIds.some(id => folders.has(id)));
  }

  function hasPrerequisite(item, pending, action) {
    return pending.some(function(other) {
      if (action === 'restore') {
        return other.type === 'folders' && item.parentIds.includes(other.id);
      }

      return item.type === 'folders' && other.parentIds.includes(item.id);
    });
  }

  function selectBatch(pending, action) {
    // Restore ancestors before their children, and remove children before
    // moving an active ancestor to Trash.
    const batch = pending.filter(item => !hasPrerequisite(item, pending, action)).slice(0, 2);

    if (action === 'purge' || (action === 'restore' && batch.some(item => item.type === 'folders'))) {
      return batch.slice(0, 1);
    }

    return batch;
  }

  async function runBatch(batch, action, request, onSuccess) {
    let failure;

    await Promise.all(batch.map(async function(item) {
      try {
        await request(action, item);
      } catch (error) {
        failure = failure || { item, error };

        return;
      }

      onSuccess(item);
    }));

    return failure;
  }

  async function runMediaActions(items, action, request, canContinue, onSuccess) {
    let pending = getTargets(items, action).slice();
    const completed = new Set();
    const recordSuccess = function(item) {
      const affected = action === 'purge' && item.type === 'folders'
        ? [item, ...items.filter(other => other.parentIds.includes(item.id))]
        : [item];

      affected.forEach(entry => completed.add(entry));

      if (canContinue()) {
        onSuccess(affected);
      }
    };
    let failure;

    while (pending.length && canContinue() && !failure) {
      const batch = selectBatch(pending, action);

      if (!batch.length) {
        break;
      }

      pending = pending.filter(item => !batch.includes(item));
      failure = await runBatch(batch, action, request, recordSuccess);
    }

    return { completed: Array.from(completed), failure };
  }

  function removeCompletedSearchRows(rows, folderIds, fileIds, includeDescendants) {
    return rows.filter(function(item) {
      const isFolder = item.type === 'folder';

      if ((isFolder ? folderIds : fileIds).has(Number(item.id))) {
        return false;
      }

      if (!includeDescendants) {
        return true;
      }

      if (folderIds.has(Number(isFolder ? item.parentId : item.mediaFolderId))) {
        return false;
      }

      for (let parent = item.parentFolder; parent; parent = parent.parentFolder) {
        if (folderIds.has(Number(parent.id))) {
          return false;
        }
      }

      return true;
    });
  }

  function getRateLimitMessage(error, completed, total, now = Date.now()) {
    if (!error || Number(error.status) !== 429) {
      return;
    }

    const body = error.responseJSON || error;
    const next = body.nextValidRequestDate || (body.error && body.error.nextValidRequestDate);
    const retryAt = next ? new Date(next).getTime() : NaN;
    const retryDelay = Number.isFinite(retryAt) && retryAt > now
      ? 'after ' + new Date(retryAt).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit', second: '2-digit' })
      : 'in a moment';

    return completed + ' of ' + total + ' selected items completed. Try the remaining items ' + retryDelay + '.';
  }

  window.FileManagerLifecycle = { runMediaActions, removeCompletedSearchRows, getRateLimitMessage };
}());
