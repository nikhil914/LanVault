# LanVault security verification checklist

Run these after `npm test` and a local host start.

1. Bind address is a selected private IPv4 adapter, never `0.0.0.0`.
2. A request from a public IP is rejected with 403. The unit tests cover the classifier; do not expose the port on a public profile.
3. Pairing requires QR token or PIN **and** host approval. No session cookie is issued before approval.
4. Session cookie is `HttpOnly` and `SameSite=Strict`.
5. Mobile share lists never include `C:\` paths or `canonicalRoot`.
6. `../`, `%2e%2e`, double encoding, NUL, drive letters, UNC, and escaping junctions fail.
7. Drop-box shares cannot list or download.
8. Read-only shares cannot upload.
9. Delete/rename stays blocked unless the Read-Write checkbox is enabled.
10. Panic invalidates sessions and stops listeners.
11. Window casting stays off until enabled, uses `iceServers: []`, and captures one window only.
12. Firewall helper creates a Private-profile TCP rule for the chosen port only.
13. Optional HTTPS uses a local self-signed certificate. Trust it on the phone before transferring sensitive files.
