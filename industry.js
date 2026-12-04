// industry.js - Logique "ligne de tri industrielle" d'EdgeVision
// - Tri : chaque produit détecté est affecté à un bac (selon son label) ou rejeté
//   si la confiance du modèle est trop faible (contrôle manuel).
// - Postes (shifts) et état de la ligne (marche / arrêt), persistés dans MongoDB.
// - KPIs de production : quantités, cadence, taux de rejet, performance vs objectif.
// - Alarmes automatiques : ESP32 hors ligne, caméra absente, ligne à vide, taux de rejet élevé.
// - Supervision de l'ESP32-CAM (heartbeat MQTT) et export CSV.

const { ObjectId } = require('mongodb');

// ---------- Configuration (modifiable par variables d'environnement) ----------
const CONFIG = {
    lineName: process.env.LINE_NAME || 'Ligne de tri 1',
    // label:bac, séparés par des virgules. Un label absent de la liste est rejeté.
    sortMap: parseSortMap(process.env.SORT_MAP || 'beer:Bac A - Verre,can:Bac B - Aluminium'),
    // label du modèle:nom affiché (le modèle garde ses labels d'origine, l'opérateur voit des noms métier)
    labelNames: parseSortMap(process.env.LABEL_NAMES || 'beer:Bouteille verre,can:Canette'),
    rejectBin: process.env.REJECT_BIN || 'Rejet - Contrôle manuel',
    confidenceMin: parseFloat(process.env.CONFIDENCE_MIN) || 0.7,
    targetPerHour: parseInt(process.env.TARGET_PER_HOUR) || 900,
    idleAlarmMinutes: parseFloat(process.env.IDLE_ALARM_MIN) || 5,
    deviceTimeoutSeconds: parseInt(process.env.DEVICE_TIMEOUT_S) || 60,
    rejectRateMax: parseFloat(process.env.REJECT_RATE_MAX) || 0.2,
    rejectWindow: 20 // nombre de derniers produits pour le taux de rejet glissant
};

function parseSortMap(str) {
    const map = {};
    str.split(',').forEach(pair => {
        const [label, ...bin] = pair.split(':');
        if (label && bin.length) map[label.trim()] = bin.join(':').trim();
    });
    return map;
}

// ---------- État ----------
let db = null;
let broadcast = () => {};
const serverStart = Date.now();

let line = { running: true, shiftNo: 1, shiftStart: new Date(), lineStartedAt: new Date() };
let lastItemAt = null;
let recentDecisions = []; // 'accepted' | 'reject' des derniers produits comptés
const activeAlarms = new Map(); // type -> document alarme

let device = {
    name: null,
    status: 'unknown', // online | running | no_camera | offline | unknown
    ip: null,
    rssi: null,
    freeHeap: null,
    uptime: null,
    camera: null,
    lastSeen: null
};

// ---------- Initialisation ----------
async function init(database, broadcastFn) {
    db = database;
    broadcast = broadcastFn;

    await db.collection('detections').createIndex({ shiftNo: 1, counted: 1, timestamp: -1 });
    await db.collection('alarms').createIndex({ raisedAt: -1 });
    await db.collection('detections').createIndex({ msgId: 1 }, { unique: true, partialFilterExpression: { msgId: { $type: 'string' } } });

    const saved = await db.collection('line').findOne({ _id: 'main' });
    if (saved) {
        line = { running: saved.running, shiftNo: saved.shiftNo, shiftStart: saved.shiftStart, lineStartedAt: saved.lineStartedAt || new Date() };
    } else {
        await saveLine();
    }

    // Restaurer les alarmes encore actives et l'historique récent
    const actives = await db.collection('alarms').find({ active: true }).toArray();
    actives.forEach(a => activeAlarms.set(a.type, a));

    const last = await db.collection('detections')
        .find({ shiftNo: line.shiftNo, counted: true, detected: true })
        .sort({ timestamp: -1 }).limit(CONFIG.rejectWindow)
        .project({ decision: 1, timestamp: 1 }).toArray();
    recentDecisions = last.map(d => d.decision).reverse();
    lastItemAt = last.length ? last[0].timestamp : null;

    console.log(`🏭 ${CONFIG.lineName} - poste n°${line.shiftNo} - ${line.running ? 'EN MARCHE' : 'ARRÊTÉE'}`);
}

