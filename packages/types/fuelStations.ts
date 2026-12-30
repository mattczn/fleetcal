/**
 * Fuel stations, as named on card receipts.
 *
 * Receipts carry a store number and town, never coordinates, and geocoders
 * don't know store numbers ("Maverik #747" resolves to a street called
 * "747 S"). So known stations have their coordinates listed here, checked
 * against driver-report GPS and the chains' own store addresses. Anything
 * not listed falls back to its town centre and is shown as approximate.
 */

export interface FuelStation {
  /** Stable per store: the same store is spelled several ways on receipts. */
  key: string;
  name: string;
  /** "City, ST" when the receipt says. */
  town: string | null;
}

const CHAINS: [RegExp, string][] = [
  [/^maverik\b/i, 'Maverik'],
  [/^pilot\b/i, 'Pilot'],
  [/^flying j\b/i, 'Flying J'],
  [/^love'?s\b/i, "Love's"],
  [/^ta express\b/i, 'TA Express'],
  [/^ta\b/i, 'TA'],
  [/^one9\b/i, 'ONE9'],
  [/^circle k\b/i, 'Circle K'],
  [/^speedway\b/i, 'Speedway'],
];

const titleCase = (s: string) =>
  s === s.toUpperCase() ? s.toLowerCase().replace(/\b[a-z]/g, c => c.toUpperCase()) : s;

export function parseFuelStation(location: string): FuelStation {
  const text = location
    .replace(/&#39;/g, "'").replace(/&amp;/g, '&')
    .replace(/_/g, ' #')            // "PILOT_00509" → "PILOT #00509"
    .replace(/\s+/g, ' ').trim();
  const townMatch = text.match(/(?:,|-)\s*([A-Za-z.' ]+?),?\s+([A-Z]{2})$/);
  const town = townMatch ? `${titleCase(townMatch[1].trim())}, ${townMatch[2]}` : null;

  const chain = CHAINS.find(([re]) => re.test(text))?.[1];
  const store = text.match(/#\s?0*(\d+)/)?.[1];
  if (chain && store) {
    const name = `${chain} #${store}`;
    return { key: name.toUpperCase(), name, town };
  }
  const name = titleCase(text.split(' - ')[0].split(',')[0].trim());
  return { key: name.toUpperCase(), name, town };
}

export const FUEL_STATION_COORDS: Record<string, [lat: number, lng: number]> = {
  'MAVERIK #348':  [37.7307, -113.0545],
  'MAVERIK #370':  [37.0992, -113.5373],
  'MAVERIK #377':  [39.9760, -111.7694],
  'MAVERIK #474':  [40.7408, -111.9827],
  'MAVERIK #488':  [40.4821, -111.8982],
  'MAVERIK #517':  [40.2965, -111.7350],
  'MAVERIK #531':  [41.7363, -111.8606],
  'MAVERIK #533':  [41.6439, -111.9133],
  'MAVERIK #537':  [40.7412, -111.9474],
  'MAVERIK #538':  [38.9481, -112.3455],
  'MAVERIK #549':  [39.7683, -104.8109],
  'MAVERIK #573':  [40.4978, -111.9393],
  'MAVERIK #612':  [41.4859, -112.0573],
  'MAVERIK #616':  [38.4885, -107.8881],
  'MAVERIK #625':  [40.8425, -111.9304],
  'MAVERIK #628':  [36.2708, -115.0533],
  'MAVERIK #630':  [42.1852, -112.2383],
  'MAVERIK #631':  [40.7759, -112.0264],
  'MAVERIK #635':  [37.6536, -113.0804],
  'MAVERIK #642':  [40.4804, -104.9935],
  'MAVERIK #650':  [40.5871, -112.0251],
  'MAVERIK #651':  [42.8426, -112.4132],
  'MAVERIK #652':  [42.6863, -114.5191],
  'MAVERIK #657':  [37.1304, -113.5259],
  'MAVERIK #665':  [40.7173, -112.0814],
  'MAVERIK #668':  [41.3011, -105.5939],
  'MAVERIK #669':  [40.7628, -112.0240],
  'MAVERIK #683':  [40.4155, -111.8693],
  'MAVERIK #691':  [39.7978, -105.0244],
  'MAVERIK #693':  [38.9946, -110.1801],
  'MAVERIK #694':  [39.6857, -111.8381],
  'MAVERIK #695':  [40.3565, -111.7866],
  'MAVERIK #710':  [39.6800, -110.8607],
  'MAVERIK #724':  [41.7840, -107.2631],
  'MAVERIK #731':  [46.5739, -111.9771],
  'MAVERIK #741':  [41.5723, -109.2785],
  'MAVERIK #747':  [40.7399, -111.9535],
  'MAVERIK #754':  [41.1384, -104.7059],
  'MAVERIK #766':  [36.8935, -113.9294],
  'MAVERIK #785':  [40.0589, -111.7330],
  'MAVERIK #786':  [40.7190, -112.0254],
  'MAVERIK #790':  [37.8379, -112.8756],
  'MAVERIK #806':  [41.5588, -109.5403],
  'MAVERIK #5031': [39.5222, -107.7775],
  'MAVERIK #5060': [41.4524, -106.8081],
  'MAVERIK #5203': [40.0868, -104.9745],
  'PILOT #141':    [41.2689, -110.9407],
  'PILOT #509':    [38.2930, -112.6529],
  'PILOT #743':    [39.6852, -111.8364],
  'PILOT #747':    [40.1876, -111.6416],
  'PILOT #775':    [37.0599, -113.5819],
  'PILOT #1171':   [36.7831, -114.1400],
  "LOVE'S #220":   [41.0982, -104.8486],
  "LOVE'S #686":   [41.5089, -112.0540],
  "LOVE'S #835":   [38.9485, -112.3527],
  'TA #174':       [39.7794, -105.1349],
  'TA #234':       [41.7762, -107.2244],
  'TA EXPRESS #459': [36.8873, -113.9397],
  'TA EXPRESS #519': [38.9504, -112.3528],
  'TA EXPRESS #520': [41.6112, -109.2297],
  'ONE9 #1251':    [41.6741, -107.9790],
  "ERNIE'S TRUCK PLAZA":            [38.2881, -112.6418],
  'LITTLE AMERICA TRAVEL CENTER':   [41.1180, -104.8551],
  "BELL'S SILVERCREEK JUNCTION":    [40.7340, -111.4988],
  'MILLERS TRAVEL CENTER':          [39.5433, -110.6892],
  "JR'S TRUCK STOP (RALLY STOP)":   [37.7250, -113.0572],
};
