# DHMZ Weather Widget

A PWA that displays current measured weather data from Croatian weather stations.

**Live app: https://hniksic.github.io/dhmz-widget/index.html**

## Features

- Current temperature, humidity, pressure, and wind from weather stations
- Two switchable data sources (toggle at the bottom left):
  - **DHMZ** — official Croatian Meteorological Service stations
  - **pljusak.com** — amateur weather station network covering Croatia, Slovenia,
    Bosnia, and surrounding regions
- Auto-selects nearest station using GPS
- Manual station selection by tapping the station name or opening the map
- Displays actual measured values, not forecasts
- Installable as a PWA on mobile devices

## Data Sources

**DHMZ** data is fetched from [DHMZ](https://meteo.hr/) via their public XML endpoint
at vrijeme.hr. It updates hourly.

**pljusak.com** data is fetched from [pljusak.com](https://pljusak.com/), a community
network of amateur weather stations. It updates every 5–15 minutes.

The station map uses a simplified version of [World Bank Official Boundaries][map],
licensed under [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/).

[map]: https://datacatalog.worldbank.org/search/dataset/0038272/world-bank-official-boundaries

## Installation

Visit the [live app](https://hniksic.github.io/dhmz-widget/index.html) and use your
browser's "Add to Home Screen" or "Install" option to install as a standalone app.

## License

MIT
