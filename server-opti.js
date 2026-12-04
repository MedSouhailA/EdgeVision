// server-opti.js - Serveur avec authentification et statuts améliorés
const mqtt = require('mqtt');
const { MongoClient } = require('mongodb');
const express = require('express');
const WebSocket = require('ws');
const path = require('path');
const fs = require('fs');
const http = require('http');
const https = require('https');
const cors = require('cors');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const crypto = require('crypto');
const industry = require('./industry');
const cloudVision = require('./cloud-vision');

// Configuration
require('dotenv').config({ path: require('fs').existsSync(require('path').join(__dirname, '.env')) ? require('path').join(__dirname, '.env') : require('path').join(__dirname, '.ENV') });
const PORT = process.env.PORT || 3000;
const MQTT_BROKER = process.env.MQTT_BROKER || 'mqtts://broker.hivemq.com:8883';
const MQTT_TOPIC_DETECTION = process.env.MQTT_TOPIC_DETECTION || 'edgevision-msa/esp32cam/detection';
const MQTT_TOPIC_STATUS = process.env.MQTT_TOPIC_STATUS || 'edgevision-msa/esp32cam/status';
const MQTT_TOPIC_SNAPSHOT = process.env.MQTT_TOPIC_SNAPSHOT || 'edgevision-msa/esp32cam/snapshot';
const MONGODB_URI = process.env.MONGODB_URI;
const DB_NAME = process.env.MONGODB_DB_NAME;
const JWT_SECRET = process.env.JWT_SECRET || crypto.randomBytes(32).toString('hex');
const JWT_EXPIRES_IN = process.env.JWT_EXPIRES_IN || '24h';
const VISITOR_USERNAME = process.env.VISITOR_USERNAME || 'visiteur';

// Variables globales
let db, mqttClient;
const activeClients = new Set();
let serverStats = {
    startTime: new Date(),
    detectionCount: 0,
    lastDetection: null,
    mqttConnected: false,
    dbConnected: false
};

// Initialisation Express
const app = express();
app.set('trust proxy', true);

// Forcer HTTPS (Render, Railway, etc. passent par un proxy qui ajoute x-forwarded-proto)
app.use((req, res, next) => {
    if (req.headers['x-forwarded-proto'] === 'http') {
        return res.redirect(301, `https://${req.headers.host}${req.originalUrl}`);
    }
    if (req.secure) {
        res.setHeader('Strict-Transport-Security', 'max-age=31536000');
    }
    next();
});

app.use(cors());
app.use(express.json());
app.use(express.static(__dirname));

// Middleware d'authentification JWT
function authenticateToken(req, res, next) {
    const authHeader = req.headers['authorization'];
    const token = authHeader && authHeader.split(' ')[1];

    if (!token) {
        return res.status(401).json({ error: 'Token manquant' });
    }

    jwt.verify(token, JWT_SECRET, (err, user) => {
        if (err) {
            return res.status(403).json({ error: 'Token invalide' });
        }
        req.user = user;
        next();
    });
}

// Actions de pilotage (marche/arrêt, poste, acquittement, suppression) : admin uniquement
function requireAdmin(req, res, next) {
    if (req.user && req.user.role === 'admin') return next();
    return res.status(403).json({ error: "Compte en lecture seule : action réservée à l'administrateur" });
}

// Middleware d'authentification WebSocket
function authenticateWebSocket(request) {
    const url = new URL(request.url, `http://${request.headers.host}`);
    const token = url.searchParams.get('token');
    
    if (!token) {
        return null;
    }
    
    try {
        return jwt.verify(token, JWT_SECRET);
    } catch (error) {
        return null;
    }
}

// Initialiser la base de données : comptes administrateur et visiteur
// - ADMIN_PASSWORD (variable Render) : mot de passe de "admin" (sinon admin123 à la 1re création)
// - VISITOR_PASSWORD : mot de passe du compte "visiteur" en lecture seule (défaut : visiteur)
async function upsertUser(username, password, role, { onlyIfMissing = false } = {}) {
    const users = db.collection('users');
    const existing = await users.findOne({ username });
    if (existing && onlyIfMissing) return;
    if (existing && existing.role === role && await bcrypt.compare(password, existing.password)) return;
    const hashed = await bcrypt.hash(password, 10);
    await users.updateOne(
        { username },
        { $set: { password: hashed, role }, $setOnInsert: { createdAt: new Date(), lastLogin: null } },
        { upsert: true }
    );
    console.log(`✅ Compte "${username}" (${role}) ${existing ? 'mis à jour' : 'créé'}`);
}

