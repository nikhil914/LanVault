import { createLanVaultServer } from './app.js';
import { pickDefaultBindAddress } from './network/adapters.js';

async function main(): Promise<void> {
  const bindAddress = process.env.LANVAULT_BIND ?? pickDefaultBindAddress();
  const runtime = await createLanVaultServer({
    bindAddress,
    autoApproveLoopback: process.env.LANVAULT_AUTO_APPROVE === '1',
    logger: true
  });

  await runtime.start();
  const secrets = runtime.sessions.getPairingSecrets();
  const scheme = runtime.settings.tlsEnabled ? 'https' : 'http';

  console.log('');
  console.log('LanVault server is running (Phase 2 standalone mode).');
  console.log(`LAN URL:     ${scheme}://${runtime.settings.bindAddress}:${runtime.settings.port}/pair`);
  console.log(`Loopback:    ${scheme}://127.0.0.1:${runtime.settings.port}/pair`);
  console.log(`PIN:         ${secrets.pin}`);
  console.log(`Pair URL:    ${runtime.pairingUrl()}`);
  console.log(`Desktop token (loopback only): ${runtime.desktopToken}`);
  console.log('');
  console.log('Approve pending devices with:');
  console.log(`  curl -H "x-lanvault-desktop-token: ${runtime.desktopToken}" http://127.0.0.1:${runtime.settings.port}/api/desktop/state`);
  console.log('');

  const shutdown = async () => {
    await runtime.stop();
    process.exit(0);
  };
  process.on('SIGINT', () => void shutdown());
  process.on('SIGTERM', () => void shutdown());
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
