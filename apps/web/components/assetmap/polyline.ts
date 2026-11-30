/**
 * Encoded-polyline decoder (Google's algorithm, precision 5).
 *
 * Written here rather than using google.maps.geometry.encoding so the
 * shared maps loader does not have to pull another library for one
 * function — and so route geometry can be decoded before the map
 * script has finished loading.
 *
 * Verified against a real events.route_polyline row from prod; see the
 * check in asset-map-preview.ts.
 */
export function decodePolyline(encoded: string): Array<{ lat: number; lng: number }> {
  const out: Array<{ lat: number; lng: number }> = [];
  let index = 0, lat = 0, lng = 0;
  while (index < encoded.length) {
    let result = 0, shift = 0, b: number;
    do {
      b = encoded.charCodeAt(index++) - 63;
      result |= (b & 0x1f) << shift;
      shift += 5;
    } while (b >= 0x20);
    lat += result & 1 ? ~(result >> 1) : result >> 1;

    result = 0; shift = 0;
    do {
      b = encoded.charCodeAt(index++) - 63;
      result |= (b & 0x1f) << shift;
      shift += 5;
    } while (b >= 0x20);
    lng += result & 1 ? ~(result >> 1) : result >> 1;

    out.push({ lat: lat / 1e5, lng: lng / 1e5 });
  }
  return out;
}