async function initializeDatabase() {
    try {
        await db.collection('users').createIndex({ username: 1 }, { unique: true });

        if (process.env.ADMIN_PASSWORD) {
            await upsertUser('admin', process.env.ADMIN_PASSWORD, 'admin');
        } else {
            await upsertUser('admin', 'admin123', 'admin', { onlyIfMissing: true });
            console.warn('⚠️  ADMIN_PASSWORD non défini : définissez-le pour changer le mot de passe admin');
        }
        await upsertUser(VISITOR_USERNAME, process.env.VISITOR_PASSWORD || 'visiteur', 'viewer');
        
        serverStats.dbConnected = true;
    } catch (error) {
        console.error('❌ Erreur initialisation DB:', error);
        serverStats.dbConnected = false;
    }
}

// Connexion MongoDB avec cache
async function connectMongoDB() {
    try {
        const client = await MongoClient.connect(MONGODB_URI, {
            maxPoolSize: 5,
            minPoolSize: 1,
            maxIdleTimeMS: 30000
        });
        db = client.db(DB_NAME);
        
        // Création d'index optimisés
        await db.collection('detections').createIndexes([
            { key: { timestamp: -1 } },
            { key: { detected: 1, timestamp: -1 } },
            { key: { label: 1 } }
        ]);
        
        // Initialiser la base de données
        await initializeDatabase();
        await industry.init(db, broadcastToClients);
        
        serverStats.dbConnected = true;
        console.log('✅ MongoDB connecté avec cache');
        
        // Broadcaster le statut aux clients WebSocket
        broadcastServerStatus();
        
    } catch (error) {
        console.error('❌ Erreur MongoDB:', error);
        serverStats.dbConnected = false;
        
        // Retry après 5 secondes
        setTimeout(connectMongoDB, 5000);
    }
}

// Fonction pour normaliser le timestamp
function normalizeTimestamp(timestamp) {
    if (!timestamp) {
        return new Date();
    }
    
    // Si c'est un nombre
    if (typeof timestamp === 'number') {
        // Si c'est un petit nombre (< 10^10), c'est probablement millis() Arduino
        if (timestamp < 10000000000) {
            return new Date();
        } else {
            // Si c'est un grand nombre, c'est probablement un timestamp Unix en ms
            return new Date(timestamp);
        }
    }
    
    // Si c'est une chaîne, essayer de la parser
    if (typeof timestamp === 'string') {
        const date = new Date(timestamp);
        if (!isNaN(date.getTime())) {
            return date;
        }
    }
    
    // Par défaut, utiliser l'heure actuelle
    return new Date();
}

