// simulator.js - Simule l'ESP32-CAM placée au-dessus d'un convoyeur (utile sans caméra)
// Publie les mêmes messages MQTT que cupbottle.ino :
//   - un message de détection par produit qui passe sous la caméra
//   - un heartbeat de statut toutes les 10 s (+ "offline" automatique à l'arrêt)
// Lancer : npm run simulate      (Ctrl+C pour arrêter)
// Options (variables d'environnement) :
//   SIM_RATE=15        produits par minute (moyenne)
//   SIM_REJECT=0.08    proportion de produits à faible confiance (rejetés)
//   SIM_NO_CAMERA=1    simule un ESP32 sans caméra (statut seulement)
const path = require('path');
const fs = require('fs');
const mqtt = require('mqtt');
const envFile = fs.existsSync(path.join(__dirname, '.env')) ? '.env' : '.ENV';
require('dotenv').config({ path: path.join(__dirname, envFile) });

const BROKER = process.env.MQTT_BROKER || 'mqtts://broker.hivemq.com:8883';
const TOPIC_DETECTION = process.env.MQTT_TOPIC_DETECTION || 'edgevision-msa/esp32cam/detection';
const TOPIC_STATUS = process.env.MQTT_TOPIC_STATUS || 'edgevision-msa/esp32cam/status';
const RATE = parseFloat(process.env.SIM_RATE) || 15;
const REJECT = process.env.SIM_REJECT !== undefined ? parseFloat(process.env.SIM_REJECT) : 0.08;
const NO_CAMERA = process.env.SIM_NO_CAMERA === '1';
const LABELS = (process.env.SIM_LABELS || 'beer,can').split(',');
const DEVICE = 'ESP32-CAM (simulé)';
const BOOT_ID = Math.random().toString(16).slice(2, 10); // identifiant de démarrage

const options = {
    clientId: 'esp32cam-simulator-' + Math.random().toString(16).slice(2, 8),
    // "Last Will" : le broker annonce l'ESP32 hors ligne si la connexion est perdue
    will: { topic: TOPIC_STATUS, payload: JSON.stringify({ device: DEVICE, status: 'offline' }), retain: true, qos: 1 }
};
if (process.env.MQTT_USERNAME) {
    options.username = process.env.MQTT_USERNAME;
    options.password = process.env.MQTT_PASSWORD;
}

const client = mqtt.connect(BROKER, options);
const start = Date.now();
let items = 0;
let itemTimer = null;
const rand = (min, max) => Math.floor(Math.random() * (max - min + 1)) + min;

client.on('connect', () => {
    console.log(`✅ Simulateur connecté à ${BROKER}`);
    console.log(NO_CAMERA
        ? '📷 Mode SANS CAMÉRA : statut seulement'
        : `📤 ~${RATE} produits/min sur "${TOPIC_DETECTION}" (${Math.round(REJECT * 100)}% à faible confiance)`);
    sendStatus();
    setInterval(sendStatus, 10000);
    if (!NO_CAMERA && !itemTimer) scheduleNextItem();
});

function sendStatus() {
    client.publish(TOPIC_STATUS, JSON.stringify({
        device: DEVICE,
        status: NO_CAMERA ? 'no_camera' : 'running',
        camera: !NO_CAMERA,
        ip: '192.168.1.50',
        rssi: rand(-70, -50),
        uptime: Math.floor((Date.now() - start) / 1000),
        freeHeap: rand(95000, 125000),
        items
    }), { retain: true });
}

function scheduleNextItem() {
    // Intervalle aléatoire autour de la cadence moyenne (± 50 %)
    const mean = 60000 / RATE;
    itemTimer = setTimeout(() => { publishItem(); scheduleNextItem(); }, mean * (0.5 + Math.random()));
}

function publishItem() {
    const lowConfidence = Math.random() < REJECT;
    const msg = {
        count: 1,
        time: rand(90, 180),            // temps d'inférence (ms) sur ESP32
        timestamp: Date.now() - start,  // comme millis() sur l'ESP32
        detected: true,
        label: LABELS[rand(0, LABELS.length - 1)],
        x: rand(24, 72),
        y: rand(24, 72),
        width: 8,
        height: 8,
        msgId: `${BOOT_ID}-${items + 1}`,
        proba: lowConfidence ? +(0.5 + Math.random() * 0.19).toFixed(2) : +(0.75 + Math.random() * 0.24).toFixed(2)
    };
    items++;
    client.publish(TOPIC_DETECTION, JSON.stringify(msg));
    console.log(`🎯 #${items} ${msg.label} (${Math.round(msg.proba * 100)}%)${lowConfidence ? ' ⚠ faible confiance' : ''}`);
}

function shutdown() {
    client.publish(TOPIC_STATUS, JSON.stringify({ device: DEVICE, status: 'offline' }), { retain: true }, () => {
        client.end(false, () => process.exit(0));
    });
    setTimeout(() => process.exit(0), 2000);
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

client.on('error', (e) => console.error('❌ MQTT:', e.message));
