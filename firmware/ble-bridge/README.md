# Rowan BLE Bridge

ESP32 firmware that listens for Bluetooth LE advertisements and relays them to Rowan Hub over Wi-Fi, so Bluetooth sensors (SwitchBot thermometers and future Bluetooth devices) work anywhere in the house, not just near the hub.

- It never connects to or pairs with anything. It scans actively (asks for scan responses, where some sensors keep their battery level) and relays each advert straight away, then again with the scan response when one arrives — so a lost response never costs a reading.
- Rowan Hub connects to the bridge (TCP 8077) — the bridge never initiates connections, so it works on an isolated IoT network that the hub can reach.
- Status page at `http://<bridge IP>/` lists every Bluetooth device it can hear, with signal strength — handy for finding a good spot.

## Build and flash

Any classic ESP32 board (ESP32-WROOM / DevKit) with 4 MB flash. Needs [PlatformIO](https://platformio.org/).

```sh
pio run -e usb -t upload                                                        # first time, over USB
curl -u admin -F firmware=@.pio/build/usb/firmware.bin http://<bridge IP>/update   # after that, over Wi-Fi (bridge password)
```

Wi-Fi updates are pushed to the bridge, so they work across a firewall that stops IoT devices opening connections to your main network (ArduinoOTA doesn't: the device has to connect back).

## Scan timing

Wi-Fi and Bluetooth share one radio. The default scans 120 ms of every 320 ms — enough to hear a sensor at −90 dBm about six times a minute. Check or change it (saved on the bridge, applied immediately):

```sh
curl -u admin "http://<bridge IP>/scan"                                   # current settings
curl -u admin "http://<bridge IP>/scan?interval=320&window=120&active=1"  # change them
```

Wi-Fi power save is switched off: on some networks it loses most traffic to the device (the same effect as Tasmota's `Sleep`).

## Set up

1. Power it up. It opens a Wi-Fi network called **Rowan-BLE-XXXX**.
2. Join it from a phone — the setup page opens (or browse to http://192.168.4.1).
3. Pick your Wi-Fi (2.4 GHz), enter its password, name the bridge after where it lives, and choose a bridge password (used for over-the-air updates).
4. Give the bridge a fixed IP in your router, then add that IP in Rowan Hub under **Settings → Integrations → Bluetooth**.

Hold the **BOOT** button for 5 seconds to forget the Wi-Fi and run setup again. If the saved Wi-Fi is unavailable at power-up, the setup network appears for 5 minutes, then it tries again.

## Protocol

One JSON object per line:

```
{"hello":"Rowan BLE Bridge","name":"Landing","version":"1.0.0","uptime":42}   on connect, then every 15 s
{"mac":"C5:85:C5:46:62:67","rssi":-71,"adv":"020106…"}                          raw advertising payload (hex)
```

An advert is sent when its payload changes, and repeated at most every 10 s while unchanged.
