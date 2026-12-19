"use strict";

const API_HOST = "developer-api.govee.com";
const API_PATH = "/v1";
const TIMEOUT = 10000;
const MIN_KELVIN = 2000;
const MAX_KELVIN = 9000;

let pollTimer = null;
let pollInFlight = false;
let savedApi = null;
let log = null;
const deviceMap = new Map();

async function httpsRequest(method, path, apiKey, body) {
  const url = "https://" + API_HOST + API_PATH + path;
  const opts = {
    method: method,
    headers: { "Govee-API-Key": apiKey },
    signal: AbortSignal.timeout(TIMEOUT),
  };
  if (body) {
    opts.headers["Content-Type"] = "application/json";
    opts.body = JSON.stringify(body);
  }
  const res = await fetch(url, opts);
  const data = await res.text();
  let parsed;
  try {
    parsed = JSON.parse(data);
  } catch (e) {
    throw new Error("HTTP " + res.status + ": " + data);
  }
  if (res.ok) return parsed;
  const msg = parsed.message || parsed.error || data;
  throw new Error("Govee API " + res.status + ": " + msg);
}

function clampKelvin(kelvin) {
  return Math.max(MIN_KELVIN, Math.min(MAX_KELVIN, kelvin));
}

function kelvinToGovee(kelvin) {
  const k = clampKelvin(kelvin);
  return Math.round(((k - MIN_KELVIN) / (MAX_KELVIN - MIN_KELVIN)) * 100);
}

function goveeToKelvin(val) {
  return Math.round((val / 100) * (MAX_KELVIN - MIN_KELVIN) + MIN_KELVIN);
}

function hslToRgb(h, s) {
  const hue = h / 360;
  const sat = s / 100;
  const light = 0.5;
  let r, g, b;

  if (sat === 0) {
    r = g = b = light;
  } else {
    var hue2rgb = function (p, q, t) {
      if (t < 0) t += 1;
      if (t > 1) t -= 1;
      if (t < 1 / 6) return p + (q - p) * 6 * t;
      if (t < 1 / 2) return q;
      if (t < 2 / 3) return p + (q - p) * (2 / 3 - t) * 6;
      return p;
    };
    const q = light + sat - light * sat;
    const p = 2 * light - q;
    r = hue2rgb(p, q, hue + 1 / 3);
    g = hue2rgb(p, q, hue);
    b = hue2rgb(p, q, hue - 1 / 3);
  }

  return {
    r: Math.round(Math.max(0, Math.min(255, r * 255))),
    g: Math.round(Math.max(0, Math.min(255, g * 255))),
    b: Math.round(Math.max(0, Math.min(255, b * 255))),
  };
}

function rgbToHsl(r, g, b) {
  r /= 255;
  g /= 255;
  b /= 255;
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  let h, s;
  const l = (max + min) / 2;

  if (max === min) {
    h = s = 0;
  } else {
    const d = max - min;
    s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
    switch (max) {
      case r:
        h = ((g - b) / d + (g < b ? 6 : 0)) / 6;
        break;
      case g:
        h = ((b - r) / d + 2) / 6;
        break;
      case b:
        h = ((r - g) / d + 4) / 6;
        break;
    }
  }

  return { h: Math.round(h * 360), s: Math.round(s * 100) };
}

// One pass over the command list: the device type and the capabilities it
// implies. A plug/outlet/socket is a switch; anything exposing a colour,
// brightness or colour-temperature command is a light.
function deviceProfile(cmds, model, name) {
  const mn = ((model || "") + " " + (name || "")).toLowerCase();
  const hasColor = cmds.includes("color");
  const hasBrightness = cmds.includes("brightness");
  const hasColorTemp = cmds.includes("colortem") || cmds.includes("colortemperaturek");
  const hasTurn = cmds.includes("turn");

  if (
    !/plug|outlet|socket/.test(mn) &&
    (hasColor || hasBrightness || hasColorTemp)
  ) {
    const caps = [];
    if (hasTurn) caps.push("on");
    if (hasBrightness) caps.push("brightness");
    if (hasColorTemp) caps.push("color_temp");
    if (hasColor) caps.push("hue", "saturation");
    return { type: "light", caps };
  }

  return { type: "switch", caps: ["on"] };
}

function parseState(properties) {
  const state = {};
  if (!Array.isArray(properties)) return state;

  for (let i = 0; i < properties.length; i++) {
    const prop = properties[i];
    if (!prop || typeof prop !== "object") continue;
    const key = Object.keys(prop)[0];
    const val = prop[key];

    switch (key) {
      case "powerState":
        state.on = val === "on";
        break;
      case "brightness":
        state.brightness = val;
        break;
      case "color":
        if (val && typeof val === "object" && "r" in val) {
          const hsl = rgbToHsl(val.r, val.g, val.b);
          state.hue = hsl.h;
          state.saturation = hsl.s;
        }
        break;
      case "colorTem":
        state.color_temp = goveeToKelvin(val);
        break;
      case "colorTemperatureK":
        state.color_temp = val;
        break;
    }
  }

  return state;
}

