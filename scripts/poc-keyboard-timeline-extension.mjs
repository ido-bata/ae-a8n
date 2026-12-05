// Consumer extension module for scripts/poc-keyboard-timeline.mjs (#509 PoC).
// Build with: node dist/cli.js extension build --extension <this file> --out <host.jsx>
// Method sources are ES3 function expressions run inside After Effects.
//
// `comp.time` is read-only on the built-in host contract (a8n-host.js:
// "setting it is a scripting mutation and stays setup-only"), so the PoC
// declares its own setter here. This is fixture-level setup, not a
// product mutation path.
export default {
  name: "a8n-kb-timeline-poc",
  version: "0.1.0",
  methods: [
    {
      name: "poc.setCompTime",
      source:
        "function (params) {" +
        " var wanted = String(params.comp);" +
        " var seconds = Number(params.seconds);" +
        " var comp = null;" +
        " for (var i = 1; i <= app.project.numItems; i++) {" +
        "   var item = app.project.item(i);" +
        "   if ((item instanceof CompItem) && item.name === wanted) { comp = item; break; }" +
        " }" +
        " if (comp === null) return { ok: false, error: 'comp not found: ' + wanted };" +
        " comp.time = seconds;" +
        " return { ok: true, comp: comp.name, time: comp.time, frame: comp.time * comp.frameRate };" +
        " }",
    },
  ],
};
