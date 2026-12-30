// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// Lazy Wasm SIMD128 acceleration for camera-pixels.ts and va.ts (built from
// camera-simd.zig). Instantiated on first call; returns false when Wasm SIMD
// is unavailable so callers fall back to pure JS. Universal.

import type { PlaneLayout } from "./camera-pixels.ts";

const MEM_PAGES = 2;
const MEM_BYTES = MEM_PAGES * 65536;

/** @internal Base64-encoded camera-simd.wasm (built from camera-simd.zig with Zig 0.16.0). */
export const CAMERA_SIMD_WASM_B64 =
	"AGFzbQEAAAABKQRgC39/f39/f39/f39/AGAGf39/f39/AGAEf39/fwBgB39/f39/f38AAhABA2VudgZtZW1vcnkCAQICAwgHAAEB" +
	"AgICAwQFAXABAQEGBgF/AUEQCwd2BwxudjEyX3RvX2JncngAAA9yZ2JhX3RvX252MTJfdmEAARJ5dXY0MjBfdG9feXV5dl9yb3cA" +
	"Ag9kZWludGVybGVhdmVfdXYAAw1pbnRlcmxlYXZlX3V2AAQMcmdiYV90b195dXl2AAULcmdiYV90b180MjAABgqmOgemCgUCfwZ7" +
	"CH8KewJ/AkAgBEUNACADQQJ0IQsgA0EBakF+cSEMIAr9ESENIAf9ESEOIAb9ESEPIAX9ESEQIAj9ESERIAn9ESESIANBEEkhE0EA" +
	"IRQDQCALIBRsIAJqIRUgFCADbCAAaiEWIBRBAXYgDGwgAWohF0EAIRgCQCATDQBBACEZIBUhGgNAIBpBMGogECAWIBlq/QAAACIb" +
	"/QwAAAAAAAAAAAAAAAAAAAAAIhz9DQwREhMNFRYXDhkaGw8dHh/9tQEgD/2uASIdIBEgFyAZav0AAAAiHiAc/Q0MERITDBUWFw4Z" +
	"GhsOHR4f/QyA////gP///4D///+A////Ih/9rgEiIP21ASASIB4gHP0NDRESEw0VFhcPGRobDx0eHyAf/a4BIiH9tQH9rgH9sQFB" +
	"FP2sAf0MAAAAAAAAAAAAAAAAAAAAACIi/bgB/Qz/AAAA/wAAAP8AAAD/AAAAIiP9tgFBCP2rASAgIA79tQEgHf2uAUEU/awBICL9" +
	"uAEgI/22Af1QICEgDf21ASAd/a4BQRT9rAEgIv24ASAj/bYBQRD9qwH9UP0MAAAA/wAAAP8AAAD/AAAA/yId/VD9CwAAIBpBIGog" +
	"ECAbIBz9DQgREhMJFRYXChkaGwsdHh/9tQEgD/2uASIgIBEgHiAc/Q0IERITCBUWFwoZGhsKHR4fIB/9rgEiIf21ASASIB4gHP0N" +
	"CRESEwkVFhcLGRobCx0eHyAf/a4BIiT9tQH9rgH9sQFBFP2sASAi/bgBICP9tgFBCP2rASAhIA79tQEgIP2uAUEU/awBICL9uAEg" +
	"I/22Af1QICQgDf21ASAg/a4BQRT9rAEgIv24ASAj/bYBQRD9qwH9UCAd/VD9CwAAIBpBEGogECAbIBz9DQQREhMFFRYXBhkaGwcd" +
	"Hh/9tQEgD/2uASIgIBEgHiAc/Q0EERITBBUWFwYZGhsGHR4fIB/9rgEiIf21ASASIB4gHP0NBRESEwUVFhcHGRobBx0eHyAf/a4B" +
	"IiT9tQH9rgH9sQFBFP2sASAi/bgBICP9tgFBCP2rASAhIA79tQEgIP2uAUEU/awBICL9uAEgI/22Af1QICQgDf21ASAg/a4BQRT9" +
	"rAEgIv24ASAj/bYBQRD9qwH9UCAd/VD9CwAAIBogECAb/YkB/akB/bUBIA/9rgEiGyARIB4gHP0NABESEwAVFhcCGRobAh0eHyAf" +
	"/a4BIiD9tQEgEiAeIBz9DQEREhMBFRYXAxkaGwMdHh8gH/2uASIc/bUB/a4B/bEBQRT9rAEgIv24ASAj/bYBQQj9qwEgICAO/bUB" +
	"IBv9rgFBFP2sASAi/bgBICP9tgH9UCAcIA39tQEgG/2uAUEU/awBICL9uAEgI/22AUEQ/asB/VAgHf1Q/QsAACAaQcAAaiEaIBlB" +
	"IGohJSAZQRBqIhghGSAlIANNDQALCwJAIBggA08NACAVIBhBAnRqIRoDQCAXIBhBfnFqLQAAIRUgFyAYQQFyai0AACEZIBYgGGot" +
	"AAAhJSAaQQNqQf8BOgAAIBpBAmpBAEF/IBlBgH9qIiYgCmwgBSAlbCAGaiIZakEUdSIlICVB/gFKGyAlQQFIGzoAACAaQQBBfyAV" +
	"QYB/aiIVIAdsIBlqQRR1IiUgJUH+AUobICVBAUgbOgAAIBpBAWpBAEF/IBkgCSAmbCAIIBVsamtBFHUiGSAZQf4BShsgGUEBSBs6" +
	"AAAgGkEEaiEaIAMgGEEBaiIYRw0ACwsgFEEBaiIUIARHDQALCwvkDA0GfwR7AX8BewF/AXsBfwF7Bn8EewJ/BXsBfwJAIARFDQAg" +
	"A0ECdCEGIANBAWpBfnEhB0H2/wNB7v8DIAUbIQhBmv8DQaL/AyAFGyEJQan/A0G2/wMgBRshCkHm/wNB2v8DIAUbIQtBdkFuIAUb" +
	"/RAhDEGaf0GifyAFG/0QIQ1BqX9Btn8gBRv9ECEOQWZBWiAFG/0QIQ9BEEEZIAUbIhD9ECERQZ0BQYEBIAUbIhL9ECETQS9BwgAg" +
	"BRsiFP0QIRVBACEWIANBEEkhFwNAIBYgA2wgAWohGCAGIBZsIABqIRkCQAJAIBZBAXFFDQBBACEaAkAgFw0AQQAhGyAZIQUDQCAY" +
	"IBtqIBMgBf0AAAAiHCAFQRBq/QAAACId/Q0BBQkNERUZHQAAAAAAAAAA/YkB/ZUBIBUgHCAd/Q0ABAgMEBQYHAAAAAAAAAAA/YkB" +
	"/ZUB/Y4BIBEgHCAd/Q0CBgoOEhYaHgAAAAAAAAAA/YkB/ZUB/Y4B/QyAAIAAgACAAIAAgACAAIAAIh79jgFBCP2NASAR/Q0AAgQG" +
	"CAoMDgAAAAAAAAAA/QwQEBAQEBAQEBAQEBAQEBAQIh/9biATIAVBIGr9AAAAIhwgBUEwav0AAAAiHf0NAQUJDREVGR0AAAAAAAAA" +
	"AP2JAf2VASAVIBwgHf0NAAQIDBAUGBwAAAAAAAAAAP2JAf2VAf2OASARIBwgHf0NAgYKDhIWGh4AAAAAAAAAAP2JAf2VAf2OASAe" +
	"/Y4BQQj9jQEgEf0NAAIEBggKDA4AAAAAAAAAACAf/W79DQABAgMEBQYHEBESExQVFhf9CwAAIAVBwABqIQUgG0EgaiEgIBtBEGoi" +
	"GiEbICAgA00NAAsLIAMgGk0NASAYIBpqIRsgAyAaayEgIBkgGkECdGohBQNAIBsgFCAFLQAAbCASIAVBAWotAABsaiAQIAVBAmot" +
	"AABsakGAAWpBCHZBEGo6AAAgBUEEaiEFIBtBAWohGyAgQX9qIiANAAwCCwsgFkEBdiAHbCACaiEhQQAhGwJAIBcNAEEAISAgGSEF" +
	"A0AgGCAgaiATIAX9AAAAIhwgBUEQav0AAAAiHf0NAQUJDREVGR0AAAAAAAAAAP2JASIf/ZUBIBUgHCAd/Q0ABAgMEBQYHAAAAAAA" +
	"AAAA/YkBIiL9lQH9jgEgESAcIB39DQIGCg4SFhoeAAAAAAAAAAD9iQEiI/2VAf2OAf0MgACAAIAAgACAAIAAgACAACIc/Y4BQQj9" +
	"jQEgEf0NAAIEBggKDA4AAAAAAAAAAP0MEBAQEBAQEBAQEBAQEBAQECIk/W4gEyAFQSBq/QAAACIdIAVBMGr9AAAAIh79DQEFCQ0R" +
	"FRkdAAAAAAAAAAD9iQEiJf2VASAVIB0gHv0NAAQIDBAUGBwAAAAAAAAAAP2JASIm/ZUB/Y4BIBEgHSAe/Q0CBgoOEhYaHgAAAAAA" +
	"AAAA/YkBIh39lQH9jgEgHP2OAUEI/Y0BIBH9DQACBAYICgwOAAAAAAAAAAAgJP1u/Q0AAQIDBAUGBxAREhMUFRYX/QsAACAhICBq" +
	"IB8gJf0NAAEEBQgJDA0QERQVGBkcHSIeIA79lQEgIiAm/Q0AAQQFCAkMDRARFBUYGRwdIh8gD/2VAf2OASAjIB39DQABBAUICQwN" +
	"EBEUFRgZHB0iHf0McABwAHAAcABwAHAAcABwACIi/ZUB/Y4BIBz9jgFBCP2NASAR/Q0AAgQGCAoMDgAAAAAAAAAA/QyAgICAgICA" +
	"gICAgICAgICAIiP9USAeIA39lQEgHyAi/ZUB/Y4BIB0gDP2VAf2OASAc/Y4BQQj9jQEgEf0NAAIEBggKDA4AAAAAAAAAACAj/VH9" +
	"DQAQARECEgMTBBQFFQYWBxf9CwAAIAVBwABqIQUgIEEgaiEaICBBEGoiGyEgIBogA00NAAsLIBsgA08NACAZIBtBAnRqIQUDQCAY" +
	"IBtqIAUtAAAiICAUbCAFQQFqLQAAIhogEmxqIAVBAmotAAAiGSAQbGpBgAFqQQh2QRBqOgAAAkAgG0EBcQ0AICEgG2oiJ0EBaiAg" +
	"QfAAbCAaIAlsaiAZIAhsakGAAWpBCHZBgAFzOgAAICcgICALbCAaIApsaiAZQfAAbGpBgAFqQQh2QYABczoAAAsgBUEEaiEFIAMg" +
	"G0EBaiIbRw0ACwsgFkEBaiIWIARHDQALCwu9AwMEfwJ7AX9BACEGAkAgBEEQSQ0AQQAhByADIQhBACEJA0AgACAJav0AAAAhCgJA" +
	"AkAgBUUNACABIAlq/QAAACELDAELIAEgB2r9XQAAIAIgB2r9XQAA/Q0AEAERAhIDEwQUBRUGFgcXIQsLIAhBEGogCiAL/Q0IGAkZ" +
	"ChoLGwwcDR0OHg8f/QsAACAIIAogC/0NABABEQISAxMEFAUVBhYHF/0LAAAgCEEgaiEIIAdBCGohByAJQSBqIQwgCUEQaiIGIQkg" +
	"DCAETQ0ACwsCQCAGIARPDQACQCAFRQ0AIAMgBkEBdGohCQNAIAkgACAGaiIILQAAOgAAIAlBAmogCEEBai0AADoAACAJQQFqIAEg" +
	"BmoiCC0AADoAACAJQQNqIAhBAWotAAA6AAAgCUEEaiEJIAZBAmoiBiAESQ0ADAILCyADIAZBAXRqIQkgASAGQQF2IgdqIQggAiAH" +
	"aiEHA0AgCSAAIAZqIgwtAAA6AAAgCUECaiAMQQFqLQAAOgAAIAlBAWogCC0AADoAACAJQQNqIActAAA6AAAgCUEEaiEJIAhBAWoh" +
	"CCAHQQFqIQcgBkECaiIGIARJDQALCwvHAgMDfwJ7AX9BACEEAkAgA0EQSQ0AQQAhBSAAIQYDQCABIAVqIAb9AAAAIgcgBkEQav0A" +
	"AAAiCP0NAAIEBggKDA4QEhQWGBocHv0LAAAgAiAFaiAHIAj9DQEDBQcJCw0PERMVFxkbHR/9CwAAIAZBIGohBiAFQSBqIQkgBUEQ" +
	"aiIEIQUgCSADTQ0ACwsCQCAEIANPDQAgBEEBciEFAkAgA0EBcUUNACABIARqIAAgBEEBdGoiBi0AADoAACACIARqIAZBAWotAAA6" +
	"AAAgBSEECyADIAVGDQAgACAEQQF0aiEFA0AgASAEaiIGIAUtAAA6AAAgAiAEaiIJIAVBAWotAAA6AAAgBkEBaiAFQQJqLQAAOgAA" +
	"IAlBAWogBUEDai0AADoAACABQQJqIQEgBUEEaiEFIAJBAmohAiAEIANBfmoiA0cNAAsLC8cCAwN/AnsBf0EAIQQCQCADQRBJDQBB" +
	"ACEFIAIhBgNAIAZBEGogACAFav0AAAAiByABIAVq/QAAACII/Q0IGAkZChoLGwwcDR0OHg8f/QsAACAGIAcgCP0NABABEQISAxME" +
	"FAUVBhYHF/0LAAAgBkEgaiEGIAVBIGohCSAFQRBqIgQhBSAJIANNDQALCwJAIAQgA08NACAEQQFyIQUCQCADQQFxRQ0AIAIgBEEB" +
	"dGoiBiAAIARqLQAAOgAAIAZBAWogASAEai0AADoAACAFIQQLIAMgBUYNACACIARBAXRqIQUDQCAFIAAgBGoiBi0AADoAACAFQQFq" +
	"IAEgBGoiCS0AADoAACAFQQJqIAZBAWotAAA6AAAgBUEDaiAJQQFqLQAAOgAAIAVBBGohBSAAQQJqIQAgAUECaiEBIAQgA0F+aiID" +
	"Rw0ACwsLtgoDCn8LewN/AkAgA0UNACACQQF0IQQgAkECdCEFQQAhBiACQRBJIQcDQCAEIAZsIAFqIQggBSAGbCAAaiEJQQAhCgJA" +
	"IAcNAEEAIQsgCCEMIAkhDQNAIAxBEGogDf0AAAAiDiANQRBq/QAAACIP/Q0BBQkNERUZHQAAAAAAAAAA/YkBIhD9DIEAgQCBAIEA" +
	"gQCBAIEAgQAiEf2VASAOIA/9DQAECAwQFBgcAAAAAAAAAAD9iQEiEv0MQgBCAEIAQgBCAEIAQgBCACIT/ZUB/Y4BIA4gD/0NAgYK" +
	"DhIWGh4AAAAAAAAAAP2JASIP/QwZABkAGQAZABkAGQAZABkAIhT9lQH9jgH9DIAAgACAAIAAgACAAIAAgAAiDv2OAUEI/Y0BIA79" +
	"DQACBAYICgwOAAAAAAAAAAD9DBAQEBAQEBAQEBAQEBAQEBAiFf1uIA1BIGr9AAAAIhYgDUEwav0AAAAiF/0NAQUJDREVGR0AAAAA" +
	"AAAAAP2JASIYIBH9lQEgFiAX/Q0ABAgMEBQYHAAAAAAAAAAA/YkBIhEgE/2VAf2OASAWIBf9DQIGCg4SFhoeAAAAAAAAAAD9iQEi" +
	"FiAU/ZUB/Y4BIA79jgFBCP2NASAO/Q0AAgQGCAoMDgAAAAAAAAAAIBX9bv0NAAECAwQFBgcQERITFBUWFyIXIBAgGP0NAAQIDBAU" +
	"GBwABAgMEBQYHCITIBAgGP0NAgYKDhIWGh4CBgoOEhYaHiIQ/U4gEyAQ/VFBAf1t/W79iQEiEP0Mtv+2/7b/tv+2/7b/tv+2//2V" +
	"ASASIBH9DQAECAwQFBgcAAQIDBAUGBwiGCASIBH9DQIGCg4SFhoeAgYKDhIWGh4iEv1OIBggEv1RQQH9bf1u/YkBIhL9DNr/2v/a" +
	"/9r/2v/a/9r/2v/9lQH9jgEgDyAW/Q0ABAgMEBQYHAAECAwQFBgcIhggDyAW/Q0CBgoOEhYaHgIGCg4SFhoeIg/9TiAYIA/9UUEB" +
	"/W39bv2JASIP/QxwAHAAcABwAHAAcABwAHAAIhb9lQH9jgEgDv2OAUEI/Y0BIA79DQACBAYICgwOAAAAAAAAAAD9DICAgICAgICA" +
	"gICAgICAgIAiGP1RIBD9DKL/ov+i/6L/ov+i/6L/ov/9lQEgEiAW/ZUB/Y4BIA/9DO7/7v/u/+7/7v/u/+7/7v/9lQH9jgEgDv2O" +
	"AUEI/Y0BIA79DQACBAYICgwOAAAAAAAAAAAgGP1R/Q0AEAERAhIDEwQUBRUGFgcXIg79DQgYCRkKGgsbDBwNHQ4eDx/9CwAAIAwg" +
	"FyAO/Q0AEAERAhIDEwQUBRUGFgcX/QsAACAMQSBqIQwgDUHAAGohDSALQSBqIRkgC0EQaiIKIQsgGSACTQ0ACwsCQCAKIAJPDQAg" +
	"CCAKQQF0aiEMIAkgCkECdGohDQNAIA1BAmotAAAhCyANQQFqLQAAIRkgDS0AACEIIAxBAmogDUEEai0AACIJQcIAbCANQQVqLQAA" +
	"IhpBgQFsaiANQQZqLQAAIhtBGWxqQYABakEIdkEQajoAACAMIAhBwgBsIBlBgQFsaiALQRlsakGAAWpBCHZBEGo6AAAgDEEDaiAJ" +
	"IAhqQQF2IghB8ABsIBogGWpBAXYiGUGi/wNsaiAbIAtqQQF2IgtB7v8DbGpBgAFqQQh2QYABczoAACAMQQFqIAhB2v8DbCAZQbb/" +
	"A2xqIAtB8ABsakGAAWpBCHZBgAFzOgAAIAxBBGohDCANQQhqIQ0gCkECaiIKIAJJDQALCyAGQQFqIgYgA0cNAAsLC4wQAw9/EXsM" +
	"fwJAIAVFDQAgBEECdCEHIARBAXYiCCAEIAYbIQlBACEKIARBEEkhCwNAIAogBGwgAWohDCAKIAdsIABqIQ0gCkEBdiIOIAhsIANq" +
	"IQ8gDiAJbCACaiEQIApBAXIiDiAEbCABaiERIA4gB2wgAGohEkEAIRMCQCALDQBBACEUQQAhFUEAIQ4DQCASIBRqIhP9AAAAIRYg" +
	"E0EQav0AAAAhFyATQTBq/QAAACEYIBNBIGr9AAAAIRkgDCAOaiANIBRqIhP9AAAAIhogE0EQav0AAAAiG/0NAQUJDREVGR0AAAAA" +
	"AAAAAP2JASIc/QyBAIEAgQCBAIEAgQCBAIEAIh39lQEgGiAb/Q0ABAgMEBQYHAAAAAAAAAAA/YkBIh79DEIAQgBCAEIAQgBCAEIA" +
	"QgAiH/2VAf2OASAaIBv9DQIGCg4SFhoeAAAAAAAAAAD9iQEiIP0MGQAZABkAGQAZABkAGQAZACIb/ZUB/Y4B/QyAAIAAgACAAIAA" +
	"gACAAIAAIhr9jgFBCP2NASAa/Q0AAgQGCAoMDgAAAAAAAAAA/QwQEBAQEBAQEBAQEBAQEBAQIiH9biATQSBq/QAAACIiIBNBMGr9" +
	"AAAAIiP9DQEFCQ0RFRkdAAAAAAAAAAD9iQEiJCAd/ZUBICIgI/0NAAQIDBAUGBwAAAAAAAAAAP2JASIlIB/9lQH9jgEgIiAj/Q0C" +
	"BgoOEhYaHgAAAAAAAAAA/YkBIiIgG/2VAf2OASAa/Y4BQQj9jQEgGv0NAAIEBggKDA4AAAAAAAAAACAh/W79DQABAgMEBQYHEBES" +
	"ExQVFhf9CwAAIBEgDmogFiAX/Q0BBQkNERUZHQAAAAAAAAAA/YkBIiMgHf2VASAWIBf9DQAECAwQFBgcAAAAAAAAAAD9iQEiJiAf" +
	"/ZUB/Y4BIBYgF/0NAgYKDhIWGh4AAAAAAAAAAP2JASIXIBv9lQH9jgEgGv2OAUEI/Y0BIBr9DQACBAYICgwOAAAAAAAAAAAgIf1u" +
	"IBkgGP0NAQUJDREVGR0AAAAAAAAAAP2JASIWIB39lQEgGSAY/Q0ABAgMEBQYHAAAAAAAAAAA/YkBIh0gH/2VAf2OASAZIBj9DQIG" +
	"Cg4SFhoeAAAAAAAAAAD9iQEiGCAb/ZUB/Y4BIBr9jgFBCP2NASAa/Q0AAgQGCAoMDgAAAAAAAAAAICH9bv0NAAECAwQFBgcQERIT" +
	"FBUWF/0LAAAgIyAc/Y4BIhkgFiAk/Y4BIhb9DQIDBgcKCw4PEhMWFxobHh8gGSAW/Q0AAQQFCAkMDRARFBUYGRwd/Y4B/QwCAAIA" +
	"AgACAAIAAgACAAIAIhb9jgFBAv2NASIZ/Qyi/6L/ov+i/6L/ov+i/6L//ZUBICYgHv2OASIfIB0gJf2OASId/Q0CAwYHCgsODxIT" +
	"FhcaGx4fIB8gHf0NAAEEBQgJDA0QERQVGBkcHf2OASAW/Y4BQQL9jQEiHf0McABwAHAAcABwAHAAcABwACIf/ZUB/Y4BIBcgIP2O" +
	"ASIXIBggIv2OASIY/Q0CAwYHCgsODxITFhcaGx4fIBcgGP0NAAEEBQgJDA0QERQVGBkcHf2OASAW/Y4BQQL9jQEiFv0M7v/u/+7/" +
	"7v/u/+7/7v/u//2VAf2OASAa/Y4BQQj9jQEgGv0NAAIEBggKDA4AAAAAAAAAAP0MgICAgICAgICAgICAgICAgCIX/VEhGCAZ/Qy2" +
	"/7b/tv+2/7b/tv+2/7b//ZUBIB39DNr/2v/a/9r/2v/a/9r/2v/9lQH9jgEgFiAf/ZUB/Y4BIBr9jgFBCP2NASAa/Q0AAgQGCAoM" +
	"DgAAAAAAAAAAIBf9USEaAkACQCAGRQ0AIBAgFWogGv1bAAAAIA8gFWogGP1bAAAADAELIBAgDmogGiAY/Q0AEAERAhIDEwQUBRUG" +
	"FgcX/QsAAAsgFEHAAGohFCAVQQhqIRUgDkEgaiEnIA5BEGoiEyEOICcgBE0NAAsLAkAgEyAETw0AIBNBAnQhKCATQQF2IRQDQCAS" +
	"IChqIg5BAmotAAAhFSAOQQFqLQAAIScgDi0AACEpIA5BBmotAAAhKiAOQQRqLQAAISsgDkEFai0AACEsIA0gKGoiDkECai0AACEt" +
	"IA5BAWotAAAhLiAOLQAAIS8gDCATaiIwQQFqIA5BBGotAAAiMUHCAGwgDkEFai0AACIyQYEBbGogDkEGai0AACIOQRlsakGAAWpB" +
	"CHZBEGo6AAAgMCAvQcIAbCAuQYEBbGogLUEZbGpBgAFqQQh2QRBqOgAAIBEgE2oiMEEBaiArQcIAbCAsQYEBbGogKkEZbGpBgAFq" +
	"QQh2QRBqOgAAIDAgKUHCAGwgJ0GBAWxqIBVBGWxqQYABakEIdkEQajoAACAqIBUgLSAOampqQQJqQQJ2IQ4gLCAnIC4gMmpqakEC" +
	"akECdiEVICsgKSAvIDFqampBAmpBAnYhJwJAAkAgBkUNACAQIBRqICdB2v8DbCAVQbb/A2xqIA5B8ABsakGAAWpBCHZBgAFzOgAA" +
	"IA8gFGogJ0HwAGwgFUGi/wNsaiAOQe7/A2xqQYABakEIdkGAAXM6AAAMAQsgECATaiIpQQFqICdB8ABsIBVBov8DbGogDkHu/wNs" +
	"akGAAWpBCHZBgAFzOgAAICkgJ0Ha/wNsIBVBtv8DbGogDkHwAGxqQYABakEIdkGAAXM6AAALIBJBCGohEiANQQhqIQ0gFEEBaiEU" +
	"IBNBAmoiEyAESQ0ACwsgCkECaiIKIAVJDQALCws=";