// Connexion MQTT avec gestion améliorée
function connectMQTT() {
    try {
        const mqttOptions = {
            clientId: 'edgevision-server-' + crypto.randomBytes(4).toString('hex'),
            reconnectPeriod: 5000,
            connectTimeout: 30000
        };
        // Identifiants seulement si fournis (le broker public n'en demande pas)
        if (process.env.MQTT_USERNAME) {
            mqttOptions.username = process.env.MQTT_USERNAME;
            mqttOptions.password = process.env.MQTT_PASSWORD;
        }
        mqttClient = mqtt.connect(MQTT_BROKER, mqttOptions);

        mqttClient.on('connect', () => {
            console.log('✅ MQTT connecté');
            mqttClient.subscribe([MQTT_TOPIC_DETECTION, MQTT_TOPIC_STATUS, MQTT_TOPIC_SNAPSHOT], (err) => {
                if (err) {
                    console.error('❌ Erreur subscription MQTT:', err);
                }
            });
            
            serverStats.mqttConnected = true;
            
            // Broadcaster le statut aux clients WebSocket
            broadcastServerStatus();
        });

        mqttClient.on('message', async (topic, message) => {
            // Heartbeat / statut de l'ESP32-CAM
            if (topic === MQTT_TOPIC_STATUS) {
                industry.onStatusMessage(message.toString());
                return;
            }
            // Photo périodique analysée par l'IA serveur (section séparée du tableau de bord)
            if (topic === MQTT_TOPIC_SNAPSHOT) {
                cloudVision.onSnapshot(message.toString());
                return;
            }
            try {
                const data = industry.sanitizeDetection(JSON.parse(message.toString()));
                
                // Normaliser le timestamp
                data.timestamp = normalizeTimestamp(data.timestamp);
                
                // Ajouter l'adresse IP si disponible
                if (mqttClient.options && mqttClient.options.hostname) {
                    data.source = mqttClient.options.hostname;
                }
                
                // Décision de tri (bac / rejet), poste, ligne
                industry.enrichDetection(data);

                // Insertion rapide dans MongoDB
                if (db) {
                    try {
                        await db.collection('detections').insertOne(data);
                    } catch (e) {
                        if (e.code === 11000) return; // déjà enregistré par une autre instance du serveur
                        throw e;
                    }
                    
                    // Mettre à jour les statistiques
                    serverStats.detectionCount++;
                    serverStats.lastDetection = data.timestamp;
                }
                industry.afterDetection(data);
                
                // Broadcast en temps réel via WebSocket
                broadcastToClients({
                    type: 'detection',
                    data: data
                });
                
                // Log minimal pour performance
                if (data.detected) {
                    console.log(`🎯 ${data.product || data.label || 'Objet'} ${Math.round((data.proba || 0) * 100)}% → ${data.bin}${data.image ? ' 📷' : ''}${data.counted ? '' : ' (ligne arrêtée, non compté)'}`);
                } else {
                    console.log(`⭕ Aucun objet à ${data.timestamp.toLocaleTimeString()}`);
                }
            } catch (error) {
                console.error('❌ Erreur traitement MQTT:', error.message);
                console.error('Message reçu:', message.toString().slice(0, 300)); // tronqué : peut contenir une photo
            }
        });

        mqttClient.on('error', (error) => {
            console.error('❌ Erreur MQTT:', error.message);
            serverStats.mqttConnected = false;
            broadcastServerStatus();
        });

        mqttClient.on('disconnect', () => {
            console.log('⚠️ MQTT déconnecté');
            serverStats.mqttConnected = false;
            broadcastServerStatus();
        });

        mqttClient.on('offline', () => {
            console.log('⚠️ MQTT hors ligne');
            serverStats.mqttConnected = false;
            broadcastServerStatus();
        });

        mqttClient.on('reconnect', () => {
            console.log('🔄 Reconnexion MQTT...');
        });
        
    } catch (error) {
        console.error('❌ Erreur connexion MQTT:', error);
        serverStats.mqttConnected = false;
        
        // Retry après 5 secondes
        setTimeout(connectMQTT, 5000);
    }
}

// WebSocket pour temps réel
const wss = new WebSocket.Server({ noServer: true });

wss.on('connection', (ws, request) => {
    const user = authenticateWebSocket(request);
    
    if (!user) {
        ws.close(1008, 'Non autorisé');
        return;
    }
    
    console.log(`👤 Client WebSocket connecté: ${user.username}`);
    activeClients.add(ws);
    
    // Envoyer immédiatement le statut du serveur au nouveau client
    ws.send(JSON.stringify({ type: 'device', device: industry.getDevice() }));
    ws.send(JSON.stringify({ type: 'line', line: industry.getLine() }));
    ws.send(JSON.stringify({
        type: 'server_status',
        status: {
            mqtt: serverStats.mqttConnected ? 'connected' : 'disconnected',
            mongodb: serverStats.dbConnected,
            serverTime: new Date().toISOString(),
            uptime: Math.floor((Date.now() - serverStats.startTime.getTime()) / 1000),
            detectionCount: serverStats.detectionCount,
            lastDetection: serverStats.lastDetection
        }
    }));
    
    ws.on('close', () => {
        console.log(`👋 Client WebSocket déconnecté`);
        activeClients.delete(ws);
    });

    ws.on('error', (error) => {
        console.error('❌ Erreur WebSocket:', error);
        activeClients.delete(ws);
    });
});

// Broadcaster aux clients WebSocket
function broadcastToClients(data) {
    const message = JSON.stringify(data);
    let sentCount = 0;
    
    activeClients.forEach(client => {
        if (client.readyState === WebSocket.OPEN) {
            try {
                client.send(message);
                sentCount++;
            } catch (error) {
                console.error('❌ Erreur envoi WebSocket:', error);
                activeClients.delete(client);
            }
        } else {
            activeClients.delete(client);
        }
    });
    
    if (sentCount > 0 && data.type === 'detection') {
        console.log(`📤 Broadcast à ${sentCount} client(s)`);
    }
}

