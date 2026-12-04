# EdgeVision - ESP32-CAM Object Detection System

A complete IoT surveillance system using ESP32-CAM with Edge Impulse FOMO (Faster Objects, More Objects) for real-time object detection, MQTT communication, MongoDB storage, and a web dashboard.

## 🚀 Live Demo 
- **Web Dashboard**: [https://edgevision-il2x.onrender.com/login.html](https://edgevision-il2x.onrender.com/login.html)
- **Visitor access (read-only)**: username `visiteur`, password `visiteur`. Visitors see everything live but cannot stop the line, start a shift, acknowledge alarms or delete history.
- The free Render plan sleeps after 15 minutes without visitors: the first load can take about 50 seconds.

<img src="docs/qr-edgevision.png" alt="QR code to the EdgeVision dashboard" width="180">

## 🎯 Features

- **Real-time Object Detection**: ESP32-CAM runs Edge Impulse FOMO model locally
- **MQTT Communication**: Secure MQTT connection to HiveMQ Cloud
- **MongoDB Storage**: All detections stored in MongoDB Atlas
- **Web Dashboard**: Beautiful, responsive dashboard with authentication
- **Live Streaming**: Real-time detection feed via MQTT
- **Historical Data**: Browse, filter, and manage detection history
- **Statistics**: Comprehensive analytics and label statistics
- **Multi-user Support**: Session-based authentication system

## 🏭 Industrial use case: smart sorting line

EdgeVision supervises a **sorting / packaging conveyor**. The ESP32-CAM is mounted above the belt and runs the FOMO model **on the device** (edge AI, no image ever leaves the camera). Each product is recognised (`beer` bottle or `can`) and routed to a bin.

| Feature | How it works |
|---|---|
| **Counting per item** | The camera analyses ~5 frames/s and counts a product once when it enters the field of view (confirmed on 2 frames, released after 3 empty frames). |
| **Automatic sorting** | `beer → Bin A (glass)`, `can → Bin B (aluminium)`. Configurable with `SORT_MAP`. |
| **Quality gate** | If the model's confidence is below `CONFIDENCE_MIN` (70 %) or the product is unknown, it goes to **Reject - manual check**. |
| **Production KPIs** | Items sorted per shift, throughput (items/min), performance vs target (`TARGET_PER_HOUR`), reject rate, average AI confidence and inference time. |
| **Line control** | Start / stop the line and open a new shift from the dashboard; state is stored in MongoDB. |
| **Alarms** | ESP32 offline (MQTT heartbeat + Last Will), camera missing, line idle for more than `IDLE_ALARM_MIN` minutes, reject rate above `REJECT_RATE_MAX`. Alarms can be acknowledged, and every event is logged. |
| **Traceability** | Every item is stored with time, shift, label, confidence, bin and reject reason. CSV export opens directly in Excel. |
| **Security** | HTTPS, JWT authentication, MQTT over TLS, validation of every MQTT message, duplicate protection (`msgId`). |

### Running without the camera

`npm run simulate` publishes the same MQTT messages as the ESP32-CAM, so the full pipeline can be demonstrated:

```
SIM_RATE=20        # items per minute
SIM_REJECT=0.1     # share of low-confidence items
SIM_NO_CAMERA=1    # simulate an ESP32 without its camera (triggers the alarm)
```

## 🏗️ System Architecture

ESP32-CAM (Edge Impulse FOMO)
↓
MQTT Broker (HiveMQ public broker, TLS)
↓
Node.js Server (Express + MongoDB)
↓
Web Dashboard (HTML/CSS/JS)

### Components:

1. **ESP32-CAM**: Captures images and runs FOMO object detection
2. **MQTT Broker**: HiveMQ Cloud for secure message routing
3. **Node.js Server**: Handles MQTT subscriptions, MongoDB storage, API endpoints
4. **MongoDB Atlas**: Cloud database for detection storage
5. **Web Dashboard**: User interface for monitoring and management

## 🔧 Hardware Requirements

- **ESP32-CAM** (AI-Thinker or compatible)
- **5V Power Supply** (recommended for stable operation)

## 💻 Software Requirements

### For ESP32-CAM:
- Arduino IDE (1.8.x or 2.x)
- ESP32 Board Support
- Required Libraries:
  - `eloquent_esp32cam` (≥2.4.0)
  - `Edge Impulse Arduino SDK`
  - `ArduinoJson` (≥6.x)
  - `PubSubClient` (≥2.8)

### For Server:
- Node.js (≥14.0.0)
- npm (≥6.0.0)

### Accounts Needed:
- MongoDB Atlas account (free tier available)
- No MQTT account needed (public HiveMQ broker)

## 📊 Dashboard Features

### Main Dashboard
- Real-time detection counter
- Total detections statistics
- Active labels count
- System status indicators
- Recent detections table
- Filter options

### Live Detections
- Real-time MQTT feed
- Object detection cards
- Confidence scores
- Position coordinates

### History
- Complete detection archive
- Date range filtering
- Label filtering
- Bulk delete operations
- Export capabilities
- Pagination

### Labels
- Statistics by object type
- Detection frequency
- First/last detection dates
- Usage percentages

### System
- MQTT connection status
- MongoDB status
- ESP32-CAM status
- System logs
- Uptime information

## 🔐 Security Considerations

1. **Change Default Credentials**: set `ADMIN_PASSWORD` (and optionally `VISITOR_PASSWORD`) in the server environment; the admin password is applied at each start
2. **Secure Session Secret**: Use strong random string
3. **HTTPS Only**: Deploy with SSL/TLS
4. **MongoDB Security**: Use strong passwords, enable IP whitelist
5. **MQTT Security**: Use TLS/SSL, strong credentials
6. **Input Validation**: All user inputs are sanitized
7. **CORS Configuration**: Restrict to specific origins in production

## 👥 Authors

- **MedSouhailA** - [GitHub](https://github.com/MedSouhailA)

## 🙏 Acknowledgments

- [Edge Impulse](https://edgeimpulse.com) for FOMO model
- [Eloquent Arduino](https://github.com/eloquentarduino/eloquentarduino-esp32cam) for ESP32-CAM library
- [HiveMQ](https://www.hivemq.com) for MQTT broker
- [MongoDB](https://www.mongodb.com) for database
- Arduino and ESP32 communities

---

**Made with ❤️ using ESP32-CAM, Edge Impulse, MQTT, and MongoDB**
