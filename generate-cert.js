// generate-cert.js - Crée un certificat HTTPS auto-signé pour le développement local
// Lancer : npm run cert   (nécessite OpenSSL, fourni avec Git for Windows)
const { execFileSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const dir = path.join(__dirname, 'certs');
fs.mkdirSync(dir, { recursive: true });

const candidates = [
    'openssl',
    'C:\\Program Files\\Git\\usr\\bin\\openssl.exe',
    'C:\\Program Files\\Git\\mingw64\\bin\\openssl.exe'
];

const args = [
    'req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-sha256', '-days', '365',
    '-keyout', path.join(dir, 'key.pem'),
    '-out', path.join(dir, 'cert.pem'),
    '-subj', '/CN=localhost',
    '-addext', 'subjectAltName=DNS:localhost,IP:127.0.0.1'
];

for (const bin of candidates) {
    try {
        execFileSync(bin, args, { stdio: 'ignore', env: { ...process.env, MSYS_NO_PATHCONV: '1' } });
        console.log('✅ Certificat créé dans certs/ (key.pem, cert.pem)');
        console.log('➡️  Lancez "npm start" puis ouvrez https://localhost:3000');
        process.exit(0);
    } catch (e) { /* essayer le suivant */ }
}
console.error('❌ OpenSSL introuvable. Installez Git for Windows ou OpenSSL.');
process.exit(1);
