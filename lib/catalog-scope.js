const routes = require('./website-routes.json');
const patterns = Object.values(routes).flat().map((route) => {
  const [method, template] = route.split(' ');
  const path = template.split(/(\{[^}]+\})/).map((piece) => {
    if (piece.startsWith('{')) return piece.endsWith('+}') ? '.+' : '[^/]+';
    return piece.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  }).join('');
  return { method, path: new RegExp(`^${path}$`) };
});

function isCatalogRequest(method, rawPath) {
  const equivalent = method.toUpperCase() === 'HEAD' ? 'GET' : method.toUpperCase();
  return patterns.some((pattern) => pattern.method === equivalent && pattern.path.test(rawPath));
}

module.exports = { isCatalogRequest };
