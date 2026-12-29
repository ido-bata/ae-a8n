// U4 oracle scenario extension — the labelled response-control
// injection for leg B. `u4.slowComp` busy-waits inside AE and only then
// creates the comp, so the driver-side deadline expires while the
// request is genuinely delivered and its mutation lands *after* the
// caller's budget. This is an injection point, not an AE hang: the
// work completes and writes its result like any other request.
//
// Both methods carry an execution counter in `$.global`, which ExtendScript
// keeps for the lifetime of the AE session (#682 re-audit): a same-id
// redelivery that re-runs the method bumps the count, and the result
// envelope reports it — a result file alone cannot distinguish one
// execution from a re-delivery that overwrote it. `u4.execProbe` exists so
// the scenario can prove the counter actually persists in this session
// before relying on `u4.slowComp`'s count as exactly-once evidence.
export default {
  name: "u4-oracle",
  version: "1.0.0",
  methods: [
    {
      name: "u4.slowComp",
      source: `function (params) {
        var p = params || {};
        var key = "a8n.u4.exec." + (p.name ? String(p.name) : "U4 slowComp");
        var count = ($.global[key] === undefined ? 0 : Number($.global[key])) + 1;
        $.global[key] = count;
        var ms = p.ms ? Number(p.ms) : 20000;
        var end = new Date().getTime() + ms;
        while (new Date().getTime() < end) { /* controlled late response */ }
        var name = p.name ? String(p.name) : "U4 slowComp";
        var comp = app.project.items.addComp(
          name,
          p.width ? Number(p.width) : 64,
          p.height ? Number(p.height) : 64,
          1,
          p.duration ? Number(p.duration) : 1,
          p.frameRate ? Number(p.frameRate) : 30
        );
        return { name: String(comp.name), slept: ms, execCount: count };
      }`,
    },
    {
      name: "u4.execProbe",
      source: `function () {
        var key = "a8n.u4.execProbe";
        var count = ($.global[key] === undefined ? 0 : Number($.global[key])) + 1;
        $.global[key] = count;
        return { execCount: count };
      }`,
    },
  ],
};