// Broadcaster le statut du serveur
function broadcastServerStatus() {
    broadcastToClients({
        type: 'server_status',
        status: {
            mqtt: serverStats.mqttConnected ? 'connected' : 'disconnected',
            mongodb: serverStats.dbConnected,
            serverTime: new Date().toISOString(),
            uptime: Math.floor((Date.now() - serverStats.startTime.getTime()) / 1000),
            detectionCount: serverStats.detectionCount,
            lastDetection: serverStats.lastDetection
        }
    });
}

// Routes d'authentification
app.post('/api/auth/login', async (req, res) => {
    try {
        const { username, password } = req.body;
        
        // Validation
        if (!username || !password) {
            return res.status(400).json({ error: 'Nom d\'utilisateur et mot de passe requis' });
        }
        
        // Vérifier que la DB est connectée
        if (!db) {
            return res.status(503).json({ error: 'Service temporairement indisponible' });
        }
        
        // Rechercher l'utilisateur
        const user = await db.collection('users').findOne({ username });
        
        if (!user) {
            return res.status(401).json({ error: 'Identifiants incorrects' });
        }
        
        // Vérifier le mot de passe
        const validPassword = await bcrypt.compare(password, user.password);
        
        if (!validPassword) {
            return res.status(401).json({ error: 'Identifiants incorrects' });
        }
        
        // Mettre à jour la dernière connexion
        await db.collection('users').updateOne(
            { _id: user._id },
            { $set: { lastLogin: new Date() } }
        );
        
        // Générer le token JWT
        const token = jwt.sign(
            { 
                userId: user._id,
                username: user.username,
                role: user.role
            },
            JWT_SECRET,
            { expiresIn: JWT_EXPIRES_IN }
        );
        
        console.log(`🔐 Connexion réussie: ${username}`);
        
        res.json({
            token,
            user: {
                username: user.username,
                role: user.role
            }
        });
        
    } catch (error) {
        console.error('❌ Erreur de connexion:', error);
        res.status(500).json({ error: 'Erreur interne du serveur' });
    }
});

// Routes API protégées
app.get('/api/stats', authenticateToken, async (req, res) => {
    try {
        if (!db) {
            return res.status(503).json({ error: 'Base de données non disponible' });
        }
        
        const detected = await db.collection('detections').countDocuments({ detected: true });
        
        res.json({
            detected,
            total: serverStats.detectionCount,
            timestamp: new Date()
        });
    } catch (error) {
        console.error('❌ Erreur stats:', error);
        res.status(500).json({ error: error.message });
    }
});

app.get('/api/labels', authenticateToken, async (req, res) => {
    try {
        if (!db) {
            return res.status(503).json({ error: 'Base de données non disponible' });
        }
        
        const labelStats = await db.collection('detections')
            .aggregate([
                { $match: { detected: true, label: { $exists: true, $ne: null } } },
                { $group: { _id: "$label", count: { $sum: 1 } } },
                { $sort: { count: -1 } }
            ])
            .toArray();
        
        res.json(labelStats);
    } catch (error) {
        console.error('❌ Erreur labels:', error);
        res.status(500).json({ error: error.message });
    }
});

app.get('/api/detections', authenticateToken, async (req, res) => {
    try {
        if (!db) {
            return res.status(503).json({ error: 'Base de données non disponible' });
        }
        
        const limit = parseInt(req.query.limit) || 20;
        const detections = await db.collection('detections')
            .find({ detected: true })
            .sort({ timestamp: -1 })
            .limit(limit)
            .toArray();
        
        res.json(detections);
    } catch (error) {
        console.error('❌ Erreur détections:', error);
        res.status(500).json({ error: error.message });
    }
});

app.delete('/api/clear', authenticateToken, requireAdmin, async (req, res) => {
    try {
        if (!db) {
            return res.status(503).json({ error: 'Base de données non disponible' });
        }
        
        const result = await db.collection('detections').deleteMany({});
        
        // Reset des statistiques
        serverStats.detectionCount = 0;
        serverStats.lastDetection = null;
        industry.resetCounters();
        
        console.log(`🗑️ ${result.deletedCount} détections supprimées par ${req.user.username}`);
        
        res.json({ deleted: result.deletedCount });
    } catch (error) {
        console.error('❌ Erreur suppression:', error);
        res.status(500).json({ error: error.message });
    }
});

// Routes industrielles : production, ligne, postes, alarmes, ESP32, export CSV
industry.registerRoutes(app, authenticateToken, [authenticateToken, requireAdmin]);
cloudVision.registerRoutes(app, authenticateToken);
cloudVision.init(broadcastToClients); // chargement du modèle en arrière-plan

// Routes publiques pour les pages HTML
app.get('/', (req, res) => {
    res.redirect('/login.html');
});

