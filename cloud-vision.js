// cloud-vision.js - "IA serveur" d'EdgeVision (architecture hybride edge + cloud)
// - L'ESP32-CAM garde son modèle embarqué (FOMO canette / bouteille) pour le tri.
// - En plus, il envoie une photo toutes les quelques secondes sur un topic MQTT dédié.
// - Le serveur analyse ces photos avec COCO-SSD, un modèle pré-entraîné qui reconnaît
//   80 objets courants (bouteille, tasse, téléphone, personne, ciseaux...).
// - Les résultats s'affichent dans une section séparée du tableau de bord.
// Désactivable avec CLOUD_VISION=off (par ex. si la mémoire du serveur est limitée).

const ENABLED = (process.env.CLOUD_VISION || 'on').toLowerCase() !== 'off';
const MIN_SCORE = parseFloat(process.env.CLOUD_MIN_SCORE) || 0.4;
const MAX_OBJECTS = 10;
const MAX_IMAGE_B64 = 60000;
const MODEL_NAME = 'COCO-SSD (MobileNet v2 lite, 80 classes)';

// Noms français des 80 classes COCO
const FR = {
    person: 'Personne', bicycle: 'Vélo', car: 'Voiture', motorcycle: 'Moto', airplane: 'Avion', bus: 'Bus',
    train: 'Train', truck: 'Camion', boat: 'Bateau', 'traffic light': 'Feu tricolore', 'fire hydrant': 'Borne incendie',
    'stop sign': 'Panneau stop', 'parking meter': 'Parcmètre', bench: 'Banc', bird: 'Oiseau', cat: 'Chat', dog: 'Chien',
    horse: 'Cheval', sheep: 'Mouton', cow: 'Vache', elephant: 'Éléphant', bear: 'Ours', zebra: 'Zèbre', giraffe: 'Girafe',
    backpack: 'Sac à dos', umbrella: 'Parapluie', handbag: 'Sac à main', tie: 'Cravate', suitcase: 'Valise',
    frisbee: 'Frisbee', skis: 'Skis', snowboard: 'Snowboard', 'sports ball': 'Ballon', kite: 'Cerf-volant',
    'baseball bat': 'Batte', 'baseball glove': 'Gant de baseball', skateboard: 'Skateboard', surfboard: 'Planche de surf',
    'tennis racket': 'Raquette', bottle: 'Bouteille', 'wine glass': 'Verre à vin', cup: 'Tasse / gobelet',
    fork: 'Fourchette', knife: 'Couteau', spoon: 'Cuillère', bowl: 'Bol', banana: 'Banane', apple: 'Pomme',
    sandwich: 'Sandwich', orange: 'Orange', broccoli: 'Brocoli', carrot: 'Carotte', 'hot dog': 'Hot-dog',
    pizza: 'Pizza', donut: 'Donut', cake: 'Gâteau', chair: 'Chaise', couch: 'Canapé', 'potted plant': 'Plante',
    bed: 'Lit', 'dining table': 'Table', toilet: 'Toilettes', tv: 'Écran / TV', laptop: 'Ordinateur portable',
    mouse: 'Souris', remote: 'Télécommande', keyboard: 'Clavier', 'cell phone': 'Téléphone', microwave: 'Micro-ondes',
    oven: 'Four', toaster: 'Grille-pain', sink: 'Évier', refrigerator: 'Réfrigérateur', book: 'Livre', clock: 'Horloge',
    vase: 'Vase', scissors: 'Ciseaux', 'teddy bear': 'Peluche', 'hair drier': 'Sèche-cheveux', toothbrush: 'Brosse à dents'
};

let tf = null;
let jpeg = null;
let model = null;
let broadcast = () => {};
let busy = false;
let latest = null;            // dernière analyse { image, objects, ms, at, device, width, height }
const tally = {};             // nombre d'apparitions par classe depuis le démarrage
const stats = { analyzed: 0, skipped: 0, totalMs: 0, rejected: 0 };
const state = { status: ENABLED ? 'loading' : 'disabled', error: null };

function isJpegB64(s) {
    return typeof s === 'string' && s.length <= MAX_IMAGE_B64 && /^\/9j\/[A-Za-z0-9+/]+={0,2}$/.test(s);
}