async function saveLine() {
    if (!db) return;
    await db.collection('line').updateOne({ _id: 'main' }, { $set: line }, { upsert: true });
}

// ---------- Validation des messages MQTT ----------
// Le broker est public : on ne garde que les champs attendus, avec le bon type.
function sanitizeDetection(raw) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('Message invalide');
    const num = (v, min, max) => {
        const n = Number(v);
        return Number.isFinite(n) ? Math.min(Math.max(n, min), max) : 0;
    };
    const label = typeof raw.label === 'string' ? raw.label.trim().slice(0, 40) : '';
    return {
        count: num(raw.count, 0, 100),
        time: num(raw.time, 0, 60000),
        timestamp: typeof raw.timestamp === 'number' || typeof raw.timestamp === 'string' ? raw.timestamp : undefined,
        detected: raw.detected === true && label !== '',
        label,
        x: num(raw.x, 0, 1000),
        y: num(raw.y, 0, 1000),
        width: num(raw.width, 0, 1000),
        height: num(raw.height, 0, 1000),
        proba: num(raw.proba, 0, 1),
        // Identifiant unique du message (évite les doublons si plusieurs serveurs écoutent le même topic)
        msgId: typeof raw.msgId === 'string' && /^[\w-]{1,64}$/.test(raw.msgId) ? raw.msgId : undefined,
        // Photo du produit : JPEG en base64 uniquement (commence par /9j/), taille bornée
        image: typeof raw.image === 'string' && raw.image.length <= 60000 && /^\/9j\/[A-Za-z0-9+/]+={0,2}$/.test(raw.image) ? raw.image : undefined
    };
}

// ---------- Traitement d'un message de détection ----------
// Ajoute la décision de tri au message avant son enregistrement.
function enrichDetection(data) {
    data.line = CONFIG.lineName;
    data.shiftNo = line.shiftNo;
    data.counted = Boolean(data.detected) && line.running;

    if (data.detected) {
        data.product = CONFIG.labelNames[data.label] || data.label;
        const proba = Number(data.proba) || 0;
        const bin = CONFIG.sortMap[data.label];
        if (!bin) {
            data.decision = 'reject';
            data.bin = CONFIG.rejectBin;
            data.rejectReason = 'Produit non reconnu';
        } else if (proba < CONFIG.confidenceMin) {
            data.decision = 'reject';
            data.bin = CONFIG.rejectBin;
            data.rejectReason = `Confiance ${Math.round(proba * 100)}% < ${Math.round(CONFIG.confidenceMin * 100)}%`;
        } else {
            data.decision = 'accepted';
            data.bin = bin;
        }
    }

    markDeviceSeen();
    return data;
}

// Après l'enregistrement : mise à jour des compteurs et des alarmes
function afterDetection(data) {
    if (!data.counted) return;
    lastItemAt = data.timestamp;
    recentDecisions.push(data.decision);
    if (recentDecisions.length > CONFIG.rejectWindow) recentDecisions.shift();
    checkAlarms();
}

// ---------- Supervision de l'ESP32-CAM ----------
function markDeviceSeen() {
    device.lastSeen = new Date();
    if (device.status === 'offline' || device.status === 'unknown') device.status = 'online';
}

function onStatusMessage(payload) {
    let msg;
    try { msg = JSON.parse(payload); } catch { return; }

    if (!msg || typeof msg !== 'object') return;
    const str = (v, max) => (typeof v === 'string' ? v.slice(0, max) : null);
    const num = v => (Number.isFinite(Number(v)) ? Number(v) : null);
    const STATUSES = ['online', 'running', 'no_camera', 'offline'];

    device.name = str(msg.device, 60) || device.name;
    if (STATUSES.includes(msg.status)) device.status = msg.status;
    if (msg.ip) device.ip = str(msg.ip, 45);
    if (msg.rssi !== undefined) device.rssi = num(msg.rssi);
    if (msg.freeHeap !== undefined) device.freeHeap = num(msg.freeHeap);
    if (msg.uptime !== undefined) device.uptime = num(msg.uptime);
    if (msg.items !== undefined) device.items = num(msg.items);
    if (typeof msg.camera === 'boolean') device.camera = msg.camera;
    else if (msg.status === 'no_camera') device.camera = false;
    else if (msg.status === 'running') device.camera = true;

    if (msg.status === 'offline') {
        device.lastSeen = device.lastSeen || new Date();
    } else {
        device.lastSeen = new Date();
    }

    broadcast({ type: 'device', device: getDevice() });
    checkAlarms();
}

