// Hold the AE script engine ~12s with a pure busy loop: no file I/O,
// no $.sleep — just engine time, so a second DoScriptFile lands inside
// the contention window (#523 probe).
var __t = new Date().getTime();
while (new Date().getTime() - __t < 12000) {}