interface CameraSimdExports {
	rgba_to_420(inOff: number, yOff: number, uOff: number, vOff: number, width: number, rows: number, planar: number): void;
	rgba_to_yuyv(inOff: number, outOff: number, width: number, rows: number): void;
	interleave_uv(uOff: number, vOff: number, outOff: number, count: number): void;
	deinterleave_uv(inOff: number, uOff: number, vOff: number, count: number): void;
	yuv420_to_yuyv_row(yOff: number, uOff: number, vOff: number, outOff: number, width: number, isNv12: number): void;
	rgba_to_nv12_va(inOff: number, yOff: number, uvOff: number, width: number, rows: number, bt709: number): void;
	nv12_to_bgrx(yOff: number, uvOff: number, outOff: number, count: number, rows: number, cy: number, yBias: number, cbu: number, cgu: number, cgv: number, crv: number): void;
}

interface SimdState {
	fn: CameraSimdExports;
	mem: Uint8Array;
}

let cached: SimdState | null | undefined;

function decodeBase64(b64: string): Uint8Array {
	const bin = atob(b64);
	const out = new Uint8Array(bin.length);
	for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
	return out;
}

function getSimd(): SimdState | null {
	if (cached !== undefined) return cached;
	try {
		const memory = new WebAssembly.Memory({ initial: MEM_PAGES, maximum: MEM_PAGES });
		const mod = new WebAssembly.Module(decodeBase64(CAMERA_SIMD_WASM_B64) as Uint8Array<ArrayBuffer>);
		const inst = new WebAssembly.Instance(mod, { env: { memory } });
		cached = { fn: inst.exports as unknown as CameraSimdExports, mem: new Uint8Array(memory.buffer) };
	} catch {
		cached = null;
	}
	return cached;
}

