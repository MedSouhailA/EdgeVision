// EdgeVision - ESP32-CAM au-dessus d'une ligne de tri (convoyeur)
// Modèle Edge Impulse FOMO "Beer vs. cans" : labels "beer" et "can"
//
// Fonctionnement industriel :
//  - Analyse en continu (~1 image/s : l'inférence FOMO prend ~760 ms sur l'ESP32)
//  - Comptage par passage : un produit est compté UNE fois quand il entre
//    dans le champ (1 image à ≥80 % ou 2 images), avec la meilleure confiance vue,
//    puis la caméra attend que le champ soit vide (3 images) avant le suivant
//  - Heartbeat de statut toutes les 10 s (WiFi RSSI, mémoire, caméra, compteur)
//  - "Last Will" MQTT : le broker annonce l'ESP32 hors ligne s'il est débranché
//  - Sans caméra : continue en mode statut seulement (alarme côté serveur)
//  - Photo de chaque produit + photo toutes les 4 s pour l'IA serveur (COCO-SSD, 80 objets)

#include <Beer_vs._cans_FOMO_inferencing.h>

#include <eloquent_esp32cam.h>
#include <eloquent_esp32cam/edgeimpulse/fomo.h>
#include <WiFi.h>
#include <PubSubClient.h>
#include <WiFiClientSecure.h>
#include <ArduinoJson.h>
#include "img_converters.h"            // frame2jpg : image caméra -> JPEG
#include <base64.h>

using eloq::camera;
using eloq::ei::fomo;

// WiFi credentials (à remplacer par votre réseau)
const char* ssid = "VOTRE_WIFI";
const char* password = "VOTRE_MOT_DE_PASSE";

// MQTT - broker public HiveMQ (gratuit, sans compte)
const char* mqtt_server = "broker.hivemq.com";
const int mqtt_port = 8883;

// MQTT Topics (doivent être identiques à ceux du fichier .ENV du serveur)
const char* topic_detection = "edgevision-msa/esp32cam/detection";
const char* topic_status = "edgevision-msa/esp32cam/status";
const char* topic_snapshot = "edgevision-msa/esp32cam/snapshot"; // photo périodique pour l'IA serveur
const char* device_name = "ESP32-CAM Ligne 1";

// Réglages du comptage
// L'inférence prend ~760 ms sur l'ESP32 (≈ 1 image/s) : on compte vite et on garde la meilleure image.
const int CONFIRM_FRAMES = 2;          // images avec objet pour compter un produit...
const float FAST_CONFIRM_PROBA = 0.80; // ...ou 1 seule image si la confiance dépasse ce seuil
const int MISS_TOLERANCE = 1;          // image(s) vide(s) tolérée(s) pendant la confirmation
const int CLEAR_FRAMES = 3;            // images consécutives vides pour libérer le champ
const unsigned long FRAME_DELAY_MS = 10;
const unsigned long STATUS_INTERVAL_MS = 10000;
const bool DEBUG_FRAMES = true;        // affiche chaque image analysée dans le Serial Monitor
const bool SEND_PHOTO = true;          // joint une photo JPEG (240x240) de chaque produit au message MQTT
const uint8_t PHOTO_QUALITY = 70;      // qualité JPEG (0-100) : 70 garde les messages sous ~30 Ko
const unsigned long SNAPSHOT_INTERVAL_MS = 4000; // photo envoyée à l'IA serveur (0 = désactivé)

WiFiClientSecure espClient;
PubSubClient client(espClient);

bool cameraOk = false;
bool objectPresent = false;
int seenFrames = 0;
int emptyFrames = 0;
int missFrames = 0;
eloq::ei::bbox_t best("", 0, 0, 0, 0, 0); // meilleure détection du produit en cours
unsigned long itemsCount = 0;
unsigned long lastReconnectAttempt = 0;
unsigned long lastStatusUpdate = 0;
unsigned long lastSnapshot = 0;
char bootId[9];                        // identifiant aléatoire de ce démarrage (anti-doublons)

void setup_wifi() {
    delay(10);
    Serial.println();
    Serial.print("Connexion WiFi à ");
    Serial.println(ssid);

    WiFi.mode(WIFI_STA);
    WiFi.begin(ssid, password);

    while (WiFi.status() != WL_CONNECTED) {
        delay(500);
        Serial.print(".");
    }

    Serial.println("");
    Serial.println("WiFi connecté");
    Serial.print("Adresse IP: ");
    Serial.println(WiFi.localIP());
}