function isDeviceOnline() {
    if (device.status === 'offline' || !device.lastSeen) return false;
    return Date.now() - new Date(device.lastSeen).getTime() < CONFIG.deviceTimeoutSeconds * 1000;
}

function getDevice() {
    return { ...device, online: isDeviceOnline() };
}

// ---------- Alarmes ----------
async function raiseAlarm(type, severity, message) {
    const existing = activeAlarms.get(type);
    if (existing) {
        if (existing.message !== message && db) {
            existing.message = message;
            await db.collection('alarms').updateOne({ _id: existing._id }, { $set: { message } });
            broadcast({ type: 'alarm', alarm: existing });
        }
        return;
    }
    const alarm = { type, severity, message, active: true, acknowledged: false, raisedAt: new Date(), clearedAt: null };
    activeAlarms.set(type, alarm);
    if (db) {
        const r = await db.collection('alarms').insertOne(alarm);
        alarm._id = r.insertedId;
    }
    console.log(`🚨 ALARME [${severity}] ${message}`);
    broadcast({ type: 'alarm', alarm });
}

async function clearAlarm(type) {
    const alarm = activeAlarms.get(type);
    if (!alarm) return;
    activeAlarms.delete(type);
    alarm.active = false;
    alarm.clearedAt = new Date();
    if (db && alarm._id) {
        await db.collection('alarms').updateOne({ _id: alarm._id }, { $set: { active: false, clearedAt: alarm.clearedAt } });
    }
    console.log(`✅ Alarme terminée : ${alarm.message}`);
    broadcast({ type: 'alarm', alarm });
}

// Événement de journal (non bloquant) : démarrage/arrêt de ligne, nouveau poste...
async function logEvent(message, user) {
    const event = { type: 'EVENT', severity: 'info', message, user: user || null, active: false, acknowledged: true, raisedAt: new Date(), clearedAt: new Date() };
    if (db) {
        const r = await db.collection('alarms').insertOne(event);
        event._id = r.insertedId;
    }
    broadcast({ type: 'alarm', alarm: event });
}

async function checkAlarms() {
    try {
        const now = Date.now();

        // 1. ESP32 hors ligne (après un délai de grâce au démarrage du serveur)
        const graceOver = now - serverStart > CONFIG.deviceTimeoutSeconds * 1000;
        if (!isDeviceOnline() && (device.lastSeen || graceOver)) {
            await raiseAlarm('DEVICE_OFFLINE', 'critical',
                device.lastSeen ? `ESP32-CAM hors ligne depuis ${formatAgo(device.lastSeen)}` : 'ESP32-CAM jamais connectée');
        } else if (isDeviceOnline()) {
            await clearAlarm('DEVICE_OFFLINE');
        }

        // 2. Caméra absente / en panne
        if (isDeviceOnline() && device.camera === false) {
            await raiseAlarm('NO_CAMERA', 'serious', 'Caméra non détectée sur l\'ESP32-CAM : vision désactivée');
        } else if (device.camera === true || !isDeviceOnline()) {
            await clearAlarm('NO_CAMERA');
        }

        // 3. Ligne à vide : ligne en marche mais aucun produit depuis X minutes
        const since = Math.max(
            new Date(line.lineStartedAt).getTime(),
            lastItemAt ? new Date(lastItemAt).getTime() : 0,
            serverStart
        );
        const idleMs = now - since;
        if (line.running && idleMs > CONFIG.idleAlarmMinutes * 60000) {
            await raiseAlarm('LINE_IDLE', 'warning', `Ligne à vide : aucun produit depuis ${Math.floor(idleMs / 60000)} min`);
        } else {
            await clearAlarm('LINE_IDLE');
        }

        // 4. Taux de rejet élevé sur les derniers produits
        const n = recentDecisions.length;
        const rejects = recentDecisions.filter(d => d === 'reject').length;
        const rate = n ? rejects / n : 0;
        if (line.running && n >= 10 && rate > CONFIG.rejectRateMax) {
            await raiseAlarm('HIGH_REJECT', 'serious',
                `Taux de rejet élevé : ${Math.round(rate * 100)}% sur les ${n} derniers produits (max ${Math.round(CONFIG.rejectRateMax * 100)}%)`);
        } else if (rate <= CONFIG.rejectRateMax * 0.75 || !line.running) {
            await clearAlarm('HIGH_REJECT');
        }
    } catch (e) {
        console.error('❌ Erreur vérification alarmes:', e.message);
    }
}

