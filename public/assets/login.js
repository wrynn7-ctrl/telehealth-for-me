'use strict';
document.getElementById('loginForm').addEventListener('submit', async (event) => {
  event.preventDefault();
  const error = document.getElementById('loginError');
  const button = event.target.querySelector('button');
  const codeRow = document.getElementById('codeRow');
  const code = document.getElementById('code');
  error.hidden = true;
  button.disabled = true;
  try {
    const response = await fetch('/api/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password: document.getElementById('password').value, code: codeRow.hidden ? '' : code.value }),
    });
    if (response.ok) return location.reload();
    const result = await response.json();
    if (result.needCode) {
      // Password accepted; now ask for the code from the authenticator app.
      codeRow.hidden = false;
      code.required = true;
      code.value = '';
      code.focus();
    }
    error.textContent = result.error || (result.needCode ? '' : 'Sign-in failed.');
  } catch {
    error.textContent = 'Could not reach the server.';
  }
  error.hidden = !error.textContent;
  button.disabled = false;
});