/** @internal True if the Wasm SIMD128 pixel module loaded on this engine. */
export function cameraSimdAvailable(): boolean {
	return getSimd() !== null;
}

function asBytes(src: ArrayLike<number>): Uint8Array | null {
	if (src instanceof Uint8Array) return src;
	if (src instanceof Uint8ClampedArray) return new Uint8Array(src.buffer, src.byteOffset, src.byteLength);
	return null;
}

/** The plane's rows are all inside `src` (else the plain loops, which read missing bytes as 0). */
function planeFits(src: Uint8Array, p: PlaneLayout, rowBytes: number, rows: number): boolean {
	return p.offset >= 0 && p.stride >= 0 && p.offset + (rows - 1) * p.stride + rowBytes <= src.length;
}

/** @internal Accelerated RGBA -> I420/NV12; returns false if fallback is needed. */
export function rgbaTo420Simd(src: ArrayLike<number>, width: number, height: number, out: Uint8Array, planar: boolean): boolean {
	if (width < 16 || height < 2 || (width & 1) !== 0 || (height & 1) !== 0) return false;
	const bytes = asBytes(src);
	if (!bytes || bytes.length < width * height * 4 || out.length < width * height * 3 / 2) return false;
	const simd = getSimd();
	if (!simd) return false;
	const pairBytes = width * 11; // 2 rows RGBA (8w) + 2 rows Y (2w) + 1 row chroma (w)
	const maxPairs = Math.floor(MEM_BYTES / pairBytes);
	if (maxPairs < 1) return false;
	const { fn, mem } = simd;
	const w4 = width * 4, cw = width >> 1, n = width * height;
	const uvBase = n, vBase = n + (n >> 2);
	const pl = planar ? 1 : 0;
	for (let y = 0; y < height;) {
		const pairs = Math.min(maxPairs, (height - y) >> 1);
		const rows = pairs << 1;
		const inBytes = rows * w4;
		const yBytes = rows * width;
		const yOff = inBytes;
		const uOff = yOff + yBytes;
		const cBytes = pairs * cw;
		const vOff = planar ? uOff + cBytes : uOff;
		mem.set(bytes.subarray(y * w4, y * w4 + inBytes), 0);
		fn.rgba_to_420(0, yOff, uOff, vOff, width, rows, pl);
		out.set(mem.subarray(yOff, yOff + yBytes), y * width);
		const cy = y >> 1;
		if (planar) {
			out.set(mem.subarray(uOff, uOff + cBytes), uvBase + cy * cw);
			out.set(mem.subarray(vOff, vOff + cBytes), vBase + cy * cw);
		} else {
			out.set(mem.subarray(uOff, uOff + pairs * width), uvBase + cy * width);
		}
		y += rows;
	}
	return true;
}

