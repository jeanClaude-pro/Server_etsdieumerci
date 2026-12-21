// Prints a new VAPID key pair for Web Push. Run once per deployment:
//   node scripts/generate-vapid-keys.js
// Put both values in the server environment (never in the client, never in
// git). Changing the keys later invalidates every registered device; the
// administrators simply enable notifications again.
const webpush = require("web-push");

const { publicKey, privateKey } = webpush.generateVAPIDKeys();
process.stdout.write(`VAPID_PUBLIC_KEY=${publicKey}\nVAPID_PRIVATE_KEY=${privateKey}\nVAPID_SUBJECT=mailto:admin@your-domain.example\n`);
