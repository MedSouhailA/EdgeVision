// EdgeVision - ESP32-CAM au-dessus d'une ligne de tri (convoyeur)
// Modèle Edge Impulse FOMO "Beer vs. cans" : labels "beer" et "can"
//
// Fonctionnement industriel :
//  - Analyse en continu (~5 images/s) au lieu d'une image toutes les 30 s
//  - Comptage par passage : un produit est compté UNE fois quand il entre
//    dans le champ de la caméra (confirmé sur 2 images), puis la caméra attend
//    que le champ soit vide (3 images) avant de compter le suivant
//  - Heartbeat de statut toutes les 10 s (WiFi RSSI, mémoire, caméra, compteur)
//  - "Last Will" MQTT : le broker annonce l'ESP32 hors ligne s'il est débranché
//  - Sans caméra : continue en mode statut seulement (alarme côté serveur)

#include <Beer_vs._cans_FOMO_inferencing.h>

#include <eloquent_esp32cam.h>
#include <eloquent_esp32cam/edgeimpulse/fomo.h>
#include <WiFi.h>
#include <PubSubClient.h>
#include <WiFiClientSecure.h>
#include <ArduinoJson.h>

using eloq::camera;
using eloq::ei::fomo;

// WiFi credentials (à remplacer par votre réseau)
const char* ssid = "iPhone";
const char* password = "haboub23";

// MQTT - broker public HiveMQ (gratuit, sans compte)
const char* mqtt_server = "broker.hivemq.com";
const int mqtt_port = 8883;

// MQTT Topics (doivent être identiques à ceux du fichier .ENV du serveur)
const char* topic_detection = "edgevision-msa/esp32cam/detection";
const char* topic_status = "edgevision-msa/esp32cam/status";
const char* device_name = "ESP32-CAM Ligne 1";

// Réglages du comptage
const int CONFIRM_FRAMES = 2;          // images consécutives avec objet pour compter un produit
const int CLEAR_FRAMES = 3;            // images consécutives vides pour libérer le champ
const unsigned long FRAME_DELAY_MS = 100;
const unsigned long STATUS_INTERVAL_MS = 10000;

WiFiClientSecure espClient;
PubSubClient client(espClient);

bool cameraOk = false;
bool objectPresent = false;
int seenFrames = 0;
int emptyFrames = 0;
unsigned long itemsCount = 0;
unsigned long lastReconnectAttempt = 0;
unsigned long lastStatusUpdate = 0;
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

void publishItem() {
    StaticJsonDocument<400> doc;
    doc["count"] = fomo.count();
    doc["time"] = fomo.benchmark.millis();
    doc["timestamp"] = millis();
    doc["detected"] = true;
    doc["label"] = fomo.first.label;
    doc["x"] = fomo.first.x;
    doc["y"] = fomo.first.y;
    doc["width"] = fomo.first.width;
    doc["height"] = fomo.first.height;
    doc["proba"] = fomo.first.proba;
    doc["item"] = itemsCount;
    char msgId[24];
    snprintf(msgId, sizeof(msgId), "%s-%lu", bootId, itemsCount);
    doc["msgId"] = msgId;

    char jsonBuffer[400];
    serializeJson(doc, jsonBuffer);

    if (client.publish(topic_detection, jsonBuffer)) {
        Serial.printf("Produit #%lu : %s (%.0f%%) publié\n", itemsCount, fomo.first.label.c_str(), fomo.first.proba * 100);
    } else {
        Serial.println("Échec publication MQTT");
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
    camera.resolution.yolo();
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
    client.setBufferSize(512);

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

    if (!camera.capture().isOk()) {
        Serial.println("Capture échouée!");
        return;
    }

    if (!fomo.run().isOk()) {
        Serial.println("Erreur d'inférence!");
        return;
    }

    // Comptage par passage (détection de front montant avec anti-rebond)
    if (fomo.foundAnyObject()) {
        emptyFrames = 0;
        if (!objectPresent && ++seenFrames >= CONFIRM_FRAMES) {
            objectPresent = true;
            itemsCount++;
            if (client.connected()) publishItem();
        }
    } else {
        seenFrames = 0;
        if (objectPresent && ++emptyFrames >= CLEAR_FRAMES) {
            objectPresent = false; // champ libre : prêt pour le produit suivant
        }
    }

    delay(FRAME_DELAY_MS);
}
