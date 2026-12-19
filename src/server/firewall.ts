export interface FirewallPlan {
  port: number;
  ruleName: string;
  /** PowerShell that creates the rule; run elevated. */
  createScript: string;
  /** PowerShell that removes the rule; run elevated. */
  removeScript: string;
  /** PowerShell that prints "yes" when the rule exists. */
  checkScript: string;
  /** Copyable one-line commands for an elevated prompt. */
  createCommand: string;
  removeCommand: string;
  notes: string[];
}

export function buildFirewallPlan(port: number): FirewallPlan {
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error('Invalid port for the firewall rule.');
  }
  const ruleName = `LanVault LAN ${port}`;
  const createScript =
    `if (-not (Get-NetFirewallRule -DisplayName '${ruleName}' -ErrorAction SilentlyContinue)) { ` +
    `New-NetFirewallRule -DisplayName '${ruleName}' -Direction Inbound -Action Allow -Protocol TCP ` +
    `-LocalPort ${port} -Profile Private -RemoteAddress LocalSubnet | Out-Null }`;
  const removeScript = `Get-NetFirewallRule -DisplayName '${ruleName}' -ErrorAction SilentlyContinue | Remove-NetFirewallRule`;
  const checkScript = `if (Get-NetFirewallRule -DisplayName '${ruleName}' -ErrorAction SilentlyContinue) { 'yes' } else { 'no' }`;

  return {
    port,
    ruleName,
    createScript,
    removeScript,
    checkScript,
    createCommand: createScript,
    removeCommand: removeScript,
    notes: [
      'The rule applies only to the Windows Private network profile and to devices on the local subnet.',
      'It opens only the selected TCP port. It does not enable UPnP or Public-profile access.',
      'If Windows marked this Wi-Fi as Public, phones cannot connect until the network is set to Private.'
    ]
  };
}

/** Encodes a script for powershell -EncodedCommand, which avoids all quoting issues. */
export function encodePowerShell(script: string): string {
  return Buffer.from(script, 'utf16le').toString('base64');
}