/** @internal Accelerated RGBA -> YUYV; returns false if fallback is needed. */
export function rgbaToYuyvSimd(src: ArrayLike<number>, width: number, height: number, out: Uint8Array): boolean {
	if (width < 16 || height < 1 || (width & 1) !== 0) return false;
	const bytes = asBytes(src);
	if (!bytes || bytes.length < width * height * 4 || out.length < width * height * 2) return false;
	const simd = getSimd();
	if (!simd) return false;
	const rowBytes = width * 6; // RGBA (4w) + YUYV (2w)
	const maxRows = Math.floor(MEM_BYTES / rowBytes);
	if (maxRows < 1) return false;
	const { fn, mem } = simd;
	const w4 = width * 4, w2 = width * 2;
	for (let y = 0; y < height;) {
		const rows = Math.min(maxRows, height - y);
		const inBytes = rows * w4;
		const outBytes = rows * w2;
		mem.set(bytes.subarray(y * w4, y * w4 + inBytes), 0);
		fn.rgba_to_yuyv(0, inBytes, width, rows);
		out.set(mem.subarray(inBytes, inBytes + outBytes), y * w2);
		y += rows;
	}
	return true;
}

/** @internal Interleave planar U and V planes into NV12 UV plane; returns false if fallback is needed. */
export function interleaveUvSimd(
	srcU: Uint8Array, uOff0: number, uStride: number,
	srcV: Uint8Array, vOff0: number, vStride: number,
	dst: Uint8Array, dstOff0: number, dstStride: number,
	cw: number, ch: number,
): boolean {
	if (cw < 16 || ch < 1) return false;
	const simd = getSimd();
	if (!simd) return false;
	const { fn, mem } = simd;
	const chunkCap = 32768; // U [0..32K), V [32K..64K), UV [64K..128K)
	if (uStride === cw && vStride === cw && dstStride === cw * 2) {
		const total = cw * ch;
		for (let at = 0; at < total;) {
			const n = Math.min(chunkCap, total - at);
			mem.set(srcU.subarray(uOff0 + at, uOff0 + at + n), 0);
			mem.set(srcV.subarray(vOff0 + at, vOff0 + at + n), chunkCap);
			fn.interleave_uv(0, chunkCap, chunkCap * 2, n);
			dst.set(mem.subarray(chunkCap * 2, chunkCap * 2 + n * 2), dstOff0 + at * 2);
			at += n;
		}
		return true;
	}
	if (cw > chunkCap) return false;
	const maxRows = Math.floor(chunkCap / cw);
	for (let y = 0; y < ch;) {
		const rows = Math.min(maxRows, ch - y);
		for (let r = 0; r < rows; r++) {
			const u = uOff0 + (y + r) * uStride;
			const v = vOff0 + (y + r) * vStride;
			mem.set(srcU.subarray(u, u + cw), r * cw);
			mem.set(srcV.subarray(v, v + cw), chunkCap + r * cw);
		}
		fn.interleave_uv(0, chunkCap, chunkCap * 2, rows * cw);
		for (let r = 0; r < rows; r++) {
			const o = chunkCap * 2 + r * cw * 2;
			dst.set(mem.subarray(o, o + cw * 2), dstOff0 + (y + r) * dstStride);
		}
		y += rows;
	}
	return true;
}

