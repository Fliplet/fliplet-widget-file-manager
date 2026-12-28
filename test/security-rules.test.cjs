const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const { test } = require('node:test');
const { runInNewContext } = require('node:vm');

const source = readFileSync(join(__dirname, '../js/security-rules.js'), 'utf8');

function createPanel(handleRequest) {
  const handlers = new Map();
  const elements = new Map();
  const requests = [];
  const confirmations = [];
  const modalMessages = [];
  const document = { querySelector: () => null };
  const window = {};
  let appId;

  function element(selector) {
    if (elements.has(selector)) return elements.get(selector);

    const data = new Map();
    const properties = new Map();
    const classes = new Set();
    let content = '';
    const result = {
      length: selector === '.file-row.active' ? 0 : 1,
      find: child => element(selector + ' ' + child),
      closest: parent => element(selector + ' ' + parent),
      on: (_event, target, handler) => handlers.set(target, handler),
      ready() {},
      css() { return this; },
      each() { return this; },
      show() { return this.toggle(true); },
      hide() { return this.toggle(false); },
      toggle(value) { return this.prop('visible', value); },
      prepend() { return this; },
      remove() { return this; },
      empty() { return this.html(''); },
      append(value) {
        content += value;

        return this;
      },
      html(value) {
        if (value === undefined) return content;
        content = value;

        return this;
      },
      text(value) { return this.html(value); },
      data(key, value) {
        if (value === undefined) return data.get(key);
        data.set(key, value);

        return this;
      },
      prop(key, value) {
        if (value === undefined) return properties.get(key);
        properties.set(key, value);

        return this;
      },
      hasClass: name => classes.has(name),
      addClass(name) {
        classes.add(name);

        return this;
      },
      removeClass(name) {
        classes.delete(name);

        return this;
      },
      toggleClass(name, active) { return active ? this.addClass(name) : this.removeClass(name); }
    };

    elements.set(selector, result);

    return result;
  }

  element.fn = {};

  const Fliplet = {
    Env: { get: key => key === 'appId' ? appId : undefined },
    API: {
      request(options) {
        const request = JSON.parse(JSON.stringify(options));

        requests.push(request);

        return Promise.resolve().then(() => handleRequest(request));
      }
    },
    Modal: {
      confirm: () => Promise.resolve(confirmations.shift()),
      alert: message => modalMessages.push(message)
    }
  };

  runInNewContext(source, {
    $: element, document, window, Fliplet, console,
    MutationObserver: class {},
    setTimeout() {}
  });

  window.FileSecurityRules.init({ appRoleId: 1, orgRoleId: 1, organizationId: 18 });
  appId = 41;

  return {
    open: window.FileSecurityRules.openSecurityPanel,
    requests,
    confirmations,
    modalMessages,
    element,
    click(selector, data = {}) {
      const control = {};
      const button = element(control);

      Object.entries(data).forEach(([key, value]) => button.data(key, value));

      return handlers.get(selector).call(control, { preventDefault() {} });
    }
  };
}

const disabledRead = { allow: 'all', type: ['read'], enabled: false };
const signedInRead = { allow: 'loggedIn', type: ['read'], enabled: true };

function snapshot(revision, rules) {
  return {
    accessRules: rules.filter(rule => rule.enabled !== false),
    storedRules: rules,
    rawEffectiveRules: rules,
    policyRevision: revision,
    inheritedFrom: { type: 'self' }
  };
}

async function flush() {
  await new Promise(resolve => setImmediate(resolve));
}

function addPreset(panel, index) {
  panel.click('[data-preconfigured-rule]', { 'preconfigured-rule': index });
}

test('saves the exact open-panel revision and keeps disabled rules', async() => {
  let rules = [disabledRead];
  const panel = createPanel(request => {
    if (request.method === 'PUT') {
      rules = request.data.accessRules;

      return { accessRules: rules };
    }

    return snapshot('folder-revision', rules);
  });

  await panel.open('folder', 8, 'Staff');
  addPreset(panel, 2);
  panel.click('.btn-save-rules');
  await flush();

  assert.deepEqual(panel.requests, [
    { url: 'v1/media/folders/8/accessRules', cache: false },
    {
      url: 'v1/media/folders/8/accessRules/guarded',
      method: 'PUT',
      data: {
        accessRules: [disabledRead, { allow: 'loggedIn', type: ['create'], enabled: true, appId: null }],
        expectedPolicyRevision: 'folder-revision'
      }
    },
    { url: 'v1/media/folders/8/accessRules', cache: false }
  ]);
  assert.equal(panel.modalMessages[0].title, 'Rules saved');
});