void publishStatus(const char* status) {
    StaticJsonDocument<256> doc;
    doc["device"] = device_name;
    doc["status"] = status;
    doc["camera"] = cameraOk;
    doc["ip"] = WiFi.localIP().toString();
    doc["rssi"] = WiFi.RSSI();
    doc["uptime"] = millis() / 1000;
    doc["freeHeap"] = ESP.getFreeHeap();
    doc["items"] = itemsCount;

    char buffer[256];
    serializeJson(doc, buffer);
    client.publish(topic_status, buffer, true); // retenu : le serveur voit le dernier état
}

void reconnect() {
    if (millis() - lastReconnectAttempt > 5000) {
        lastReconnectAttempt = millis();

        Serial.print("Tentative de connexion MQTT...");

        String clientId = "ESP32CAM_";
        clientId += String(random(0xffff), HEX);

        // Message "Last Will" publié par le broker si l'ESP32 disparaît
        char willMessage[96];
        snprintf(willMessage, sizeof(willMessage), "{\"device\":\"%s\",\"status\":\"offline\"}", device_name);

        if (client.connect(clientId.c_str(), topic_status, 1, true, willMessage)) {
            Serial.println("connecté");
            publishStatus(cameraOk ? "running" : "no_camera");
        } else {
            Serial.print("échec, rc=");
            Serial.print(client.state());
            Serial.println(" nouvelle tentative dans 5s");
        }
    }
}

// Photo de l'image courante en JPEG encodé en base64 (chaîne vide si échec)
String photoBase64() {
    if (!SEND_PHOTO || !camera.hasFrame()) return "";
    uint8_t* jpg = NULL;
    size_t jpgLen = 0;
    // fomo.run() inverse les octets RGB565 de l'image sur place : on remet l'ordre
    // de la caméra avant la conversion JPEG (sinon couleurs psychédéliques), puis on rétablit.
    camera.swapBytes();
    bool ok = frame2jpg(camera.frame, PHOTO_QUALITY, &jpg, &jpgLen);
    camera.swapBytes();
    if (!ok) {
        Serial.println("Échec conversion JPEG");
        return "";
    }
    String b64 = base64::encode(jpg, jpgLen);
    free(jpg);
    return b64;
}

void publishItem() {
    String photo = photoBase64();
    StaticJsonDocument<512> doc;
    doc["count"] = fomo.count();
    doc["time"] = fomo.benchmark.millis();
    doc["timestamp"] = millis();
    doc["detected"] = true;
    doc["label"] = best.label;
    doc["x"] = best.x;
    doc["y"] = best.y;
    doc["width"] = best.width;
    doc["height"] = best.height;
    doc["proba"] = best.proba;
    doc["item"] = itemsCount;
    char msgId[24];
    snprintf(msgId, sizeof(msgId), "%s-%lu", bootId, itemsCount);
    doc["msgId"] = msgId;
    if (photo.length() > 0) doc["image"] = photo.c_str(); // pointeur, pas de copie

    String payload;
    serializeJson(doc, payload);

    if (client.publish(topic_detection, (const uint8_t*)payload.c_str(), payload.length(), false)) {
        Serial.printf("Produit #%lu : %s (%.0f%%) publié, photo %u octets\n",
                      itemsCount, best.label.c_str(), best.proba * 100, (unsigned)photo.length());
    } else {
        Serial.println("Échec publication MQTT");
    }
}

// Photo périodique pour l'IA serveur (détection généraliste, section séparée du tableau de bord)
void publishSnapshot() {
    String photo = photoBase64();
    if (photo.length() == 0) return;

    StaticJsonDocument<192> doc;
    doc["device"] = device_name;
    doc["image"] = photo.c_str(); // pointeur, pas de copie

    String payload;
    serializeJson(doc, payload);
    if (!client.publish(topic_snapshot, (const uint8_t*)payload.c_str(), payload.length(), false)) {
        Serial.println("Échec envoi photo IA serveur");
    } else if (DEBUG_FRAMES) {
        Serial.printf("Photo IA serveur envoyée (%u octets)\n", (unsigned)payload.length());
    }
}