/** @internal Deinterleave NV12 UV plane into planar U and V planes; returns false if fallback is needed. */
export function deinterleaveUvSimd(
	src: Uint8Array, uvOff0: number, uvStride: number,
	dst: Uint8Array, uOff0: number, vOff0: number,
	cw: number, ch: number,
): boolean {
	if (cw < 16 || ch < 1) return false;
	const simd = getSimd();
	if (!simd) return false;
	const { fn, mem } = simd;
	const chunkCap = 32768; // UV [0..64K), U [64K..96K), V [96K..128K)
	if (uvStride === cw * 2) {
		const total = cw * ch;
		for (let at = 0; at < total;) {
			const n = Math.min(chunkCap, total - at);
			mem.set(src.subarray(uvOff0 + at * 2, uvOff0 + (at + n) * 2), 0);
			fn.deinterleave_uv(0, chunkCap * 2, chunkCap * 3, n);
			dst.set(mem.subarray(chunkCap * 2, chunkCap * 2 + n), uOff0 + at);
			dst.set(mem.subarray(chunkCap * 3, chunkCap * 3 + n), vOff0 + at);
			at += n;
		}
		return true;
	}
	if (cw > chunkCap) return false;
	const maxRows = Math.floor(chunkCap / cw);
	for (let y = 0; y < ch;) {
		const rows = Math.min(maxRows, ch - y);
		for (let r = 0; r < rows; r++) {
			const c = uvOff0 + (y + r) * uvStride;
			mem.set(src.subarray(c, c + cw * 2), r * cw * 2);
		}
		const n = rows * cw;
		fn.deinterleave_uv(0, chunkCap * 2, chunkCap * 3, n);
		dst.set(mem.subarray(chunkCap * 2, chunkCap * 2 + n), uOff0 + y * cw);
		dst.set(mem.subarray(chunkCap * 3, chunkCap * 3 + n), vOff0 + y * cw);
		y += rows;
	}
	return true;
}

