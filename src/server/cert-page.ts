function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (ch) => `&#${ch.charCodeAt(0)};`);
}

export function renderCertPage(fingerprint: string): string {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>LanVault certificate</title>
  <style>
    body { margin: 0; font-family: system-ui, sans-serif; background: #0b1220; color: #e8eefc; }
    main { max-width: 32rem; margin: 0 auto; padding: 1.5rem 1.25rem 3rem; line-height: 1.5; }
    a.button { display: block; text-align: center; background: #3b82f6; color: #fff; padding: 0.9rem; border-radius: 0.8rem; text-decoration: none; font-weight: 600; }
    code { word-break: break-all; color: #93c5fd; }
    h2 { font-size: 1.05rem; margin-top: 1.5rem; }
  </style>
</head>
<body>
  <main>
    <h1>Trust this PC</h1>
    <p>LanVault uses its own certificate. Install it once so the browser stops warning and files stay encrypted on the network.</p>
    <p>Check that this fingerprint matches the one shown on the PC:</p>
    <p><code>${escapeHtml(fingerprint)}</code></p>
    <a class="button" href="/api/cert" download="lanvault.crt">Download certificate</a>
    <h2>Android</h2>
    <p>Settings, Security, Encryption &amp; credentials, Install a certificate, CA certificate, then pick <b>lanvault.crt</b>. Names vary by phone; searching Settings for "certificate" finds it.</p>
    <h2>iPhone and iPad</h2>
    <p>Open the downloaded profile in Settings and tap Install. Then go to General, About, Certificate Trust Settings and turn on full trust for LanVault Local.</p>
    <p>When done, open the pairing link from the PC again.</p>
  </main>
</body>
</html>`;
}
