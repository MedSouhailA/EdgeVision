// simulator.js - Simule l'ESP32-CAM (utile sans caméra)
// Publie des détections au même format JSON que cupbottle.ino
// Lancer : npm run simulate      (Ctrl+C pour arrêter)
const path = require('path');
const fs = require('fs');
const mqtt = require('mqtt');
const envFile = fs.existsSync(path.join(__dirname, '.env')) ? '.env' : '.ENV';
require('dotenv').config({ path: path.join(__dirname, envFile) });

const BROKER = process.env.MQTT_BROKER || 'mqtts://broker.hivemq.com:8883';
const TOPIC_DETECTION = process.env.MQTT_TOPIC_DETECTION || 'edgevision-msa/esp32cam/detection';
const TOPIC_STATUS = process.env.MQTT_TOPIC_STATUS || 'edgevision-msa/esp32cam/status';
const INTERVAL_MS = parseInt(process.env.SIM_INTERVAL_MS) || 5000;
const LABELS = (process.env.SIM_LABELS || 'beer,can').split(',');

const options = { clientId: 'esp32cam-simulator-' + Math.random().toString(16).slice(2, 8) };
if (process.env.MQTT_USERNAME) {
    options.username = process.env.MQTT_USERNAME;
    options.password = process.env.MQTT_PASSWORD;
}

const client = mqtt.connect(BROKER, options);
const start = Date.now();
const rand = (min, max) => Math.floor(Math.random() * (max - min + 1)) + min;

client.on('connect', () => {
    console.log(`✅ Simulateur connecté à ${BROKER}`);
    console.log(`📤 Publication sur "${TOPIC_DETECTION}" toutes les ${INTERVAL_MS / 1000}s`);
    client.publish(TOPIC_STATUS, JSON.stringify({ device: 'ESP32-CAM (simulé)', status: 'online' }), { retain: true });
    publish();
    setInterval(publish, INTERVAL_MS);
});

function publish() {
    const detected = Math.random() < 0.7;
    const msg = {
        count: detected ? rand(1, 3) : 0,
        time: rand(80, 200),            // temps d'inférence simulé (ms)
        timestamp: Date.now() - start,  // comme millis() sur l'ESP32
        detected,
        label: detected ? LABELS[rand(0, LABELS.length - 1)] : '',
        x: detected ? rand(0, 88) : 0,
        y: detected ? rand(0, 88) : 0,
        width: detected ? 8 : 0,
        height: detected ? 8 : 0,
        proba: detected ? +(0.6 + Math.random() * 0.39).toFixed(2) : 0
    };
    client.publish(TOPIC_DETECTION, JSON.stringify(msg));
    console.log(detected ? `🎯 ${msg.label} (${msg.proba}) à (${msg.x},${msg.y})` : '⭕ Aucun objet');
}

client.on('error', (e) => console.error('❌ MQTT:', e.message));