void setup() {
    delay(3000);
    Serial.begin(115200);
    Serial.println("__EDGEVISION - LIGNE DE TRI (FOMO + MQTT)__");
    Serial.println("Initialisation...");
    snprintf(bootId, sizeof(bootId), "%08lx", (unsigned long)esp_random());

    // Camera settings
    camera.pinout.aithinker();
    camera.brownout.disable();
    // 240x240 : photos lisibles pour le tableau de bord et l'IA serveur.
    // Le modèle FOMO embarqué réduit lui-même l'image à 96x96 avant l'inférence.
    camera.resolution.square240();
    camera.pixformat.rgb565();

    // Initialize camera (5 essais, puis on continue sans caméra)
    for (int i = 0; i < 5 && !cameraOk; i++) {
        cameraOk = camera.begin().isOk();
        if (!cameraOk) {
            Serial.println("Erreur Camera!");
            Serial.println(camera.exception.toString());
            delay(1000);
        }
    }

    Serial.println(cameraOk ? "Camera OK" : "Pas de camera : mode statut seulement (WiFi + MQTT)");

    setup_wifi();

    espClient.setInsecure(); // TLS sans vérification du certificat du broker
    client.setServer(mqtt_server, mqtt_port);
    client.setBufferSize(49152); // assez grand pour un message avec photo 240x240

    Serial.println("Système prêt!");
    Serial.println("====================================");
}

void loop() {
    if (!client.connected()) {
        reconnect();
    }
    client.loop();

    // Heartbeat de statut
    if (client.connected() && millis() - lastStatusUpdate > STATUS_INTERVAL_MS) {
        lastStatusUpdate = millis();
        publishStatus(cameraOk ? "running" : "no_camera");
    }

    if (!cameraOk) {
        delay(100);
        return;
    }

    unsigned long frameStart = millis();

    if (!camera.capture().isOk()) {
        Serial.println("Capture échouée!");
        return;
    }
    unsigned long captureMs = millis() - frameStart;

    if (!fomo.run().isOk()) {
        Serial.println("Erreur d'inférence!");
        return;
    }

    // DEBUG : ce que la caméra voit à chaque image (mettre DEBUG_FRAMES à false pour couper)
    if (DEBUG_FRAMES) {
        if (fomo.foundAnyObject()) {
            Serial.printf("[img] capture=%lums inference=%dms -> %s %.0f%% (%d objet(s))\n",
                          captureMs, (int)fomo.benchmark.millis(),
                          fomo.first.label.c_str(), fomo.first.proba * 100, (int)fomo.count());
        } else {
            Serial.printf("[img] capture=%lums inference=%dms -> rien\n",
                          captureMs, (int)fomo.benchmark.millis());
        }
    }

    // Photo périodique pour l'IA serveur
    if (SNAPSHOT_INTERVAL_MS > 0 && client.connected() && millis() - lastSnapshot > SNAPSHOT_INTERVAL_MS) {
        lastSnapshot = millis();
        publishSnapshot();
    }

    // Comptage par passage (front montant avec anti-rebond)
    if (fomo.foundAnyObject()) {
        emptyFrames = 0;
        missFrames = 0;
        if (!objectPresent) {
            seenFrames++;
            if (fomo.first.proba > best.proba) best = fomo.first; // on garde l'image la plus sûre
            if (seenFrames >= CONFIRM_FRAMES || best.proba >= FAST_CONFIRM_PROBA) {
                objectPresent = true;
                itemsCount++;
                if (client.connected()) publishItem();
            }
        }
    } else if (!objectPresent) {
        // Une image vide isolée ne remet pas la confirmation à zéro
        if (seenFrames > 0 && ++missFrames > MISS_TOLERANCE) {
            seenFrames = 0;
            missFrames = 0;
            best = eloq::ei::bbox_t("", 0, 0, 0, 0, 0);
        }
    } else if (++emptyFrames >= CLEAR_FRAMES) {
        objectPresent = false; // champ libre : prêt pour le produit suivant
        seenFrames = 0;
        missFrames = 0;
        best = eloq::ei::bbox_t("", 0, 0, 0, 0, 0);
    }

    delay(FRAME_DELAY_MS);
}
