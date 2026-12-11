# Connecting existing security and smart-home systems to SafeLink

A home does not need the SafeLink kit to join the network. Any system that can send a web
request or an MQTT message can raise a SafeLink alert. Only the alert is shared (type, home,
time, source); no sensor readings or video leave the home's own system.

Every route below ends at `POST /api/integrations/alert`, so the alert reaches the control map,
the resident dashboards, responder dispatch, the spread forecast and SMS, exactly like a kit alert.

Set `INTEGRATION_API_KEY` in `.env.local` first. The `nodeId` is the SafeLink home the system
belongs to (copy it from the IoT page "Watch node" box or Operations).

## 1. Direct web request (any system, any language)

```
POST http://<laptop-ip>:3000/api/integrations/alert
x-safelink-key: <INTEGRATION_API_KEY>
Content-Type: application/json

{ "nodeId": "<home node id>", "type": "fire" | "gas" | "intrusion" | "water",
  "source": "Fire alarm panel", "message": "Zone 2 smoke", "severity": 2 }
```

## 2. MQTT (Home Assistant, Zigbee2MQTT, Tasmota, Shelly)

Start the bridge next to `npm run dev`:

```
npm run mqtt-bridge
```

- With no `MQTT_URL` in `.env.local` it runs its own MQTT broker on port 1883.
- With `MQTT_URL=mqtt://<broker-ip>:1883` it joins the home's existing broker instead.

Topics it understands:

| Topic | Payload | Becomes |
| --- | --- | --- |
| `safelink/alert/<nodeId>/<type>` | anything, or `{"source","message","severity"}` | that alert |
| a device topic listed in `scripts/mqtt-devices.json` | `{"smoke":true}` / `{"fire":true}` | fire |
| | `{"gas":true}` / `{"co":true}` | gas |
| | `{"water_leak":true}` / `{"leak":true}` | water |
| | `{"contact":false}` / `{"vibration":true}` / `{"tamper":true}` | intrusion |

Device topics fire only when a sensor turns on, not on every repeat. Zigbee2MQTT publishes
exactly these field names for its smoke, leak, door and vibration sensors.

## 3. Home Assistant (web request, no MQTT needed)

Add to `configuration.yaml`, put the key in `secrets.yaml` as `safelink_key: <INTEGRATION_API_KEY>`,
then restart Home Assistant:

```yaml
rest_command:
  safelink_alert:
    url: "http://<laptop-ip>:3000/api/integrations/alert"
    method: POST
    headers:
      x-safelink-key: !secret safelink_key
    content_type: "application/json"
    payload: '{"nodeId":"{{ node_id }}","type":"{{ type }}","source":"Home Assistant","message":"{{ message }}"}'

automation:
  - alias: "SafeLink: kitchen smoke"
    triggers:
      - trigger: state
        entity_id: binary_sensor.kitchen_smoke
        to: "on"
    actions:
      - action: rest_command.safelink_alert
        data:
          node_id: "<home node id>"
          type: fire
          message: "Kitchen smoke detector"
```

Change `binary_sensor.kitchen_smoke` to the home's own sensor, and `type` to `gas`, `water` or
`intrusion` for other sensors.

## 4. A wired fire-alarm panel

Most panels have a relay output that switches when the alarm trips. Wire that relay (dry contact)
between an ESP32 input pin and GND, and have the ESP32 send the web request in route 1 when the
pin goes LOW. The panel itself is not changed.