app.get('/dashboard.html', (req, res) => {
    res.sendFile(path.join(__dirname, 'dashboard.html'));
});

app.get('/login.html', (req, res) => {
    res.sendFile(path.join(__dirname, 'login.html'));
});

// Health check (publique)
app.get('/health', (req, res) => {
    const uptime = Math.floor((Date.now() - serverStats.startTime.getTime()) / 1000);
    
    res.json({
        status: 'ok',
        mqtt: serverStats.mqttConnected ? 'connected' : 'disconnected',
        mongodb: serverStats.dbConnected,
        clients: activeClients.size,
        version: '3.0',
        device: industry.getDevice(),
        line: industry.getLine(),
        uptime: uptime,
        detectionCount: serverStats.detectionCount,
        lastDetection: serverStats.lastDetection,
        serverTime: new Date().toISOString(),
        startTime: serverStats.startTime.toISOString()
    });
});

// Route de test (publique)
app.get('/ping', (req, res) => {
    res.json({ 
        pong: true, 
        time: new Date().toISOString() 
    });
});

// Démarrer le serveur
async function startServer() {
    try {
        console.log('🚀 Démarrage du serveur...');
        console.log('⏰ Heure serveur:', new Date().toLocaleString());
        
        // Connexions
        await connectMongoDB();
        connectMQTT();
        
        // Démarrer le serveur HTTP
        // HTTPS local si un certificat existe (npm run cert).
        // Sur Render, le HTTPS est géré par la plateforme : on reste en HTTP derrière le proxy.
        const keyPath = process.env.SSL_KEY || path.join(__dirname, 'certs', 'key.pem');
        const certPath = process.env.SSL_CERT || path.join(__dirname, 'certs', 'cert.pem');
        const useHttps = !process.env.RENDER && fs.existsSync(keyPath) && fs.existsSync(certPath);
        const proto = useHttps ? 'https' : 'http';
        const server = useHttps
            ? https.createServer({ key: fs.readFileSync(keyPath), cert: fs.readFileSync(certPath) }, app)
            : http.createServer(app);

        server.listen(PORT, '0.0.0.0', () => {
            console.log('═══════════════════════════════════════════');
            console.log(`🚀 Serveur ${proto.toUpperCase()} démarré sur port ${PORT}`);
            console.log(`🔐 Connexion: ${proto}://localhost:${PORT}`);
            console.log(`📊 Dashboard: ${proto}://localhost:${PORT}/dashboard.html`);
            console.log(`🔑 Comptes : admin (ADMIN_PASSWORD) · ${VISITOR_USERNAME} (lecture seule)`);
            console.log(`💚 Health: ${proto}://localhost:${PORT}/health`);
            if (!useHttps && !process.env.RENDER) {
                console.log('⚠️  Pas de certificat : lancez "npm run cert" pour activer HTTPS en local');
            }
            console.log('═══════════════════════════════════════════');
        });
        
        // Intégrer WebSocket au serveur HTTP
        server.on('upgrade', (request, socket, head) => {
            wss.handleUpgrade(request, socket, head, (ws) => {
                wss.emit('connection', ws, request);
            });
        });
        
        // Broadcast périodique du statut (toutes les 30 secondes)
        setInterval(() => {
            broadcastServerStatus();
        }, 30000);

        // Vérification des alarmes (ESP32 hors ligne, ligne à vide...)
        setInterval(() => industry.checkAlarms(), 10000);
        
        // Gestion de l'arrêt gracieux
        process.on('SIGTERM', gracefulShutdown);
        process.on('SIGINT', gracefulShutdown);
        
        // Gestion des erreurs non capturées
        process.on('uncaughtException', (error) => {
            console.error('❌ Erreur non capturée:', error);
        });
        
        process.on('unhandledRejection', (error) => {
            console.error('❌ Rejet non géré:', error);
        });
        
    } catch (error) {
        console.error('❌ Erreur démarrage:', error);
        process.exit(1);
    }
}

// Arrêt gracieux du serveur
function gracefulShutdown() {
    console.log('\n🛑 Arrêt du serveur...');
    
    // Fermer les connexions WebSocket
    activeClients.forEach(client => {
        client.close(1001, 'Serveur en cours d\'arrêt');
    });
    
    // Fermer MQTT
    if (mqttClient) {
        mqttClient.end();
    }
    
    console.log('👋 Serveur arrêté');
    process.exit(0);
}

// Démarrer l'application
startServer();