test('keeps a conflicted draft until the user chooses to reload', async() => {
  let reads = 0;
  const panel = createPanel(request => {
    if (request.method === 'PUT') {
      return Promise.reject({ status: 409, responseJSON: { error: 'MEDIA_POLICY_CHANGED' } });
    }

    reads++;

    return reads === 1 ? snapshot('old', [disabledRead]) : snapshot('new', [signedInRead]);
  });

  await panel.open('folder', 8, 'Staff');
  addPreset(panel, 2);
  panel.click('.btn-save-rules');
  await flush();

  const save = panel.element('.btn-save-rules');
  const status = panel.element('#security-policy-status p');
  const table = panel.element('#security-rules-tbody');

  assert.match(status.text(), /draft is still here/);
  assert.match(table.html(), /Create/);
  assert.equal(save.prop('disabled'), true);

  panel.click('.btn-save-rules');
  panel.confirmations.push(false);
  panel.click('[data-reload-security-rules]');
  await flush();

  assert.equal(panel.requests.length, 2);
  assert.match(table.html(), /Create/);

  panel.confirmations.push(true);
  panel.click('[data-reload-security-rules]');
  await flush();

  assert.doesNotMatch(table.html(), /Create/);
  assert.match(table.html(), /Logged in users/);
  addPreset(panel, 2);
  panel.click('.btn-save-rules');
  await flush();

  assert.equal(panel.requests[3].data.expectedPolicyRevision, 'new');
});

test('an earlier panel response cannot replace the active snapshot', async() => {
  let releaseFirst;
  const first = new Promise(resolve => { releaseFirst = resolve; });
  const panel = createPanel(request => {
    if (request.method === 'PUT') return { accessRules: request.data.accessRules };

    return request.url.includes('/folders/8/') ? first : snapshot('file-revision', []);
  });

  const previous = panel.open('folder', 8, 'Staff');

  await panel.open('file', 9, 'Logo');
  releaseFirst(snapshot('folder-revision', [disabledRead]));
  await previous;

  addPreset(panel, 3);
  panel.click('.btn-save-rules');
  await flush();

  const [write] = panel.requests.filter(request => request.method === 'PUT');

  assert.equal(write.url, 'v1/media/files/9/accessRules/guarded');
  assert.equal(write.data.expectedPolicyRevision, 'file-revision');
  assert.equal(write.data.accessRules.length, 1);
});

test('an app-root panel without a current policy revision cannot save', async() => {
  const panel = createPanel(() => ({ accessRules: [signedInRead] }));

  await panel.open('folder', 'root', 'App Files');
  addPreset(panel, 2);
  panel.click('.btn-save-rules');
  await flush();

  assert.deepEqual(panel.requests, [{ url: 'v1/media/apps/41/accessRules', cache: false }]);
  assert.equal(panel.element('.btn-save-rules').prop('disabled'), true);
});
test('a completed write leaves a different open panel and its revision intact', async() => {
  let finishWrite;
  const writeResult = new Promise(resolve => { finishWrite = resolve; });
  const panel = createPanel(request => {
    if (request.method === 'PUT' && request.url.includes('/files/')) return writeResult;
    if (request.method === 'PUT') return { accessRules: request.data.accessRules };

    return request.url.includes('/files/') ? snapshot('file-revision', []) : snapshot('org-revision', []);
  });

  await panel.open('file', 9, 'Logo');
  addPreset(panel, 3);
  panel.click('.btn-save-rules');

  await panel.open('organization', 18, 'Organization files');
  finishWrite({ accessRules: [signedInRead] });
  await flush();

  assert.equal(panel.modalMessages.length, 0);
  assert.equal(panel.requests.filter(request => request.url === 'v1/media/files/9/accessRules').length, 1);

  addPreset(panel, 2);
  panel.click('.btn-save-rules');
  await flush();

  const [, write] = panel.requests.filter(request => request.method === 'PUT');

  assert.equal(write.url, 'v1/media/organizations/18/accessRules/guarded');
  assert.equal(write.data.expectedPolicyRevision, 'org-revision');
  assert.equal(write.data.accessRules.length, 1);
});

