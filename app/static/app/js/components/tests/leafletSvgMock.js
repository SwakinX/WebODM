// Import this BEFORE anything that imports Leaflet (it decides on its renderer once,
// when it loads, and then keeps the answer in module-local constants).
//
// Leaflet asks the document whether SVG works (`createElementNS(svg, 'svg').createSVGRect`).
// jsdom has no SVG support, so the answer is "no"; and since a map does not prefer the
// canvas renderer by default, Leaflet ends up with no renderer at all and refuses every
// vector layer. The SVG renderer itself only needs plain DOM calls, which jsdom does
// support, so reporting "SVG works" here lets markers be plotted in tests, with the
// same renderer browsers use.

const SVG_NS = "http://www.w3.org/2000/svg";
const createElementNS = document.createElementNS.bind(document);

document.createElementNS = function (namespace, name) {
  const el = createElementNS(namespace, name);
  if (namespace === SVG_NS && el && typeof el.createSVGRect !== "function") el.createSVGRect = () => ({});
  return el;
};