// Chargement du modèle en arrière-plan : le serveur démarre sans attendre
async function init(broadcastFn) {
    broadcast = broadcastFn;
    if (!ENABLED) {
        console.log('☁️ IA serveur désactivée (CLOUD_VISION=off)');
        return;
    }
    try {
        const t0 = Date.now();
        tf = require('@tensorflow/tfjs');
        require('@tensorflow/tfjs-backend-wasm');
        jpeg = require('jpeg-js');
        const cocoSsd = require('@tensorflow-models/coco-ssd');
        await tf.setBackend('wasm');
        await tf.ready();
        model = await cocoSsd.load({ base: 'lite_mobilenet_v2' });
        state.status = 'ready';
        console.log(`☁️ IA serveur prête : ${MODEL_NAME} en ${Date.now() - t0} ms`);
    } catch (e) {
        state.status = 'error';
        state.error = e.message;
        console.error('❌ IA serveur indisponible :', e.message);
    }
    broadcast({ type: 'cloud_status', status: getStatus() });
}

// Décode le JPEG et lance la détection
async function analyze(b64) {
    const raw = jpeg.decode(Buffer.from(b64, 'base64'), { useTArray: true, maxResolutionInMP: 2, maxMemoryUsageInMB: 64 });
    const { width, height, data } = raw;
    const rgb = new Uint8Array(width * height * 3);
    for (let i = 0, o = 0; i < data.length; i += 4, o += 3) {
        rgb[o] = data[i];
        rgb[o + 1] = data[i + 1];
        rgb[o + 2] = data[i + 2];
    }
    const img = tf.tensor3d(rgb, [height, width, 3], 'int32');
    try {
        const preds = await model.detect(img, MAX_OBJECTS, MIN_SCORE);
        const objects = preds.map(p => ({
            class: p.class,
            name: FR[p.class] || p.class,
            score: Math.round(p.score * 1000) / 1000,
            bbox: p.bbox.map(v => Math.round(v)) // [x, y, largeur, hauteur] en pixels de l'image
        }));
        return { objects, width, height };
    } finally {
        img.dispose();
    }
}

// Message MQTT du topic "snapshot" : { device, image }
async function onSnapshot(payload) {
    if (state.status !== 'ready') return;
    if (busy) { stats.skipped++; return; } // une analyse à la fois : on saute les images en trop

    let msg;
    try { msg = JSON.parse(payload); } catch { stats.rejected++; return; }
    if (!msg || typeof msg !== 'object' || !isJpegB64(msg.image)) { stats.rejected++; return; }

    busy = true;
    const t0 = Date.now();
    try {
        const { objects, width, height } = await analyze(msg.image);
        const ms = Date.now() - t0;
        stats.analyzed++;
        stats.totalMs += ms;
        objects.forEach(o => { tally[o.class] = (tally[o.class] || 0) + 1; });
        latest = {
            image: msg.image,
            objects,
            width,
            height,
            ms,
            at: new Date(),
            device: typeof msg.device === 'string' ? msg.device.slice(0, 60) : null
        };
        broadcast({ type: 'cloud', data: latest, status: getStatus() });
    } catch (e) {
        stats.rejected++;
        console.error('❌ Analyse IA serveur :', e.message);
    } finally {
        busy = false;
    }
}

function getStatus() {
    return {
        enabled: ENABLED,
        status: state.status,
        error: state.error,
        model: MODEL_NAME,
        minScore: MIN_SCORE,
        analyzed: stats.analyzed,
        skipped: stats.skipped,
        avgMs: stats.analyzed ? Math.round(stats.totalMs / stats.analyzed) : null,
        tally: Object.entries(tally)
            .sort((a, b) => b[1] - a[1])
            .slice(0, 8)
            .map(([cls, count]) => ({ class: cls, name: FR[cls] || cls, count }))
    };
}

function registerRoutes(app, auth) {
    app.get('/api/cloud', auth, (req, res) => {
        res.json({ ...getStatus(), latest });
    });
}

module.exports = { init, onSnapshot, registerRoutes, getStatus };
