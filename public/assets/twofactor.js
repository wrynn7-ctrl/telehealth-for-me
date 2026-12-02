'use strict';
// Two-factor sign-in settings on the provider page.
(() => {
  const $ = (id) => document.getElementById(id);
  let enabled = false;

  async function post(path, body) {
    const response = await fetch(path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body || {}) });
    return { ok: response.ok, data: await response.json().catch(() => ({})) };
  }

  function showStatus(status) {
    enabled = status.enabled;
    const button = $('twoFactorButton');
    if (!status.local) {
      $('twoFactorStatus').textContent = enabled
        ? 'On. It can only be changed on the server computer.'
        : 'Off. Turn it on from the server computer (http://localhost:3000/provider).';
      button.hidden = true;
      return;
    }
    $('twoFactorStatus').textContent = enabled
      ? 'On. Signing in needs your password and a code from your phone.'
      : 'Off. Turn it on so a stolen password alone cannot sign in.';
    button.textContent = enabled ? 'Turn off' : 'Turn on';
    button.className = enabled ? '' : 'primary';
    button.hidden = false;
  }

  async function refresh() {
    try {
      const response = await fetch('/api/2fa');
      if (response.ok) showStatus(await response.json());
    } catch {
      $('twoFactorStatus').textContent = 'Could not check.';
    }
  }

  function fail(text) {
    $('twoFactorError').textContent = text;
    $('twoFactorError').hidden = false;
  }

  function close() {
    $('twoFactor').hidden = true;
    $('twoFactorImage').removeAttribute('src');
    $('twoFactorKey').textContent = '';
  }

  $('twoFactorButton').addEventListener('click', async () => {
    $('twoFactorError').hidden = true;
    $('twoFactorCode').value = '';
    $('twoFactorSetup').hidden = enabled;
    $('twoFactorOff').hidden = !enabled;
    $('twoFactorTitle').textContent = enabled ? 'Turn off two-factor sign-in' : 'Set up two-factor sign-in';
    $('twoFactorSubmit').textContent = enabled ? 'Turn off' : 'Turn on';
    if (!enabled) {
      const { ok, data } = await post('/api/2fa/start');
      if (!ok) return ($('twoFactorStatus').textContent = data.error || 'Could not start setup.');
      $('twoFactorImage').src = data.image;
      $('twoFactorKey').textContent = data.secret.replace(/(.{4})/g, '$1 ').trim();
    }
    $('twoFactor').hidden = false;
    $('twoFactorCode').focus();
  });

  $('twoFactorForm').addEventListener('submit', async (event) => {
    event.preventDefault();
    const { ok, data } = await post(enabled ? '/api/2fa/disable' : '/api/2fa/confirm', { code: $('twoFactorCode').value });
    if (!ok) return fail(data.error || 'That did not work.');
    close();
    refresh();
  });

  $('twoFactorCancel').addEventListener('click', close);
  refresh();
})();