function formatAgo(date) {
    const s = Math.floor((Date.now() - new Date(date).getTime()) / 1000);
    if (s < 60) return `${s} s`;
    if (s < 3600) return `${Math.floor(s / 60)} min`;
    return `${Math.floor(s / 3600)} h ${Math.floor((s % 3600) / 60)} min`;
}

// ---------- KPIs de production ----------
async function getProduction() {
    const match = { shiftNo: line.shiftNo, counted: true, detected: true };
    const col = db.collection('detections');

    const [summary] = await col.aggregate([
        { $match: match },
        {
            $group: {
                _id: null,
                total: { $sum: 1 },
                accepted: { $sum: { $cond: [{ $eq: ['$decision', 'accepted'] }, 1, 0] } },
                rejected: { $sum: { $cond: [{ $eq: ['$decision', 'reject'] }, 1, 0] } },
                avgConfidence: { $avg: '$proba' },
                avgInferenceMs: { $avg: '$time' }
            }
        }
    ]).toArray();

    const byBin = await col.aggregate([
        { $match: match },
        { $group: { _id: '$bin', count: { $sum: 1 } } }
    ]).toArray();

    // Série par minute sur les 30 dernières minutes
    const now = new Date();
    const windowStart = new Date(Math.floor(now.getTime() / 60000) * 60000 - 29 * 60000);
    const recent = await col.find({ ...match, timestamp: { $gte: windowStart } })
        .project({ timestamp: 1 }).toArray();
    const perMinute = [];
    for (let i = 0; i < 30; i++) {
        perMinute.push({ t: new Date(windowStart.getTime() + i * 60000), count: 0 });
    }
    recent.forEach(d => {
        const idx = Math.floor((new Date(d.timestamp).getTime() - windowStart.getTime()) / 60000);
        if (idx >= 0 && idx < 30) perMinute[idx].count++;
    });

    const fiveMinAgo = now.getTime() - 5 * 60000;
    const last5 = recent.filter(d => new Date(d.timestamp).getTime() >= fiveMinAgo).length;
    const throughputPerMin = last5 / 5;
    const targetPerMin = CONFIG.targetPerHour / 60;

    const total = summary ? summary.total : 0;
    const rejected = summary ? summary.rejected : 0;

    // Ordre fixe des bacs : ceux de la configuration, puis le rejet
    const binCounts = Object.fromEntries(byBin.map(b => [b._id, b.count]));
    const bins = [...new Set(Object.values(CONFIG.sortMap))].map(name => ({ name, count: binCounts[name] || 0, reject: false }));
    bins.push({ name: CONFIG.rejectBin, count: binCounts[CONFIG.rejectBin] || 0, reject: true });

    return {
        line: getLine(),
        total,
        accepted: summary ? summary.accepted : 0,
        rejected,
        rejectRate: total ? rejected / total : 0,
        avgConfidence: summary ? summary.avgConfidence : null,
        avgInferenceMs: summary ? summary.avgInferenceMs : null,
        throughputPerMin,
        targetPerMin,
        performance: line.running ? throughputPerMin / targetPerMin : null,
        bins,
        perMinute,
        lastItemAt
    };
}

function getLine() {
    return { name: CONFIG.lineName, ...line };
}

