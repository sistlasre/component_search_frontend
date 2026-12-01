export function readPrerenderPartData(partId, pi) {
  // pi can select a different backend record; retain that lookup's semantics.
  if (pi) return null;
  try {
    const element = document.getElementById('__PART_DATA__');
    if (!element) return null;
    const initial = JSON.parse(element.textContent);
    const part = initial?.data?.part_data;
    // Old CDN HTML must not stop the browser refreshing pricing and stock.
    const age = Date.now() - initial?.fetchedAt;
    if (!Number.isFinite(age) || age < 0 || age > 60000 ||
        initial.partId !== partId || !part || typeof part !== 'object' ||
        Array.isArray(part) || Object.keys(part).length === 0) return null;
    return initial.data;
  } catch {
    return null;
  }
}
