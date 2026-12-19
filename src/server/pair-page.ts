export function renderPairPage(scriptNonce: string): string {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover" />
  <meta name="color-scheme" content="dark" />
  <title>LanVault Pairing</title>
  <style>
    :root { color-scheme: dark; }
    body { margin: 0; font-family: Segoe UI, system-ui, sans-serif; background: #0b1220; color: #e8eefc; }
    main { max-width: 28rem; margin: 0 auto; padding: 2rem 1.25rem 3rem; }
    h1 { font-size: 1.6rem; margin: 0 0 0.5rem; }
    p { color: #b7c3dc; line-height: 1.5; }
    label { display: block; margin: 1rem 0 0.35rem; font-size: 0.9rem; }
    input, button { width: 100%; box-sizing: border-box; border-radius: 0.8rem; border: 1px solid #2a3b5c; background: #121b2e; color: inherit; padding: 0.9rem 1rem; font-size: 1rem; }
    button { margin-top: 1rem; background: #3b82f6; border-color: #3b82f6; font-weight: 600; }
    .status { margin-top: 1rem; min-height: 1.5rem; }
    .card { background: #121b2e; border: 1px solid #243656; border-radius: 1rem; padding: 1rem; margin-top: 1.25rem; }
  </style>
</head>
<body>
  <main>
    <h1>LanVault</h1>
    <p>This phone is pairing with a PC on the local network. Approve the request on the Windows host to continue.</p>
    <div class="card">
      <label for="deviceName">Device name</label>
      <input id="deviceName" maxlength="80" placeholder="Pixel / iPhone" />
      <label for="pin">6-digit PIN (if you did not scan the QR code)</label>
      <input id="pin" inputmode="numeric" maxlength="6" placeholder="123456" />
      <button id="pairBtn" type="button">Request access</button>
      <div class="status" id="status"></div>
    </div>
  </main>
  <script nonce="${scriptNonce}">
    const params = new URLSearchParams(location.search);
    const token = params.get('t') || '';
    const statusEl = document.getElementById('status');
    const deviceNameEl = document.getElementById('deviceName');
    deviceNameEl.value = /iPhone|iPad|Android/i.test(navigator.userAgent) ? navigator.userAgent.split(')')[0].split('(')[1] || 'Phone' : 'Phone';

    async function poll(requestId) {
      for (;;) {
        const res = await fetch('/api/pair/status/' + encodeURIComponent(requestId), { credentials: 'same-origin' });
        const body = await res.json();
        if (body.status === 'approved') {
          statusEl.textContent = 'Approved. Session cookie stored. Mobile UI arrives in Phase 4.';
          return;
        }
        if (body.status === 'denied' || body.status === 'expired') {
          statusEl.textContent = 'Pairing ' + body.status + '.';
          return;
        }
        statusEl.textContent = 'Waiting for approval on the PC…';
        await new Promise((r) => setTimeout(r, 1000));
      }
    }

    document.getElementById('pairBtn').addEventListener('click', async () => {
      statusEl.textContent = 'Submitting pairing request…';
      const pin = document.getElementById('pin').value.trim();
      const payload = {
        deviceName: deviceNameEl.value.trim() || 'Phone',
        token: token || undefined,
        pin: token ? undefined : pin
      };
      const res = await fetch('/api/pair/request', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'same-origin',
        body: JSON.stringify(payload)
      });
      const body = await res.json();
      if (!res.ok) {
        statusEl.textContent = body.error?.message || 'Pairing failed.';
        return;
      }
      await poll(body.requestId);
    });
  </script>
</body>
</html>`;
}