/** @internal Accelerated 4:2:0 (I420 or NV12) -> YUYV; returns false if fallback is needed. */
export function yuv420ToYuyvSimd(
	src: Uint8Array, yp: PlaneLayout, up: PlaneLayout, vp: PlaneLayout,
	isNv12: boolean, width: number, height: number, out: Uint8Array,
): boolean {
	if (width < 16 || height < 2 || (width & 1) !== 0 || (height & 1) !== 0) return false;
	const cw = width >> 1, ch = height >> 1, w2 = width * 2;
	if (out.length < w2 * height || !planeFits(src, yp, width, height)) return false;
	if (isNv12 ? !planeFits(src, up, width, ch) : !planeFits(src, up, cw, ch) || !planeFits(src, vp, cw, ch)) return false;
	const simd = getSimd();
	if (!simd) return false;
	// Scratch layout per 2 rows: Y0 (w) + Y1 (w) + chroma (w) + YUYV0 (2w) + YUYV1 (2w) = 7w
	if (width * 7 > MEM_BYTES) return false;
	const { fn, mem } = simd;
	const y0Off = 0;
	const y1Off = width;
	const uOff = y1Off + width;
	const vOff = isNv12 ? uOff : uOff + cw;
	const out0Off = uOff + width;
	const out1Off = out0Off + w2;
	const nv = isNv12 ? 1 : 0;
	for (let y = 0; y < height; y += 2) {
		const yi0 = yp.offset + y * yp.stride;
		const yi1 = yi0 + yp.stride;
		const cy = y >> 1;
		mem.set(src.subarray(yi0, yi0 + width), y0Off);
		mem.set(src.subarray(yi1, yi1 + width), y1Off);
		if (isNv12) {
			const c = up.offset + cy * up.stride;
			mem.set(src.subarray(c, c + width), uOff);
		} else {
			const u = up.offset + cy * up.stride;
			const v = vp.offset + cy * vp.stride;
			mem.set(src.subarray(u, u + cw), uOff);
			mem.set(src.subarray(v, v + cw), vOff);
		}
		fn.yuv420_to_yuyv_row(y0Off, uOff, vOff, out0Off, width, nv);
		fn.yuv420_to_yuyv_row(y1Off, uOff, vOff, out1Off, width, nv);
		out.set(mem.subarray(out0Off, out0Off + w2 * 2), y * w2);
	}
	return true;
}

