# LanVault

Zero-cloud, local-network-only file sharing and continuity between a Windows PC and any smartphone browser.

## Run in development

```powershell
$env:NODE_OPTIONS='--use-system-ca'
npm install
npm test
npm run dev
```

`npm run dev` builds the mobile PWA, starts the desktop Vite server, compiles Electron, and opens the host console.

The phone opens the pairing URL shown in the desktop console. Approve the device on the PC before browsing shares.

## Production portable EXE

```powershell
npm run pack:win
```

This writes two Windows EXEs:

- `release/LanVault-0.2.0-setup.exe` — installer
- `release/LanVault-0.2.0-portable.exe` — portable app

## Firewall

Use the Settings screen, or run the Private-profile command shown there from an elevated PowerShell prompt.

## Security

See `docs/ARCHITECTURE.md` and `docs/SECURITY-CHECKLIST.md`.
