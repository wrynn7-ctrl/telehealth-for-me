'use strict';
// Phone notification settings on the provider page.
(() => {
  const $ = (id) => document.getElementById(id);

  async function call(path, method) {
    const response = await fetch(path, { method: method || 'GET', headers: { 'Content-Type': 'application/json' }, body: method ? '{}' : undefined });
    return { ok: response.ok, data: await response.json().catch(() => ({})) };
  }

  function show(status) {
    const button = $('phoneButton');
    if (!status.local) {
      $('phoneStatus').textContent = status.enabled ? 'On. It can only be changed on the server computer.' : 'Off. Turn it on from the server computer.';
      button.hidden = true;
      return;
    }
    $('phoneStatus').textContent = status.enabled
      ? 'On. Your phone is told when someone enters the waiting room or signs in as provider.'
      : 'Off. Get a message on your phone when someone enters the waiting room.';
    button.textContent = status.enabled ? 'Phone setup and test' : 'Turn on';
    button.className = status.enabled ? '' : 'primary';
    button.hidden = false;
    $('phoneTopic').textContent = status.topic || '';
  }

  async function refresh() {
    const { ok, data } = await call('/api/phone').catch(() => ({ ok: false }));
    if (ok) show(data);
    else $('phoneStatus').textContent = 'Could not check.';
  }

  $('phoneButton').addEventListener('click', async () => {
    const { ok, data } = await call('/api/phone/enable', 'POST');
    if (!ok) return ($('phoneStatus').textContent = data.error || 'Could not turn on.');
    show(data);
    $('phoneResult').textContent = '';
    $('phone').hidden = false;
  });

  $('phoneTest').addEventListener('click', async () => {
    $('phoneResult').textContent = 'Sending…';
    const { ok, data } = await call('/api/phone/test', 'POST');
    $('phoneResult').textContent = ok ? 'Sent. It should appear on your phone within a few seconds.' : data.error || 'Could not send.';
  });

  $('phoneCopy').addEventListener('click', () => navigator.clipboard.writeText($('phoneTopic').textContent).catch(() => {}));

  $('phoneOff').addEventListener('click', async () => {
    if (!confirm('Turn off phone notifications? Turning them on again later creates a new topic name.')) return;
    const { data } = await call('/api/phone/disable', 'POST');
    $('phone').hidden = true;
    show(data);
  });

  $('phoneClose').addEventListener('click', () => ($('phone').hidden = true));
  refresh();
})();