/** @internal Accelerated VA-API RGBA -> NV12 (point-sampled chroma, BT.601 or BT.709); returns false if fallback is needed. */
export function rgbaToNv12VaSimd(
	rgba: Uint8Array, width: number, height: number,
	dst: Uint8Array, pitch: number, uvOff: number, bt709: boolean,
): boolean {
	if (width < 16 || height < 1 || rgba.length < width * height * 4) return false;
	const uvRowBytes = ((width + 1) >> 1) * 2;
	const ch = (height + 1) >> 1;
	if (pitch < width || pitch < uvRowBytes) return false;
	if ((height - 1) * pitch + width > dst.length || uvOff + (ch - 1) * pitch + uvRowBytes > dst.length) return false;
	const simd = getSimd();
	if (!simd) return false;
	// Scratch layout per 2 rows: RGBA (8*w) + Y (2*w) + UV (uvRowBytes)
	const pairBytes = width * 10 + uvRowBytes;
	if (pairBytes > MEM_BYTES) return false;
	const { fn, mem } = simd;
	const maxPairs = Math.floor(MEM_BYTES / pairBytes);
	const flag = bt709 ? 1 : 0;
	for (let y = 0; y < height;) {
		const rows = Math.min(maxPairs * 2, height - y);
		const uvRows = (rows + 1) >> 1;
		const inBytes = rows * width * 4;
		const yOff = inBytes;
		const cOff = yOff + rows * width;
		mem.set(rgba.subarray(y * width * 4, y * width * 4 + inBytes), 0);
		fn.rgba_to_nv12_va(0, yOff, cOff, width, rows, flag);
		if (pitch === width) {
			dst.set(mem.subarray(yOff, yOff + rows * width), y * pitch);
		} else {
			for (let r = 0; r < rows; r++) dst.set(mem.subarray(yOff + r * width, yOff + (r + 1) * width), (y + r) * pitch);
		}
		const cy0 = y >> 1;
		if (pitch === uvRowBytes) {
			dst.set(mem.subarray(cOff, cOff + uvRows * uvRowBytes), uvOff + cy0 * pitch);
		} else {
			for (let r = 0; r < uvRows; r++) dst.set(mem.subarray(cOff + r * uvRowBytes, cOff + (r + 1) * uvRowBytes), uvOff + (cy0 + r) * pitch);
		}
		y += rows;
	}
	return true;
}

