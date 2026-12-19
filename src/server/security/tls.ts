import fs from 'node:fs';
import path from 'node:path';
import selfsigned from 'selfsigned';

export interface TlsMaterial {
  key: string;
  cert: string;
  fingerprint: string;
  certPath: string;
  keyPath: string;
}

export async function loadOrCreateTlsMaterial(dataDir: string, hostnames: string[]): Promise<TlsMaterial> {
  const tlsDir = path.join(dataDir, 'tls');
  fs.mkdirSync(tlsDir, { recursive: true });
  const certPath = path.join(tlsDir, 'lanvault-cert.pem');
  const keyPath = path.join(tlsDir, 'lanvault-key.pem');
  const metaPath = path.join(tlsDir, 'lanvault-cert.json');

  if (fs.existsSync(certPath) && fs.existsSync(keyPath) && fs.existsSync(metaPath)) {
    const meta = JSON.parse(fs.readFileSync(metaPath, 'utf8')) as { fingerprint: string; hostnames: string[] };
    const sameHosts =
      meta.hostnames.length === hostnames.length &&
      meta.hostnames.every((host, index) => host === hostnames[index]);
    if (sameHosts) {
      return {
        key: fs.readFileSync(keyPath, 'utf8'),
        cert: fs.readFileSync(certPath, 'utf8'),
        fingerprint: meta.fingerprint,
        certPath,
        keyPath
      };
    }
  }

  const notBefore = new Date();
  const notAfter = new Date(notBefore);
  notAfter.setFullYear(notAfter.getFullYear() + 2);

  const altNames = [
    { type: 2 as const, value: 'localhost' },
    { type: 7 as const, ip: '127.0.0.1' },
    ...hostnames
      .filter((host) => host && host !== 'localhost' && host !== '127.0.0.1')
      .map((host) =>
        /^\d{1,3}(?:\.\d{1,3}){3}$/.test(host)
          ? { type: 7 as const, ip: host }
          : { type: 2 as const, value: host }
      )
  ];

  const pems = await selfsigned.generate(
    [
      { name: 'commonName', value: 'LanVault Local' },
      { name: 'organizationName', value: 'LanVault' }
    ],
    {
      keyType: 'ec',
      curve: 'P-256',
      algorithm: 'sha256',
      notBeforeDate: notBefore,
      notAfterDate: notAfter,
      extensions: [
        { name: 'basicConstraints', cA: false },
        {
          name: 'keyUsage',
          digitalSignature: true,
          keyEncipherment: true
        },
        {
          name: 'extKeyUsage',
          serverAuth: true
        },
        {
          name: 'subjectAltName',
          altNames
        }
      ]
    }
  );

  fs.writeFileSync(keyPath, pems.private, { encoding: 'utf8', mode: 0o600 });
  fs.writeFileSync(certPath, pems.cert, { encoding: 'utf8' });
  fs.writeFileSync(
    metaPath,
    JSON.stringify({ fingerprint: pems.fingerprint, hostnames, createdAt: Date.now() }, null, 2),
    'utf8'
  );

  return {
    key: pems.private,
    cert: pems.cert,
    fingerprint: pems.fingerprint,
    certPath,
    keyPath
  };
}