// ---------- Routes HTTP ----------
function registerRoutes(app, auth, adminOnly = auth) {
    app.get('/api/config', auth, (req, res) => {
        res.json({
            lineName: CONFIG.lineName,
            sortMap: CONFIG.sortMap,
            labelNames: CONFIG.labelNames,
            rejectBin: CONFIG.rejectBin,
            confidenceMin: CONFIG.confidenceMin,
            targetPerHour: CONFIG.targetPerHour,
            idleAlarmMinutes: CONFIG.idleAlarmMinutes,
            rejectRateMax: CONFIG.rejectRateMax
        });
    });

    app.get('/api/production', auth, async (req, res) => {
        try {
            if (!db) return res.status(503).json({ error: 'Base de données non disponible' });
            res.json(await getProduction());
        } catch (e) {
            console.error('❌ Erreur production:', e);
            res.status(500).json({ error: e.message });
        }
    });

    app.get('/api/device', auth, (req, res) => res.json(getDevice()));

    app.post('/api/line/start', adminOnly, async (req, res) => {
        if (!line.running) {
            line.running = true;
            line.lineStartedAt = new Date();
            await saveLine();
            await logEvent(`Ligne démarrée par ${req.user.username}`, req.user.username);
            broadcast({ type: 'line', line: getLine() });
            checkAlarms();
        }
        res.json(getLine());
    });

    app.post('/api/line/stop', adminOnly, async (req, res) => {
        if (line.running) {
            line.running = false;
            await saveLine();
            await logEvent(`Ligne arrêtée par ${req.user.username}`, req.user.username);
            broadcast({ type: 'line', line: getLine() });
            checkAlarms();
        }
        res.json(getLine());
    });

    app.post('/api/shift/new', adminOnly, async (req, res) => {
        line.shiftNo += 1;
        line.shiftStart = new Date();
        line.lineStartedAt = new Date();
        recentDecisions = [];
        lastItemAt = null;
        await saveLine();
        await logEvent(`Nouveau poste n°${line.shiftNo} ouvert par ${req.user.username}`, req.user.username);
        broadcast({ type: 'line', line: getLine() });
        checkAlarms();
        res.json(getLine());
    });

    app.get('/api/alarms', auth, async (req, res) => {
        try {
            if (!db) return res.status(503).json({ error: 'Base de données non disponible' });
            const limit = Math.min(parseInt(req.query.limit) || 30, 200);
            const history = await db.collection('alarms').find({}).sort({ raisedAt: -1 }).limit(limit).toArray();
            res.json({ active: [...activeAlarms.values()], history });
        } catch (e) {
            res.status(500).json({ error: e.message });
        }
    });

    app.post('/api/alarms/:id/ack', adminOnly, async (req, res) => {
        try {
            const id = new ObjectId(req.params.id);
            const update = { acknowledged: true, ackBy: req.user.username, ackAt: new Date() };
            await db.collection('alarms').updateOne({ _id: id }, { $set: update });
            for (const a of activeAlarms.values()) {
                if (a._id && a._id.equals(id)) {
                    Object.assign(a, update);
                    broadcast({ type: 'alarm', alarm: a });
                }
            }
            res.json({ ok: true });
        } catch (e) {
            res.status(400).json({ error: 'Identifiant invalide' });
        }
    });

    // Export CSV (poste courant par défaut, ?scope=all pour tout l'historique)
    app.get('/api/export.csv', auth, async (req, res) => {
        try {
            if (!db) return res.status(503).json({ error: 'Base de données non disponible' });
            const query = { detected: true };
            if (req.query.scope !== 'all') query.shiftNo = line.shiftNo;
            const rows = await db.collection('detections').find(query).sort({ timestamp: 1 }).limit(100000).toArray();
            const esc = v => {
                const s = v === undefined || v === null ? '' : String(v);
                return /[;"\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
            };
            const header = ['horodatage', 'ligne', 'poste', 'produit', 'confiance', 'decision', 'bac', 'motif_rejet', 'x', 'y', 'inference_ms', 'compte'];
            const lines = rows.map(d => [
                new Date(d.timestamp).toISOString(), d.line, d.shiftNo, d.product || CONFIG.labelNames[d.label] || d.label,
                d.proba !== undefined ? Number(d.proba).toFixed(3).replace('.', ',') : '',
                d.decision === 'reject' ? 'rejet' : (d.decision === 'accepted' ? 'accepte' : ''),
                d.bin, d.rejectReason, d.x, d.y, d.time, d.counted ? 'oui' : 'non'
            ].map(esc).join(';'));
            const name = req.query.scope === 'all' ? 'edgevision-historique' : `edgevision-poste-${line.shiftNo}`;
            res.setHeader('Content-Type', 'text/csv; charset=utf-8');
            res.setHeader('Content-Disposition', `attachment; filename="${name}.csv"`);
            // BOM UTF-8 + séparateur ";" pour une ouverture directe dans Excel (FR)
            res.send('﻿' + header.join(';') + '\n' + lines.join('\n'));
        } catch (e) {
            res.status(500).json({ error: e.message });
        }
    });
}

function resetCounters() {
    recentDecisions = [];
    lastItemAt = null;
}

module.exports = {
    CONFIG, init, sanitizeDetection, enrichDetection, afterDetection, onStatusMessage,
    checkAlarms, registerRoutes, getDevice, getLine, resetCounters
};
