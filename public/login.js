const form = document.getElementById('login-form');
const status = document.getElementById('login-status');

// If auth is disabled (dev) or already signed in, go straight in.
fetch('/api/auth')
  .then((r) => r.json())
  .then((s) => {
    if (!s.authEnabled || s.authenticated) location.replace('/');
  })
  .catch(() => {});

form.addEventListener('submit', async (e) => {
  e.preventDefault();
  status.textContent = '';
  status.className = 'status';
  const btn = form.querySelector('button');
  btn.disabled = true;
  try {
    const res = await fetch('/api/login', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ password: document.getElementById('login-password').value })
    });
    if (res.ok) {
      location.replace('/');
    } else {
      const data = await res.json().catch(() => ({}));
      status.textContent = data.error || 'Sign in failed.';
      status.className = 'status error';
    }
  } catch {
    status.textContent = 'Network error — try again.';
    status.className = 'status error';
  } finally {
    btn.disabled = false;
  }
});
