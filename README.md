# doimus-govee

Govee LED strips, bulbs, and smart plugs via the Govee HTTP API.

## Setup

1. Get an API key from [developer.govee.com](https://developer.govee.com/) (free).
2. Install plugin: `POST /api/v1/plugins/install` with `"package": "doimushome/doimus-govee", "source": "github", "native": true`
3. Enter your API key in config.

## Config

| Field | Type | Default | Description |
|---|---|---|---|
| `apiKey` | string | — | Govee API key (required) |
| `pollInterval` | int | 30 | Poll interval in seconds |

## Devices

| Device type | Capabilities |
|---|---|
| Light (strip, bulb) | `on`, `brightness`, `color_temp`, `hue`, `saturation` |
| Switch/Plug | `on` |

Based on [homebridge-govee](https://github.com/homebridge-plugins/homebridge-govee) by homebridge-plugins (MIT).

## License

MIT — see [LICENSE.md](./LICENSE.md).