async function fetchDeviceState(mac, model, apiKey) {
  const path =
    "/devices/state?device=" +
    encodeURIComponent(mac) +
    "&model=" +
    encodeURIComponent(model);
  const res = await httpsRequest("GET", path, apiKey);
  const props = (res.data && res.data.properties) || [];
  return parseState(props);
}

module.exports = {
  start(config, api) {
    savedApi = api;
    log = (level, msg) => api.log(level, `[Govee] ${msg}`);
    const apiKey = (config.apiKey || "").trim();
    const pollIntervalMs = (config.pollInterval || 30) * 1000;

    if (!apiKey) {
      log("error", "Govee API Key is required");
      return;
    }

    log("info", "Govee plugin starting");

    (async function () {
      let deviceList;
      try {
        const res = await httpsRequest("GET", "/devices", apiKey);
        deviceList = (res.data && res.data.devices) || [];
      } catch (err) {
        log("error", "Failed to fetch Govee devices: " + err.message);
        return;
      }

      if (deviceList.length === 0) {
        log("warn", "No Govee devices found");
        return;
      }

      for (let i = 0; i < deviceList.length; i++) {
        const d = deviceList[i];
        const mac = d.device;
        const model = d.model;
        const name = d.deviceName || "Govee " + model;
        const supportCmds = d.supportCmds || [];
        const cmds = supportCmds.map(function (c) {
          return c.toLowerCase();
        });
        const { type, caps } = deviceProfile(cmds, model, name);
        const deviceId = "govee-" + mac.replace(/:/g, "").toLowerCase();
        const useDirectKelvin = cmds.includes("colortemperaturek");

        const LIGHT_DEFAULTS = {
          brightness: 100,
          color_temp: 3500,
          hue: 0,
          saturation: 0,
        };
        const initialState = { on: false };
        if (type === "light") {
          for (let i = 0; i < caps.length; i++) {
            const cap = caps[i];
            if (Object.prototype.hasOwnProperty.call(LIGHT_DEFAULTS, cap)) {
              initialState[cap] = LIGHT_DEFAULTS[cap];
            }
          }
        }

        deviceMap.set(deviceId, {
          mac: mac,
          model: model,
          useDirectKelvin: useDirectKelvin,
          hue: 0,
          saturation: 0,
        });

        try {
          const parsed = await fetchDeviceState(mac, model, apiKey);
          Object.assign(initialState, parsed);
        } catch (err) {
          log("debug", "Initial state fetch failed for " + name + ": " + err.message);
        }

        api.registerDevice({
          id: deviceId,
          name: name,
          type: type,
          capabilities: caps,
          state: initialState,
        });

        log("info", "Registered " + type + ": " + name + " (" + model + ")");
      }
    })();

    api.onCommand(async function (deviceId, key, value) {
      const info = deviceMap.get(deviceId);
      if (!info) return;

      const mac = info.mac;
      const model = info.model;
      var cmdName, cmdValue;

      try {
        switch (key) {
          case "on":
            cmdName = "turn";
            cmdValue = value ? "on" : "off";
            break;
          case "brightness":
            cmdName = "brightness";
            cmdValue = Math.max(0, Math.min(100, Math.round(value)));
            break;
          case "color_temp":
            if (info.useDirectKelvin) {
              cmdName = "colorTemperatureK";
              cmdValue = clampKelvin(Math.round(value));
            } else {
              cmdName = "colorTem";
              cmdValue = kelvinToGovee(value);
            }
            break;
          case "hue":
          case "saturation":
            if (key === "hue") info.hue = value;
            else info.saturation = value;
            var h = info.hue || 0;
            var s = info.saturation ?? 100;
            var rgb = hslToRgb(h, s);
            cmdName = "color";
            cmdValue = { r: rgb.r, g: rgb.g, b: rgb.b };
            break;
          default:
            return;
        }

        await httpsRequest("PUT", "/devices/control", apiKey, {
          device: mac,
          model: model,
          cmd: { name: cmdName, value: cmdValue },
        });

        if (key === "hue" || key === "saturation") {
          api.updateDeviceState(deviceId, {
            hue: info.hue,
            saturation: info.saturation,
          });
        } else {
          api.updateDeviceState(deviceId, { [key]: value });
        }
      } catch (err) {
        log("error", "Command " + key + "=" + value + " failed for " + mac + ": " + err.message);
      }
    });

    pollTimer = setInterval(async function () {
      if (pollInFlight) return;
      pollInFlight = true;
      try {
        for (const [deviceId, info] of deviceMap) {
          try {
            const state = await fetchDeviceState(info.mac, info.model, apiKey);
            if (Object.keys(state).length > 0) {
              api.updateDeviceState(deviceId, state);
              if (state.hue !== undefined) info.hue = state.hue;
              if (state.saturation !== undefined) info.saturation = state.saturation;
            }
          } catch (err) {
            log("debug", "Poll failed for " + info.mac + ": " + err.message);
          }
        }
      } finally {
        pollInFlight = false;
      }
    }, pollIntervalMs);
    pollTimer.unref();
  },

  stop() {
    if (pollTimer) {
      clearInterval(pollTimer);
      pollTimer = null;
    }
    deviceMap.clear();
  },

  setConfig(cfg) {
    this.stop();
    this.start(cfg, savedApi);
  },
};
