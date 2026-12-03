/**
 * Fixture builders for the app tests: the documents the two data sources serve.
 */

export const MINUTE = 60 * 1000;
export const HOUR = 60 * MINUTE;

/**
 * Where the virtual clock of a test starts: 2026-01-15 12:20:00 in Zagreb (CET, UTC+1).
 * Fixtures built without an explicit time describe data measured at (DHMZ: in the hour
 * of) or shortly before this instant.
 */
export const T0 = new Date(Date.UTC(2026, 0, 15, 11, 20, 0));

/** Europe/Zagreb wall-clock fields of a Date, whatever the Node process timezone is. */
export function zagrebParts(date = T0) {
    const parts = Object.fromEntries(
        new Intl.DateTimeFormat('en-GB', {
            timeZone: 'Europe/Zagreb', hourCycle: 'h23',
            year: 'numeric', month: '2-digit', day: '2-digit',
            hour: '2-digit', minute: '2-digit', second: '2-digit',
        }).formatToParts(date).map(p => [p.type, p.value])
    );
    return {
        year: parts.year, month: parts.month, day: parts.day,
        hour: parts.hour, minute: parts.minute, second: parts.second,
    };
}

/** Formats a Date as the HH:MM:SS Zagreb wall-clock string that pljusak.com uses. */
export function zagrebTime(date = T0) {
    const p = zagrebParts(date);
    return `${p.hour}:${p.minute}:${p.second}`;
}

/** Default DHMZ stations; two in Zagreb (close together) and one far away. */
export const DHMZ_STATIONS = [
    { name: 'Zagreb-Grič', lat: 45.814, lon: 15.972, temp: 5.2, humidity: 80,
      pressure: 1015.2, trend: '+0.5', windDir: 'NE', wind: 2.1, condition: 'pretežno oblačno' },
    { name: 'Zagreb-Maksimir', lat: 45.822, lon: 16.034, temp: 4.8, humidity: 84,
      pressure: 1015.6, trend: '-0.3', windDir: 'N', wind: 1.4, condition: 'oblačno' },
    { name: 'Split-Marjan', lat: 43.508, lon: 16.426, temp: 14.1, humidity: 61,
      pressure: 1012.9, trend: '+0.1', windDir: 'SE', wind: 4.5, condition: 'vedro' },
];

/**
 * Builds a DHMZ XML document.
 * @param {Object} [opts]
 * @param {Array} [opts.stations] - Station objects shaped like DHMZ_STATIONS entries
 * @param {Date} [opts.time] - Measurement time (date and hour are taken in Zagreb time;
 *        default: T0)
 */
export function dhmzXml({ stations = DHMZ_STATIONS, time = T0 } = {}) {
    const p = zagrebParts(time);
    const grad = stations.map(s => `
  <Grad autom="1">
    <GradIme>${s.name}</GradIme><Lat>${s.lat}</Lat><Lon>${s.lon}</Lon>
    <Podatci>
      <Temp>${s.temp}</Temp><Vlaga>${s.humidity}</Vlaga><Tlak>${s.pressure}</Tlak>
      <TlakTend>${s.trend}</TlakTend><VjetarSmjer>${s.windDir}</VjetarSmjer>
      <VjetarBrzina>${s.wind}</VjetarBrzina><Vrijeme>${s.condition}</Vrijeme>
    </Podatci>
  </Grad>`).join('');
    return `<?xml version="1.0" encoding="UTF-8"?>
<Hrvatska>
  <DatumTermin><Datum>${p.day}.${p.month}.${p.year}</Datum><Termin>${Number(p.hour)}</Termin></DatumTermin>${grad}
</Hrvatska>`;
}

/** Default pljusak stations; two in Zagreb (close together) and one far away. */
export const PLJUSAK_STATIONS = [
    { name: 'Zagreb, Trešnjevka', lat: 45.801, lon: 15.951, temp: 5.6, humidity: 78,
      pressure: 1015.0, trend: 0.4, windDir: 'NE', wind: 1.8 },
    { name: 'Zagreb, Dubrava', lat: 45.829, lon: 16.052, temp: 4.9, humidity: 83,
      pressure: 1015.4, trend: -0.2, windDir: 'N', wind: 1.1 },
    { name: 'Split, Žnjan', lat: 43.502, lon: 16.478, temp: 14.4, humidity: 60,
      pressure: 1012.7, trend: 0.1, windDir: 'SE', wind: 4.2 },
];

/**
 * Builds a pljusak.com page containing the `var podaci = [...]` array.
 * @param {Object} [opts]
 * @param {Array} [opts.stations] - Station objects shaped like PLJUSAK_STATIONS entries.
 *        A station may carry its own `time` (HH:MM:SS string) to override the default,
 *        and `rain1h`, its rain in the last hour in mm.
 * @param {Date} [opts.time] - Measurement time for stations without their own `time`
 *        (default: two minutes before T0)
 */
export function pljusakHtml({ stations = PLJUSAK_STATIONS, time } = {}) {
    const defaultTime = zagrebTime(time ?? new Date(T0.getTime() - 2 * MINUTE));
    const podaci = stations.map((s, i) => [
        'lokalna', s.name, String(s.lat), String(s.lon), '120', String(i),
        'https://example.invalid/', 'Davis Vantage Pro2', 'WeatherLink', '',
        s.time ?? defaultTime, '',
        String(s.temp), '0.1', String(s.pressure), String(s.trend), String(s.humidity),
        s.windDir, String(s.wind),
        // Precipitation this month, today, in 24 hours and in the last hour
        null, null, null, s.rain1h === undefined ? null : String(s.rain1h),
    ]);
    return `<html><head><script>
var podaci = ${JSON.stringify(podaci)};
</script></head><body></body></html>`;
}
