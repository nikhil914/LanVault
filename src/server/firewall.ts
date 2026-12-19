export interface FirewallPlan {
  port: number;
  ruleName: string;
  createCommand: string;
  removeCommand: string;
  notes: string[];
}

export function buildFirewallPlan(port: number): FirewallPlan {
  const ruleName = `LanVault LAN ${port}`;
  const createCommand = `powershell -NoProfile -ExecutionPolicy Bypass -Command "if (-not (Get-NetFirewallRule -DisplayName '${ruleName}' -ErrorAction SilentlyContinue)) { New-NetFirewallRule -DisplayName '${ruleName}' -Direction Inbound -Action Allow -Protocol TCP -LocalPort ${port} -Profile Private | Out-Null }"`;
  const removeCommand = `powershell -NoProfile -ExecutionPolicy Bypass -Command "Get-NetFirewallRule -DisplayName '${ruleName}' -ErrorAction SilentlyContinue | Remove-NetFirewallRule"`;

  return {
    port,
    ruleName,
    createCommand,
    removeCommand,
    notes: [
      'The rule is limited to the Windows Private firewall profile.',
      'It opens only the selected TCP port. It does not enable UPnP or Public-profile access.',
      'Run the command from an elevated PowerShell prompt.'
    ]
  };
}