/** @internal Accelerated VA-API NV12 -> BGRX (Q20 fixed point, all BT.601/BT.709 limited/full modes); returns false if fallback is needed. */
export function nv12ToBgrxSimd(
	nv12: Uint8Array, w: number, h: number, pitch: number, uvOff: number,
	dst: Uint8Array, dw: number, dh: number,
	bt601: boolean, inFull: boolean, outFull: boolean,
): boolean {
	const cw = Math.min(w, dw), chRows = Math.min(h, dh);
	if (cw < 16 || chRows < 1) return false;
	const uvRowBytes = ((cw + 1) & ~1);
	const ch = (chRows + 1) >> 1;
	if (pitch < cw || pitch < uvRowBytes || uvOff < 0) return false;
	if ((chRows - 1) * pitch + cw > nv12.length || uvOff + (ch - 1) * pitch + uvRowBytes > nv12.length) return false;
	if (dh * dw * 4 > dst.length) return false;
	const simd = getSimd();
	if (!simd) return false;
	// Scratch layout per 2 rows: Y0 (cw) + Y1 (cw) + UV (uvRowBytes) + BGRX0 (4*cw) + BGRX1 (4*cw)
	const pairBytes = cw * 10 + uvRowBytes;
	if (pairBytes > MEM_BYTES) return false;
	const { fn, mem } = simd;

	const [kr, kb] = bt601 ? [0.299, 0.114] : [0.2126, 0.0722], kg = 1 - kr - kb;
	const ys = inFull ? 1 : 255 / 219, yo = inFull ? 0 : 16, cs = inFull ? 1 : 255 / 224;
	const os = outFull ? 1 : 219 / 255;
	const scale = 1048576; // Q20
	const cy = Math.round(ys * os * scale);
	const yBias = Math.round(((outFull ? 0 : 16) - yo * ys * os) * scale) + (scale >> 1);
	const cbu = Math.round(cs * os * 2 * (1 - kb) * scale);
	const cgu = Math.round((cs * os * 2 * (1 - kb) * kb / kg) * scale);
	const cgv = Math.round((cs * os * 2 * (1 - kr) * kr / kg) * scale);
	const crv = Math.round(cs * os * 2 * (1 - kr) * scale);

	const blackRaw = ((inFull ? 0 : 16) * cy + yBias) >> 20;
	const black = blackRaw < 0 ? 0 : blackRaw > 255 ? 255 : blackRaw;
	const maxPairs = Math.floor(MEM_BYTES / pairBytes);
	const dstRowBytes = dw * 4, outRowBytes = cw * 4;
	const packedDst = cw === dw;

	for (let y = 0; y < chRows;) {
		const rows = Math.min(maxPairs * 2, chRows - y);
		const pairs = (rows + 1) >> 1;
		const yBase = 0;
		const uvBase = rows * cw;
		const outBase = uvBase + pairs * uvRowBytes;
		if (pitch === cw) {
			mem.set(nv12.subarray(y * pitch, (y + rows) * pitch), yBase);
		} else {
			for (let r = 0; r < rows; r++) {
				const yl = (y + r) * pitch;
				mem.set(nv12.subarray(yl, yl + cw), yBase + r * cw);
			}
		}
		if (pitch === uvRowBytes) {
			mem.set(nv12.subarray(uvOff + (y >> 1) * pitch, uvOff + ((y >> 1) + pairs) * pitch), uvBase);
		} else {
			for (let p = 0; p < pairs; p++) {
				const cl = uvOff + ((y >> 1) + p) * pitch;
				mem.set(nv12.subarray(cl, cl + uvRowBytes), uvBase + p * uvRowBytes);
			}
		}
		fn.nv12_to_bgrx(yBase, uvBase, outBase, cw, rows, cy, yBias, cbu, cgu, cgv, crv);
		if (packedDst) {
			dst.set(mem.subarray(outBase, outBase + rows * outRowBytes), y * dstRowBytes);
		} else {
			for (let r = 0; r < rows; r++) {
				const dOff = (y + r) * dstRowBytes;
				dst.set(mem.subarray(outBase + r * outRowBytes, outBase + (r + 1) * outRowBytes), dOff);
				for (let o = dOff + outRowBytes, end = dOff + dstRowBytes; o < end; o += 4) {
					dst[o] = dst[o + 1] = dst[o + 2] = black;
					dst[o + 3] = 255;
				}
			}
		}
		y += rows;
	}
	if (chRows < dh) {
		const blackPx = (255 << 24) | (black << 16) | (black << 8) | black;
		const start = chRows * dstRowBytes;
		if ((dst.byteOffset + start) % 4 === 0) {
			new Uint32Array(dst.buffer, dst.byteOffset + start, (dh - chRows) * dw).fill(blackPx);
		} else {
			for (let o = start; o < dh * dstRowBytes; o += 4) {
				dst[o] = dst[o + 1] = dst[o + 2] = black;
				dst[o + 3] = 255;
			}
		}
	}
	return true;
}
