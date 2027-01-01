import { assertOracleAdmission, OracleAdmissionError } from "./admission.mjs";

/**
 * ExtendScript (ES3) probe body. `__ORACLE_OUT__` is replaced with the
 * observation path by the target-side executor. Records every top-level
 * project item with the attributes a comp diff needs; `capturedAtMs` is
 * the AE host clock, `receivedAtMs` is stamped by Node on file read.
 */
const PROBE_JSX = `// ae-a8n U4 oracle probe — generated, do not edit.
var OUT_PATH = "__ORACLE_OUT__";
function jesc(s) {
  var r = "";
  for (var i = 0; i < s.length; i++) {
    var c = s.charAt(i);
    if (c === "\\\\" || c === "\\"") { r += "\\\\" + c; }
    else if (c === "\\n") { r += "\\\\n"; }
    else if (c === "\\r") { r += "\\\\r"; }
    else if (c === "\\t") { r += "\\\\t"; }
    else { r += c; }
  }
  return r;
}
var items = [];
var p = app.project;
for (var i = 1; i <= p.numItems; i++) {
  var it = p.item(i);
  var rec = "{\\"i\\":" + i + ",\\"n\\":\\"" + jesc(String(it.name)) +
    "\\",\\"t\\":\\"" + jesc(String(it.typeName)) + "\\"";
  try {
    // typeName is localized ("コンポジション" on a Japanese AE), so the
    // canonical item class travels separately: k is "comp" only for a
    // real CompItem, never inferred from the display string.
    if (it instanceof CompItem) { rec += ",\\"k\\":\\"comp\\""; }
    if (it.width !== undefined) { rec += ",\\"w\\":" + it.width; }
    if (it.height !== undefined) { rec += ",\\"h\\":" + it.height; }
    if (it.duration !== undefined) { rec += ",\\"d\\":" + it.duration; }
    if (it.frameRate !== undefined) { rec += ",\\"fps\\":" + it.frameRate; }
  } catch (e) {}
  rec += "}";
  items.push(rec);
}
var json = "{\\"capturedAtMs\\":" + new Date().getTime() +
  ",\\"numItems\\":" + p.numItems +
  ",\\"file\\":\\"" + jesc(p.file === null ? "" : String(p.file.fsName)) +
  "\\",\\"items\\":[" + items.join(",") + "]}";
var f = new File(OUT_PATH);
f.open("w");
f.write(json);
f.close();
`;

/**
 * The generated probe source for a given observation path. Exported so
 * tests can assert the escaping contract without a host.
 */
export function renderProbeJsx(outPath) {
  return PROBE_JSX.replace('"__ORACLE_OUT__"', () => JSON.stringify(outPath.replace(/\\/g, "/")));
}

export async function runProbe({ appPath, env }) {
  assertOracleAdmission({ appPath, env });
  throw new OracleAdmissionError("oracle probe refused: no live managed U4 generation");
}
